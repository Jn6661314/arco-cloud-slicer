// Preset catalog: vendors / printers / processes / filaments, flattened for the engine.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { flattenPreset } from '../engine/protocol/pdist/profileSet.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ENGINE_ROOT = path.resolve(__dirname, '..', 'engine');
const VENDORS_DIR = path.join(ENGINE_ROOT, 'muon3d-slicer-profiles-0.6.0-m1.9/profiles/0.6.0-m1.9/vendors');
const PROFILE_DIR = path.join(ENGINE_ROOT, 'muon3d-slicer-profiles-0.6.0-m1.9/profiles/0.6.0-m1.9');
const ENGINE_JS_DIR = path.join(ENGINE_ROOT, 'muon3d-slicer-engine-0.6.0-m1.9');

function readGz(p) { return JSON.parse(zlib.gunzipSync(fs.readFileSync(p))); }

const indexFile = fs.readdirSync(PROFILE_DIR).find(f => f.startsWith('index.') && f.endsWith('.json'));
const index = JSON.parse(fs.readFileSync(path.join(PROFILE_DIR, indexFile), 'utf8'));
const libFile = fs.readdirSync(PROFILE_DIR).find(f => f.startsWith('all.') && f.endsWith('.json.gz'));
const library = libFile ? readGz(path.join(PROFILE_DIR, libFile)) : null;

const vendorFiles = new Map();
for (const f of fs.readdirSync(VENDORS_DIR)) {
  if (!f.endsWith('.json.gz')) continue;
  vendorFiles.set(f.split('.')[0], path.join(VENDORS_DIR, f));
}

const cache = new Map();
function getVendor(id) {
  if (cache.has(id)) return cache.get(id);
  const file = vendorFiles.get(id);
  if (!file) throw new Error('未知厂商: ' + id);
  const v = readGz(file);
  cache.set(id, v);
  return v;
}

// Curated popular vendors first; rest follow.
const PRIORITY = ['BBL', 'Creality', 'Anycubic', 'Elegoo', 'Prusa', 'Snapmaker', 'OrcaArena', 'Voron', 'Qidi'];

export function listVendors() {
  const all = [...vendorFiles.keys()].map(id => {
    const v = getVendor(id);
    return { id, name: v.vendor?.name || id, models: Object.keys(v.models || {}).length };
  });
  all.sort((a, b) => {
    const ia = PRIORITY.indexOf(a.id), ib = PRIORITY.indexOf(b.id);
    if (ia >= 0 && ib >= 0) return ia - ib;
    if (ia >= 0) return -1;
    if (ib >= 0) return 1;
    return a.name.localeCompare(b.name);
  });
  return all;
}

