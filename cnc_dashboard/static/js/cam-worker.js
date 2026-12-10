/* CNC-Dashboard-MK1 – CAM-Rechenkern (läuft als Web-Worker im Browser).
 *
 * STEP/IGES → Dreiecksnetz (OpenCascade über occt-import-js, WebAssembly)
 * Netz → Höhenkarte (2,5D/3D von oben) → Werkzeugwege:
 *   face    Planfräsen der Rohteil-Oberseite
 *   rough   Schruppen in Z-Ebenen (Zeilen + Konturgang, Aufmaß, Rampe)
 *   finish  Schlichten (Zeilen, Drop-Cutter für Schaft-, Kugel- und V-Fräser)
 *   contour Ausschneiden entlang der Außenkontur inkl. Bohrungen, mit Haltestegen
 * Koordinaten intern: Rohteil vorne links = (0,0), Oberkante Rohteil = Z0.
 */
'use strict';

let occtPromise = null;
function getOcct() {
  if (!occtPromise) {
    importScripts(new URL('../vendor/occt-import-js.js', self.location.href).href);
    occtPromise = self.occtimportjs({ locateFile: (f) => new URL('../vendor/' + f, self.location.href).href });
  }
  return occtPromise;
}

let RAW = null;   // Dreiecke im Modellsystem (Float32Array, 9 Werte je Dreieck)
let PART = null;  // ausgerichtet: { tri, w, d, h }

self.onmessage = async (ev) => {
  const m = ev.data;
  const id = m.id;
  const progress = (p, text) => self.postMessage({ id, progress: p, text });
  try {
    if (m.cmd === 'load') {
      const ext = m.name.split('.').pop().toLowerCase();
      RAW = ext === 'stl' ? parseSTL(m.buffer) : await parseOCCT(m.buffer, ext, progress);
      if (!RAW || RAW.length < 9) throw new Error('Keine Geometrie in der Datei gefunden');
      PART = null;
      self.postMessage({ id, ok: true, triangles: RAW.length / 9, bbox: bbox(RAW) });
    } else if (m.cmd === 'prepare') {
      if (!RAW) throw new Error('Kein Modell geladen');
      PART = orient(RAW, m.up || '+Z', m.rotZ || 0);
      const copy = PART.tri.slice();
      self.postMessage({ id, ok: true, w: PART.w, d: PART.d, h: PART.h, positions: copy }, [copy.buffer]);
    } else if (m.cmd === 'cam') {
      if (!PART) throw new Error('Kein Modell vorbereitet');
      const res = runCam(m.params, progress);
      self.postMessage({ id, ok: true, result: res }, [res.preview.cut.buffer, res.preview.rapid.buffer]);
    }
  } catch (e) {
    self.postMessage({ id, ok: false, error: (e && e.message) || String(e) });
  }
};

/* ============================================================ Dateien lesen */
async function parseOCCT(buf, ext, progress) {
  progress(5, 'Lade STEP-Kern (OpenCascade) …');
  const occt = await getOcct();
  progress(30, 'Lese und vernetze Geometrie …');
  const params = { linearUnit: 'millimeter', linearDeflectionType: 'bounding_box_ratio',
    linearDeflection: 0.0006, angularDeflection: 0.3 };
  const data = new Uint8Array(buf);
  let r;
  if (ext === 'stp' || ext === 'step') r = occt.ReadStepFile(data, params);
  else if (ext === 'igs' || ext === 'iges') r = occt.ReadIgesFile(data, params);
  else if (ext === 'brep' || ext === 'brp') r = occt.ReadBrepFile(data, params);
  else throw new Error('Dateiformat nicht unterstützt: .' + ext + ' (erlaubt: STEP, STP, IGES, STL)');
  if (!r || !r.success) throw new Error('Datei konnte nicht gelesen werden – ist es eine gültige STEP-Datei?');
  let n = 0;
  for (const mesh of r.meshes) n += mesh.index.array.length;
  const out = new Float32Array(n * 3);
  let o = 0;
  for (const mesh of r.meshes) {
    const p = mesh.attributes.position.array;
    const idx = mesh.index.array;
    for (let k = 0; k < idx.length; k++) {
      const v = idx[k] * 3;
      out[o++] = p[v]; out[o++] = p[v + 1]; out[o++] = p[v + 2];
    }
  }
  progress(90, 'Geometrie gelesen');
  return out;
}

function parseSTL(buf) {
  const dv = new DataView(buf);
  if (buf.byteLength >= 84) {
    const n = dv.getUint32(80, true);
    if (84 + n * 50 === buf.byteLength) {
      const out = new Float32Array(n * 9);
      for (let i = 0; i < n; i++) {
        const b = 84 + i * 50 + 12;
        for (let k = 0; k < 9; k++) out[i * 9 + k] = dv.getFloat32(b + k * 4, true);
      }
      return out;
    }
  }
  const txt = new TextDecoder().decode(new Uint8Array(buf));
  const re = /vertex\s+([-+\d.eE]+)\s+([-+\d.eE]+)\s+([-+\d.eE]+)/g;
  const v = [];
  let m;
  while ((m = re.exec(txt))) v.push(+m[1], +m[2], +m[3]);
  return new Float32Array(v.length - (v.length % 9) ? v.slice(0, v.length - (v.length % 9)) : v);
}

function bbox(t) {
  const b = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
  for (let i = 0; i < t.length; i += 3) {
    for (let k = 0; k < 3; k++) {
      if (t[i + k] < b[k]) b[k] = t[i + k];
      if (t[i + k] > b[k + 3]) b[k + 3] = t[i + k];
    }
  }
  return b;
}

