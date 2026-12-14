import { Workbench } from '/viewer.js';

const $ = (id) => document.getElementById(id);
let vendors = [], polling = null, wb = null;
let currentJobId = null, printPoll = null;
const LS_DEVICE = 'arco_print_device';
const PALETTE = ['#4d8dff', '#ff5a5a', '#3ecfa0', '#ffcc33', '#cc66ff', '#33ccdd', '#ff8844', '#eeeeee'];
const colorState = new Map();       // objId -> [{ upToPct, slot, color }]  (height mode)
const paintState = new Map();       // objId -> [{ triangle, slot }]        (brush mode)
const brushPalette = new Map();     // slot -> color
let colorMode = 'height', activeSlot = 1, painting = false;
const LS_CF = 'arco_custom_filaments';
let customFilaments = [];
try { customFilaments = JSON.parse(localStorage.getItem(LS_CF) || '[]'); } catch { customFilaments = []; }

function escapeHtml(s) { return String(s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])); }
function fmt(n) { return Math.round(n * 10) / 10; }
function isMobile() { return matchMedia('(max-width: 900px)').matches; }

// Bottom-sheet navigation (mobile only). Desktop keeps the normal two-column layout.
const SHEET_TITLES = { params: '工艺设置', color: '打印耗材与多色', slice: '切片进度', result: '切片完成' };
function openSheet(which) {
  if (!isMobile()) return;
  document.body.dataset.sheet = which;
  $('sheetTitle').textContent = SHEET_TITLES[which] || '设置';
  $('sheetMask').hidden = false;
  document.body.classList.add('sheet-open');
  const sheet = $('sidePanel');
  sheet.scrollTop = 0;
}
function closeSheet() {
  document.body.classList.remove('sheet-open');
  $('sheetMask').hidden = true;
}
function bindSheet() {
  $('tbClose').onclick = closeSheet;
  $('sheetClose').onclick = closeSheet;
  $('sheetMask').onclick = closeSheet;
  $('mbColorBtn').onclick = () => openSheet('color');
  $('mbParamsBtn').onclick = () => openSheet('params');
  $('mbInfoBtn').onclick = () => openSheet('params');
  const mq = matchMedia('(min-width: 901px)');
  (mq.addEventListener ? mq.addEventListener.bind(mq, 'change') : mq.addListener.bind(mq))(e => { if (e.matches) closeSheet(); });
}

// Some hosted deployments gate API access behind a share code in the URL.
// Propagate it to every API call so the app works both locally and when shared.
const SHARECODE = new URLSearchParams(location.search).get('sharecode') || '';
function withShare(url) {
  if (!SHARECODE) return url;
  return url + (url.includes('?') ? '&' : '?') + 'sharecode=' + encodeURIComponent(SHARECODE);
}
async function api(url, opts) {
  const r = await fetch(withShare(url), opts);
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || ('请求失败 ' + r.status));
  return j;
}

async function init() {
  wb = new Workbench($('viewport'), { onChange: renderWorkbench });
  wb.onPaintTap = onPaintTap;
  bindColorControls();
  bindCustomFilaments();
  bindSheet();
  $('tbSlice').onclick = () => {
    if (!wb || !wb.objects.length) { pickFiles(); return; }
    startSlice();
  };
  bindWorkbench();
  try {
    const h = await api('/api/health');
    $('engineBadge').textContent = `Orca ${h.engine.orcaVersion} · ${h.engine.version}`;
    const d = await api('/api/vendors');
    vendors = d.vendors;
    $('vendor').innerHTML = '<option value="">选择品牌</option>' +
      vendors.map(v => `<option value="${v.id}">${escapeHtml(v.name)} (${v.models})</option>`).join('');
  } catch (e) { $('engineBadge').textContent = '服务不可用'; console.error(e); }
  updateBtn();
}