// Engine setting ranges are parsed once from the bundled definitions. Some vendor
// presets carry values outside the engine's allowed range (e.g. 30 vs [10,18]),
// which otherwise aborts slicing with "Invalid setting values".
const RANGES = new Map();
try {
  const defFile = fs.readdirSync(ENGINE_JS_DIR).find(f => f.startsWith('host-service.') && f.endsWith('.js'));
  if (defFile) {
    const src = fs.readFileSync(path.join(ENGINE_JS_DIR, defFile), 'utf8');
    const re = /^\s*([A-Za-z_][A-Za-z0-9_]*):\s*\{[^\n]*?\bmin:\s*(-?[\d.]+),\s*max:\s*(-?[\d.]+)/gm;
    let m;
    while ((m = re.exec(src))) RANGES.set(m[1], { min: Number(m[2]), max: Number(m[3]) });
  }
} catch { /* engine bundle missing — skip sanitizing */ }

export function clampConfig(cfg) {
  for (const [key, value] of Object.entries(cfg)) {
    const r = RANGES.get(key);
    if (!r) continue;
    const one = (x) => {
      if (x === null || x === undefined || x === 'nil') return x;
      const n = Number(x);
      if (!Number.isFinite(n)) return x;
      const c = Math.min(r.max, Math.max(r.min, n));
      return typeof x === 'string' ? String(c) : c;
    };
    cfg[key] = Array.isArray(value) ? value.map(one) : one(value);
  }
  return cfg;
}

// Apply user-supplied overrides on top of flattened engine configs. All scalar
// values remain strings (the engine's config convention) and are range-clamped.
export function applyOverrides(configs, ov = {}) {
  const merge = (cfg, patch) => {
    if (!cfg || !patch || typeof patch !== 'object' || Array.isArray(patch)) return;
    for (const [k, v] of Object.entries(patch)) {
      if (v === null || v === undefined || v === '') continue;
      if (Array.isArray(v)) cfg[k] = v.map(x => String(x));
      else if (typeof v === 'object') continue; // ignore nested objects
      else cfg[k] = String(v);
    }
  };
  merge(configs.machine, ov.machine);
  merge(configs.process, ov.process);
  if (Array.isArray(ov.filaments)) {
    ov.filaments.forEach((patch, i) => { if (configs.filaments[i]) merge(configs.filaments[i], patch); });
  }
  configs.machine = clampConfig(configs.machine);
  configs.process = clampConfig(configs.process);
  configs.filaments = configs.filaments.map(clampConfig);
  return configs;
}

// A fully custom filament starts from a generic material preset so the engine
// gets a complete config, then user fields (temperatures, diameter, colour) win.
export function customFilamentConfig(material, overrides = {}) {
  const base = `fdm_filament_${material || 'pla'}`;
  return { base, overrides };
}

// ---------- machine / preset matching ----------
const ALIAS_MODEL = {
  'x1 carbon': 'x1c', 'x1e': 'x1e', 'p1s': 'p1s', 'p1p': 'p1p',
  'a1 mini': 'a1 mini', 'h2d': 'h2d', 'h2c': 'h2c',
  // Flashforge uses short model codes in preset tags; machine presets spell them out.
  'c5': 'creator 5', 'c5 pro': 'creator 5 pro',
  'ad3': 'adventurer 3 series', 'ad4': 'adventurer 4 series',
  'ad5m': 'adventurer 5m', 'ad5m pro': 'adventurer 5m pro',
  'g3u': 'guider 3 ultra', 'g4': 'guider4', 'g4p': 'guider4 pro',
};
const BRAND_ALIAS = {
  BBL: ['Bambu Lab', 'Bambu'],
  Creality: ['Creality'],
  Anycubic: ['Anycubic'],
  Elegoo: ['Elegoo'],
  Flashforge: ['FF'],
};

function norm(s) { return String(s || '').toLowerCase().replace(/[_\-\s]+/g, ' ').trim(); }
function canon(model) { return ALIAS_MODEL[model] || model; }

function parseNozzle(s) {
  const m = String(s || '').match(/\(?\s*(\d+(?:\.\d+)?)\s*(?:mm)?\s*nozzle\s*\)?/i);
  return m ? m[1] : '';
}
function stripNozzle(s) {
  return String(s || '').replace(/\(?\s*\d+(?:\.\d+)?\s*(?:mm)?\s*nozzle\s*\)?/gi, ' ').trim();
}
function stripVariant(s) {
  let out = norm(s);
  out = out.replace(/\s+all$/, '').trim();
  out = out.replace(/\s+cfs\s*[a-z0-9]*$/i, '').trim();
  return out;
}
// Remove the brand prefix; preset tags often omit it, in which case keep as-is.
function modelFrom(s, vendorName, vendorId) {
  const original = stripVariant(s);
  if (!original) return '';
  const brands = [vendorName, vendorId, ...(BRAND_ALIAS[vendorId] || [])]
    .filter(Boolean).map(norm).filter(Boolean).sort((a, b) => b.length - a.length);
  for (const b of brands) {
    if (original === b) return '';
    if (original.startsWith(b + ' ')) {
      const rest = original.slice(b.length + 1).trim();
      if (rest) return rest;
    }
  }
  return original;
}
function presetParts(name, vendorName, vendorId) {
  const i = String(name).lastIndexOf('@');
  if (i < 0) return null;
  const tag = name.slice(i + 1).trim();
  return { model: canon(modelFrom(stripNozzle(tag), vendorName, vendorId)), nozzle: parseNozzle(tag) };
}
function machineParts(name, vendorName, vendorId) {
  return {
    model: canon(modelFrom(stripNozzle(name), vendorName, vendorId)),
    nozzle: parseNozzle(name),
  };
}
// Model must match exactly (K2 must not match K2 Plus/Pro), and nozzle size must
// agree when the preset declares one.
function compatible(info, target) {
  if (!info || !target || !target.model) return false;
  // A tag carrying only the brand (e.g. "@Flashforge") is a brand-wide preset:
  // it applies to every machine of that vendor, subject to nozzle size.
  if (!info.model) return !info.nozzle || !target.nozzle || info.nozzle === target.nozzle;
  if (info.model !== target.model) return false;
  if (info.nozzle && target.nozzle && info.nozzle !== target.nozzle) return false;
  return true;
}

export function presetCompatible(vendorId, machineName, processName) {
  // Untagged presets (e.g. fdm_process_flashforge_0.40) are generic profiles
  // shared by all machines of the vendor; listVendor falls back to these when
  // a machine has no model-specific preset, so they must be accepted here too.
  if (!/@/.test(String(processName))) return true;
  const v = getVendor(vendorId);
  const vn = v.vendor?.name || vendorId;
  return compatible(presetParts(processName, vn, vendorId), machineParts(machineName, vn, vendorId));
}

export function filamentCompatible(vendorId, machineName, filamentName) {
  if (!/@/.test(filamentName)) return true; // generic filament, no machine tag
  const v = getVendor(vendorId);
  const vn = v.vendor?.name || vendorId;
  return compatible(presetParts(filamentName, vn, vendorId), machineParts(machineName, vn, vendorId));
}

// Bed rectangle (mm) for a machine preset, derived from printable_area.
export function bedForMachine(id, machineName) {
  const vendor = getVendor(id);
  const machine = flattenPreset('machine', machineName, { vendor, library, defaults: index.defaults });
  const area = [machine.printable_area].flat().join(',');
  const pts = area.split(',').map(p => p.split('x').map(Number)).filter(p => p.length === 2 && p.every(Number.isFinite));
  if (!pts.length) return { minX: 0, maxX: 220, minY: 0, maxY: 220, cx: 110, cy: 110, width: 220, height: 220 };
  const xs = pts.map(p => p[0]), ys = pts.map(p => p[1]);
  const minX = Math.min(...xs), maxX = Math.max(...xs), minY = Math.min(...ys), maxY = Math.max(...ys);
  return { minX, maxX, minY, maxY, cx: (minX + maxX) / 2, cy: (minY + maxY) / 2, width: maxX - minX, height: maxY - minY };
}

function materialOf(name) {
  const n = name.toLowerCase();
  for (const m of ['pla-cf', 'pla+', 'bvoh', 'petg-cf', 'petg', 'pc-cf', 'pa6-gf', 'polycarbonate', 'abs', 'asa', 'tpu', 'pva', 'hips', 'pp-cf', 'pa', 'pp', 'pps', 'coex', 'sepla', 'pet', 'pla'])
    if (n.includes(m)) return m;
  return 'other';
}

// Prefer this machine's own filaments; keep at most 4 per material and avoid
// thousands of vendor entries. Generic filaments are only a fallback.
function pickFilaments(all, vendorName, vendorId, target) {
  const matched = [], generic = [];
  for (const f of all) {
    const info = presetParts(f, vendorName, vendorId);
    if (!info) { generic.push(f); continue; }
    if (compatible(info, target)) matched.push(f);
  }
  const pool = matched.length >= 6 ? matched : [...matched, ...generic];
  const perMat = {}, out = [];
  for (const f of pool) {
    const mat = materialOf(f);
    perMat[mat] = (perMat[mat] || 0) + 1;
    if (perMat[mat] > 4) continue;
    out.push(f);
    if (out.length >= 80) break;
  }
  return out;
}

export function listVendor(id, machineName = '') {
  const v = getVendor(id);
  const vendorName = v.vendor?.name || id;
  const machines = Object.keys(v.presets?.machine || {}).filter(n => !/^fdm_.*_common$/i.test(n));
  let processes = Object.keys(v.presets?.process || {}).filter(n => !/common$/i.test(n));
  let filaments = Object.keys(v.presets?.filament || {});
  let bed = null;

  if (machineName) {
    const target = machineParts(machineName, vendorName, id);
    const matched = processes.filter(p => compatible(presetParts(p, vendorName, id), target));
    processes = matched.length ? matched : processes.filter(p => !/@/.test(p));
    filaments = pickFilaments(filaments, vendorName, id, target);
    bed = bedForMachine(id, machineName);
  }

  return {
    id,
    name: vendorName,
    models: v.models || {},
    machines,
    processes,
    filaments,
    filamentCount: filaments.length,
    bed,
  };
}

export function flattenConfigs(vendorId, machineName, processName, filamentNames) {
  const vendor = getVendor(vendorId);
  const sources = { vendor, library, defaults: index.defaults };
  const machine = flattenPreset('machine', machineName, sources);
  const process = flattenPreset('process', processName, sources);
  const filaments = filamentNames.map(n => flattenPreset('filament', n, sources));
  const area = [machine.printable_area].flat().join(',');
  const pts = area.split(',').map(p => p.split('x').map(Number));
  const xs = pts.map(p => p[0]), ys = pts.map(p => p[1]);
  const bed = {
    minX: Math.min(...xs), maxX: Math.max(...xs),
    minY: Math.min(...ys), maxY: Math.max(...ys),
    cx: (Math.min(...xs) + Math.max(...xs)) / 2,
    cy: (Math.min(...ys) + Math.max(...ys)) / 2,
  };
  return {
    machine: clampConfig(machine),
    process: clampConfig(process),
    filaments: filaments.map(clampConfig),
    bed,
  };
}

export const engineVersion = { version: index.set, orcaVersion: index.engine?.orca?.version, orcaCommit: index.engine?.orca?.commit };