const ORIENT = {
  '+Z': (x, y, z) => [x, y, z], '-Z': (x, y, z) => [x, -y, -z],
  '+X': (x, y, z) => [-z, y, x], '-X': (x, y, z) => [z, y, -x],
  '+Y': (x, y, z) => [x, -z, y], '-Y': (x, y, z) => [x, z, -y],
};

function orient(raw, up, rotZ) {
  const f = ORIENT[up] || ORIENT['+Z'];
  const a = (rotZ || 0) * Math.PI / 180, c = Math.cos(a), s = Math.sin(a);
  const t = new Float32Array(raw.length);
  for (let i = 0; i < raw.length; i += 3) {
    const [x, y, z] = f(raw[i], raw[i + 1], raw[i + 2]);
    t[i] = x * c - y * s; t[i + 1] = x * s + y * c; t[i + 2] = z;
  }
  const b = bbox(t);
  for (let i = 0; i < t.length; i += 3) { t[i] -= b[0]; t[i + 1] -= b[1]; t[i + 2] -= b[5]; }
  return { tri: t, w: b[3] - b[0], d: b[4] - b[1], h: b[5] - b[2] };
}

/* ============================================================ Raster-Grundlagen */
class Grid {
  constructor(x0, y0, res, nx, ny) { Object.assign(this, { x0, y0, res, nx, ny }); }
  x(i) { return this.x0 + i * this.res; }
  y(j) { return this.y0 + j * this.res; }
  i(x) { return Math.round((x - this.x0) / this.res); }
  j(y) { return Math.round((y - this.y0) / this.res); }
}

function rasterize(H, g, tri, ox, oy, oz, zMin) {
  const { nx, ny, res, x0, y0 } = g;
  const put = (x, y, z) => {
    const i = Math.round((x - x0) / res), j = Math.round((y - y0) / res);
    if (i >= 0 && j >= 0 && i < nx && j < ny) { const k = j * nx + i; if (z > H[k]) H[k] = z; }
  };
  for (let t = 0; t < tri.length; t += 9) {
    const ax = tri[t] + ox, ay = tri[t + 1] + oy, az = Math.max(zMin, tri[t + 2] + oz);
    const bx = tri[t + 3] + ox, by = tri[t + 4] + oy, bz = Math.max(zMin, tri[t + 5] + oz);
    const cx = tri[t + 6] + ox, cy = tri[t + 7] + oy, cz = Math.max(zMin, tri[t + 8] + oz);
    // Kanten abtasten (erfasst auch senkrechte Wände und schmale Stege)
    for (const [px, py, pz, qx, qy, qz] of [[ax, ay, az, bx, by, bz], [bx, by, bz, cx, cy, cz], [cx, cy, cz, ax, ay, az]]) {
      const n = Math.max(1, Math.ceil(Math.hypot(qx - px, qy - py) / (res * 0.5)));
      for (let s = 0; s <= n; s++) { const u = s / n; put(px + (qx - px) * u, py + (qy - py) * u, pz + (qz - pz) * u); }
    }
    const den = (by - cy) * (ax - cx) + (cx - bx) * (ay - cy);
    if (Math.abs(den) < 1e-12) continue;
    const i0 = Math.max(0, Math.ceil((Math.min(ax, bx, cx) - x0) / res));
    const i1 = Math.min(nx - 1, Math.floor((Math.max(ax, bx, cx) - x0) / res));
    const j0 = Math.max(0, Math.ceil((Math.min(ay, by, cy) - y0) / res));
    const j1 = Math.min(ny - 1, Math.floor((Math.max(ay, by, cy) - y0) / res));
    for (let j = j0; j <= j1; j++) {
      const y = y0 + j * res;
      for (let i = i0; i <= i1; i++) {
        const x = x0 + i * res;
        const l1 = ((by - cy) * (x - cx) + (cx - bx) * (y - cy)) / den;
        const l2 = ((cy - ay) * (x - cx) + (ax - cx) * (y - cy)) / den;
        const l3 = 1 - l1 - l2;
        if (l1 < -1e-6 || l2 < -1e-6 || l3 < -1e-6) continue;
        const z = l1 * az + l2 * bz + l3 * cz;
        const k = j * nx + i;
        if (z > H[k]) H[k] = z;
      }
    }
  }
}

/* Euklidische Distanztransformation (Felzenszwalb) – Abstand² in Zellen zur nächsten markierten Zelle */
function edt(mask, nx, ny) {
  const INF = 1e20;
  const n = Math.max(nx, ny);
  const f = new Float64Array(n), d = new Float64Array(n), z = new Float64Array(n + 1);
  const v = new Int32Array(n);
  const out = new Float32Array(nx * ny);
  const dt = (len) => {
    let k = 0; v[0] = 0; z[0] = -INF; z[1] = INF;
    for (let q = 1; q < len; q++) {
      let s = ((f[q] + q * q) - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]);
      while (s <= z[k]) { k--; s = ((f[q] + q * q) - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]); }
      k++; v[k] = q; z[k] = s; z[k + 1] = INF;
    }
    k = 0;
    for (let q = 0; q < len; q++) { while (z[k + 1] < q) k++; d[q] = (q - v[k]) * (q - v[k]) + f[v[k]]; }
  };
  for (let i = 0; i < nx; i++) {
    for (let j = 0; j < ny; j++) f[j] = mask[j * nx + i] ? 0 : INF;
    dt(ny);
    for (let j = 0; j < ny; j++) out[j * nx + i] = d[j];
  }
  for (let j = 0; j < ny; j++) {
    const o = j * nx;
    for (let i = 0; i < nx; i++) f[i] = out[o + i];
    dt(nx);
    for (let i = 0; i < nx; i++) out[o + i] = d[i];
  }
  return out;
}

