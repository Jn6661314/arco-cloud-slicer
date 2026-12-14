// Protocol self-test: spin up mock implicit-FTPS and MQTT-over-TLS servers
// locally and verify our clients can upload a file and publish a command.
// No real printer needed. Run: node selftest.mjs
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import tls from 'node:tls';
import { fileURLToPath } from 'node:url';
import http from 'node:http';
import { ImplicitFTPS } from './lib/ftps.mjs';
import { MQTTClient, connectPacket, publishPacket } from './lib/mqtt.mjs';
import { sendPrint, resolveDriver, DRIVER_LABELS } from './lib/drivers.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const key = fs.readFileSync(path.join(__dirname, 'test/key.pem'));
const cert = fs.readFileSync(path.join(__dirname, 'test/cert.pem'));
const tlsOpts = { key, cert };

function pass(name) { console.log('  PASS', name); }
function assert(cond, msg) { if (!cond) throw new Error(msg); }

// ---------- MQTT server ----------
function readMqttPacket(buf) {
  if (buf.length < 2) return null;
  let mult = 1, rem = 0, i = 1, b;
  do { if (i >= buf.length) return null; b = buf[i++]; rem += (b & 0x7f) * mult; mult *= 128; } while (b & 0x80);
  if (buf.length < i + rem) return null;
  return { type: buf[0] & 0xf0, bodyStart: i, total: i + rem, raw: buf.slice(0, i + rem) };
}

function startMqtt() {
  const received = [];
  const server = tls.createServer(tlsOpts, (sock) => {
    let buf = Buffer.alloc(0);
    sock.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      for (;;) {
        const pkt = readMqttPacket(buf);
        if (!pkt) break;
        buf = buf.slice(pkt.total);
        if (pkt.type === 0x10) {
          sock.write(Buffer.from([0x20, 0x02, 0x00, 0x00])); // CONNACK success
        } else if (pkt.type === 0x30) {
          const i = pkt.bodyStart;
          const tlen = pkt.raw.readUInt16BE(i);
          const topic = pkt.raw.slice(i + 2, i + 2 + tlen).toString();
          const payload = pkt.raw.slice(i + 2 + tlen).toString();
          received.push({ topic, payload });
        }
      }
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port, received })));
}

// ---------- Implicit FTPS server ----------
function startFtps(uploaded) {
  const server = tls.createServer(tlsOpts, (ctrl) => {
    ctrl.setEncoding('utf8');
    ctrl.write('220 mock FTPS ready\r\n');
    let buf = '', dataServer = null, pendingName = null;

    ctrl.on('data', (chunk) => {
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf('\r\n')) >= 0) {
        const line = buf.slice(0, nl); buf = buf.slice(nl + 2);
        const cmd = line.split(' ')[0].toUpperCase();
        if (cmd === 'USER' || cmd === 'PASS' || cmd === 'TYPE' || cmd === 'PBSZ' || cmd === 'PROT') {
          ctrl.write('200 OK\r\n');
        } else if (cmd === 'EPSV') {
          ctrl.write('229 Entering Extended Passive Mode (|||0|)\r\n');
        } else if (cmd === 'PASV' || cmd === 'EPSV') {
          ctrl.write('229 Entering Extended Passive Mode (|||0|)\r\n');
        } else if (cmd === 'STOR') {
          pendingName = line.slice(5).trim();
          ctrl.write('150 Opening data connection\r\n');
          // Start a TLS data server reusing same cert.
          dataServer = tls.createServer(tlsOpts, (dsock) => {
            const parts = [];
            dsock.on('data', (d) => parts.push(d));
            dsock.on('end', () => {
              uploaded.push({ name: pendingName, data: Buffer.concat(parts) });
              ctrl.write('226 Transfer complete\r\n');
            });
          });
          dataServer.listen(0, '127.0.0.1', () => {
            // Tell client the real port via a 229 override (client asked EPSV already).
            // Our client uses EPSV port from earlier reply, so we patch: respond here.
            ctrl.write(`229 PORT ${dataServer.address().port}\r\n`);
          });
        } else if (cmd === 'QUIT') {
          ctrl.write('221 Bye\r\n'); ctrl.end();
        } else {
          ctrl.write('200 OK\r\n');
        }
      }
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port })));
}