// ---------- workbench UI ----------
let _colorApp = false;
function renderWorkbench(s) {
  const has = s.objects.length > 0;
  $('vpHint').hidden = has;
  $('vpWarn').hidden = !s.outOfBed.length;
  $('bedInfo').textContent = `热床 ${fmt(wb.bed.width)} × ${fmt(wb.bed.height)} mm`;

  $('objList').innerHTML = s.objects.map(o => `
    <div class="objitem${o.id === s.selectedId ? ' sel' : ''}" data-id="${o.id}">
      <span class="dot"></span><span class="oname">${escapeHtml(o.name)}</span>
      <span class="otri">${o.triangles.toLocaleString()} 面</span>
    </div>`).join('');
  $('objList').querySelectorAll('.objitem').forEach(el => {
    el.onclick = () => wb.select(Number(el.dataset.id));
  });

  const sel = s.objects.find(o => o.id === s.selectedId);
  $('transform').hidden = !sel;
  if (sel) {
    $('objName').textContent = sel.name;
    $('scale').value = Math.round(sel.scale * 100); $('scaleVal').textContent = Math.round(sel.scale * 100) + '%';
    $('rot').value = sel.rotZ; $('rotVal').textContent = sel.rotZ + '°';
    $('posX').value = fmt(sel.offsetX); $('posY').value = fmt(sel.offsetY);
    $('objSize').textContent = `尺寸 ${fmt(sel.size.x)} × ${fmt(sel.size.y)} × ${fmt(sel.size.z)} mm`;
  }
  if (!_colorApp) renderColors();
  updateBtn();
}

function pickFiles() { const f = $('file'); if (f) f.click(); }

function bindWorkbench() {
  const addBtn = $('addBtn'), fileInput = $('file');
  addBtn.onclick = pickFiles;
  if ($('vpAdd')) $('vpAdd').onclick = pickFiles;
  fileInput.onchange = async () => {
    for (const f of fileInput.files) {
      try {
        const o = await wb.addFile(f);
        adoptImportedColors(o);
      }
      catch (e) { showError('模型加载失败（' + f.name + '）：' + e.message); }
    }
    fileInput.value = '';
  };
  // drag & drop onto viewport
  const vp = $('viewport');
  vp.ondragover = (e) => { e.preventDefault(); };
  vp.ondrop = async (e) => {
    e.preventDefault();
    for (const f of e.dataTransfer.files) {
      try { const o = await wb.addFile(f); adoptImportedColors(o); }
      catch (err) { showError('模型加载失败（' + f.name + '）：' + err.message); }
    }
  };

  // Gizmo mode switch: move / scale / rotate the selected model directly on canvas.
  const modeBtns = [...document.querySelectorAll('.tool.mode')];
  const setMode = (m) => {
    wb.setMode(m);
    modeBtns.forEach(b => b.classList.toggle('active', b.dataset.mode === m));
  };
  modeBtns.forEach(b => b.onclick = () => setMode(b.dataset.mode));
  setMode('translate');

  $('btnArrange').onclick = () => wb.autoArrange();
  $('btnFit').onclick = () => wb.fitView();
  $('scale').oninput = (e) => { const v = Number(e.target.value) / 100; $('scaleVal').textContent = e.target.value + '%'; wb.update(wb.selectedId, { scale: v }); };
  $('rot').oninput = (e) => { $('rotVal').textContent = e.target.value + '°'; wb.update(wb.selectedId, { rotZ: Number(e.target.value) }); };
  $('posX').onchange = (e) => wb.update(wb.selectedId, { offsetX: Number(e.target.value) });
  $('posY').onchange = (e) => wb.update(wb.selectedId, { offsetY: Number(e.target.value) });
  $('btnCenter').onclick = () => wb.centerSelected();
  $('objRemove').onclick = () => wb.remove(wb.selectedId);
}

// ---------- preset cascade ----------
$('vendor').onchange = async () => {
  const id = $('vendor').value;
  resetSelect('machine', '加载中…'); resetSelect('process'); resetSelect('filament');
  if (!id) { updateBtn(); return; }
  try {
    const d = await api('/api/vendor?id=' + encodeURIComponent(id));
    $('machine').innerHTML = '<option value="">选择打印机</option>' +
      d.machines.map(x => `<option value="${escapeHtml(x)}">${escapeHtml(x)}</option>`).join('');
    $('presetTip').textContent = `${d.name}：${d.machines.length} 款打印机`;
  } catch (e) { $('presetTip').textContent = '加载失败: ' + e.message; }
  updateBtn();
};