/* Marching Squares: geschlossene Linien bei F = 0; "innen" (F >= 0) liegt links der Laufrichtung.
 * Mit F = freier Bereich für den Fräsermittelpunkt liegt das Material rechts → Gleichlauf (M3). */
const MS = [[], [[0, 3]], [[1, 0]], [[1, 3]], [[2, 1]], null, [[2, 0]], [[2, 3]],
  [[3, 2]], [[0, 2]], null, [[1, 2]], [[3, 1]], [[0, 1]], [[3, 0]], []];

function contours(F, g) {
  const { nx, ny, res, x0, y0 } = g;
  const next = new Map(), pts = new Map();
  const ept = (e, i, j) => {
    let id, x, y, t;
    if (e === 0) { const a = F[j * nx + i], b = F[j * nx + i + 1]; t = a / (a - b); id = (j * nx + i) * 2; x = i + t; y = j; }
    else if (e === 1) { const a = F[j * nx + i + 1], b = F[(j + 1) * nx + i + 1]; t = a / (a - b); id = (j * nx + i + 1) * 2 + 1; x = i + 1; y = j + t; }
    else if (e === 2) { const a = F[(j + 1) * nx + i], b = F[(j + 1) * nx + i + 1]; t = a / (a - b); id = ((j + 1) * nx + i) * 2; x = i + t; y = j + 1; }
    else { const a = F[j * nx + i], b = F[(j + 1) * nx + i]; t = a / (a - b); id = (j * nx + i) * 2 + 1; x = i; y = j + t; }
    if (!pts.has(id)) pts.set(id, [x0 + x * res, y0 + y * res]);
    return id;
  };
  for (let j = 0; j < ny - 1; j++) {
    for (let i = 0; i < nx - 1; i++) {
      const a = F[j * nx + i] >= 0, b = F[j * nx + i + 1] >= 0, c = F[(j + 1) * nx + i + 1] >= 0, d = F[(j + 1) * nx + i] >= 0;
      const cs = (a ? 1 : 0) | (b ? 2 : 0) | (c ? 4 : 0) | (d ? 8 : 0);
      if (cs === 0 || cs === 15) continue;
      let segs = MS[cs];
      if (segs === null) {
        const ctr = (F[j * nx + i] + F[j * nx + i + 1] + F[(j + 1) * nx + i + 1] + F[(j + 1) * nx + i]) >= 0;
        if (cs === 5) segs = ctr ? [[0, 1], [2, 3]] : [[0, 3], [2, 1]];
        else segs = ctr ? [[3, 0], [1, 2]] : [[1, 0], [3, 2]];
      }
      for (const [s, e] of segs) next.set(ept(s, i, j), ept(e, i, j));
    }
  }
  const loops = [];
  const seen = new Set();
  for (const start of next.keys()) {
    if (seen.has(start)) continue;
    const loop = [];
    let cur = start, guard = 0;
    while (cur !== undefined && !seen.has(cur) && guard++ < 5e6) {
      seen.add(cur);
      loop.push(pts.get(cur));
      cur = next.get(cur);
    }
    if (cur === start && loop.length >= 3) loops.push(loop);
  }
  return loops;
}

function simplify(pts, tol, closed) {
  if (pts.length < 3) return pts.slice();
  const src = closed ? pts.concat([pts[0]]) : pts;
  const keep = new Uint8Array(src.length);
  keep[0] = keep[src.length - 1] = 1;
  const stack = [[0, src.length - 1]];
  while (stack.length) {
    const [a, b] = stack.pop();
    const [ax, ay] = src[a], [bx, by] = src[b];
    const dx = bx - ax, dy = by - ay, L = Math.hypot(dx, dy) || 1e-12;
    let best = -1, bi = -1;
    for (let k = a + 1; k < b; k++) {
      const d = L < 1e-9 ? Math.hypot(src[k][0] - ax, src[k][1] - ay) : Math.abs(dy * src[k][0] - dx * src[k][1] + bx * ay - by * ax) / L;
      if (d > best) { best = d; bi = k; }
    }
    if (best > tol) { keep[bi] = 1; stack.push([a, bi], [bi, b]); }
  }
  const out = [];
  for (let k = 0; k < src.length - (closed ? 1 : 0); k++) if (keep[k]) out.push(src[k]);
  return out;
}

const area = (p) => { let a = 0; for (let i = 0, j = p.length - 1; i < p.length; j = i++) a += (p[j][0] * p[i][1] - p[i][0] * p[j][1]); return a / 2; };
const loopLen = (p) => { let l = 0; for (let i = 0; i < p.length; i++) { const q = p[(i + 1) % p.length]; l += Math.hypot(q[0] - p[i][0], q[1] - p[i][1]); } return l; };
function inside(pt, poly) {
  let c = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i], [xj, yj] = poly[j];
    if ((yi > pt[1]) !== (yj > pt[1]) && pt[0] < (xj - xi) * (pt[1] - yi) / (yj - yi) + xi) c = !c;
  }
  return c;
}

/* ============================================================ Werkzeugweg */
class Path {
  constructor(safe) { this.m = []; this.safe = safe; this.x = NaN; this.y = NaN; this.z = safe; this.f = 0; }
  rapid(x, y, z) { this.m.push(0, x, y, z, 0); this.x = x; this.y = y; this.z = z; }
  feed(x, y, z, f) {
    if (Math.abs(x - this.x) < 1e-4 && Math.abs(y - this.y) < 1e-4 && Math.abs(z - this.z) < 1e-4) return;
    this.m.push(1, x, y, z, f); this.x = x; this.y = y; this.z = z;
  }
  retract() { if (this.z < this.safe - 1e-6) this.rapid(this.x, this.y, this.safe); }
  /* sicher zur Position fahren, im Eilgang bis zClear, dann mit Eintauchvorschub auf zCut */
  goTo(x, y, zClear, zCut, plunge) {
    const near = Math.abs(x - this.x) < 1e-4 && Math.abs(y - this.y) < 1e-4;
    if (!near) { this.retract(); this.rapid(x, y, this.safe); }
    if (zClear < this.z) this.rapid(x, y, zClear);
    this.feed(x, y, zCut, plunge);
  }
  comment(text) { this.m.push(2, text, 0, 0, 0); }
}

