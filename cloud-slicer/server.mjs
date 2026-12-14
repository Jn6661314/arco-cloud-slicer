import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { parseModel, placeOnBed, meshBounds } from './lib/mesh.mjs';
import { listVendors, listVendor, flattenConfigs, engineVersion, presetCompatible, filamentCompatible, applyOverrides } from './lib/presets.mjs';
import { encodeFilamentPaint, multicolorMachineConfig } from './lib/paint.mjs';
import { enqueueSlice, queueStatus } from './lib/engine.mjs';
import * as printQueue from './lib/printqueue.mjs';
import * as pairing from './lib/pairing.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(__dirname, 'public');
const PORT = parseInt(process.env.PORT || '3000', 10);
const MAX_UPLOAD = 200 * 1024 * 1024; // 200 MB
const jobs = new Map(); // id -> {state, percent, message, gcode, stats, warnings, error, createdAt, filename, meta}
const JOB_TTL = 1000 * 60 * 60 * 3; // 3 hours

// GC old jobs
setInterval(() => {
  const now = Date.now();
  for (const [id, j] of jobs) if (now - j.createdAt > JOB_TTL) jobs.delete(id);
}, 1000 * 60 * 10).unref();

function json(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
  res.end(JSON.stringify(obj));
}

function originOf(req) {
  const fwd = req.headers['x-forwarded-proto'];
  const proto = (fwd ? String(fwd).split(',')[0].trim() : 'http');
  const host = req.headers['x-forwarded-host'] || req.headers.host || 'localhost';
  return `${proto}://${String(host).split(',')[0].trim()}`;
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new Error('文件超过 200MB 上限')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function serveStatic(res, urlPath) {
  let rel = decodeURIComponent(urlPath.split('?')[0]);
  if (rel === '/' || rel === '') rel = '/index.html';
  const safe = path.normalize(rel).replace(/^(\.\.[/\\])+/, '');
  const file = path.join(PUBLIC, safe);
  if (!file.startsWith(PUBLIC)) { res.writeHead(403); res.end(); return; }
  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) { res.writeHead(404); res.end('Not found'); return; }
  const ext = path.extname(file).toLowerCase();
  const mime = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon' }[ext] || 'application/octet-stream';
  res.writeHead(200, { 'Content-Type': mime, 'Cache-Control': 'no-cache' });
  fs.createReadStream(file).pipe(res);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname;

  // The bridge runs on a different origin (localhost / local IP), so permit
  // cross-origin polling and preflight for the print hand-off endpoints.
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Access-Control-Max-Age': '86400',
    });
    return res.end();
  }

  try {
    // ---- API ----
    if (p === '/api/health' && req.method === 'GET') {
      return json(res, 200, { ok: true, engine: engineVersion, queue: queueStatus() });
    }

    if (p === '/api/vendors' && req.method === 'GET') {
      return json(res, 200, { vendors: listVendors(), engine: engineVersion });
    }

    if (p === '/api/vendor' && req.method === 'GET') {
      const id = url.searchParams.get('id');
      const machine = url.searchParams.get('machine') || '';
      if (!id) return json(res, 400, { error: '缺少 id' });
      try { return json(res, 200, listVendor(id, machine)); }
      catch (e) { return json(res, 404, { error: e.message }); }
    }

    // Decode one object from either a raw file (server-side parse) or
    // pre-transformed triangle soup from the 3D workbench (Float32Array base64).
    function decodeObject(o) {
      if (o.positions) {
        // positions: base64 of Float32Array (9 floats / triangle), already in bed coords, z>=0.
        const b = Buffer.from(o.positions, 'base64');
        if (b.length % 4) throw new Error('positions 长度非法');
        const arr = new Float32Array(b.buffer, b.byteOffset, b.length / 4);
        if (arr.length === 0 || arr.length % 9) throw new Error('positions 不是合法的三角形数组');
        if (arr.length / 9 > 5000000) throw new Error('三角面超过 500 万上限');
        for (let i = 2; i < arr.length; i += 3) if (arr[i] < -0.01) throw new Error('模型未放置在热床上（存在负 Z）');
        return { name: (o.name || 'Model').replace(/[^\w.\- ]/g, '_'), positions: arr, bounds: meshBounds(arr) };
      }
      if (!o.filename || !o.data) throw new Error('缺少文件名或模型数据');
      const buf = Buffer.from(o.data, 'base64');
      const positions = parseModel(o.filename, buf, { onLog: (m) => console.log('[mesh]', m) });
      return { name: (o.name || o.filename || 'Model').replace(/[^\w.\- ]/g, '_'), positions, bounds: meshBounds(positions), raw: true };
    }

    if (p === '/api/slice' && req.method === 'POST') {
      const raw = await readBody(req, MAX_UPLOAD);
      let payload;
      try { payload = JSON.parse(raw.toString('utf8')); }
      catch { return json(res, 400, { error: '请求不是合法 JSON' }); }

      const { vendor, machine, process, filaments, overrides } = payload;
      if (!vendor || !machine || !process || !Array.isArray(filaments) || !filaments.length)
        return json(res, 400, { error: '缺少机型/参数配置' });

      // Custom filaments are identified by a "__custom:" prefix and use a generic
      // base preset, so they are exempt from vendor-specific compatibility checks.
      const isCustom = (f) => typeof f === 'string' && f.startsWith('__custom:');
      // Reject incompatible preset combinations with a clear message instead of
      // letting the engine fail later with an opaque "not compatible" error.
      try {
        if (!presetCompatible(vendor, machine, process))
          return json(res, 400, { error: '打印参数与所选机型/喷嘴不兼容，请重新选择' });
        for (const f of filaments) {
          if (!isCustom(f) && !filamentCompatible(vendor, machine, f))
            return json(res, 400, { error: `耗材 ${f} 与所选机型不兼容，请重新选择` });
        }
      } catch (e) { return json(res, 400, { error: '预设兼容性检查失败: ' + e.message }); }

      // Workbench mode: front-end sends an array of already-placed objects.
      // Legacy mode: a single file is parsed and auto-placed on the bed.
      const inputObjects = Array.isArray(payload.objects) && payload.objects.length
        ? payload.objects
        : [{ filename: payload.filename, data: payload.data, name: payload.name }];
      if (!inputObjects.length) return json(res, 400, { error: '没有可切片的模型' });

      // Custom filaments map to their generic base preset; overrides are applied
      // after flattening so every value is still range-checked by the engine.
      const customBases = filaments.map(f => isCustom(f) ? `fdm_filament_${f.slice(9) || 'pla'}` : f);
      let configs;
      try {
        configs = flattenConfigs(vendor, machine, process, customBases);
        if (overrides && typeof overrides === 'object') configs = applyOverrides(configs, overrides);
      } catch (e) { return json(res, 400, { error: '预设配置失败: ' + e.message }); }

      // Multi-color: front-end enables it and sends >=2 filament slots plus paint mappings.
      const multicolor = payload.multicolor === true;
      const slotCount = Math.min(32, Math.max(filaments.length, Number(payload.slotCount) || 0));
      if (multicolor) {
        Object.assign(configs.machine, multicolorMachineConfig(slotCount, payload.colors));
      }

      let decoded;
      try { decoded = inputObjects.slice(0, 32).map(decodeObject); }
      catch (e) { return json(res, 400, { error: '模型解析失败: ' + e.message }); }

      const bed = configs.bed;
      const engineObjects = decoded.map((d, idx) => {
        const positions = d.raw ? placeOnBed(d.positions, bed.cx, bed.cy) : d.positions;
        const obj = { name: d.name, mesh: { positions } };
        const src = inputObjects[idx];
        if (multicolor && src?.paint?.assignments) {
          const fp = encodeFilamentPaint(src.paint.assignments, positions.length / 9);
          if (fp) obj.paint = { filaments: { ...fp, triangles: Uint32Array.from(fp.triangles), ends: Uint32Array.from(fp.ends) } };
        }
        return obj;
      });

      const totalTris = decoded.reduce((s, d) => s + d.positions.length / 9, 0);
      const id = crypto.randomBytes(12).toString('hex');
      const job = {
        id, state: 'queued', percent: 0, message: '排队中',
        createdAt: Date.now(), filename: decoded[0].name,
        meta: { vendor, machine, process, filaments: filaments.map(f => isCustom(f) ? '自定义耗材' : f), triangles: totalTris, objects: decoded.map(d => ({ name: d.name, bounds: d.bounds })),
                engine: engineVersion.version, orca: engineVersion.orcaVersion },
      };
      jobs.set(id, job);

      enqueueSlice(
        {
          configs: { machine: configs.machine, process: configs.process, filaments: configs.filaments },
          objects: engineObjects,
          output: { toolpaths: false, toolpathExtras: false },
        },
        {
          onLog: (m) => { job.message = m; },
          onProgress: (pr) => { job.percent = pr.percent; job.message = pr.message || '切片中'; job.state = 'slicing'; },
          onWarning: (w) => { (job.warnings ||= []).push({ kind: w.kind, message: w.message }); },
        }
      ).then((result) => {
        job.gcode = Buffer.from(result.gcode);
        job.stats = result.stats;
        job.timings = result.timings;
        job.state = 'done';
        job.percent = 100;
        job.message = '完成';
      }).catch((e) => {
        job.state = 'error';
        job.error = e.message || String(e);
        job.message = '失败';
      });

      return json(res, 202, { jobId: id, meta: job.meta });
    }

    if (p === '/api/job' && req.method === 'GET') {
      const id = url.searchParams.get('id');
      const j = jobs.get(id);
      if (!j) return json(res, 404, { error: '任务不存在或已过期' });
      const out = {
        id: j.id, state: j.state, percent: j.percent, message: j.message,
        meta: j.meta, stats: j.stats, timings: j.timings,
        warnings: j.warnings, error: j.error,
        hasGcode: !!j.gcode,
        gcodeSize: j.gcode ? j.gcode.length : 0,
      };
      return json(res, 200, out);
    }

    if (p.startsWith('/api/download/') && req.method === 'GET') {
      const id = p.split('/').pop();
      const j = jobs.get(id);
      if (!j || !j.gcode) return json(res, 404, { error: 'G-code 不存在' });
      const base = j.filename.replace(/\.[^.]+$/, '');
      res.writeHead(200, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Content-Disposition': `attachment; filename="${base}.gcode"`,
        'Content-Length': j.gcode.length,
      });
      return res.end(j.gcode);
    }

    if (p === '/api/queue' && req.method === 'GET') return json(res, 200, queueStatus());

    // ---- one-time pairing codes (web UI -> local bridge setup) ----
    // Web asks for a short code, shows it as text + QR; the bridge exchanges
    // the code for its device identity during `node bridge.mjs --setup CODE`.
    if (p === '/api/pair/create' && req.method === 'POST') {
      const raw = await readBody(req, 8 * 1024);
      let body = {}; try { body = JSON.parse(raw.toString('utf8') || '{}'); } catch { /* ignore */ }
      const r = pairing.create(body.device, body.cloudUrl || originOf(req));
      return json(res, 200, r);
    }
    if (p === '/api/pair/status' && req.method === 'GET') {
      return json(res, 200, pairing.status(url.searchParams.get('code')));
    }
    if (p === '/api/pair/claim' && req.method === 'POST') {
      const raw = await readBody(req, 8 * 1024);
      let body; try { body = JSON.parse(raw.toString('utf8')); }
      catch { return json(res, 400, { error: '请求不是合法 JSON' }); }
      if (!pairing.validCode(body.code)) return json(res, 400, { error: '配对码格式无效（6 位字母数字）' });
      const r = pairing.claim(body.code);
      if (!r) return json(res, 404, { error: '配对码无效、已使用或已过期（15 分钟内有效）' });
      return json(res, 200, { ...r, cloudUrl: r.cloudUrl || originOf(req) });
    }

    // ---- print hand-off queue (web UI -> local bridge) ----
    // Enqueue a finished slice for a device. Body: { device, jobId }.
    if (p === '/api/print/enqueue' && req.method === 'POST') {
      const raw = await readBody(req, 64 * 1024);
      let body; try { body = JSON.parse(raw.toString('utf8')); }
      catch { return json(res, 400, { error: '请求不是合法 JSON' }); }
      const { device, jobId } = body;
      if (!printQueue.validDevice(device)) return json(res, 400, { error: '设备码需为 4-64 位字母/数字/下划线/连字符' });
      const j = jobs.get(jobId);
      if (!j) return json(res, 404, { error: '切片任务不存在或已过期，请重新切片' });
      if (j.state !== 'done' || !j.gcode) return json(res, 409, { error: '切片尚未完成，请等待完成后再发送' });
      const t = printQueue.enqueue(device, jobId, j.filename, j.meta);
      return json(res, 200, { taskId: t.id, message: '已加入打印队列' });
    }

    // Bridge polls for pending tasks addressed to its device code.
    if (p === '/api/print/poll' && req.method === 'GET') {
      const device = url.searchParams.get('device');
      if (!printQueue.validDevice(device)) return json(res, 400, { error: '无效设备码' });
      return json(res, 200, { tasks: printQueue.poll(device) });
    }

    // Bridge claims a task before downloading (avoids double print).
    if (p === '/api/print/claim' && req.method === 'POST') {
      const raw = await readBody(req, 64 * 1024);
      let body; try { body = JSON.parse(raw.toString('utf8')); }
      catch { return json(res, 400, { error: '请求不是合法 JSON' }); }
      const t = printQueue.claim(body.device, body.taskId);
      if (!t) return json(res, 404, { error: '任务不存在或设备码不匹配' });
      return json(res, 200, { ok: true, state: t.state });
    }

    // Download the G-code for a claimed task; scoped to the device code.
    if (p === '/api/print/gcode' && req.method === 'GET') {
      const device = url.searchParams.get('device');
      const taskId = url.searchParams.get('taskId');
      const t = printQueue.get(device, taskId);
      if (!t) return json(res, 404, { error: '任务不存在或设备码不匹配' });
      const j = jobs.get(t.jobId);
      if (!j || !j.gcode) return json(res, 404, { error: 'G-code 不存在或已过期' });
      const base = t.filename.replace(/\.[^.]+$/, '');
      res.writeHead(200, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Content-Disposition': `attachment; filename="${base}.gcode"`,
        'Content-Length': j.gcode.length,
        'Access-Control-Allow-Origin': '*',
      });
      return res.end(j.gcode);
    }

    // Bridge reports progress/result back to the cloud.
    if (p === '/api/print/report' && req.method === 'POST') {
      const raw = await readBody(req, 64 * 1024);
      let body; try { body = JSON.parse(raw.toString('utf8')); }
      catch { return json(res, 400, { error: '请求不是合法 JSON' }); }
      const t = printQueue.report(body.device, body.taskId, body.state, body.message);
      if (!t) return json(res, 404, { error: '任务不存在或设备码不匹配' });
      return json(res, 200, { ok: true, state: t.state });
    }

    // Web UI queries the status of a task it enqueued.
    if (p === '/api/print/status' && req.method === 'GET') {
      const device = url.searchParams.get('device');
      const taskId = url.searchParams.get('taskId');
      const t = printQueue.get(device, taskId);
      if (!t) return json(res, 404, { error: '任务不存在或设备码不匹配' });
      return json(res, 200, { id: t.id, state: t.state, message: t.message, filename: t.filename, createdAt: t.createdAt });
    }

    // ---- static ----
    if (req.method === 'GET' || req.method === 'HEAD') return serveStatic(res, p);
    return json(res, 404, { error: 'Not found' });
  } catch (e) {
    console.error('[server]', e);
    return json(res, 500, { error: e.message || String(e) });
  }
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`cloud-slicer listening on 0.0.0.0:${PORT}`);
  console.log('engine:', engineVersion);
  console.log('vendors:', listVendors().length);
});