$('machine').onchange = async () => {
  resetSelect('process', '加载中…'); resetSelect('filament');
  const id = $('vendor').value, m = $('machine').value;
  if (!m) { setBed(null); updateBtn(); return; }
  try {
    const d = await api('/api/vendor?id=' + encodeURIComponent(id) + '&machine=' + encodeURIComponent(m));
    const preferredProcess = d.processes.find(x => /0\.20mm Standard/i.test(x)) ||
      d.processes.find(x => /Standard/i.test(x)) || d.processes[0] || '';
    const preferredFilament = d.filaments.find(x => /\bPLA\b/i.test(x) && !/CF|\+|HT|Silk/i.test(x)) ||
      d.filaments.find(x => /PLA/i.test(x)) || d.filaments[0] || '';
    $('process').innerHTML = '<option value="">选择打印参数</option>' +
      d.processes.map(x => `<option value="${escapeHtml(x)}"${x === preferredProcess ? ' selected' : ''}>${escapeHtml(x)}</option>`).join('');
    $('filament').innerHTML = '<option value="">选择耗材</option>' +
      d.filaments.map(x => `<option value="${escapeHtml(x)}"${x === preferredFilament ? ' selected' : ''}>${escapeHtml(x)}</option>`).join('');
    $('presetTip').textContent = `${m} · 已按机型筛选 ${d.processes.length} 套参数 · ${d.filamentCount} 种耗材`;
    window._vendorData = d;
    setBed(d.bed);
  } catch (e) { $('presetTip').textContent = '加载失败: ' + e.message; }
  updateBtn();
};

function setBed(bed) {
  if (!bed || wb.setBedOnce === JSON.stringify(bed)) return;
  wb.setBedOnce = JSON.stringify(bed);
  wb.setBed(bed);
}

$('process').onchange = updateBtn;
$('filament').onchange = updateBtn;

// ---------- multi-color ----------
// Auto-load colours embedded in a multi-colour 3MF/OBJ.
function adoptImportedColors(o) {
  const ic = o?.importedColors;
  if (!ic || ic.palette.length < 2) return;
  $('multiOn').checked = true;
  colorMode = 'brush';
  syncColorMode();
  brushPalette.clear();
  ic.palette.forEach((c, i) => brushPalette.set(i + 1, c));
  paintState.set(o.id, ic.assignments);
  _colorApp = true;
  wb.applyPaint(o.id, ic.assignments, ic.palette);
  _colorApp = false;
  activeSlot = 1;
  setPainting(true);
  renderColors();
  $('presetTip').textContent = `已从 ${o.name} 识别 ${ic.palette.length} 种颜色，可直接在模型上改色`;
}

function syncColorMode() {
  document.querySelectorAll('[data-cmode]').forEach(b => b.classList.toggle('active', b.dataset.cmode === colorMode));
  $('heightPanel').hidden = colorMode !== 'height';
  $('brushPanel').hidden = colorMode !== 'brush';
  setPainting(colorMode === 'brush' && $('multiOn').checked);
}

function setPainting(on) {
  painting = on;
  if (!wb) return;
  wb.painting = on;
  wb.transform.enabled = !on;         // don't show gizmo while painting
  if (wb.transformHelper) wb.transformHelper.visible = !on && wb.selectedId != null;
  if (on) wb.transform.detach();
}

function getLayers(id) {
  if (!colorState.has(id)) {
    colorState.set(id, [
      { upToPct: 50, slot: 1, color: PALETTE[0] },
      { upToPct: 100, slot: 2, color: PALETTE[1] },
    ]);
  }
  return colorState.get(id);
}

function renderColors() {
  const on = $('multiOn').checked;
  $('colorBody').hidden = !on;
  if (!on) return;
  if (colorMode === 'brush') { renderSwatches(); return; }
  const sel = wb?.selectedId;
  if (sel == null) {
    $('colorList').innerHTML = '<div class="tip">请先选择一个模型</div>';
    $('colorTip').textContent = '颜色数量决定耗材槽位；未涂色区域使用第 1 色。';
    return;
  }
  const obj = wb.objects.find(o => o.id === sel);
  const layers = getLayers(sel);
  const H = obj ? obj.rawSize.z : 100;
  $('colorList').innerHTML = layers.map((l, i) => `
    <div class="color-row" data-i="${i}">
      <span class="layer-name">第${i + 1}色</span>
      <input type="color" class="c-col" value="${l.color}" title="颜色">
      <span class="layer-h">≤ <input type="range" class="c-h" min="1" max="100" value="${l.upToPct}"> <span class="hval">${fmt(H * l.upToPct / 100)}mm</span></span>
      <button class="del c-del" title="删除此层">×</button>
    </div>`).join('');
  $('colorList').querySelectorAll('.color-row').forEach(row => {
    const i = Number(row.dataset.i);
    row.querySelector('.c-col').oninput = (e) => { layers[i].color = e.target.value; applyColors(); };
    row.querySelector('.c-h').oninput = (e) => {
      layers[i].upToPct = Number(e.target.value);
      row.querySelector('.hval').textContent = fmt(H * layers[i].upToPct / 100) + 'mm';
      applyColors();
    };
    row.querySelector('.c-del').onclick = () => {
      if (layers.length <= 1) return;
      layers.splice(i, 1); layers.forEach((l, k) => l.slot = k + 1);
      applyColors();
    };
  });
  $('colorTip').textContent = `${layers.length} 种颜色 · 将占用 ${layers.length} 个耗材槽位 · 打印机需支持多色（AMS/CFS）`;
}