function toolProfile(tool) {
  const r = tool.diameter / 2;
  if (tool.type === 'ball') return { r, prof: (d) => r - Math.sqrt(Math.max(0, r * r - d * d)) };
  if (tool.type === 'vbit') {
    const half = Math.max(1, tool.angle || 60) / 2 * Math.PI / 180;
    const tip = (tool.tip || 0) / 2;
    const reach = Math.min(r, tip + Math.max(0.5, tool.cut_length || 3) * Math.tan(half));
    return { r: reach, prof: (d) => (d <= tip ? 0 : (d - tip) / Math.tan(half)) };
  }
  return { r, prof: () => 0 };
}

/* ============================================================ CAM */
function runCam(P, progress) {
  const t0 = performance.now();
  const warn = [];
  const sx = +P.stock.x, sy = +P.stock.y, sz = +P.stock.z, top = Math.max(0, +P.stock.top || 0);
  const ox = (sx - PART.w) / 2 + (+P.stock.offX || 0), oy = (sy - PART.d) / 2 + (+P.stock.offY || 0);
  if (ox < -1e-6 || oy < -1e-6 || ox + PART.w > sx + 1e-6 || oy + PART.d > sy + 1e-6)
    throw new Error('Teil passt nicht in das Rohteil (X/Y) – Rohteil vergrößern');
  if (top + PART.h > sz + 1e-6) warn.push(`Teil (${PART.h.toFixed(1)} mm + ${top} mm Überstand) ist höher als das Rohteil (${sz} mm) – wird unten abgeschnitten.`);
  const zPartTop = -top;
  const floorZ = Math.max(-top - PART.h, -sz);
  const ops = (P.ops || []).filter((o) => o.enabled);
  if (!ops.length) throw new Error('Keine Bearbeitung ausgewählt');
  const maxR = Math.max(...ops.map((o) => toolProfile(o.tool).r));

  let res = +P.res || 0;
  const ext = maxR + 1.5;
  if (!res) {
    res = Math.sqrt((sx + 2 * ext) * (sy + 2 * ext) / 2.2e6);
    res = Math.max(0.05, Math.ceil(res * 20) / 20);
  }
  const minD = Math.min(...ops.map((o) => o.tool.diameter));
  if (res > minD / 3) warn.push(`Rasterauflösung ${res} mm ist grob für den ${minD} mm-Fräser – ggf. kleineres Rohteil oder feinere Auflösung wählen.`);
  const nx = Math.ceil((sx + 2 * ext) / res) + 1, ny = Math.ceil((sy + 2 * ext) / res) + 1;
  const g = new Grid(-ext, -ext, res, nx, ny);
  progress(2, `Höhenkarte ${nx}×${ny} (${res} mm) …`);
  const H = new Float32Array(nx * ny).fill(floorZ);
  rasterize(H, g, PART.tri, ox, oy, zPartTop, floorZ);
  const partMask = new Uint8Array(nx * ny);
  for (let k = 0; k < H.length; k++) partMask[k] = H[k] > floorZ + 0.01 ? 1 : 0;

  const safe = +P.safeZ || 5;
  const ctx = { P, g, H, sx, sy, sz, top, floorZ, partMask, safe, res, warn, ox, oy, PART,
    hasFace: ops.some((o) => o.type === 'face') && top > 0.01, hasRough: ops.some((o) => o.type === 'rough') };
  const results = [];
  const share = 90 / ops.length;
  ops.forEach((op, n) => {
    const base = 5 + n * share;
    const pr = (f, t) => progress(base + f * share, t);
    const path = new Path(safe);
    path.comment(`${OPNAME[op.type]} – ${op.tool.name}`);
    if (op.type === 'face') opFace(ctx, op, path, pr);
    else if (op.type === 'rough') opRough(ctx, op, path, pr);
    else if (op.type === 'finish') opFinish(ctx, op, path, pr);
    else if (op.type === 'contour') opContour(ctx, op, path, pr);
    path.retract();
    results.push({ op, path });
    if (op.tool.cut_length && op.type !== 'face') {
      const depth = op.type === 'contour' ? sz + (+op.overcut || 0) : -floorZ;
      if (depth > op.tool.cut_length + 0.01) warn.push(`${OPNAME[op.type]}: Tiefe ${depth.toFixed(1)} mm ist größer als die Schneidenlänge des Fräsers (${op.tool.cut_length} mm).`);
    }
  });
  if (ops.some((o) => o.type === 'finish') && !ctx.hasRough && -floorZ > Math.max(...ops.map((o) => +o.doc || 1)) + 0.01)
    warn.push('Schlichten ohne Schruppen: Der Fräser würde in voller Tiefe ins Material fahren. Bitte Schruppen aktivieren.');
  progress(96, 'Erzeuge G-Code …');
  const out = buildGcode(ctx, results);
  out.warnings = warn;
  out.res = res;
  out.ms = Math.round(performance.now() - t0);
  out.stock = { x: sx, y: sy, z: sz, top };
  out.part = { ox, oy, w: PART.w, d: PART.d, h: PART.h };
  return out;
}

