// Minimal MQTT 3.1.1 client over TLS, built on node:tls only.
// Implements CONNECT / CONNACK / PUBLISH(QoS0) / PINGREQ / DISCONNECT — enough
// to send Bambu's "project_file" command to projector/request on port 8883.
import tls from 'node:tls';

function encodeLength(n) {
  const out = [];
  do {
    let b = n % 128;
    n = Math.floor(n / 128);
    if (n > 0) b |= 0x80;
    out.push(b);
  } while (n > 0);
  return Buffer.from(out);
}

function encodeString(s) {
  const b = Buffer.from(s, 'utf8');
  const h = Buffer.alloc(2);
  h.writeUInt16BE(b.length, 0);
  return Buffer.concat([h, b]);
}

function connectPacket({ clientId, username, password, keepalive = 30, clean = true }) {
  const variable = Buffer.concat([
    encodeString('MQTT'),   // protocol name
    Buffer.from([0x04]),    // protocol level 3.1.1
    Buffer.from([ (clean ? 0x02 : 0) | (username ? 0x80 : 0) | (password ? 0x40 : 0) ]),
    (() => { const h = Buffer.alloc(2); h.writeUInt16BE(keepalive, 0); return h; })(),
  ]);
  const payloadParts = [encodeString(clientId)];
  if (username) payloadParts.push(encodeString(username));
  if (password) payloadParts.push(encodeString(password));
  const body = Buffer.concat([variable, ...payloadParts]);
  return Buffer.concat([Buffer.from([0x10]), encodeLength(body.length), body]);
}

function publishPacket(topic, message, qos = 0) {
  const payload = Buffer.isBuffer(message) ? message : Buffer.from(message, 'utf8');
  const variable = encodeString(topic);
  const header = 0x30 | (qos << 1);
  return Buffer.concat([Buffer.from([header]), encodeLength(variable.length + payload.length), variable, payload]);
}

function decodeRemaining(buf, offset) {
  let multiplier = 1, value = 0, i = offset;
  for (; i < buf.length && i - offset < 4; i++) {
    const b = buf[i];
    value += (b & 0x7f) * multiplier;
    multiplier *= 128;
    if ((b & 0x80) === 0) return { value, next: i + 1 };
  }
  return null;
}

export class MQTTClient {
  constructor(host, opts = {}) {
    this.host = host;
    this.port = opts.port || 8883;
    this.username = opts.username || 'bblp';
    this.password = opts.password || '';
    this.timeout = opts.timeout || 20000;
    this.tls = opts.tls || tls;
    this.log = opts.log || (() => {});
    this.sock = null;
    this.buf = Buffer.alloc(0);
    this.closed = false;
  }

  async connect() {
    const clientId = 'arcobridge_' + Math.random().toString(16).slice(2, 10);
    this.sock = this.tls.connect({
      host: this.host, port: this.port,
      rejectUnauthorized: false, // printer self-signed cert
      servername: this.host,
    });
    await new Promise((res, rej) => {
      this.sock.once('secureConnect', res);
      this.sock.once('error', rej);
    });
    this.sock.on('data', (d) => { this.buf = Buffer.concat([this.buf, d]); });

    this.sock.write(connectPacket({
      clientId, username: this.username, password: this.password, keepalive: 30,
    }));

    // Wait for CONNACK (0x20 0x02 <flags> <code>)
    const connack = await new Promise((res, rej) => {
      const t = setTimeout(() => rej(new Error('MQTT CONNACK 超时')), this.timeout);
      const check = () => {
        if (this.buf.length >= 4) {
          if (this.buf[0] !== 0x20) { clearTimeout(t); return rej(new Error('MQTT 非预期响应: 0x' + this.buf[0].toString(16))); }
          const rc = this.buf[3];
          clearTimeout(t);
          this.sock.off('data', check);
          return res(rc);
        }
      };
      this.sock.on('data', check);
      check();
    });
    if (connack !== 0) throw new Error('MQTT 连接被拒绝，返回码 ' + connack + '（检查 access code 是否正确）');
    // Start keepalive pings so the session stays alive during long uploads.
    this._ping = setInterval(() => {
      if (!this.closed && this.sock && !this.sock.destroyed) {
        try { this.sock.write(Buffer.from([0xc0, 0x00])); } catch {}
      }
    }, 15000);
    this._ping.unref?.();
    return this;
  }

  publish(topic, message, qos = 0) {
    if (!this.sock || this.sock.destroyed) throw new Error('MQTT 未连接');
    const pkt = publishPacket(topic, message, qos);
    this.sock.write(pkt);
    this.log(`MQTT > PUBLISH ${topic} (${pkt.length} bytes)`);
  }

  close() {
    if (this.closed || !this.sock) return;
    this.closed = true;
    if (this._ping) clearInterval(this._ping);
    try { this.sock.write(Buffer.from([0xe0, 0x00])); } catch {}
    try { this.sock.end(); } catch {}
  }
}

export { encodeLength, encodeString, connectPacket, publishPacket };
