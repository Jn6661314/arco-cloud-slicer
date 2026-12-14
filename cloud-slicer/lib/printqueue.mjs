import crypto from 'node:crypto';

// A lightweight cloud-side hand-off queue between the web UI and a user-run
// bridge process. The cloud never talks to a printer directly: the web UI
// enqueues a finished slice under a device code, and the bridge (running on the
// user's own machine, on the same LAN as the printer) polls and pulls it.
//
// Device code is a shared secret between the page and the bridge. No printer
// credentials ever reach the cloud.

const tasks = new Map(); // taskId -> {id, device, jobId, filename, meta, state, message, createdAt, updatedAt}
const COOLDOWN = 1000 * 60 * 10; // keep finished tasks queryable for 10 min
const TTL = 1000 * 60 * 60 * 3;  // hard expire after 3 hours (matches job TTL)

const DEVICE_RE = /^[A-Za-z0-9_-]{4,64}$/;
export function validDevice(d) { return typeof d === 'string' && DEVICE_RE.test(d); }

export function enqueue(device, jobId, filename, meta) {
  const id = crypto.randomBytes(9).toString('hex');
  const t = {
    id, device, jobId, filename: String(filename || 'model.gcode').slice(0, 200),
    meta: meta || {}, state: 'pending', message: '等待打印机领取',
    createdAt: Date.now(), updatedAt: Date.now(),
  };
  tasks.set(id, t);
  return t;
}

export function poll(device) {
  return [...tasks.values()]
    .filter(t => t.device === device && t.state === 'pending')
    .sort((a, b) => a.createdAt - b.createdAt)
    .map(t => ({
      id: t.id, jobId: t.jobId, filename: t.filename, meta: t.meta,
      state: t.state, message: t.message, createdAt: t.createdAt,
    }));
}

export function claim(device, taskId) {
  const t = tasks.get(taskId);
  if (!t || t.device !== device) return null;
  if (t.state === 'pending') {
    t.state = 'claimed'; t.message = '打印机已领取，准备发送';
    t.updatedAt = Date.now();
  }
  return t;
}

export function report(device, taskId, state, message) {
  const t = tasks.get(taskId);
  if (!t || t.device !== device) return null;
  if (['claimed', 'uploading', 'printing', 'done', 'error'].includes(state)) t.state = state;
  t.message = String(message || '').slice(0, 500);
  t.updatedAt = Date.now();
  return t;
}

export function get(device, taskId) {
  const t = tasks.get(taskId);
  if (!t || t.device !== device) return null;
  return { ...t };
}

export function list(device) {
  return [...tasks.values()]
    .filter(t => t.device === device)
    .sort((a, b) => b.createdAt - a.createdAt)
    .slice(0, 30)
    .map(t => ({ id: t.id, state: t.state, message: t.message, filename: t.filename, createdAt: t.createdAt }));
}

setInterval(() => {
  const now = Date.now();
  for (const [id, t] of tasks) {
    const finished = t.state === 'done' || t.state === 'error';
    if (now - t.createdAt > TTL || (finished && now - t.updatedAt > COOLDOWN)) tasks.delete(id);
  }
}, 1000 * 60 * 5).unref();