const OPNAME = { face: 'Planfräsen', rough: 'Schruppen', finish: 'Schlichten', contour: 'Kontur ausschneiden' };

function levels(zFrom, zTo, doc) {
  const out = [];
  if (zTo >= zFrom - 1e-6) return out;
  const n = Math.max(1, Math.ceil((zFrom - zTo) / Math.max(0.01, doc) - 1e-6));
  for (let k = 1; k <= n; k++) out.push(zFrom - (zFrom - zTo) * k / n);
  return out;
}

/* ---------------------------------------------------------- Planfräsen */
function opFace(ctx, op, path, pr) {
  const { sx, sy, top } = ctx;
  if (top <= 0.01) { ctx.warn.push('Planfräsen übersprungen: kein Überstand oben eingestellt.'); return; }
  const r = op.tool.diameter / 2, so = Math.max(0.05, +op.stepover);
  const xa = -r - 1, xb = sx + r + 1;
  const rows = [];
  for (let y = 0; y < sy + 1e-6; y += so) rows.push(y);
  if (sy - rows[rows.length - 1] > 0.05) rows.push(sy);
  const lv = levels(0, -top, +op.doc);
  lv.forEach((z, li) => {
    pr(li / lv.length, 'Planfräsen');
    rows.forEach((y, k) => {
      const [a, b] = k % 2 ? [xb, xa] : [xa, xb];
      if (k === 0) path.goTo(a, y, z + 1, z, op.plunge);
      else path.feed(a, y, z, op.feed);
      path.feed(b, y, z, op.feed);
    });
    path.retract();
  });
}

/* ---------------------------------------------------------- Schruppen */
function opRough(ctx, op, path, pr) {
  const { g, H, sx, sy, floorZ, res } = ctx;
  const { nx, ny } = g;
  const r = op.tool.diameter / 2;
  const allow = Math.max(0, +op.allowance || 0);
  const R = r + allow;
  const so = Math.max(res, +op.stepover);
  const stepC = Math.max(1, Math.round(so / res));
  // Fräsermittelpunkt darf bis r+0.5 mm außerhalb des Rohteils (Eintauchen im Freien)
  const er = r + 0.5;
  const rect = new Float32Array(nx * ny);
  for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
    const x = g.x(i), y = g.y(j);
    rect[j * nx + i] = Math.min(x + er, sx + er - x, y + er, sy + er - y);
  }
  const zStart = ctx.hasFace ? -ctx.top : 0;
  const zMinOp = op.maxDepth ? Math.max(floorZ, -Math.abs(+op.maxDepth)) : floorZ;
  const lv = levels(zStart, zMinOp + allow, +op.doc);
  const mask = new Uint8Array(nx * ny);
  const F = new Float32Array(nx * ny);
  let prevZ = zStart;
  lv.forEach((z, li) => {
    pr(li / lv.length, `Schruppen Ebene ${li + 1}/${lv.length}`);
    for (let k = 0; k < H.length; k++) mask[k] = H[k] + allow > z + 1e-4 ? 1 : 0;
    const d2 = edt(mask, nx, ny);
    for (let k = 0; k < F.length; k++) F[k] = Math.min(Math.sqrt(d2[k]) * res - 0.5 * res - R, rect[k]);
    for (let i = 0; i < nx; i++) { F[i] = -1; F[(ny - 1) * nx + i] = -1; }
    for (let j = 0; j < ny; j++) { F[j * nx] = -1; F[j * nx + nx - 1] = -1; }
    // Zeilensegmente sammeln
    const segs = [];
    const j0 = Math.max(1, g.j(-r * 0.0)), j1 = Math.min(ny - 2, g.j(sy));
    const rowsJ = [];
    for (let j = j0; j <= j1; j += stepC) rowsJ.push(j);
    if (rowsJ[rowsJ.length - 1] !== j1) rowsJ.push(j1);
    rowsJ.forEach((j, row) => {
      const o = j * nx;
      let i = 0;
      while (i < nx) {
        while (i < nx && F[o + i] < 0) i++;
        if (i >= nx) break;
        const s = i;
        while (i < nx && F[o + i] >= 0) i++;
        const e = i - 1;
        const xs = s > 0 ? g.x(s) - res * F[o + s] / (F[o + s] - F[o + s - 1]) : g.x(s);
        const xe = e < nx - 1 ? g.x(e) + res * F[o + e] / (F[o + e] - F[o + e + 1]) : g.x(e);
        if (xe - xs > 0.05) segs.push({ row, y: g.y(j), a: xs, b: xe, used: false });
      }
    });
    const free = (x1, y1, x2, y2) => {
      const n = Math.ceil(Math.hypot(x2 - x1, y2 - y1) / (res * 0.5));
      for (let s = 0; s <= n; s++) {
        const u = s / n;
        const i = g.i(x1 + (x2 - x1) * u), j = g.j(y1 + (y2 - y1) * u);
        if (i < 0 || j < 0 || i >= nx || j >= ny || F[j * nx + i] < -0.02) return false;
      }
      return true;
    };
    const outside = (x, y) => x < -r || y < -r || x > sx + r || y > sy + r;
    const zClear = prevZ + 0.5;
    let cur = null, dirRight = true;
    const byRow = new Map();
    segs.forEach((s) => { if (!byRow.has(s.row)) byRow.set(s.row, []); byRow.get(s.row).push(s); });
    let remaining = segs.length;
    while (remaining > 0) {
      let nextSeg = null, linked = false;
      if (cur) {
        const cand = (byRow.get(cur.row + 1) || []).filter((s) => !s.used);
        let best = Infinity;
        for (const s of cand) {
          const sxp = dirRight ? s.b : s.a; // nach Zeilenwechsel umgekehrte Richtung
          const ex = dirRight ? cur.b : cur.a;
          const d = Math.abs(sxp - ex);
          if (d < best && free(ex, cur.y, sxp, s.y)) { best = d; nextSeg = s; }
        }
        if (nextSeg) linked = true;
      }
      if (!nextSeg) {
        let best = Infinity;
        for (const s of segs) {
          if (s.used) continue;
          const d = (Math.hypot(s.a - (path.x || 0), s.y - (path.y || 0)) || 0) + s.row * 1e-3;
          if (d < best) { best = d; nextSeg = s; }
        }
        dirRight = true;
      } else dirRight = !dirRight;
      const s = nextSeg;
      s.used = true;
      remaining--;
      const [xa, xb] = dirRight ? [s.a, s.b] : [s.b, s.a];
      if (linked) path.feed(xa, s.y, z, op.feed);
      else enter(path, op, xa, s.y, xb, s.y, zClear, z, outside(xa, s.y));
      path.feed(xb, s.y, z, op.feed);
      cur = s;
    }
    // Konturgang entlang der Wände dieser Ebene
    if (op.contourPass !== false) {
      const loops = contours(F, g).map((l) => simplify(l, 0.01, true))
        .filter((l) => l.length > 2 && loopLen(l) > 1 && l.some(([x, y]) => x > 0 && y > 0 && x < sx && y < sy));
      for (let l of loops) {
        if (op.conventional) l = l.slice().reverse();
        const [x, y] = l[0];
        enter(path, op, x, y, l[1][0], l[1][1], zClear, z, outside(x, y), true);
        for (let k = 1; k <= l.length; k++) path.feed(l[k % l.length][0], l[k % l.length][1], z, op.feed);
      }
    }
    path.retract();
    prevZ = z;
  });
}

