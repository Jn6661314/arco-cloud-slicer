#!/usr/bin/env node
// Arco Cloud Slicer — print bridge.
// Runs on a machine on the same LAN as the printer. Pulls finished G-code from
// the cloud queue and delivers it to the printer over the selected local
// transport (Bambu LAN / OctoPrint / Moonraker / dry-run).
// No printer credentials are ever sent to the cloud.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sendPrint, DRIVER_LABELS } from './lib/drivers.mjs';
import { runSetup } from './lib/setup.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CONFIG_PATH = process.argv[2] && !process.argv[2].startsWith('--')
  ? path.resolve(process.argv[2])
  : path.join(__dirname, 'config.json');
const argSetupIdx = process.argv.indexOf('--setup');

const DEFAULTS = {
  cloudUrl: 'http://localhost:4179',
  // Optional: only needed when the slicer is behind a gateway that requires a
  // share code. Leave empty for a local or self-hosted deployment.
  sharecode: '',
  device: '',
  pollSeconds: 5,
  printer: {
    type: 'dry-run',
    host: '', port: 990, mqttPort: 8883,
    user: 'bblp', accessCode: '', apiKey: '', baseUrl: '', uploadDir: '/upload',
    ams: false, autoStart: true, timeout: 30000,
  },
};

function loadConfig() {
  if (!fs.existsSync(CONFIG_PATH)) {
    console.error(`找不到配置文件: ${CONFIG_PATH}`);
    console.error('首次使用请运行：node bridge.mjs --setup <网页上的配对码>');
    console.error('或复制 config.example.json 为 config.json 手动填写。');
    process.exit(1);
  }
  const user = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  const cfg = {
    ...DEFAULTS, ...user,
    printer: { ...DEFAULTS.printer, ...(user.printer || {}) },
  };
  if (!cfg.device) { console.error('config.json 缺少 device 设备码，请重新运行 --setup'); process.exit(1); }
  cfg.cloudUrl = cfg.cloudUrl.replace(/\/+$/, '');
  return cfg;
}

function stamp() { return new Date().toLocaleTimeString('zh-CN', { hour12: false }); }
function log(...a) { console.log(`[${stamp()}]`, ...a); }

function urlOf(cfg, endpoint) {
  const sep = endpoint.includes('?') ? '&' : '?';
  return cfg.cloudUrl + endpoint + (cfg.sharecode ? sep + 'sharecode=' + encodeURIComponent(cfg.sharecode) : '');
}

async function api(cfg, endpoint, options = {}) {
  const res = await fetch(urlOf(cfg, endpoint), {
    ...options,
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
    signal: AbortSignal.timeout(30000),
  });
  const ct = res.headers.get('content-type') || '';
  const body = ct.includes('json') ? await res.json() : await res.text();
  if (!res.ok) throw new Error((body && body.error) || `HTTP ${res.status}`);
  return body;
}

async function report(cfg, taskId, state, message) {
  try {
    await api(cfg, '/api/print/report', {
      method: 'POST',
      body: JSON.stringify({ device: cfg.device, taskId, state, message }),
    });
  } catch (e) { log('回报状态失败(可忽略):', e.message); }
}

async function handleTask(cfg, task) {
  log(`领取任务 ${task.id} · ${task.filename}`);
  await api(cfg, '/api/print/claim', { method: 'POST', body: JSON.stringify({ device: cfg.device, taskId: task.id }) });

  log('下载 G-code…');
  const dlUrl = urlOf(cfg, `/api/print/gcode?device=${encodeURIComponent(cfg.device)}&taskId=${encodeURIComponent(task.id)}`);
  const dl = await fetch(dlUrl, { signal: AbortSignal.timeout(120000) });
  if (!dl.ok) throw new Error('G-code 下载失败 HTTP ' + dl.status);
  const gcode = Buffer.from(await dl.arrayBuffer());
  log(`G-code ${(gcode.length / 1024 / 1024).toFixed(2)} MB`);

  await sendPrint({
    p: cfg.printer, task, gcode, filename: task.filename, log,
    report: (state, msg) => report(cfg, task.id, state, msg),
  });

  await report(cfg, task.id, 'done', '已发送到打印机开始打印');
  log('任务完成', task.id);
}

async function pollOnce(cfg) {
  const data = await api(cfg, `/api/print/poll?device=${encodeURIComponent(cfg.device)}`);
  const tasks = data.tasks || [];
  if (!tasks.length) return 0;
  log(`发现 ${tasks.length} 个待打印任务`);
  for (const task of tasks) {
    try { await handleTask(cfg, task); }
    catch (e) {
      log(`任务 ${task.id} 失败:`, e.message);
      await report(cfg, task.id, 'error', e.message);
    }
  }
  return tasks.length;
}

async function main() {
  // Setup wizard mode: node bridge.mjs --setup <CODE> [configpath]
  if (argSetupIdx >= 0) {
    const code = process.argv[argSetupIdx + 1];
    await runSetup(code && !code.startsWith('--') ? code : '', CONFIG_PATH);
    return;
  }

  const cfg = loadConfig();
  log('云切片打印桥接已启动');
  log('  云端:', cfg.cloudUrl);
  log('  设备码:', cfg.device);
  log('  打印模式:', cfg.printer.type, '—', DRIVER_LABELS[cfg.printer.type] || '自定义',
      cfg.printer.host ? `(${cfg.printer.host})` : '');
  log(`每 ${cfg.pollSeconds} 秒轮询一次，Ctrl+C 退出`);

  try { await api(cfg, '/api/health'); log('云端连接正常'); }
  catch (e) { log('警告: 云端连接失败:', e.message); }

  let running = true;
  process.on('SIGINT', () => { running = false; log('正在退出…'); });
  process.on('SIGTERM', () => { running = false; });

  while (running) {
    try { await pollOnce(cfg); }
    catch (e) { log('轮询失败:', e.message); }
    if (!running) break;
    await new Promise((r) => setTimeout(r, cfg.pollSeconds * 1000));
  }
  process.exit(0);
}

main().catch((e) => { console.error(e); process.exit(1); });
