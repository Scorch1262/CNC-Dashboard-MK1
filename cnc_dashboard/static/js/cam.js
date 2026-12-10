// CAM-Reiter: STEP laden, ausrichten, Rohteil, Material, Bearbeitungen, Berechnung, G-Code speichern
import { $, $$, api, calc, esc, fmtTime, run, toast } from './api.js';
import { store } from './profiles.js';
import { Viewer } from './viewer.js';

const OPS = [
  { type: 'face', name: 'Planfräsen', tool: 'flat', fields: ['feed', 'plunge', 'rpm', 'doc', 'stepover'],
    help: 'Nimmt den Überstand oben ab, damit die Oberfläche plan ist.' },
  { type: 'rough', name: 'Schruppen', tool: 'flat', fields: ['feed', 'plunge', 'rpm', 'doc', 'stepover', 'allowance', 'maxDepth'],
    checks: [['contourPass', 'Konturgang je Ebene', true], ['ramp', 'Rampe beim Eintauchen ins Material', true]],
    help: 'Räumt das Material Ebene für Ebene aus und lässt das Aufmaß stehen.' },
  { type: 'finish', name: 'Schlichten', tool: 'ball', fields: ['feed', 'plunge', 'rpm', 'stepover', 'allowance', 'direction'],
    help: 'Fährt die Oberfläche zeilenweise ab (3D). Kugelfräser für Rundungen, Schaftfräser für ebene Flächen.' },
  { type: 'contour', name: 'Kontur ausschneiden', tool: 'flat', fields: ['feed', 'plunge', 'rpm', 'doc', 'overcut', 'tabs_count', 'tabs_width', 'tabs_height'],
    checks: [['conventional', 'Gegenlauf statt Gleichlauf', false]],
    help: 'Schneidet das Teil inkl. Durchbrüchen aus. Haltestege halten es im Rohteil fest. Opferplatte unterlegen!' },
];
const LABEL = {
  feed: 'Vorschub (mm/min)', plunge: 'Eintauchen (mm/min)', rpm: 'Drehzahl (U/min)', doc: 'Zustellung (mm)',
  stepover: 'Bahnabstand (mm)', allowance: 'Aufmaß (mm)', maxDepth: 'Max. Tiefe (0 = alles)', overcut: 'Durchstich (mm)',
  tabs_count: 'Haltestege', tabs_width: 'Stegbreite (mm)', tabs_height: 'Steghöhe (mm)', direction: 'Richtung',
};

const S = { file: null, part: null, positions: null, up: '+Z', rot: 0, result: null, busy: false, ops: {}, stale: false, partVisible: true };
let worker, viewer, ctx, seq = 0;
const pending = new Map();

function call(cmd, data = {}, transfer = [], onProgress) {
  const id = ++seq;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject, onProgress });
    worker.postMessage({ id, cmd, ...data }, transfer);
  });
}

function startWorker() {
  worker = new Worker('/static/js/cam-worker.js?v=' + document.body.dataset.version);
  worker.onmessage = (e) => {
    const m = e.data, p = pending.get(m.id);
    if (!p) return;
    if (m.progress !== undefined) { p.onProgress && p.onProgress(m.progress, m.text); return; }
    pending.delete(m.id);
    m.ok ? p.resolve(m) : p.reject(new Error(m.error));
  };
  worker.onerror = (e) => { for (const p of pending.values()) p.reject(new Error(e.message || 'Fehler im CAM-Rechenkern')); pending.clear(); };
}

const mat = () => store.materials.find((m) => m.id === $('#cam-mat').value);
const toolById = (id) => store.tools.find((t) => t.id === id);
const val = (id) => parseFloat($(id).value);