function applyColors() {
  const sel = wb?.selectedId;
  if (sel == null || !$('multiOn').checked) return;
  const obj = wb.objects.find(o => o.id === sel);
  if (!obj) return;
  const layers = getLayers(sel);
  const H = obj.rawSize.z || 1;
  const mapped = layers.map(l => ({ ...l, upTo: H * l.upToPct / 100, slot: l.slot }));
  _colorApp = true;
  wb.applyColorLayers(sel, mapped);
  _colorApp = false;
}

// ---- brush painting ----
function ensureBrushPalette() {
  const sel = wb?.selectedId;
  if (!brushPalette.size) {
    PALETTE.forEach((c, i) => brushPalette.set(i + 1, c));
  }
  if (sel != null) {
    const st = paintState.get(sel) || colorState.get(sel) || [];
    for (const l of st) if (l.color) brushPalette.set(l.slot, l.color);
  }
}

function renderSwatches() {
  ensureBrushPalette();
  const slots = [...brushPalette.keys()].sort((a, b) => a - b);
  if (!slots.includes(activeSlot)) activeSlot = slots[0] || 1;
  $('brushSwatches').innerHTML = slots.map(s =>
    `<button class="swatch${s === activeSlot ? ' active' : ''}" data-slot="${s}" style="background:${brushPalette.get(s)}" title="颜色 ${s}"></button>`
  ).join('');
  $('brushSwatches').querySelectorAll('.swatch').forEach(b => b.onclick = () => {
    activeSlot = Number(b.dataset.slot);
    renderSwatches();
  });
  $('colorTip').textContent = `${slots.length} 种颜色 · 占用 ${slots.length} 个耗材槽位 · 当前编辑颜色 ${activeSlot}`;
}

function paletteArray() {
  const slots = [...brushPalette.keys()].sort((a, b) => a - b);
  return slots.map(s => brushPalette.get(s));
}

function commitPaint(id) {
  const assigns = paintState.get(id) || [];
  if (!assigns.length) return;
  wb.applyPaint(id, assigns, paletteArray());
}

function onPaintTap(hit) {
  if (!hit || hit.id == null || hit.triangle == null) return;
  const id = hit.id;
  wb.select(id);
  const list = paintState.get(id) || [];
  const existing = list.find(a => a.triangle === hit.triangle);
  if (existing) existing.slot = activeSlot;
  else list.push({ triangle: hit.triangle, slot: activeSlot });
  paintState.set(id, list);
  wb.applyPaint(id, list, paletteArray());
}

$('multiOn').onchange = () => {
  renderColors();
  if ($('multiOn').checked) {
    setPainting(colorMode === 'brush');
    if (colorMode === 'height') applyColors();
  } else {
    setPainting(false);
    for (const o of wb.objects) wb.clearColors(o.id);
  }
};
$('addColor').onclick = () => {
  const sel = wb?.selectedId;
  if (sel == null) return;
  const layers = getLayers(sel);
  if (layers.length >= 8) return;
  layers.push({ upToPct: 100, slot: layers.length + 1, color: PALETTE[layers.length % PALETTE.length] });
  layers.sort((a, b) => a.upToPct - b.upToPct);
  layers.forEach((l, i) => l.slot = i + 1);
  applyColors(); renderColors();
};

