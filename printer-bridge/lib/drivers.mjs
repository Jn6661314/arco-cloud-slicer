// Printer transport drivers. Each driver exports sendPrint(ctx) where ctx =
// { p, task, gcode, filename, log, report }. `p` is cfg.printer.
// Drivers download G-code themselves is NOT their job — bridge.mjs fetches it
// once and hands the Buffer here. Credentials stay local, never sent to cloud.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ImplicitFTPS } from './ftps.mjs';
import { MQTTClient } from './mqtt.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const DRIVER_LABELS = {
  'bambu-lan': '拓竹 Bambu Lab（局域网模式）',
  'octoprint': 'OctoPrint / Moonraker 兼容（Klipper、创想 K1/K2、闪铸 AD5M 等）',
  'moonraker': 'Moonraker 原生（Klipper / Fluidd / Mainsail / Voron）',
  'dry-run': '仅下载保存，不连接打印机',
};

function safeName(name) {
  let n = String(name || 'model').replace(/\.[^.]+$/, '').replace(/[^\w\u4e00-\u9fa5\- ]/g, '_').trim();
  if (!n) n = 'model';
  return n.slice(0, 80);
}

// ---------- Bambu Lab LAN: implicit FTPS upload + MQTT trigger ----------
function buildBambuCommand(remotePath, subtask, useAms) {
  const url = 'ftp:///' + remotePath.replace(/^\//, '');
  return { pushing: {
    sequence_id: '0', command: 'project_file', url, param: '',
    subtask_name: subtask, bed_type: 'auto', use_ams: !!useAms,
    timelapse: false, flow_cali: false, layer_inspect: false, vibration_cali: false,
  } };
}

async function sendBambu(ctx) {
  const { p, gcode, filename, log, report } = ctx;
  if (!p.host) throw new Error('未配置 printer.host（打印机 IP）');
  if (!p.accessCode) throw new Error('未配置 printer.accessCode（打印机 LAN 访问码）');
  const stampName = `${safeName(filename)}_${Date.now()}`;
  const remoteName = `${String(p.uploadDir || '/upload').replace(/\/+$/, '')}/${stampName}.gcode`;

  await report('uploading', '正在上传 G-code 到打印机');
  log('FTPS 连接', p.host + ':' + (p.port || 990));
  const ftp = new ImplicitFTPS(p.host, {
    port: p.port || 990, user: p.user || 'bblp', password: p.accessCode,
    timeout: p.timeout || 30000, log: (m) => log('  ' + m),
  });
  try {
    await ftp.connect();
    await ftp.upload(remoteName, gcode);
    log('上传完成:', remoteName);
  } finally { ftp.close(); }

  await report('printing', '已上传，正在通知打印机开始');
  log('MQTT 连接', p.host + ':' + (p.mqttPort || 8883));
  const mqtt = new MQTTClient(p.host, {
    port: p.mqttPort || 8883, username: p.user || 'bblp', password: p.accessCode,
    timeout: p.timeout || 30000, log: (m) => log('  ' + m),
  });
  try {
    await mqtt.connect();
    mqtt.publish('projector/request', JSON.stringify(buildBambuCommand(remoteName, stampName, p.ams)));
    log('已发送打印命令');
    await new Promise((r) => setTimeout(r, 800));
  } finally { mqtt.close(); }
}

// ---------- Generic HTTP multipart upload helper (OctoPrint / Moonraker) ----------
function multipart(filename, data, fieldName = 'file') {
  const boundary = '----ArcoBridge' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  const safe = filename.replace(/[\r\n"]/g, '_');
  const head = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="${fieldName}"; filename="${safe}"\r\n` +
    `Content-Type: application/octet-stream\r\n\r\n`, 'utf8');
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
  return { body: Buffer.concat([head, data, tail]), contentType: `multipart/form-data; boundary=${boundary}` };
}

async function httpJson(url, opts = {}) {
  const res = await fetch(url, { ...opts, signal: AbortSignal.timeout(opts.timeout || 30000) });
  const ct = res.headers.get('content-type') || '';
  const body = ct.includes('json') ? await res.json().catch(() => ({})) : await res.text();
  return { ok: res.ok, status: res.status, body };
}

// OctoPrint REST: POST /api/files/local (multipart) then POST /api/files/local/<name> {command:"select",print:true}.
// Moonraker's [octoprint_compat] exposes the same surface, so one driver covers both.
async function sendOctoprint(ctx) {
  const { p, gcode, log, report } = ctx;
  if (!p.host) throw new Error('未配置 printer.host');
  const base = p.baseUrl || `http://${p.host}${p.port ? ':' + p.port : ''}`;
  const apiKey = p.apiKey || '';
  const headers = {};
  if (apiKey) headers['X-Api-Key'] = apiKey;
  const name = `${safeName(ctx.filename)}_${Date.now()}.gcode`;

  await report('uploading', '正在上传 G-code 到 OctoPrint/Moonraker');
  log('HTTP 上传', base + '/api/files/local');
  const mp = multipart(name, gcode);
  const up = await httpJson(base.replace(/\/+$/, '') + '/api/files/local', {
    method: 'POST', headers: { ...headers, 'Content-Type': mp.contentType },
    body: mp.body, timeout: p.timeout || 60000,
  });
  if (!up.ok) throw new Error('上传失败 HTTP ' + up.status + ' ' + JSON.stringify(up.body).slice(0, 200));
  log('上传完成:', name);

  if (p.autoStart === false) {
    log('autoStart=false，跳过开始打印'); return;
  }
  await report('printing', '已上传，正在通知开始打印');
  const start = await httpJson(base.replace(/\/+$/, '') + '/api/files/local/' + encodeURIComponent(name), {
    method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ command: 'select', print: true }), timeout: p.timeout || 30000,
  });
  if (!start.ok) throw new Error('开始打印失败 HTTP ' + start.status + ' ' + JSON.stringify(start.body).slice(0, 200));
  log('已发送开始打印命令');
}

// Moonraker native: POST /server/files/upload (multipart) then POST /printer/print/start {filename}.
async function sendMoonraker(ctx) {
  const { p, gcode, log, report } = ctx;
  if (!p.host) throw new Error('未配置 printer.host');
  const base = p.baseUrl || `http://${p.host}${p.port ? ':' + p.port : ':7125'}`;
  const apiKey = p.apiKey || '';
  const headers = {};
  if (apiKey) headers['X-Api-Key'] = apiKey;
  const name = `${safeName(ctx.filename)}_${Date.now()}.gcode`;

  await report('uploading', '正在上传 G-code 到 Moonraker');
  log('HTTP 上传', base + '/server/files/upload');
  const mp = multipart(name, gcode);
  const up = await httpJson(base.replace(/\/+$/, '') + '/server/files/upload', {
    method: 'POST', headers: { ...headers, 'Content-Type': mp.contentType },
    body: mp.body, timeout: p.timeout || 60000,
  });
  if (!up.ok) throw new Error('上传失败 HTTP ' + up.status + ' ' + JSON.stringify(up.body).slice(0, 200));
  log('上传完成:', name);
  if (p.autoStart === false) { log('autoStart=false，跳过开始打印'); return; }

  await report('printing', '已上传，正在通知开始打印');
  const start = await httpJson(base.replace(/\/+$/, '') + '/printer/print/start', {
    method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ filename: name }), timeout: p.timeout || 30000,
  });
  if (!start.ok) throw new Error('开始打印失败 HTTP ' + start.status + ' ' + JSON.stringify(start.body).slice(0, 200));
  log('已发送开始打印命令');
}

async function sendDryRun(ctx) {
  const { gcode, filename, log } = ctx;
  const dir = path.join(__dirname, '..', 'received');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${safeName(filename)}_${Date.now()}.gcode`);
  fs.writeFileSync(file, gcode);
  log('[dry-run] 已保存到', file);
}

const DRIVERS = {
  'bambu-lan': sendBambu,
  'octoprint': sendOctoprint,
  'moonraker': sendMoonraker,
  'dry-run': sendDryRun,
};

export function resolveDriver(type) {
  return DRIVERS[type || 'dry-run'] || null;
}

export async function sendPrint(ctx) {
  const fn = resolveDriver(ctx.p.type);
  if (!fn) throw new Error('未知的 printer.type: ' + ctx.p.type + '（可选: ' + Object.keys(DRIVERS).join(', ') + '）');
  await fn(ctx);
}