export function initCam(context) {
  ctx = context;
  startWorker();
  viewer = new Viewer($('#cam-view'));
  viewer.setGrid(300, 180);
  viewer.fit('iso', [0, 0, -20, 120, 80, 0]);

  const drop = $('#cam-drop');
  drop.addEventListener('click', () => $('#cam-file').click());
  $('#cam-file').addEventListener('change', (e) => e.target.files[0] && loadFile(e.target.files[0]));
  ['dragenter', 'dragover'].forEach((ev) => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.add('over'); }));
  ['dragleave', 'drop'].forEach((ev) => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.remove('over'); }));
  drop.addEventListener('drop', (e) => e.dataTransfer.files[0] && loadFile(e.dataTransfer.files[0]));
  // Datei auch irgendwo im CAM-Reiter fallen lassen
  $('#tab-cam').addEventListener('dragover', (e) => e.preventDefault());
  $('#tab-cam').addEventListener('drop', (e) => { e.preventDefault(); if (e.dataTransfer.files[0]) loadFile(e.dataTransfer.files[0]); });

  $$('#cam-up [data-up]').forEach((b) => b.addEventListener('click', () => { S.up = b.dataset.up; chips('#cam-up', b); prepare(true); }));
  $$('#cam-rot [data-rot]').forEach((b) => b.addEventListener('click', () => { S.rot = +b.dataset.rot; chips('#cam-rot', b); prepare(true); }));
  ['#st-x', '#st-y', '#st-z', '#st-top', '#cam-origin', '#cam-res'].forEach((s) => $(s).addEventListener('change', () => { markStale(); drawScene(); }));
  $('#st-fit').addEventListener('click', () => { fitStock(); drawScene(); markStale(); });
  $('#cam-mat').addEventListener('change', () => { matNote(); for (const o of OPS) applyDefaults(o.type); markStale(); });
  $('#cam-calc').addEventListener('click', compute);
  $$('[data-cview]').forEach((b) => b.addEventListener('click', () => viewer.fit(b.dataset.cview)));
  $('#cam-toggle-part').addEventListener('click', () => { S.partVisible = !S.partVisible; viewer.setPartVisible(S.partVisible); });
  $('#cam-files').addEventListener('click', onFileAction);
  $('#cam-pathsel').addEventListener('click', (e) => {
    const b = e.target.closest('[data-ps]');
    if (!b || !S.result) return;
    $$('#cam-pathsel .chip').forEach((c) => c.classList.toggle('on', c === b));
    const i = +b.dataset.ps;
    viewer.setPathRange(i < 0 ? null : S.result.files[i].range);
  });

  buildOps();
  window.addEventListener('profiles-changed', () => { fillMaterials(); refreshToolSelects(); });
}

function chips(sel, on) { $$(sel + ' .chip').forEach((c) => c.classList.toggle('on', c === on)); }

function fillMaterials() {
  const sel = $('#cam-mat');
  const cur = sel.value || localStorage.getItem('cam-mat') || 'm-mdf';
  const cats = [...new Set(store.materials.map((m) => m.category))];
  sel.innerHTML = cats.map((c) => `<optgroup label="${esc(c)}">${store.materials.filter((m) => m.category === c)
    .map((m) => `<option value="${m.id}">${esc(m.name)}${m.builtin ? '' : ' ★'}</option>`).join('')}</optgroup>`).join('');
  sel.value = store.materials.some((m) => m.id === cur) ? cur : (store.materials[0] || {}).id;
  matNote();
}

function matNote() {
  const m = mat();
  try { localStorage.setItem('cam-mat', $('#cam-mat').value); } catch (e) { /* ohne Speicher */ }
  $('#cam-mat-note').textContent = m ? (m.note || '') : '';
}

/* ---------------------------------------------------------- Bearbeitungen */
function buildOps() {
  $('#cam-ops').innerHTML = OPS.map((o, n) => `
    <div class="op" data-op="${o.type}">
      <div class="op-h"><input type="checkbox" data-en="${o.type}"><span class="n">${n + 1}</span><span class="t">${o.name}</span>
        <span class="grow"></span><span class="badge" data-tbadge="${o.type}"></span></div>
      <div class="op-b">
        <div class="help">${o.help}</div>
        <label class="f">Werkzeug<select data-tool="${o.type}"></select></label>
        <div class="grid2">${o.fields.map((f) => f === 'direction'
          ? `<label class="f">${LABEL[f]}<select data-f="${f}"><option value="x">entlang X</option><option value="y">entlang Y</option><option value="xy">X und Y (kreuz)</option></select></label>`
          : `<label class="f">${LABEL[f]}<input type="number" data-f="${f}" step="any" min="0"></label>`).join('')}</div>
        ${(o.checks || []).map(([k, l, d]) => `<label class="chk"><input type="checkbox" data-c="${k}" ${d ? 'checked' : ''}>${l}</label>`).join('')}
        <div class="row"><button class="btn sm" data-reset="${o.type}">Werte aus Materialprofil</button></div>
      </div>
    </div>`).join('');
  for (const o of OPS) {
    const el = $(`[data-op="${o.type}"]`);
    const en = el.querySelector('[data-en]');
    en.checked = o.type !== 'face';
    el.classList.toggle('on', en.checked);
    en.addEventListener('change', () => { el.classList.toggle('on', en.checked); markStale(); });
    el.querySelector('.op-h').addEventListener('click', (e) => { if (e.target !== en) { en.checked = !en.checked; en.dispatchEvent(new Event('change')); } });
    el.querySelector('[data-tool]').addEventListener('change', () => { applyDefaults(o.type); markStale(); });
    el.querySelector('[data-reset]').addEventListener('click', () => { applyDefaults(o.type); markStale(); });
    el.querySelectorAll('[data-f],[data-c]').forEach((i) => i.addEventListener('change', markStale));
  }
}

