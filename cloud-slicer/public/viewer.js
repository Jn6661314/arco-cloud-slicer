// 3D workbench: load STL/OBJ/3MF in-browser, arrange on bed, export bed-coord triangles.
import * as THREE from 'three';
import { OrbitControls } from '/vendor/controls/OrbitControls.js';
import { TransformControls } from '/vendor/controls/TransformControls.js';
import { STLLoader } from '/vendor/loaders/STLLoader.js';
import { OBJLoader } from '/vendor/loaders/OBJLoader.js';
import { ThreeMFLoader } from '/vendor/loaders/3MFLoader.js';

const MFLoader = ThreeMFLoader;

export class Workbench {
  constructor(container, opts = {}) {
    this.container = container;
    this.onChange = opts.onChange || (() => {});
    this.bed = { width: 220, height: 220, cx: 110, cy: 110 };
    this.objects = [];      // { id, name, mesh, soup(Float32Array local), box, color }
    this.selectedId = null;
    this.nextId = 1;

    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(0xeef1f4);

    this.camera = new THREE.PerspectiveCamera(45, 1, 0.1, 5000);
    this.camera.position.set(0, -300, 260);

    this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: false });
    this.renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
    container.appendChild(this.renderer.domElement);

    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.target.set(0, 0, 0);
    this.userViewAdjusted = false;
    this.controls.addEventListener('start', () => { this.userViewAdjusted = true; });

    // In-canvas transform gizmo: direct move / scale / rotate on the selected model.
    this.transform = new TransformControls(this.camera, this.renderer.domElement);
    this.transform.setSpace('world');
    this.transform.setMode('translate');
    this.transform.size = matchMedia('(pointer:coarse)').matches ? 1.35 : 1;
    this.transformHelper = this.transform.getHelper();
    this.transformHelper.visible = false; // only show once a model is selected
    this.scene.add(this.transformHelper);
    this.transform.addEventListener('dragging-changed', (e) => {
      this.controls.enabled = !e.value;   // don't orbit while dragging a handle
      if (!e.value && this.selectedId != null) this._syncFromMesh();
    });
    this.transform.addEventListener('objectChange', () => this._syncFromMesh());

    // Strong selection highlight (bounding box), independent of material color.
    this._selBox3 = new THREE.Box3();
    this.selectionBox = new THREE.Box3Helper(this._selBox3, 0x7fe3ff);
    this.selectionBox.visible = false;
    this.scene.add(this.selectionBox);

    this.scene.add(new THREE.HemisphereLight(0xffffff, 0x334455, 2.2));
    const dir = new THREE.DirectionalLight(0xffffff, 1.4);
    dir.position.set(80, -120, 220);
    this.scene.add(dir);

    this.bedGroup = new THREE.Group();
    this.scene.add(this.bedGroup);
    this.modelGroup = new THREE.Group();
    this.scene.add(this.bedGroup, this.modelGroup);

    this._resizeObserver = new ResizeObserver(() => this.resize());
    this._resizeObserver.observe(container);
    this.resize();
    this.setBed(this.bed);
    this._animate();

    // selection by tap only — dragging must orbit the camera, not change selection
    this._bindPointerSelection();
  }

  _bindPointerSelection() {
    const canvas = this.renderer.domElement;
    const pointers = new Set();
    let start = null;
    canvas.addEventListener('pointerdown', (e) => {
      pointers.add(e.pointerId);
      start = pointers.size === 1
        ? { id: e.pointerId, x: e.clientX, y: e.clientY, t: performance.now() }
        : null;
    });
    canvas.addEventListener('pointermove', (e) => {
      if (!start || start.id !== e.pointerId) return;
      const dx = e.clientX - start.x, dy = e.clientY - start.y;
      if (dx * dx + dy * dy > 64) start = null; // moved > 8px: orbit gesture
    });
    const finish = (e) => {
      pointers.delete(e.pointerId);
      const s = start;
      start = null;
      if (s && s.id === e.pointerId && pointers.size === 0 && performance.now() - s.t < 600) {
        // Ignore taps on the transform gizmo itself — those are handled by TransformControls.
        if (this.transform?.axis || this.transform?.dragging) return;
        if (this.painting && this.onPaintTap) { this.onPaintTap(this.pickTriangle(e), e); return; }
        this._pick(e);
      }
    };
    canvas.addEventListener('pointerup', finish);
    canvas.addEventListener('pointercancel', finish);
  }

  resize() {
    const w = this.container.clientWidth || 600, h = this.container.clientHeight || 420;
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    if (!this.userViewAdjusted) this.fitView();
  }

  // Fit the whole heated bed in view and center it, for any viewport aspect ratio.
  fitView() {
    const bw = this.bed?.width || 220, bh = this.bed?.height || 220;
    const aspect = this.camera.aspect || 1;
    const vFov = this.camera.fov * Math.PI / 180;
    const hFov = 2 * Math.atan(Math.tan(vFov / 2) * aspect);
    const minFov = Math.min(vFov, hFov);
    const radius = Math.hypot(bw / 2, bh / 2) * 1.12; // bounding sphere + margin
    const dist = Math.max(radius / Math.sin(minFov / 2), 240);
    const dir = new THREE.Vector3(0, -1, 0.72).normalize();
    this.camera.position.copy(dir.multiplyScalar(dist));
    this.controls.target.set(0, 0, 0);
    this.camera.lookAt(this.controls.target);
    this.controls.update();
    this.userViewAdjusted = false;
  }

  _animate() {
    requestAnimationFrame(() => this._animate());
    this.controls.update();
    if (this.selectedId != null) {
      const sel = this.objects.find(x => x.id === this.selectedId);
      if (sel) { sel.mesh.updateMatrixWorld(true); this._selBox3.setFromObject(sel.mesh); }
    }
    this.renderer.render(this.scene, this.camera);
  }

  setBed(bed) {
    this.bed = bed;
    // Clear old bed visuals
    while (this.bedGroup.children.length) {
      const c = this.bedGroup.children.pop();
      c.geometry?.dispose?.(); c.material?.dispose?.();
    }
    const w = bed.width, h = bed.height;
    const plate = new THREE.Mesh(
      new THREE.PlaneGeometry(w, h),
      new THREE.MeshBasicMaterial({ color: 0x1b2536, side: THREE.DoubleSide })
    );
    plate.position.set(0, 0, -0.2);
    this.bedGroup.add(plate);

    const grid = new THREE.GridHelper(Math.max(w, h), Math.max(w, h) / 10, 0x3a4d68, 0x4a5a72);
    grid.rotation.x = Math.PI / 2;
    grid.position.set(0, 0, 0);
    this.bedGroup.add(grid);

    const border = new THREE.LineSegments(
      new THREE.EdgesGeometry(new THREE.PlaneGeometry(w, h)),
      new THREE.LineBasicMaterial({ color: 0x4d7fd6 })
    );
    border.position.set(0, 0, 0.1);
    this.bedGroup.add(border);
    if (!this.userViewAdjusted) this.fitView();
    this._relayout();
  }

  _pick(e) {
    const r = this.renderer.domElement.getBoundingClientRect();
    const m = new THREE.Vector2(
      ((e.clientX - r.left) / r.width) * 2 - 1,
      -((e.clientY - r.top) / r.height) * 2 + 1
    );
    const ray = new THREE.Raycaster();
    ray.setFromCamera(m, this.camera);
    const hits = ray.intersectObjects(this.modelGroup.children, true);
    if (hits.length) {
      let o = hits[0].object;
      while (o && o.userData.objId == null) o = o.parent;
      if (o) { this.select(o.userData.objId); return; }
    }
    this.select(null);
  }

  select(id) {
    this.selectedId = id;
    for (const o of this.objects) {
      const mat = o.mesh.material;
      mat.emissive?.setHex(id === o.id ? 0x224466 : 0x000000);
    }
    const sel = this.objects.find(o => o.id === id);
    this.transformHelper.visible = !!sel && !this.painting;
    if (sel) {
      if (!this.painting) this.transform.attach(sel.mesh);
      else this.transform.detach();
      sel.mesh.updateMatrixWorld(true);
      this._selBox3.setFromObject(sel.mesh);
      this.selectionBox.visible = true;
    } else {
      this.transform.detach();
      this.selectionBox.visible = false;
    }
    this.onChange(this.snapshot());
  }

  setMode(mode) {
    this.transform.setMode(mode);
    // Restrict handles to what slicing uses: bed-plane XY move, Z-only rotate, uniform scale.
    if (mode === 'translate') {
      this.transform.showX = this.transform.showY = true;
      this.transform.showZ = false;
    } else if (mode === 'rotate') {
      this.transform.showX = this.transform.showY = false;
      this.transform.showZ = true;
    } else {
      this.transform.showX = this.transform.showY = this.transform.showZ = true;
    }
    return mode;
  }

  // Read back gizmo edits into the logical model state, keeping motion planar
  // (translate on bed XY, rotate about Z, uniform scale).
  _syncFromMesh() {
    const o = this.objects.find(x => x.id === this.selectedId);
    if (!o) return;
    const m = o.mesh, mode = this.transform.mode;
    if (mode === 'translate') {
      o.offsetX = m.position.x + this.bed.cx;
      o.offsetY = m.position.y + this.bed.cy;
      m.position.z = 0;
    } else if (mode === 'rotate') {
      o.rotZ = Math.round(THREE.MathUtils.radToDeg(m.rotation.z));
      m.rotation.set(0, 0, m.rotation.z);
    } else if (mode === 'scale') {
      // Use whichever axis moved furthest from 1; then force uniform scale.
      const devs = [m.scale.x, m.scale.y, m.scale.z].map(v => Math.abs(v - 1));
      const idx = devs.indexOf(Math.max(...devs));
      const raw = [m.scale.x, m.scale.y, m.scale.z][idx];
      o.scale = Math.max(0.1, Math.min(4, raw));
      m.scale.setScalar(o.scale);
    }
    m.updateMatrixWorld(true);
    this._selBox3.setFromObject(m);
    this.onChange(this.snapshot());
  }

  // ---- geometry helpers ----
  _extractSoup(geometry, matrix) {
    const g = geometry.index ? geometry.toNonIndexed() : geometry.clone();
    if (matrix) g.applyMatrix4(matrix);
    const pos = g.getAttribute('position');
    const soup = new Float32Array(pos.count * 3);
    const col = g.getAttribute('color');
    // 3MF/OBJ can carry per-vertex colours; sample each triangle's first vertex.
    let colors = null;
    if (col) {
      colors = [];
      for (let t = 0; t < pos.count; t += 3) {
        const c = new THREE.Color(col.getX(t), col.getY(t), col.getZ(t));
        colors.push('#' + c.getHexString());
      }
    }
    for (let i = 0; i < pos.count; i++) {
      soup[i * 3] = pos.getX(i); soup[i * 3 + 1] = pos.getY(i); soup[i * 3 + 2] = pos.getZ(i);
    }
    const box = new THREE.Box3().setFromBufferAttribute(pos);
    return { soup, colors, box: { min: box.min.clone(), max: box.max.clone() } };
  }

  // Quantize imported colours into <=16 slots, returning assignments + palette.
  _colorSlots(colors) {
    if (!colors || !colors.length) return null;
    const palette = [];
    const idx = new Map();
    const assignments = [];
    for (let t = 0; t < colors.length; t++) {
      const hex = colors[t] || '#cccccc';
      if (!idx.has(hex)) {
        if (palette.length >= 16) {
          // Map overflow colours to nearest existing slot by simple hex distance.
          let best = 0, bd = Infinity;
          const rgb = parseInt(hex.slice(1), 16);
          palette.forEach((p, i) => {
            const q = parseInt(p.slice(1), 16);
            const d = Math.abs(((rgb >> 16) & 255) - ((q >> 16) & 255)) +
                      Math.abs(((rgb >> 8) & 255) - ((q >> 8) & 255)) +
                      Math.abs((rgb & 255) - (q & 255));
            if (d < bd) { bd = d; best = i; }
          });
          idx.set(hex, best + 1);
        } else {
          palette.push(hex);
          idx.set(hex, palette.length);
        }
      }
      assignments.push({ triangle: t, slot: idx.get(hex) });
    }
    return { assignments, palette };
  }

  async addFile(file) {
    const ext = file.name.toLowerCase().split('.').pop();
    const buf = await file.arrayBuffer();
    let geometries = []; // {geometry, matrix}
    if (ext === 'stl') {
      const g = new STLLoader().parse(buf);
      geometries.push({ geometry: g, matrix: null });
    } else if (ext === 'obj') {
      const root = new OBJLoader().parse(new TextDecoder().decode(buf));
      root.updateMatrixWorld(true);
      root.traverse((c) => { if (c.isMesh) geometries.push({ geometry: c.geometry, matrix: c.matrixWorld.clone() }); });
    } else if (ext === '3mf') {
      const root = new MFLoader().parse(buf);
      root.updateMatrixWorld(true);
      root.traverse((c) => { if (c.isMesh) geometries.push({ geometry: c.geometry, matrix: c.matrixWorld.clone() }); });
    } else throw new Error('不支持的格式: .' + ext);
    if (!geometries.length) throw new Error('文件内没有可显示的网格');

    const id = this.nextId++;
    const color = new THREE.Color().setHSL((id * 0.37) % 1, 0.55, 0.62);
    const mat = new THREE.MeshStandardMaterial({ color, metalness: 0.05, roughness: 0.75, emissive: 0x000000, vertexColors: false });
    const mesh = new THREE.Mesh(new THREE.BufferGeometry(), mat);
    mesh.userData.objId = id;
    this.modelGroup.add(mesh);

    const obj = { id, name: file.name, mesh, parts: [], scale: 1, rotZ: 0, offsetX: 0, offsetY: 0 };
    let min = new THREE.Vector3(Infinity, Infinity, Infinity), max = new THREE.Vector3(-Infinity, -Infinity, -Infinity);
    let triColors = [];
    for (const { geometry, matrix } of geometries) {
      const { soup, colors, box } = this._extractSoup(geometry, matrix);
      obj.parts.push(soup);
      if (colors) triColors = triColors.concat(colors);
      min.min(box.min); max.max(box.max);
    }
    // If every part has colours, build slot assignments for auto-loading multicolour.
    obj.importedColors = triColors.length ? this._colorSlots(triColors) : null;
    // Normalize: build geometry from parts, centered at origin in XY, resting z=0.
    const cx = (min.x + max.x) / 2, cy = (min.y + max.y) / 2;
    obj.rawSize = { x: max.x - min.x, y: max.y - min.y, z: max.z - min.z };
    const positions = [];
    for (const soup of obj.parts) {
      for (let i = 0; i < soup.length; i += 3) {
        positions.push(soup[i] - cx, soup[i + 1] - cy, soup[i + 2] - min.z);
      }
    }
    obj.positions = new Float32Array(positions);
    obj.mesh.geometry.setAttribute('position', new THREE.BufferAttribute(obj.positions, 3));
    obj.mesh.geometry.computeVertexNormals();

    this.objects.push(obj);
    this._relayout();
    this.select(id);
    return obj;
  }

  remove(id) {
    const i = this.objects.findIndex(o => o.id === id);
    if (i < 0) return;
    const o = this.objects[i];
    if (this.selectedId === id) {
      this.transform.detach();
      this.transformHelper.visible = false;
      this.selectionBox.visible = false;
      this.selectedId = null;
    }
    this.modelGroup.remove(o.mesh);
    o.mesh.geometry.dispose(); o.mesh.material.dispose();
    this.objects.splice(i, 1);
    this._relayout();
    this.onChange(this.snapshot());
  }

  clear() {
    for (const o of [...this.objects]) this.remove(o.id);
  }

  update(id, patch) {
    const o = this.objects.find(x => x.id === id);
    if (!o) return;
    Object.assign(o, patch);
    this._applyTransform(o);
    this.onChange(this.snapshot());
  }

  _applyTransform(o) {
    o.mesh.scale.setScalar(o.scale);
    o.mesh.rotation.z = (o.rotZ * Math.PI) / 180;
    const wx = o.offsetX - this.bed.cx;
    const wy = o.offsetY - this.bed.cy;
    o.mesh.position.set(wx, wy, 0);
  }

  _relayout() {
    if (!this.objects.length) return;
    // Place each new object at bed center if it has no explicit offset yet; keep existing.
    let placed = 0;
    for (const o of this.objects) {
      if (o._positioned) continue;
      o.offsetX = this.bed.cx; o.offsetY = this.bed.cy; o._positioned = true; placed++;
    }
    for (const o of this.objects) this._applyTransform(o);
  }

  autoArrange(gap = 6) {
    const items = this.objects.map(o => {
      const s = o.scale;
      return { o, w: o.rawSize.x * s, h: o.rawSize.y * s };
    });
    // Simple shelf packing inside the bed rectangle.
    let cursorX = this.bed.minX + gap, cursorY = this.bed.minY + gap, rowH = 0;
    for (const it of items) {
      if (it.w > this.bed.width) {
        const k = (this.bed.width - gap * 2) / it.w;
        it.o.scale *= k; it.w *= k; it.h *= k;
      }
      if (cursorX + it.w > this.bed.maxX - gap) {
        cursorX = this.bed.minX + gap; cursorY += rowH + gap; rowH = 0;
      }
      it.o.offsetX = cursorX + it.w / 2;
      it.o.offsetY = cursorY + it.h / 2;
      it.o._positioned = true;
      this._applyTransform(it.o);
      cursorX += it.w + gap;
      rowH = Math.max(rowH, it.h);
    }
    this.onChange(this.snapshot());
  }

  centerSelected() {
    const o = this.objects.find(x => x.id === this.selectedId);
    if (!o) return;
    o.offsetX = this.bed.cx; o.offsetY = this.bed.cy;
    this._applyTransform(o);
    this.onChange(this.snapshot());
  }

  // Rotate/scale around object center (applied to source vertices for export).
  _transformedSoup(o) {
    const out = new Float32Array(o.positions.length);
    const c = Math.cos(o.rotZ * Math.PI / 180), s = Math.sin(o.rotZ * Math.PI / 180);
    for (let i = 0; i < o.positions.length; i += 3) {
      const x = o.positions[i] * o.scale, y = o.positions[i + 1] * o.scale;
      out[i] = x * c - y * s + o.offsetX;
      out[i + 1] = x * s + y * c + o.offsetY;
      out[i + 2] = o.positions[i + 2] * o.scale;
    }
    return out;
  }

  checkBounds() {
    const issues = [];
    for (const o of this.objects) {
      const soup = this._transformedSoup(o);
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      for (let i = 0; i < soup.length; i += 3) {
        minX = Math.min(minX, soup[i]); maxX = Math.max(maxX, soup[i]);
        minY = Math.min(minY, soup[i + 1]); maxY = Math.max(maxY, soup[i + 1]);
      }
      const out = minX < this.bed.minX - 0.5 || minY < this.bed.minY - 0.5 ||
                  maxX > this.bed.maxX + 0.5 || maxY > this.bed.maxY + 0.5;
      // render tint
      o.mesh.material.color.setHex(out ? 0xff5a5a : 0x5ac8a8);
      if (out) issues.push(o.name);
    }
    return issues;
  }

  // Multi-color: assign each triangle a filament slot by its centroid Z height.
  // layers: [{ upTo: number (mm, absolute top of this layer), slot: 1..32, color: '#rrggbb' }]
  // Sorted ascending; a triangle whose centroid Z <= upTo uses that layer's slot.
  applyColorLayers(id, layers) {
    const o = this.objects.find(x => x.id === id);
    if (!o) return;
    const sorted = [...layers].sort((a, b) => a.upTo - b.upTo);
    const n = o.positions.length / 9;
    const assignments = [];
    const colAttr = new Float32Array(o.positions.length);
    const col = new THREE.Color();
    for (let t = 0; t < n; t++) {
      const b = t * 9;
      const cz = (o.positions[b + 2] + o.positions[b + 5] + o.positions[b + 8]) / 3;
      let layer = sorted.find(l => cz <= l.upTo + 1e-6) || sorted[sorted.length - 1];
      if (!layer) continue;
      assignments.push({ triangle: t, slot: layer.slot });
      col.set(layer.color || '#cccccc');
      for (let k = 0; k < 9; k += 3) {
        colAttr[b + k] = col.r; colAttr[b + k + 1] = col.g; colAttr[b + k + 2] = col.b;
      }
    }
    o.mesh.geometry.setAttribute('color', new THREE.BufferAttribute(colAttr, 3));
    o.mesh.material.vertexColors = true;
    o.mesh.material.color.setHex(0xffffff);
    o.mesh.material.needsUpdate = true;
    o.colorAssignments = assignments;
    this.onChange(this.snapshot());
  }

  // Apply an explicit triangle -> slot map with a slot palette (brush / imported colours).
  applyPaint(id, assignments, palette) {
    const o = this.objects.find(x => x.id === id);
    if (!o) return;
    const colAttr = new Float32Array(o.positions.length);
    const col = new THREE.Color();
    for (const a of assignments) {
      const b = a.triangle * 9;
      if (b < 0 || b >= colAttr.length) continue;
      col.set(palette[a.slot - 1] || '#cccccc');
      for (let k = 0; k < 9; k += 3) {
        colAttr[b + k] = col.r; colAttr[b + k + 1] = col.g; colAttr[b + k + 2] = col.b;
      }
    }
    o.mesh.geometry.setAttribute('color', new THREE.BufferAttribute(colAttr, 3));
    o.mesh.material.vertexColors = true;
    o.mesh.material.color.setHex(0xffffff);
    o.mesh.material.needsUpdate = true;
    o.colorAssignments = assignments.slice();
    this.onChange(this.snapshot());
  }

  // Raycast a pointer to the triangle index under the cursor (for face painting).
  pickTriangle(e) {
    const r = this.renderer.domElement.getBoundingClientRect();
    const m = new THREE.Vector2(
      ((e.clientX - r.left) / r.width) * 2 - 1,
      -((e.clientY - r.top) / r.height) * 2 + 1
    );
    const ray = new THREE.Raycaster();
    ray.setFromCamera(m, this.camera);
    const hits = ray.intersectObjects(this.modelGroup.children, true);
    if (!hits.length) return null;
    const h = hits[0];
    let o = h.object;
    while (o && o.userData.objId == null) o = o.parent;
    if (!o) return null;
    return { id: o.userData.objId, triangle: h.faceIndex };
  }

  clearColors(id) {
    const o = this.objects.find(x => x.id === id);
    if (!o) return;
    o.mesh.geometry.deleteAttribute('color');
    o.mesh.material.vertexColors = false;
    o.mesh.material.color.setHex(0xffffff);
    o.mesh.material.needsUpdate = true;
    o.colorAssignments = null;
    this.onChange(this.snapshot());
  }

  // Export all objects as bed-coord Float32Array base64 payloads for the slicer.
  exportObjects() {
    return this.objects.map(o => {
      const soup = this._transformedSoup(o);
      // Reinterpret Float32 bits as bytes, then base64 (fromCharCode on floats would truncate them).
      const bytes = new Uint8Array(soup.buffer, soup.byteOffset, soup.byteLength);
      let bin = '';
      const chunk = 8192;
      for (let i = 0; i < bytes.length; i += chunk) {
        bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
      }
      const out = { name: o.name, positions: btoa(bin) };
      if (o.colorAssignments?.length) out.paint = { assignments: o.colorAssignments };
      return out;
    });
  }

  snapshot() {
    const issues = this.checkBounds();
    return {
      objects: this.objects.map(o => ({
        id: o.id, name: o.name, scale: o.scale, rotZ: o.rotZ,
        offsetX: o.offsetX, offsetY: o.offsetY,
        size: { x: o.rawSize.x * o.scale, y: o.rawSize.y * o.scale, z: o.rawSize.z * o.scale },
        triangles: o.positions.length / 9,
        colored: !!o.colorAssignments?.length,
      })),
      selectedId: this.selectedId,
      outOfBed: issues,
    };
  }
}
