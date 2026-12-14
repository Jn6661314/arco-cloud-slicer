// Interactive bridge setup wizard: `node bridge.mjs --setup <CODE>`.
// Exchanges a one-time pairing code for the device identity, asks a few local
// questions about the printer, then writes config.json. All answers stay local.

import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { DRIVER_LABELS } from './drivers.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function urlOf(base, endpoint) {
  const sc = process.env.SHARECODE || '';
  const sep = endpoint.includes('?') ? '&' : '?';
  const root = base.replace(/\/+$/, '');
  return root + endpoint + (sc ? sep + 'sharecode=' + encodeURIComponent(sc) : '');
}

async function apiJson(base, endpoint, opts = {}) {
  const res = await fetch(urlOf(base, endpoint), {
    ...opts,
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
    signal: AbortSignal.timeout(30000),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((body && body.error) || ('HTTP ' + res.status));
  return body;
}

// readline closes on stdin EOF, which happens immediately for piped input.
// For non-TTY we pre-read all lines and serve them in order; TTY stays interactive.
const PIPED = !process.stdin.isTTY;
let pipedLines = null;
function ask(rl, q, def = '') {
  const label = def ? `${q} [${def}]: ` : `${q}: `;
  if (PIPED) {
    if (!pipedLines) pipedLines = [];
    const ans = pipedLines.length ? pipedLines.shift() : '';
    console.log(label + ans);
    return Promise.resolve(String(ans || '').trim() || def);
  }
  return new Promise((resolve) => {
    rl.question(label, (ans) => resolve(String(ans || '').trim() || def));
  });
}

async function askDriver(rl) {
  console.log('\n选择打印机类型：');
  const keys = Object.keys(DRIVER_LABELS);
  keys.forEach((k, i) => console.log(`  ${i + 1}) ${DRIVER_LABELS[k]}`));
  for (;;) {
    const a = await ask(rl, '输入序号', '1');
    const i = parseInt(a, 10) - 1;
    if (i >= 0 && i < keys.length) return keys[i];
    console.log('无效序号，请重试');
  }
}

export async function runSetup(codeArg, configPath) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: !!process.stdin.isTTY });
  if (PIPED) {
    pipedLines = [];
    for await (const line of rl) pipedLines.push(line);
  }
  const say = (...a) => console.log(...a);
  try {
    say('=== 云切片 · 打印桥接配置向导 ===\n');
    const defaultCloud = process.env.CLOUD_URL || 'http://localhost:4179';
    let code = codeArg;
    if (!code) code = await ask(rl, '请输入网页上显示的 6 位配对码');
    code = code.trim().toUpperCase();
    if (!/^[A-HJ-NP-Z2-9]{6}$/.test(code)) throw new Error('配对码格式不对（应为 6 位字母数字）');

    const cloudUrl = await ask(rl, '云端地址（一般直接回车）', defaultCloud);
    say(`\n正在用配对码 ${code} 换取设备身份…`);
    let claim;
    try { claim = await apiJson(cloudUrl, '/api/pair/claim', { method: 'POST', body: JSON.stringify({ code }) }); }
    catch (e) { throw new Error('配对失败：' + e.message); }
    say(`✓ 配对成功，设备码：${claim.device}`);
    // The cloud URL recorded at pair time (the browser's origin) is most reliable.
    if (claim.cloudUrl && /^https?:\/\//.test(claim.cloudUrl)) {
      say(`  使用云端地址：${claim.cloudUrl}`);
    }

    const type = await askDriver(rl);
    const printer = { type };

    if (type === 'bambu-lan') {
      printer.host = await ask(rl, '打印机 IP');
      printer.port = parseInt(await ask(rl, 'FTPS 端口', '990'), 10);
      printer.mqttPort = parseInt(await ask(rl, 'MQTT 端口', '8883'), 10);
      printer.user = await ask(rl, '用户名', 'bblp');
      printer.accessCode = await ask(rl, 'LAN 访问码（打印机屏幕「设置→网络→局域网 Only」里查看）');
      printer.uploadDir = await ask(rl, '上传目录', '/upload');
      const ams = await ask(rl, '是否使用 AMS（y/n）', 'n');
      printer.ams = /^y/i.test(ams);
    } else if (type === 'octoprint' || type === 'moonraker') {
      printer.host = await ask(rl, '设备 IP 或主机名');
      printer.port = parseInt(await ask(rl, type === 'moonraker' ? '端口（Moonraker 默认 7125）' : '端口（OctoPrint 默认 80，直填回车即可）', type === 'moonraker' ? '7125' : ''), 10) || '';
      printer.apiKey = await ask(rl, 'API Key（OctoPrint 在设置里复制；Moonraker 一般留空）', '');
      const auto = await ask(rl, '上传后自动开始打印（y/n）', 'y');
      printer.autoStart = /^y/i.test(auto);
      if (type === 'octoprint') {
        say('  提示：Klipper 设备若用 OctoPrint 协议，需在 moonraker.conf 里加 [octoprint_compat] 并重启 Moonraker。');
      }
    }

    const cfg = {
      cloudUrl: (claim.cloudUrl && /^https?:\/\//.test(claim.cloudUrl)) ? claim.cloudUrl : cloudUrl,
      sharecode: process.env.SHARECODE || '', device: claim.device, pollSeconds: 5, printer,
    };
    // Preserve any other keys from an existing config.
    let merged = cfg;
    if (fs.existsSync(configPath)) {
      try {
        const old = JSON.parse(fs.readFileSync(configPath, 'utf8'));
        merged = { ...cfg, ...old, cloudUrl: cfg.cloudUrl, device: cfg.device, printer: cfg.printer, sharecode: cfg.sharecode };
      } catch { /* overwrite broken config */ }
    }
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, JSON.stringify(merged, null, 2) + '\n');
    say(`\n✓ 配置已写入 ${configPath}`);
    say('  现在运行：node bridge.mjs\n');
    return { cloudUrl, device: claim.device, printer };
  } finally { rl.close(); }
}
