import crypto from 'node:crypto';

// One-time pairing codes for the local print bridge.
// Web UI creates a short code, displays it (and a QR), the bridge exchanges
// the code for its device identity. Codes are single-use and expire quickly;
// no printer credentials ever pass through the cloud.

const pairs = new Map(); // code -> { device, createdAt, bound }
const TTL = 1000 * 60 * 15; // 15 minutes
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // avoid O/0/I/1 ambiguity

function makeCode() {
  const bytes = crypto.randomBytes(8);
  let s = '';
  for (let i = 0; i < 6; i++) s += CODE_CHARS[bytes[i] % CODE_CHARS.length];
  return s;
}

export function validCode(code) {
  return typeof code === 'string' && /^[A-HJ-NP-Z2-9]{6}$/.test(code);
}

export function create(device, cloudUrl) {
  let dev = typeof device === 'string' && /^[A-Za-z0-9_-]{4,64}$/.test(device)
    ? device
    : 'dev-' + crypto.randomBytes(4).toString('hex');
  let code;
  do { code = makeCode(); } while (pairs.has(code));
  pairs.set(code, {
    device: dev,
    cloudUrl: typeof cloudUrl === 'string' && /^https?:\/\//.test(cloudUrl)
      ? cloudUrl.replace(/\/+$/, '') : '',
    createdAt: Date.now(), bound: false,
  });
  return { code, device: dev, expiresIn: Math.round(TTL / 1000) };
}

export function status(code) {
  const p = pairs.get(String(code || '').toUpperCase());
  if (!p) return { exists: false, bound: false };
  if (Date.now() - p.createdAt > TTL) { pairs.delete(String(code).toUpperCase()); return { exists: false, bound: false }; }
  return { exists: true, bound: p.bound };
}

export function claim(code) {
  const key = String(code || '').toUpperCase();
  const p = pairs.get(key);
  if (!p) return null;
  if (Date.now() - p.createdAt > TTL) { pairs.delete(key); return null; }
  if (p.bound) return null; // single use
  p.bound = true;
  p.boundAt = Date.now();
  return { device: p.device, cloudUrl: p.cloudUrl };
}

setInterval(() => {
  const now = Date.now();
  for (const [code, p] of pairs) if (now - p.createdAt > TTL) pairs.delete(code);
}, 1000 * 60).unref();
