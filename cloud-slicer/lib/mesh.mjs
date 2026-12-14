// Mesh parsers -> triangle-soup Float32Array (9 floats per triangle), units = mm.
// Supports binary STL, ASCII STL, ASCII OBJ and 3MF (3D/3dmodel.model.xml + object .stl/.obj).

export function parseStl(buf) {
  const b = Buffer.from(buf);
  if (b.length < 84) throw new Error('STL 文件太小');
  const triCount = b.readUInt32LE(80);
  const need = 84 + triCount * 50;
  const isBinary = need === b.length || (need < b.length && triCount > 0 && triCount < 100000000);
  if (isBinary) {
    const out = new Float32Array(triCount * 9);
    let o = 0;
    for (let i = 0; i < triCount; i++) {
      const base = 84 + i * 50 + 12; // skip 12-byte normal
      for (let v = 0; v < 9; v++) out[o++] = b.readFloatLE(base + v * 4);
    }
    if (out.length === 0) throw new Error('STL 无三角形');
    return out;
  }
  // ASCII fallback
  const text = b.toString('utf8');
  const nums = text.match(/-?\d+\.?\d*(?:[eE][+-]?\d+)?/g);
  if (!text.trimStart().toLowerCase().startsWith('solid') || !nums) throw new Error('无法识别 STL 格式');
  const verts = [];
  const lines = text.split(/\r?\n/);
  for (const line of lines) {
    const t = line.trim().toLowerCase();
    if (t.startsWith('vertex')) {
      const parts = line.trim().split(/\s+/);
      verts.push(Number(parts[1]), Number(parts[2]), Number(parts[3]));
    }
  }
  if (verts.length < 9 || verts.length % 9 !== 0) throw new Error('ASCII STL 顶点数异常');
  return new Float32Array(verts);
}

export function parseObj(buf) {
  const text = Buffer.from(buf).toString('utf8');
  const v = [];
  const faces = [];
  for (const line of text.split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const p = t.split(/\s+/);
    if (p[0] === 'v') v.push([Number(p[1]), Number(p[2]), Number(p[3])]);
    else if (p[0] === 'f') {
      const idx = p.slice(1).map(x => parseInt(x.split('/')[0], 10)).map(i => i < 0 ? v.length + i : i - 1);
      for (let i = 1; i < idx.length - 1; i++) faces.push([idx[0], idx[i], idx[i + 1]]);
    }
  }
  if (!v.length || !faces.length) throw new Error('OBJ 无有效面');
  const out = new Float32Array(faces.length * 9);
  let o = 0;
  for (const f of faces) for (const i of f) {
    out[o++] = v[i][0]; out[o++] = v[i][1]; out[o++] = v[i][2];
  }
  return out;
}