function refreshToolSelects() {
  for (const o of OPS) {
    const sel = $(`[data-tool="${o.type}"]`);
    const cur = sel.value;
    sel.innerHTML = store.tools.map((t) => `<option value="${t.id}">${esc(t.name)}</option>`).join('');
    if (store.tools.some((t) => t.id === cur)) sel.value = cur;
    else {
      const pref = store.tools.find((t) => t.type === o.tool && Math.abs(t.diameter - 3.175) < 0.01) || store.tools.find((t) => t.type === o.tool) || store.tools[0];
      if (pref) sel.value = pref.id;
    }
    applyDefaults(o.type);
  }
}

function applyDefaults(type) {
  const el = $(`[data-op="${type}"]`);
  const tool = toolById(el.querySelector('[data-tool]').value);
  const m = mat();
  el.querySelector('[data-tbadge]').textContent = tool ? `Ø${tool.diameter}` : '';
  const v = calc(m, tool, store.settings);
  if (!v || !tool) return;
  const D = tool.diameter;
  const r2 = (x) => Math.round(x * 100) / 100;
  const set = {
    face: { feed: v.feed, plunge: v.plunge, rpm: v.rpm, doc: r2(Math.min(v.doc, 1)), stepover: r2(0.6 * D) },
    rough: { feed: v.feed, plunge: v.plunge, rpm: v.rpm, doc: v.doc, stepover: v.stepover, allowance: v.allowance, maxDepth: 0 },
    finish: { feed: v.feed, plunge: v.plunge, rpm: v.rpm, stepover: v.finish, allowance: 0, direction: 'x' },
    contour: { feed: Math.max(10, Math.round(v.feed * 0.8 / 10) * 10), plunge: v.plunge, rpm: v.rpm, doc: v.doc, overcut: 0.2,
      tabs_count: 4, tabs_width: r2(Math.max(3, D * 1.2)), tabs_height: r2(Math.min(1.5, Math.max(0.5, (val('#st-z') || 6) / 4))) },
  }[type];
  for (const [k, x] of Object.entries(set)) { const i = el.querySelector(`[data-f="${k}"]`); if (i) i.value = x; }
}

function opParams() {
  return OPS.map((o) => {
    const el = $(`[data-op="${o.type}"]`);
    const p = { type: o.type, enabled: el.querySelector('[data-en]').checked, tool: toolById(el.querySelector('[data-tool]').value) };
    el.querySelectorAll('[data-f]').forEach((i) => { p[i.dataset.f] = i.tagName === 'SELECT' ? i.value : parseFloat(i.value); });
    el.querySelectorAll('[data-c]').forEach((i) => { p[i.dataset.c] = i.checked; });
    if (o.type === 'contour') p.tabs = { count: p.tabs_count, width: p.tabs_width, height: p.tabs_height };
    return p;
  });
}