/* Eintauchen: im Freien senkrecht, im Material als Pendel-Rampe entlang des Segments */
function enter(path, op, x, y, tx, ty, zClear, z, inAir, plain) {
  const L = Math.hypot(tx - x, ty - y);
  if (inAir || plain || op.ramp === false || L < op.tool.diameter * 0.5 || zClear - z < 0.05) {
    path.goTo(x, y, zClear, z, op.plunge);
    return;
  }
  const len = Math.min(L, Math.max(op.tool.diameter * 2, 4), 10);
  const ux = (tx - x) / L, uy = (ty - y) / L;
  const slope = Math.tan(((+op.rampAngle || 5) * Math.PI) / 180);
  path.goTo(x, y, zClear, zClear, op.plunge);
  let zz = zClear, fwd = true;
  while (zz > z + 1e-6) {
    zz = Math.max(z, zz - len * slope);
    const px = fwd ? x + ux * len : x, py = fwd ? y + uy * len : y;
    path.feed(px, py, zz, op.plunge);
    fwd = !fwd;
  }
  if (!fwd) path.feed(x, y, z, op.feed);
}

/* ---------------------------------------------------------- Schlichten */
function opFinish(ctx, op, path, pr) {
  const { g, H, floorZ, res, ox, oy, PART } = ctx;
  const { nx, ny } = g;
  const tp = toolProfile(op.tool);
  const Rc = Math.ceil(tp.r / res);
  const offs = [];
  for (let dj = -Rc; dj <= Rc; dj++) for (let di = -Rc; di <= Rc; di++) {
    const d = Math.hypot(di, dj) * res;
    if (d <= tp.r + 1e-9) offs.push(di, dj, tp.prof(Math.min(d, tp.r)));
  }
  const nOff = offs.length / 3;
  const zFloor = op.maxDepth ? Math.max(floorZ, -Math.abs(+op.maxDepth)) : floorZ;
  const zAllow = Math.max(0, +op.allowance || 0);
  const drop = (i, j) => {
    let best = -Infinity;
    for (let k = 0; k < nOff; k++) {
      const ii = i + offs[k * 3], jj = j + offs[k * 3 + 1];
      if (ii < 0 || jj < 0 || ii >= nx || jj >= ny) continue;
      const v = H[jj * nx + ii] - offs[k * 3 + 2];
      if (v > best) best = v;
    }
    return Math.max(zFloor, best) + zAllow;
  };
  const so = Math.max(res, +op.stepover);
  const stepC = Math.max(1, Math.round(so / res));
  const margin = tp.r + 1;
  const ia = Math.max(0, g.i(ox - margin)), ib = Math.min(nx - 1, g.i(ox + PART.w + margin));
  const ja = Math.max(0, g.j(oy - margin)), jb = Math.min(ny - 1, g.j(oy + PART.d + margin));
  const dirs = op.direction === 'xy' ? ['x', 'y'] : [op.direction === 'y' ? 'y' : 'x'];
  dirs.forEach((dir, di) => {
    const lines = [];
    if (dir === 'x') { for (let j = ja; j <= jb; j += stepC) lines.push(j); if (lines[lines.length - 1] !== jb) lines.push(jb); }
    else { for (let i = ia; i <= ib; i += stepC) lines.push(i); if (lines[lines.length - 1] !== ib) lines.push(ib); }
    let first = true;
    lines.forEach((L, n) => {
      if (n % 20 === 0) pr((di + n / lines.length) / dirs.length, `Schlichten ${dir.toUpperCase()} ${Math.round(n / lines.length * 100)} %`);
      const pts = [];
      if (dir === 'x') for (let i = ia; i <= ib; i++) pts.push([g.x(i), g.y(L), drop(i, L)]);
      else for (let j = ja; j <= jb; j++) pts.push([g.x(L), g.y(j), drop(L, j)]);
      if (n % 2) pts.reverse();
      const simp = simplify3(pts, 0.004);
      if (first) {
        const [x, y, z] = simp[0];
        path.goTo(x, y, z + 1, z, op.plunge);
        first = false;
      } else {
        // Übergang zur nächsten Zeile der Oberfläche folgend
        const [x2, y2] = simp[0];
        const steps = Math.max(1, Math.ceil(Math.hypot(x2 - path.x, y2 - path.y) / res));
        const xs = path.x, ys = path.y;
        for (let s = 1; s <= steps; s++) {
          const x = xs + (x2 - xs) * s / steps, y = ys + (y2 - ys) * s / steps;
          path.feed(x, y, drop(g.i(x), g.j(y)), op.feed);
        }
      }
      for (const [x, y, z] of simp) path.feed(x, y, z, op.feed);
    });
    path.retract();
  });
}