// Minimal ZIP reader (store + deflate) using node:zlib.inflateRawSync.
import zlib from 'node:zlib';
function unzip(buf) {
  const b = Buffer.from(buf);
  const files = new Map();
  // find EOCD
  let eocd = -1;
  for (let i = b.length - 22; i >= Math.max(0, b.length - 66000); i--) {
    if (b.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('3MF 不是有效 ZIP');
  const count = b.readUInt16LE(eocd + 10);
  let p = b.readUInt32LE(eocd + 16);
  for (let i = 0; i < count; i++) {
    if (b.readUInt32LE(p) !== 0x02014b50) break;
    const method = b.readUInt16LE(p + 10);
    const csize = b.readUInt32LE(p + 20);
    const nlen = b.readUInt16LE(p + 28);
    const elen = b.readUInt16LE(p + 30);
    const clen = b.readUInt16LE(p + 32);
    const lho = b.readUInt32LE(p + 42);
    const name = b.toString('utf8', p + 46, p + 46 + nlen);
    const lnlen = b.readUInt16LE(lho + 26);
    const lelen = b.readUInt16LE(lho + 28);
    const dstart = lho + 30 + lnlen + lelen;
    const raw = b.subarray(dstart, dstart + csize);
    let data;
    if (method === 0) data = Buffer.from(raw);
    else if (method === 8) data = zlib.inflateRawSync(raw);
    else throw new Error('3MF 压缩方式不支持: ' + method);
    files.set(name, data);
    p += 46 + nlen + elen + clen;
  }
  return files;
}

function attr(tag, name) {
  const m = tag.match(new RegExp(name + '="([^"]*)"'));
  return m ? m[1] : null;
}

// Parse 3MF: prefer embedded XML meshes; fall back to object .stl/.obj parts.
export function parse3mf(buf, { onLog = () => {} } = {}) {
  const files = unzip(buf);
  let modelName = [...files.keys()].find(k => /^3d\/.*\.model$/i.test(k) || /\.model\.xml$/i.test(k) || /^3d\/3dmodel\.model$/i.test(k));
  if (!modelName) throw new Error('3MF 缺少 3D/3dmodel.model');
  const xml = files.get(modelName).toString('utf8');

  // Collect object id -> mesh (vertices + triangles) from XML
  const objects = new Map(); // id -> {mesh:Float32Array, stlRef:string|null}
  const objRe = /<object\b([^>]*)>([\s\S]*?)<\/object>|<object\b([^>]*)\/>/g;
  let m;
  while ((m = objRe.exec(xml)) !== null) {
    const head = m[1] || m[3] || '';
    const body = m[2] || '';
    const id = attr(head, 'id');
    if (!id) continue;
    const vMatch = [...body.matchAll(/<vertex\s+x="([^"]*)"\s+y="([^"]*)"\s+z="([^"]*)"\s*\/>/g)];
    const tMatch = [...body.matchAll(/<triangle\s+v1="(\d+)"\s+v2="(\d+)"\s+v3="(\d+)"\s*\/>/g)];
    let mesh = null;
    if (vMatch.length >= 3 && tMatch.length) {
      const verts = vMatch.map(v => [Number(v[1]), Number(v[2]), Number(v[3])]);
      const out = new Float32Array(tMatch.length * 9);
      let o = 0;
      for (const t of tMatch) for (const k of [1, 2, 3]) {
        const vv = verts[Number(t[k])];
        if (!vv) throw new Error('3MF 三角形索引越界');
        out[o++] = vv[0]; out[o++] = vv[1]; out[o++] = vv[2];
      }
      mesh = out;
    }
    const meshRef = body.match(/<mesh[^>]*>/)?.[0] || '';
    const stlRef = attr(meshRef, 'objectstl') || attr(meshRef, 'stl') ||
      (body.match(/<components>/) ? null : null);
    objects.set(id, { mesh, stlRef });
  }

  // Fall back: any .stl part in 3D/Objects/
  const stlParts = [...files.keys()].filter(k => /\.stl$/i.test(k));
  const objParts = [...files.keys()].filter(k => /\.obj$/i.test(k));

  const chunks = [];
  for (const [, obj] of objects) if (obj.mesh) chunks.push(obj.mesh);
  if (!chunks.length) {
    for (const k of stlParts) { try { chunks.push(parseStl(files.get(k))); } catch { /* skip */ } }
  }
  if (!chunks.length) {
    for (const k of objParts) { try { chunks.push(parseObj(files.get(k))); } catch { /* skip */ } }
  }
  if (!chunks.length) throw new Error('3MF 内未找到可切片的网格');

  // Merge into one soup (3MF from Orca/Bambu is a single build plate).
  const total = chunks.reduce((s, c) => s + c.length, 0);
  const positions = new Float32Array(total);
  let o = 0;
  for (const c of chunks) { positions.set(c, o); o += c.length; }
  onLog(`3MF 解析: ${chunks.length} 个网格, ${total / 9} 个三角形`);
  return positions;
}

export function parseModel(filename, buf, opts = {}) {
  const ext = filename.toLowerCase().split('.').pop();
  if (ext === 'stl') return parseStl(buf);
  if (ext === 'obj') return parseObj(buf);
  if (ext === '3mf') return parse3mf(buf, opts);
  throw new Error('不支持的文件格式: .' + ext + '（支持 stl/obj/3mf）');
}

// Center model on bed and rest it at z=0.
export function placeOnBed(positions, bedX = 110, bedY = 110, gap = 0) {
  let minX = Infinity, minY = Infinity, minZ = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (let i = 0; i < positions.length; i += 3) {
    minX = Math.min(minX, positions[i]); maxX = Math.max(maxX, positions[i]);
    minY = Math.min(minY, positions[i + 1]); maxY = Math.max(maxY, positions[i + 1]);
    minZ = Math.min(minZ, positions[i + 2]);
  }
  const cx = (minX + maxX) / 2, cy = (minY + maxY) / 2;
  const out = new Float32Array(positions.length);
  for (let i = 0; i < positions.length; i += 3) {
    out[i] = positions[i] - cx + bedX;
    out[i + 1] = positions[i + 1] - cy + bedY;
    out[i + 2] = positions[i + 2] - minZ + gap;
  }
  return out;
}

export function meshBounds(positions) {
  let minX = Infinity, minY = Infinity, minZ = Infinity, maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  for (let i = 0; i < positions.length; i += 3) {
    minX = Math.min(minX, positions[i]); maxX = Math.max(maxX, positions[i]);
    minY = Math.min(minY, positions[i + 1]); maxY = Math.max(maxY, positions[i + 1]);
    minZ = Math.min(minZ, positions[i + 2]); maxZ = Math.max(maxZ, positions[i + 2]);
  }
  return { minX, minY, minZ, maxX, maxY, maxZ, sizeX: maxX - minX, sizeY: maxY - minY, sizeZ: maxZ - minZ };
}