function bindColorControls() {
  document.querySelectorAll('[data-cmode]').forEach(b => b.onclick = () => {
    colorMode = b.dataset.cmode;
    syncColorMode();
    renderColors();
  });
  $('brushUndo').onclick = () => {
    const id = wb?.selectedId; if (id == null) return;
    const list = paintState.get(id) || [];
    list.pop(); paintState.set(id, list);
    commitPaint(id);
  };
  $('brushClear').onclick = () => {
    const id = wb?.selectedId; if (id == null) return;
    paintState.set(id, []);
    wb.clearColors(id);
    renderColors();
  };
  $('brushAll').onclick = () => {
    const id = wb?.selectedId; if (id == null) return;
    const obj = wb.objects.find(o => o.id === id);
    const n = obj ? obj.positions.length / 9 : 0;
    const list = [];
    for (let t = 0; t < n; t++) list.push({ triangle: t, slot: activeSlot });
    paintState.set(id, list);
    commitPaint(id);
  };
}

function renderCustomFilaments() {
  $('cfSaved').innerHTML = customFilaments.length
    ? customFilaments.map((c, i) => `<div class="adv-item"><span class="dot" style="background:${c.color}"></span><span class="nm">${escapeHtml(c.name)} · ${c.material.toUpperCase()} · ${c.nozzle}°C</span><button class="del" data-i="${i}" title="删除">×</button></div>`).join('')
    : '<div class="colortip" style="margin:0">尚未保存自定义耗材</div>';
  $('cfSaved').querySelectorAll('.del').forEach(b => b.onclick = () => {
    customFilaments.splice(Number(b.dataset.i), 1);
    localStorage.setItem(LS_CF, JSON.stringify(customFilaments));
    renderCustomFilaments();
    refreshFilamentOptions();
  });
}

function refreshFilamentOptions() {
  const fil = $('filament');
  const selected = fil.value;
  // Strip previously injected custom options
  [...fil.querySelectorAll('option[data-custom]')].forEach(o => o.remove());
  customFilaments.forEach(c => {
    const opt = document.createElement('option');
    opt.value = '__custom:' + c.id;
    opt.textContent = c.name + '（自定义）';
    opt.dataset.custom = '1';
    fil.appendChild(opt);
  });
  if (selected) fil.value = selected;
}

function bindCustomFilaments() {
  renderCustomFilaments();
  refreshFilamentOptions();
  $('cfAdd').onclick = () => {
    const name = $('cfName').value.trim();
    if (!name) { $('cfName').focus(); return; }
    const c = {
      id: 'c' + Date.now().toString(36),
      name,
      material: $('cfMaterial').value,
      nozzle: Number($('cfNozzle').value) || 220,
      bed: Number($('cfBed').value) || 60,
      color: $('cfColor').value,
      layer: Number($('cfLayer').value) || 0.2,
      infill: Number($('cfInfill').value) || 15,
    };
    customFilaments.push(c);
    localStorage.setItem(LS_CF, JSON.stringify(customFilaments));
    $('cfName').value = '';
    renderCustomFilaments();
    refreshFilamentOptions();
    $('filament').value = '__custom:' + c.id;
    brushPalette.set(1, c.color);
    updateBtn();
  };
  // Re-inject custom options whenever vendor data rebuilds the list.
  const machineHandler = $('machine').onchange;
  $('machine').addEventListener('change', () => setTimeout(refreshFilamentOptions, 0));
}

function resetSelect(id, ph = '请先选择') { $(id).innerHTML = `<option value="">${ph}</option>`; }

function ready() {
  return wb && wb.objects.length > 0 &&
    $('vendor').value && $('machine').value && $('process').value && $('filament').value;
}
function updateBtn() {
  const ok = ready();
  $('sliceBtn').disabled = !ok;
  let label;
  if (!wb || !wb.objects.length) label = '请先添加模型';
  else if (!$('vendor').value || !$('machine').value || !$('process').value || !$('filament').value) label = '请选择机型与参数';
  else label = `开始云端切片（${wb.objects.length} 个模型）`;
  $('sliceBtn').textContent = label;

  const tbSlice = $('tbSlice');
  const noModel = !wb || !wb.objects.length;
  // When empty, the top-right button is the primary "add model" CTA and must stay tappable.
  tbSlice.disabled = !ok && !noModel;
  tbSlice.textContent = ok ? '开始切片' : (noModel ? '+ 添加模型' : '未就绪');
  $('mbStatus').textContent = ok ? ($('machine').value || '可开始切片') : label;
  $('mbSub').textContent = ok
    ? `${$('vendor').value} · ${$('process').value}`
    : '添加模型并选择机型后开始切片';
}