/* ---------------------------------------------------------- Datei + Ausrichtung */
async function loadFile(file) {
  if (S.busy) return;
  const ext = file.name.split('.').pop().toLowerCase();
  if (!['stp', 'step', 'igs', 'iges', 'stl', 'brep'].includes(ext)) return toast('Bitte eine STEP-Datei (.stp/.step) wählen', 'err');
  S.busy = true;
  setProg(1, 'Lese ' + file.name + ' …');
  try {
    const buf = await file.arrayBuffer();
    const r = await call('load', { name: file.name, buffer: buf }, [buf], setProg);
    S.file = { name: file.name, size: file.size, tris: r.triangles, bbox: r.bbox };
    const b = r.bbox;
    $('#cam-fileinfo').innerHTML = `<span class="k">Datei</span><span class="v">${esc(file.name)}</span>
      <span class="k">Dreiecke</span><span class="v">${r.triangles.toLocaleString('de-DE')}</span>
      <span class="k">Modellmaße</span><span class="v">${(b[3] - b[0]).toFixed(1)} × ${(b[4] - b[1]).toFixed(1)} × ${(b[5] - b[2]).toFixed(1)} mm</span>`;
    $('#cam-fileinfo').classList.remove('hidden');
    S.busy = false;
    await prepare(true);
    setProg(null);
    $('#cam-empty').classList.add('hidden');
  } catch (e) {
    S.busy = false;
    setProg(null);
    toast(e.message, 'err');
  }
}

async function prepare(refit) {
  if (!S.file) return;
  const r = await call('prepare', { up: S.up, rotZ: S.rot });
  S.part = { w: r.w, d: r.d, h: r.h };
  S.positions = r.positions;
  $('#cam-partdim').innerHTML = `<span class="k">Teil (ausgerichtet)</span><span class="v">${r.w.toFixed(2)} × ${r.d.toFixed(2)} × ${r.h.toFixed(2)} mm</span>`;
  if (refit) fitStock();
  clearResult();
  drawScene(true);
  $('#cam-calc').disabled = false;
}

function fitStock() {
  if (!S.part) return;
  const m = Math.max(0, val('#st-margin') || 0);
  const top = Math.max(0, val('#st-top') || 0);
  $('#st-x').value = Math.ceil((S.part.w + 2 * m) * 2) / 2;
  $('#st-y').value = Math.ceil((S.part.d + 2 * m) * 2) / 2;
  $('#st-z').value = Math.ceil((S.part.h + top) * 10) / 10;
  applyDefaults('contour');
}

function stock() {
  return { x: val('#st-x'), y: val('#st-y'), z: val('#st-z'), top: Math.max(0, val('#st-top') || 0) };
}

function drawScene(refit) {
  const st = stock();
  if (!(st.x > 0 && st.y > 0 && st.z > 0)) return;
  viewer.setStock(st.x, st.y, st.z);
  if (S.part) viewer.setPart(S.positions, (st.x - S.part.w) / 2, (st.y - S.part.d) / 2, -st.top);
  const c = $('#cam-origin').value === 'center';
  viewer.setOrigin(c ? st.x / 2 : 0, c ? st.y / 2 : 0, 0);
  viewer.setPartVisible(S.partVisible);
  if (refit) viewer.fit('iso');
}

/* ---------------------------------------------------------- Berechnen */
function setProg(p, t) {
  const bar = $('#cam-prog');
  if (p === null) { bar.classList.add('hidden'); $('#cam-prog-t').textContent = ''; return; }
  bar.classList.remove('hidden');
  bar.firstElementChild.style.width = Math.max(1, Math.min(100, p)) + '%';
  if (t) $('#cam-prog-t').textContent = t;
}

function markStale() {
  if (S.result && !S.stale) {
    S.stale = true;
    $('#cam-files').insertAdjacentHTML('afterbegin', '<div class="warnbox" id="cam-stale">Einstellungen geändert – bitte neu berechnen.</div>');
    $$('#cam-files [data-fa]').forEach((b) => (b.disabled = true));
  }
}

function clearResult() {
  S.result = null; S.stale = false;
  $('#cam-files').innerHTML = ''; $('#cam-warn').innerHTML = ''; $('#cam-stats').textContent = ''; $('#cam-pathsel').innerHTML = '';
  viewer.setPaths(null, null);
}