function simplify3(pts, tol) {
  if (pts.length < 3) return pts;
  const out = [pts[0]];
  let a = 0;
  for (let k = 2; k < pts.length; k++) {
    const A = pts[a], B = pts[k];
    const L = Math.hypot(B[0] - A[0], B[1] - A[1]) || 1e-9;
    let bad = false;
    for (let m = a + 1; m < k; m++) {
      const u = Math.hypot(pts[m][0] - A[0], pts[m][1] - A[1]) / L;
      if (Math.abs(A[2] + (B[2] - A[2]) * u - pts[m][2]) > tol) { bad = true; break; }
    }
    if (bad || k - a > 400) { a = k - 1; out.push(pts[a]); }
  }
  out.push(pts[pts.length - 1]);
  return out;
}

/* ---------------------------------------------------------- Kontur ausschneiden */
function opContour(ctx, op, path, pr) {
  const { g, partMask, sz, res } = ctx;
  const { nx, ny } = g;
  const r = op.tool.diameter / 2;
  const allow = Math.max(0, +op.allowance || 0);
  pr(0.05, 'Kontur berechnen');
  const d2 = edt(partMask, nx, ny);
  const F = new Float32Array(nx * ny);
  for (let k = 0; k < F.length; k++) F[k] = Math.sqrt(d2[k]) * res - 0.5 * res - r - allow;
  for (let i = 0; i < nx; i++) { F[i] = -1; F[(ny - 1) * nx + i] = -1; }
  for (let j = 0; j < ny; j++) { F[j * nx] = -1; F[j * nx + nx - 1] = -1; }
  let loops = contours(F, g).map((l) => simplify(l, 0.01, true)).filter((l) => l.length > 2 && loopLen(l) > 0.5);
  // Rand des Rasters (Hilfsschleife außen herum) verwerfen
  const x0 = g.x(1), y0 = g.y(1), x1 = g.x(nx - 2), y1 = g.y(ny - 2);
  loops = loops.filter((l) => !l.some(([x, y]) => x <= x0 + 1e-6 || y <= y0 + 1e-6 || x >= x1 - 1e-6 || y >= y1 - 1e-6));
  if (!loops.length) { ctx.warn.push('Kontur: keine Außenkontur gefunden.'); return; }
  const info = loops.map((l) => ({ l, depth: loops.filter((o) => o !== l && Math.abs(area(o)) > Math.abs(area(l)) && inside(l[0], o)).length }));
  // Material rechts (Gleichlauf): Außenkontur im Uhrzeigersinn, Bohrungen gegen den Uhrzeigersinn
  info.forEach((it) => { it.outer = area(it.l) < 0; });
  info.sort((a, b) => (a.outer - b.outer) || (Math.abs(area(a.l)) - Math.abs(area(b.l))));
  const zStart = ctx.hasFace ? -ctx.top : 0;
  const zEnd = -sz - Math.max(0, +op.overcut || 0);
  const lv = levels(zStart, zEnd, +op.doc);
  const tabs = op.tabs || {};
  const tabTop = -sz + Math.max(0, +tabs.height || 0);
  info.forEach((it, n) => {
    pr(0.1 + 0.9 * n / info.length, 'Kontur');
    let l = it.l;
    if (op.conventional) l = l.slice().reverse();
    const L = loopLen(l);
    const tabIv = [];
    const cnt = it.outer ? Math.max(0, Math.round(+tabs.count || 0)) : 0;
    if (cnt > 0 && tabs.height > 0) {
      const half = (+tabs.width || 4) / 2 + r;
      if (L / cnt > 2 * half + 1) for (let k = 0; k < cnt; k++) { const c = L * (k + 0.5) / cnt; tabIv.push([c - half, c + half]); }
      else ctx.warn.push('Kontur zu kurz für die gewünschte Anzahl Haltestege – Stege weggelassen.');
    }
    const [sx0, sy0] = l[0];
    path.goTo(sx0, sy0, zStart + 1, zStart, op.plunge);
    for (const z of lv) {
      path.feed(sx0, sy0, z < tabTop && inTab(0, tabIv) ? tabTop : z, op.plunge);
      emitLoop(path, l, z, tabTop, tabIv, op);
    }
    path.retract();
  });
}

function inTab(s, iv) { return iv.some(([a, b]) => s >= a && s <= b); }

function emitLoop(path, l, z, tabTop, tabIv, op) {
  const useTabs = tabIv.length && z < tabTop - 1e-6;
  let s = 0;
  const n = l.length;
  for (let k = 1; k <= n; k++) {
    const p = l[k - 1], q = l[k % n];
    const seg = Math.hypot(q[0] - p[0], q[1] - p[1]);
    if (useTabs) {
      const cuts = [];
      for (const [a, b] of tabIv) { if (a > s && a < s + seg) cuts.push(a); if (b > s && b < s + seg) cuts.push(b); }
      cuts.sort((u, v) => u - v);
      for (const c of cuts) {
        const u = (c - s) / seg;
        const x = p[0] + (q[0] - p[0]) * u, y = p[1] + (q[1] - p[1]) * u;
        const zIn = inTab(c - 1e-6, tabIv) ? tabTop : z;
        const zOut = inTab(c + 1e-6, tabIv) ? tabTop : z;
        path.feed(x, y, zIn, op.feed);
        path.feed(x, y, zOut, zOut < zIn ? op.plunge : op.feed);
      }
      path.feed(q[0], q[1], inTab(s + seg, tabIv) ? tabTop : z, op.feed);
    } else {
      path.feed(q[0], q[1], z, op.feed);
    }
    s += seg;
  }
}