// ---------- slice ----------
async function startSlice() {
  $('error').hidden = true; $('result').hidden = true;
  $('mbDownload').hidden = true;
  $('tbSlice').disabled = true; $('tbSlice').textContent = '切片中…';
  openSheet('slice');
  $('mbStatus').textContent = '正在提交切片';
  $('mbSub').textContent = '上传模型到云端…';
  const issues = wb.checkBounds();
  $('vpWarn').hidden = !issues.length;
  if (issues.length && !confirm('以下模型超出热床边界，切片可能失败：\n' + issues.join('、') + '\n\n仍要继续吗？')) return;

  $('progressWrap').hidden = false;
  $('progressFill').style.width = '0%';
  $('progressPct').textContent = '0%';
  $('progressText').textContent = '上传模型到云端…';
  $('sliceBtn').disabled = true;

  try {
    const multiOn = $('multiOn').checked;
    let colors = [], slotCount = 1;
    if (multiOn) {
      for (const o of wb.objects) {
        const layers = colorState.get(o.id) || [];
        for (const l of layers) if (!colors[l.slot - 1]) colors[l.slot - 1] = l.color;
      }
      colors = colors.filter(Boolean);
      slotCount = Math.max(2, colors.length);
      while (colors.length < slotCount) colors.push(PALETTE[colors.length % PALETTE.length]);
    }
    // Custom filaments: use generic base preset + per-filament overrides.
    const filamentValue = $('filament').value;
    const custom = customFilaments.find(c => '__custom:' + c.id === filamentValue);
    const filamentName = custom ? `__custom:${custom.material}` : filamentValue;
    const filamentOverrides = custom ? [{
      nozzle_temperature: String(custom.nozzle),
      nozzle_temperature_initial_layer: String(custom.nozzle),
      bed_temperature: String(custom.bed),
      filament_type: custom.material.toUpperCase(),
      filament_colour: [custom.color],
    }] : null;
    const processOverrides = custom
      ? { layer_height: String(custom.layer), infill_density: String(custom.infill) }
      : null;

    // Brush mode paints triangles directly; height mode relies on wb export.
    if (multiOn && colorMode === 'brush') {
      for (const o of wb.objects) {
        const assigns = paintState.get(o.id) || [];
        wb.applyPaint(o.id, assigns, paletteArray());
      }
    }

    const slotCountFinal = multiOn ? Math.max(slotCount, colors.length) : 1;
    const payload = {
      objects: wb.exportObjects(),
      vendor: $('vendor').value,
      machine: $('machine').value,
      process: $('process').value,
      filaments: multiOn ? Array.from({ length: slotCountFinal }, () => filamentName) : [filamentName],
      multicolor: multiOn,
      slotCount: slotCountFinal,
      colors,
      overrides: (filamentOverrides || processOverrides)
        ? {
            process: processOverrides,
            filaments: filamentOverrides
              ? Array.from({ length: slotCountFinal }, (_, i) => ({ ...filamentOverrides[0], filament_colour: [colors[i] || custom.color] }))
              : null,
          }
        : undefined,
    };
    const r = await api('/api/slice', { method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify(payload) });
    poll(r.jobId);
  } catch (e) { showError(e.message); }
}

$('sliceBtn').onclick = startSlice;

function poll(id) {
  clearInterval(polling);
  polling = setInterval(async () => {
    try {
      const j = await api('/api/job?id=' + encodeURIComponent(id));
      const pct = Math.max(0, Math.min(100, j.percent || 0));
      $('progressFill').style.width = pct + '%';
      $('progressPct').textContent = Math.round(pct) + '%';
      $('progressText').textContent = j.message || j.state;
      $('mbStatus').textContent = j.state === 'done' ? '切片完成' : (j.state === 'error' ? '切片失败' : '云端切片中…');
      $('mbSub').textContent = (j.message || j.state) + ' · ' + Math.round(pct) + '%';
      if (j.state === 'done') { clearInterval(polling); showResult(j, id); }
      else if (j.state === 'error') { clearInterval(polling); showError(j.error || '切片失败'); }
    } catch (e) { clearInterval(polling); showError(e.message); }
  }, 600);
}