async function compute() {
  if (S.busy || !S.part) return;
  const st = stock();
  if (!(st.x > 0 && st.y > 0 && st.z > 0)) return toast('Bitte gültige Rohteilmaße eingeben', 'err');
  const ops = opParams();
  for (const o of ops.filter((x) => x.enabled)) {
    if (!o.tool) return toast('Werkzeug fehlt', 'err');
    for (const k of ['feed', 'plunge', 'rpm', 'stepover']) if (k in o && !(o[k] > 0)) return toast(`${OPS.find((x) => x.type === o.type).name}: ${LABEL[k]} fehlt`, 'err');
    if ('doc' in o && !(o.doc > 0)) return toast('Zustellung muss größer 0 sein', 'err');
  }
  const s = store.settings;
  const m = mat();
  const params = {
    version: 'v' + document.body.dataset.version, partName: S.file.name, materialName: m ? m.name : '-',
    origin: $('#cam-origin').value, safeZ: s.safe_z || 5, res: val('#cam-res') || 0, stock: st, ops,
    machine: { max_feed_xy: s.max_feed_xy, max_rpm: s.max_rpm, s_max: s.s_max, spindle_delay: s.spindle_delay },
  };
  S.busy = true;
  $('#cam-calc').disabled = true;
  clearResult();
  setProg(1, 'Starte Berechnung …');
  try {
    const r = await call('cam', { params }, [], setProg);
    S.result = r.result;
    S.result.meta = { material: m ? m.name : '', stock: st };
    showResult();
  } catch (e) {
    $('#cam-warn').innerHTML = `<div class="errbox">${esc(e.message)}</div>`;
  } finally {
    S.busy = false;
    $('#cam-calc').disabled = false;
    setProg(null);
  }
}

function showResult() {
  const r = S.result;
  viewer.setPaths(r.preview.cut, r.preview.rapid);
  $('#cam-pathsel').innerHTML = r.files.length > 1 ? `<button class="chip on" data-ps="-1">Alle Wege</button>` +
    r.files.map((f, i) => `<button class="chip" data-ps="${i}">${i + 1}: ${esc(f.ops.join(' + '))}</button>`).join('') : '';
  $('#cam-stats').textContent = `${r.files.length} Datei(en) · ≈ ${fmtTime(r.seconds)} · Raster ${r.res} mm · ${r.ms} ms`;
  $('#cam-warn').innerHTML = r.warnings.length ? `<div class="warnbox"><ul>${r.warnings.map((w) => `<li>${esc(w)}</li>`).join('')}</ul></div>` : '';
  $('#cam-files').innerHTML = (r.files.length > 1 ? `<div class="help">Mehrere Werkzeuge → je Werkzeug eine Datei. Nach jedem Werkzeugwechsel Z neu antasten.</div>` : '') +
    r.files.map((f, i) => `<div class="file">
      <div><div class="nm">${esc(f.name)}</div><div class="small muted">${esc(f.tool)} · ${f.ops.join(', ')}</div>
        <div class="small mono">≈ ${fmtTime(f.seconds)} · ${f.lines.toLocaleString('de-DE')} Zeilen · ${(f.cutLength / 1000).toFixed(1)} m Fräsweg</div></div>
      <div style="display:flex;flex-direction:column;gap:4px">
        <button class="btn sm primary" data-fa="send-load" data-i="${i}">Zur Fräse + laden</button>
        <button class="btn sm teal" data-fa="send" data-i="${i}">Nur speichern</button>
        <button class="btn sm" data-fa="dl" data-i="${i}">Download</button></div></div>`).join('') +
    (r.files.length > 1 ? '<div class="row" style="margin-top:8px"><button class="btn sm teal" data-fa="send-all">Alle auf der Fräse speichern</button></div>' : '');
}

async function saveFile(f) {
  const meta = { tool: f.tool, material: S.result.meta.material, ops: f.ops, seconds: f.seconds, stock: S.result.meta.stock, source: S.file.name };
  const r = await api('/api/jobs', { body: { name: f.name, gcode: f.gcode, meta } });
  return r.name;
}

async function onFileAction(e) {
  const b = e.target.closest('[data-fa]');
  if (!b || !S.result) return;
  const f = S.result.files[+b.dataset.i];
  if (b.dataset.fa === 'dl') {
    const url = URL.createObjectURL(new Blob([f.gcode], { type: 'text/plain' }));
    const a = Object.assign(document.createElement('a'), { href: url, download: f.name });
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
  } else if (b.dataset.fa === 'send') {
    const n = await run(() => saveFile(f));
    if (n) { toast(`Gespeichert: ${n}`); ctx.loadJobs(); }
  } else if (b.dataset.fa === 'send-all') {
    for (const x of S.result.files) if (!(await run(() => saveFile(x)))) return;
    toast(`${S.result.files.length} Dateien gespeichert`);
    ctx.loadJobs();
  } else if (b.dataset.fa === 'send-load') {
    const n = await run(() => saveFile(f));
    if (!n) return;
    await ctx.loadJobs();
    if (await ctx.loadJob(n)) ctx.showTab('control');
  }
}