/* ============================================================ G-Code */
function fmt(v) {
  let s = (Math.round(v * 1000) / 1000).toFixed(3).replace(/\.?0+$/, '');
  if (s === '-0') s = '0';
  return s;
}

function buildGcode(ctx, results) {
  const P = ctx.P;
  const offX = P.origin === 'center' ? ctx.sx / 2 : 0, offY = P.origin === 'center' ? ctx.sy / 2 : 0;
  const mach = P.machine || {};
  const rapidF = +mach.max_feed_xy || 1000;
  const sFor = (rpm) => Math.round(Math.min(+mach.max_rpm || 10000, rpm) / (+mach.max_rpm || 10000) * (+mach.s_max || 1000));
  // Gruppen gleicher Werkzeuge → je eine Datei
  const groups = [];
  for (const r of results) {
    const last = groups[groups.length - 1];
    if (last && last.tool.id === r.op.tool.id) last.items.push(r);
    else groups.push({ tool: r.op.tool, items: [r] });
  }
  const cut = [], rapid = [];
  const files = [];
  let totalSec = 0;
  groups.forEach((grp, gi) => {
    const L = [];
    const ver = P.version || '';
    L.push(`(CNC-Dashboard-MK1 ${ver} – ${P.partName || 'Teil'})`);
    L.push(`(Datei ${gi + 1}/${groups.length} – Werkzeug: ${grp.tool.name}, D=${grp.tool.diameter} mm)`);
    L.push(`(Material: ${P.materialName || '-'})`);
    L.push(`(Rohteil: ${ctx.sx} x ${ctx.sy} x ${ctx.sz} mm, Nullpunkt: Oberkante Rohteil, ${P.origin === 'center' ? 'Mitte' : 'vorne links'})`);
    L.push(`(Bearbeitungen: ${grp.items.map((r) => OPNAME[r.op.type]).join(', ')})`);
    if (gi > 0) L.push('(Werkzeug gewechselt? Vor dem Start Z-Nullpunkt neu antasten!)');
    L.push('G21 G90 G94 G17');
    L.push('G54');
    L.push(`G0 Z${fmt(ctx.safe)}`);
    let sec = 0, len = 0;
    const c0 = cut.length / 6, r0 = rapid.length / 6;
    let lx = NaN, ly = NaN, lz = NaN, lf = NaN, lg = -1, curS = -1;
    let px = 0, py = 0, pz = ctx.safe;
    for (const { op, path } of grp.items) {
      const s = sFor(+op.rpm);
      if (s !== curS) {
        L.push(`M3 S${s}`);
        const dw = curS < 0 ? (+mach.spindle_delay || 3) : 1;
        L.push(`G4 P${fmt(dw)}`);
        sec += dw;
        curS = s;
      }
      const m = path.m;
      for (let k = 0; k < m.length; k += 5) {
        const t = m[k];
        if (t === 2) { L.push(`(${m[k + 1]})`); continue; }
        const x = m[k + 1], y = m[k + 2], z = m[k + 3], f = m[k + 4];
        const X = fmt(x - offX), Y = fmt(y - offY), Z = fmt(z);
        let axes = '';
        if (X !== lx) axes += ' X' + X;
        if (Y !== ly) axes += ' Y' + Y;
        if (Z !== lz) axes += ' Z' + Z;
        if (!axes) continue;
        lx = X; ly = Y; lz = Z;
        let line = '';
        if (t !== lg) { line += t === 0 ? 'G0' : 'G1'; lg = t; }
        line += axes;
        if (t === 1) { const F = Math.round(f); if (F !== lf) { line += ' F' + F; lf = F; } }
        L.push(line.trim());
        const d = Math.hypot(x - px, y - py, z - pz);
        sec += d / Math.max(1, t === 0 ? rapidF : f) * 60;
        if (t === 1) len += d;
        (t === 0 ? rapid : cut).push(px, py, pz, x, y, z);
        px = x; py = y; pz = z;
      }
    }
    L.push(`G0 Z${fmt(ctx.safe)}`);
    L.push('M5');
    L.push('G0 X0 Y0');
    L.push('M2');
    sec *= 1.15; // Beschleunigung/Planer
    totalSec += sec;
    const base = (P.partName || 'teil').replace(/\.[^.]+$/, '').replace(/[^A-Za-z0-9ÄÖÜäöüß_-]+/g, '_');
    const opsName = grp.items.map((r) => r.op.type).join('-');
    files.push({
      name: groups.length > 1 ? `${base}_${gi + 1}_${opsName}.nc` : `${base}_${opsName}.nc`,
      tool: grp.tool.name, ops: grp.items.map((r) => OPNAME[r.op.type]),
      gcode: L.join('\n') + '\n', lines: L.length, seconds: Math.round(sec), cutLength: Math.round(len),
      range: [c0, cut.length / 6 - c0, r0, rapid.length / 6 - r0],
    });
  });
  return { files, seconds: Math.round(totalSec), preview: { cut: new Float32Array(cut), rapid: new Float32Array(rapid) },
    origin: [offX, offY] };
}