function showError(msg) {
  $('progressWrap').hidden = true;
  $('error').textContent = msg;
  $('error').hidden = false;
  $('mbDownload').hidden = true;
  updateBtn();
  $('mbStatus').textContent = '切片失败';
  $('mbSub').textContent = msg;
}

function showResult(j, id) {
  currentJobId = id;
  if (printPoll) { clearInterval(printPoll); printPoll = null; }
  $('sendStatus').hidden = true;
  $('sendBtn').disabled = false; $('sendBtn').textContent = '发送';
  try { $('sendDevice').value = localStorage.getItem(LS_DEVICE) || ''; } catch {}
  $('progressWrap').hidden = true;
  $('result').hidden = false;
  const s = j.stats || {}, m = j.meta || {};
  const stats = [
    ['打印时间', s.printTimeText || '—'],
    ['层数', s.layers ?? '—'],
    ['耗材长度', s.filamentMm != null ? Math.round(s.filamentMm) + ' mm' : '—'],
    ['耗材重量', s.filamentG != null ? s.filamentG + ' g' : '—'],
    ['模型三角面', m.triangles?.toLocaleString() || '—'],
    ['模型数量', m.objects?.length || 1],
    ['切片耗时', j.timings ? (j.timings.total / 1000).toFixed(1) + ' s' : '—'],
  ];
  $('stats').innerHTML = stats.map(([k, v]) => `<div class="stat"><div class="k">${k}</div><div class="v">${escapeHtml(String(v))}</div></div>`).join('');
  if (j.warnings?.length) {
    $('warnings').innerHTML = j.warnings.slice(0, 5).map(w => escapeHtml(w.message || w.kind)).join('<br>');
    $('warnings').hidden = false;
  } else $('warnings').hidden = true;
  const filename = (m.vendor || 'model') + '_' + (m.machine || 'print').replace(/\s+/g,'_') + '.gcode';
  $('download').href = withShare('/api/download/' + id);
  $('download').download = filename;
  updateBtn();
  $('mbDownload').hidden = false;
  $('mbDownload').href = withShare('/api/download/' + id);
  $('mbDownload').download = filename;
  openSheet('result');
  $('mbStatus').textContent = '切片完成';
  $('mbSub').textContent = (s.printTimeText || '已完成') + ' · ' + (s.layers ?? '—') + ' 层';
}

function setSendStatus(text, kind) {
  $('sendStatus').textContent = text;
  $('sendStatus').className = 'send-status' + (kind ? ' ' + kind : '');
  $('sendStatus').hidden = false;
}

$('sendBtn').onclick = async () => {
  const device = $('sendDevice').value.trim();
  if (!/^[A-Za-z0-9_-]{4,64}$/.test(device)) {
    setSendStatus('设备码需为 4-64 位字母、数字、下划线或连字符', 'err'); return;
  }
  if (!currentJobId) { setSendStatus('切片结果已失效，请重新切片', 'err'); return; }
  try { localStorage.setItem(LS_DEVICE, device); } catch {}
  $('sendBtn').disabled = true; $('sendBtn').textContent = '发送中…';
  setSendStatus('正在加入打印队列…');
  try {
    const r = await api('/api/print/enqueue', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ device, jobId: currentJobId }),
    });
    if (r.error) throw new Error(r.error);
    setSendStatus('已入队 ✓ 等待你电脑上的桥接程序取回（保持桥接程序运行）', 'ok');
    $('sendBtn').textContent = '再次发送';
    watchPrintTask(device, r.taskId);
  } catch (e) {
    setSendStatus('发送失败：' + e.message, 'err');
    $('sendBtn').disabled = false; $('sendBtn').textContent = '重试';
  }
};

function watchPrintTask(device, taskId) {
  if (printPoll) clearInterval(printPoll);
  let ticks = 0;
  printPoll = setInterval(async () => {
    if (++ticks > 360) { clearInterval(printPoll); printPoll = null; return; } // 30 min
    try {
      const s = await api(`/api/print/status?device=${encodeURIComponent(device)}&taskId=${encodeURIComponent(taskId)}`);
      if (s.error) return;
      const MAP = {
        pending: '等待桥接程序取回…', claimed: '桥接程序已领取',
        uploading: '正在上传到打印机…', printing: '已发送，打印机开始打印',
        done: '✓ 已完成发送，打印机开始打印', error: '✕ 发送失败：' + s.message,
      };
      setSendStatus(MAP[s.state] || s.message, s.state === 'done' ? 'ok' : s.state === 'error' ? 'err' : '');
      if (s.state === 'done' || s.state === 'error') {
        clearInterval(printPoll); printPoll = null;
        $('sendBtn').disabled = false;
      }
    } catch {}
  }, 5000);
}