async function main() {
  console.log('== 打印桥接协议自测 ==');
  assert(connectPacket({ clientId: 'x', username: 'bblp', password: '12345678' })[0] === 0x10, 'CONNECT 头');
  assert(publishPacket('t', 'm')[0] === 0x30, 'PUBLISH 头');
  pass('MQTT 报文编码');

  const mq = await startMqtt();
  const client = new MQTTClient('127.0.0.1', { port: mq.port, username: 'bblp', password: '12345678', timeout: 5000 });
  await client.connect();
  client.publish('projector/request', JSON.stringify({ pushing: { command: 'project_file' } }));
  await new Promise((r) => setTimeout(r, 300));
  assert(mq.received.length === 1, '应收到 1 条 PUBLISH');
  assert(mq.received[0].topic === 'projector/request', 'topic 正确');
  assert(JSON.parse(mq.received[0].payload).pushing.command === 'project_file', 'payload 正确');
  pass('MQTT over TLS 连接 + 发布');
  client.close(); mq.server.close();

  // FTPS mock needs a tweak: our client parses EPSV "|||port|". Patch server.
  const uploaded = [];
  const ft = await startFtpsSmart(uploaded);
  const ftp = new ImplicitFTPS('127.0.0.1', { port: ft.port, user: 'bblp', password: '12345678', timeout: 5000 });
  await ftp.connect();
  const payload = Buffer.from(';GENERATED BY TEST\nG28\n');
  await ftp.upload('/upload/test.gcode', payload);
  assert(uploaded.length === 1, '应上传 1 个文件');
  assert(uploaded[0].data.equals(payload), '上传内容一致');
  pass('隐式 FTPS 连接 + 上传');
  ftp.close(); ft.server.close();

  // ---- multi-driver: mock OctoPrint & Moonraker HTTP endpoints ----
  assert(resolveDriver('bambu-lan') && resolveDriver('octoprint') && resolveDriver('moonraker') && resolveDriver('dry-run'), '四驱动齐全');
  assert(Object.keys(DRIVER_LABELS).length === 4, '驱动标签齐全');
  pass('多驱动注册');

  async function mockHttpServer(kind) {
    const seen = { uploadPath: '', uploadBytes: 0, apiKey: '', startPath: '', startBody: '' };
    const uploadPath = kind === 'octoprint' ? '/api/files/local' : '/server/files/upload';
    const server = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', d => chunks.push(d));
      req.on('end', () => {
        const body = Buffer.concat(chunks);
        if (req.method === 'POST' && req.url === uploadPath) {
          seen.uploadPath = req.url;
          seen.uploadBytes = body.length;
          seen.apiKey = req.headers['x-api-key'] || '';
          res.writeHead(201, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ files: { local: { name: 'x.gcode' } } }));
        } else if (req.method === 'POST' && (req.url.startsWith('/api/files/local/') || req.url === '/printer/print/start')) {
          seen.startPath = req.url;
          seen.startBody = body.toString();
          res.writeHead(204); res.end();
        } else { res.writeHead(404); res.end(); }
      });
    });
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    return { server, port: server.address().port, seen };
  }

  for (const kind of ['octoprint', 'moonraker']) {
    const mock = await mockHttpServer(kind);
    const states = [];
    await sendPrint({
      p: { type: kind, host: '127.0.0.1', port: mock.port, apiKey: 'TESTKEY' },
      task: { id: 't1', filename: 'benchy' },
      gcode: Buffer.from(';TEST GCODE\nG28\nG1 X10\n'),
      filename: 'benchy', log: () => {}, report: (s) => states.push(s),
    });
    assert(mock.seen.uploadBytes > 0, kind + ' 上传有数据');
    assert(mock.seen.apiKey === 'TESTKEY', kind + ' API Key 头正确');
    assert(mock.seen.startPath.length > 0, kind + ' 开始打印命令已发');
    assert(states.includes('uploading') && states.includes('printing'), kind + ' 状态回报正确');
    pass(kind + ' 驱动上传+开始打印');
    mock.server.close();
  }

  console.log('== 全部通过 ==');
  process.exit(0);
}

// Smarter FTPS mock: allocate the data server first and return its port in EPSV.
function startFtpsSmart(uploaded) {
  return new Promise((resolve) => {
    const server = tls.createServer(tlsOpts, (ctrl) => {
      ctrl.setEncoding('utf8');
      ctrl.write('220 mock FTPS ready\r\n');
      let buf = '', dataServer = null, passivePort = null, pendingName = null;

      const ensureDataServer = () => {
        if (dataServer) return;
        dataServer = tls.createServer(tlsOpts, (dsock) => {
          const parts = [];
          dsock.on('data', (d) => parts.push(d));
          dsock.on('end', () => { uploaded.push({ name: pendingName, data: Buffer.concat(parts) }); ctrl.write('226 Transfer complete\r\n'); });
        });
        dataServer.listen(0, '127.0.0.1', () => { passivePort = dataServer.address().port; });
      };

      ctrl.on('data', (chunk) => {
        buf += chunk; let nl;
        while ((nl = buf.indexOf('\r\n')) >= 0) {
          const line = buf.slice(0, nl); buf = buf.slice(nl + 2);
          const cmd = line.split(' ')[0].toUpperCase();
          if (cmd === 'USER' || cmd === 'PASS' || cmd === 'TYPE' || cmd === 'PBSZ' || cmd === 'PROT') ctrl.write('200 OK\r\n');
          else if (cmd === 'EPSV') { ensureDataServer(); const w = setInterval(() => { if (passivePort) { clearInterval(w); ctrl.write(`229 Entering Extended Passive Mode (|||${passivePort}|)\r\n`); } }, 5); }
          else if (cmd === 'PASV') { ensureDataServer(); const w = setInterval(() => { if (passivePort) { clearInterval(w); ctrl.write(`227 Entering Passive Mode (127,0,0,1,${passivePort >> 8},${passivePort & 255})\r\n`); } }, 5); }
          else if (cmd === 'STOR') { pendingName = line.slice(5).trim(); ctrl.write('150 Opening data connection\r\n'); }
          else if (cmd === 'QUIT') { ctrl.write('221 Bye\r\n'); ctrl.end(); }
          else ctrl.write('200 OK\r\n');
        }
      });
      ctrl.on('end', () => { if (dataServer) dataServer.close(); });
    });
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

main().catch((e) => { console.error('自测失败:', e); process.exit(1); });
