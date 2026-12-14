import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import { EngineConnection, nodeWorkerTransport, flattenPreset } from './package/dist/index.js';

const ROOT = path.dirname(new URL(import.meta.url).pathname.replace(/^\/(\w:)/, '$1'));
const DIST = path.join(ROOT, 'muon3d-slicer-engine-0.6.0-m1.9');
const PROF = path.join(ROOT, 'muon3d-slicer-profiles-0.6.0-m1.9', 'profiles', '0.6.0-m1.9');

function readGz(p) { return JSON.parse(zlib.gunzipSync(fs.readFileSync(p))); }

const indexFile = fs.readdirSync(PROF).find(f => f.startsWith('index.') && f.endsWith('.json'));
const index = JSON.parse(fs.readFileSync(path.join(PROF, indexFile), 'utf8'));
const libFile = fs.readdirSync(PROF).find(f => f.startsWith('all.') && f.endsWith('.json.gz'));
const library = readGz(path.join(PROF, libFile));

function loadVendor(id) {
  const f = fs.readdirSync(path.join(PROF, 'vendors')).find(x => x.startsWith(id + '.') && x.endsWith('.json.gz'));
  if (!f) throw new Error('no vendor ' + id);
  return readGz(path.join(PROF, 'vendors', f));
}

const vendor = loadVendor('BBL');
const sources = { vendor, library, defaults: index.defaults };

console.log('machine presets (X1):', Object.keys(vendor.presets.machine).filter(k => /x1/i.test(k)).slice(0, 8));
console.log('process presets (sample):', Object.keys(vendor.presets.process).filter(k => /0\.2mm|standard/i.test(k)).slice(0, 8));
console.log('filament (Bambu PLA @BBL X1C):', Object.keys(vendor.presets.filament).filter(k => /PLA.*@BBL X1C$/i.test(k)).slice(0, 5));

const manifest = JSON.parse(fs.readFileSync(path.join(DIST, 'manifest.json'), 'utf8'));
const worker = new Worker(pathToFileURL(path.join(DIST, manifest.host.file)));
const connection = new EngineConnection(nodeWorkerTransport(worker));
const hello = await connection.open({ name: 'cloud-slicer-verify', version: '1.0.0' });
console.log('engine ready:', hello.engine.name, hello.engine.version, 'orca', hello.engine.orca.version);

await connection.request('load', { variant: 'st' });

const machine = flattenPreset('machine', 'Bambu Lab X1 Carbon 0.4 nozzle', sources);
const process = flattenPreset('process', '0.20mm Standard @BBL X1C', sources);
const filament = flattenPreset('filament', 'Bambu PLA Basic @BBL X1C', sources);
console.log('flattened ok:', Object.keys(machine).length, Object.keys(process).length, Object.keys(filament).length);

const size = 20;
const h = size / 2;
const positions = new Float32Array([
  -h,-h,0,  h,-h,0,  h,h,0,
  -h,-h,0,  h,h,0,  -h,h,0,
  -h,-h,size,  h,h,size,  h,-h,size,
  -h,-h,size,  -h,h,size,  h,h,size,
  -h,-h,0,  -h,-h,size,  h,-h,size,
  -h,-h,0,  h,-h,size,  h,-h,0,
  h,h,0,  h,h,size,  -h,h,size,
  h,h,0,  -h,h,size,  -h,h,0,
  -h,h,0,  -h,h,size,  -h,-h,size,
  -h,h,0,  -h,-h,size,  -h,-h,0,
  h,-h,0,  h,h,size,  h,h,0,
  h,-h,0,  h,-h,size,  h,h,size,
]);
const cx = machine.printable_area ? 110 : 110;
const placed = new Float32Array(positions.length);
for (let i = 0; i < positions.length; i += 3) {
  placed[i] = positions[i] + cx;
  placed[i + 1] = positions[i + 1] + cx;
  placed[i + 2] = positions[i + 2];
}

const t0 = performance.now();
const result = await connection.request('slice', {
  configs: { machine, process, filaments: [filament] },
  objects: [{ name: 'Cube.stl', mesh: { positions: placed } }],
  output: { toolpaths: false, toolpathExtras: false },
}, { onProgress: ({ percent }) => { if (percent % 25 < 2) console.log('  progress', Math.round(percent) + '%'); } });
const dt = ((performance.now() - t0) / 1000).toFixed(1);

const gcode = Buffer.from(result.gcode);
fs.writeFileSync(path.join(ROOT, 'verify-cube.gcode'), gcode);
console.log('SLICE OK in', dt, 's');
console.log('stats:', JSON.stringify(result.stats));
console.log('gcode bytes:', gcode.length);
console.log('warnings:', result.warnings?.length || 0);
connection.close();
// node:process is shadowed by a preset variable named `process` above; exit via globalThis
globalThis.process?.exit?.(0);