$('again').onclick = () => {
  if (printPoll) { clearInterval(printPoll); printPoll = null; }
  currentJobId = null;
  $('result').hidden = true;
  $('mbDownload').hidden = true;
  wb.clear();
  closeSheet();
};

init();

// ---------- 打印桥接配对向导 ----------
let pairPoll = null;
function closePair() {
  $('pairMask').hidden = true;
  if (pairPoll) { clearInterval(pairPoll); pairPoll = null; }
}
function drawQr(text) {
  const holder = $('pairQr'); holder.innerHTML = '';
  try {
    const qr = window.qrcode(0, 'M');
    qr.addData(text); qr.make();
    const table = document.createElement('table');
    table.style.cssText = 'border:0;cell-spacing:0;cell-padding:0;width:100%;height:100%';
    const n = qr.getModuleCount();
    const cell = 100 / n;
    for (let r = 0; r < n; r++) {
      const tr = document.createElement('tr');
      for (let c = 0; c < n; c++) {
        const td = document.createElement('td');
        td.style.cssText = `width:${cell}%;height:${cell}%;padding:0;border:0;background:${qr.isDark(r, c) ? '#000' : '#fff'}`;
        tr.appendChild(td);
      }
      table.appendChild(tr);
    }
    holder.appendChild(table);
  } catch (e) { holder.innerHTML = '<span style="font-size:11px;color:#9aa5b1">二维码生成失败，请直接复制配对码</span>'; }
}
$('pairOpen').onclick = () => {
  $('pairResult').hidden = true;
  $('pairGen').disabled = false; $('pairGen').textContent = '生成配对码';
  $('pairMask').hidden = false;
};
$('pairClose').onclick = closePair;
$('pairMask').onclick = (e) => { if (e.target === $('pairMask')) closePair(); };
$('pairGen').onclick = async () => {
  $('pairGen').disabled = true; $('pairGen').textContent = '生成中…';
  try {
    const r = await api('/api/pair/create', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cloudUrl: location.origin }),
    });
    const code = r.code;
    $('pairCode').textContent = code;
    $('pairResult').hidden = false;
    $('pairStatus').textContent = '等待桥接程序配对…'; $('pairStatus').className = 'pair-status';
    $('pairGen').textContent = '重新生成'; $('pairGen').disabled = false;
    const cmd = `node bridge.mjs --setup ${code}`;
    drawQr(cmd); // 扫码即得完整命令，可发到电脑上直接运行
    $('pairCopy').onclick = async () => {
      try {
        await navigator.clipboard.writeText(cmd);
        $('pairCopy').textContent = '✓ 已复制';
        setTimeout(() => { $('pairCopy').textContent = '复制配对命令'; }, 1800);
      } catch { $('pairCopy').textContent = cmd; }
    };
    // 轮询配对状态：一旦桥接领取，立即填入设备码
    if (pairPoll) clearInterval(pairPoll);
    let ticks = 0;
    pairPoll = setInterval(async () => {
      if (++ticks > 180) { clearInterval(pairPoll); pairPoll = null; return; } // 15 min
      try {
        const s = await api('/api/pair/status?code=' + encodeURIComponent(code));
        if (s.bound) {
          clearInterval(pairPoll); pairPoll = null;
          $('pairStatus').textContent = '✓ 桥接已配对，设备码已自动填入';
          $('pairStatus').className = 'pair-status ok';
          if (r.device) {
            $('sendDevice').value = r.device;
            try { localStorage.setItem(LS_DEVICE, r.device); } catch {}
          }
        }
      } catch {}
    }, 4000);
  } catch (e) {
    $('pairGen').textContent = '生成失败，重试';
    $('pairGen').disabled = false;
    $('pairStatus').textContent = '生成配对码失败：' + e.message;
    $('pairResult').hidden = false;
  }
};
