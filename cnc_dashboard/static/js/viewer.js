// 3D-Ansicht (three.js): Rohteil, Bauteil, Werkzeugwege, G-Code mit Fortschritt, Fräserposition
import * as THREE from 'three';
import { OrbitControls } from '../vendor/OrbitControls.js';

export function parseGcode(text) {
  const lines = text.split('\n');
  const cut = [], rapid = [];
  const cutIdx = new Uint32Array(lines.length + 1);
  let x = 0, y = 0, z = 0, abs = true, inch = false, mo = 0;
  const bb = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
  const add = (arr, a, b) => {
    arr.push(a[0], a[1], a[2], b[0], b[1], b[2]);
    for (const p of [a, b]) for (let k = 0; k < 3; k++) { bb[k] = Math.min(bb[k], p[k]); bb[k + 3] = Math.max(bb[k + 3], p[k]); }
  };
  for (let i = 0; i < lines.length; i++) {
    cutIdx[i] = cut.length / 6;
    const ln = lines[i].replace(/\(.*?\)/g, '').split(';')[0].toUpperCase();
    if (!ln.trim() || ln.trim()[0] === '$') continue;
    const w = {};
    for (const m of ln.matchAll(/([A-Z])\s*([-+]?\d*\.?\d+)/g)) {
      const v = parseFloat(m[2]);
      if (m[1] === 'G') {
        if ([0, 1, 2, 3].includes(v)) mo = v;
        else if (v === 90) abs = true; else if (v === 91) abs = false;
        else if (v === 20) inch = true; else if (v === 21) inch = false;
        else if (v === 53 || v === 4 || v === 10 || v === 28 || v === 92) w.skip = true;
      } else w[m[1]] = v;
    }
    if (w.skip || !('X' in w || 'Y' in w || 'Z' in w)) continue;
    const k = inch ? 25.4 : 1;
    const nx = 'X' in w ? (abs ? w.X * k : x + w.X * k) : x;
    const ny = 'Y' in w ? (abs ? w.Y * k : y + w.Y * k) : y;
    const nz = 'Z' in w ? (abs ? w.Z * k : z + w.Z * k) : z;
    if (mo === 2 || mo === 3) {
      let cx, cy;
      if ('R' in w) {
        const r = w.R * k, dx = nx - x, dy = ny - y, d = Math.hypot(dx, dy);
        const h = Math.sqrt(Math.max(0, r * r - d * d / 4)) * ((mo === 2) === (r > 0) ? -1 : 1);
        cx = x + dx / 2 - h * dy / d; cy = y + dy / 2 + h * dx / d;
      } else { cx = x + (w.I || 0) * k; cy = y + (w.J || 0) * k; }
      let a0 = Math.atan2(y - cy, x - cx), a1 = Math.atan2(ny - cy, nx - cx);
      const r = Math.hypot(x - cx, y - cy);
      if (mo === 2) { while (a1 >= a0 - 1e-9) a1 -= Math.PI * 2; } else { while (a1 <= a0 + 1e-9) a1 += Math.PI * 2; }
      const n = Math.max(4, Math.ceil(Math.abs(a1 - a0) * r / 0.5));
      let p = [x, y, z];
      for (let s = 1; s <= n; s++) {
        const a = a0 + (a1 - a0) * s / n;
        const q = [cx + r * Math.cos(a), cy + r * Math.sin(a), z + (nz - z) * s / n];
        add(cut, p, q); p = q;
      }
    } else add(mo === 0 ? rapid : cut, [x, y, z], [nx, ny, nz]);
    x = nx; y = ny; z = nz;
  }
  cutIdx[lines.length] = cut.length / 6;
  return { cut: new Float32Array(cut), rapid: new Float32Array(rapid), cutIdx, bbox: bb[0] === Infinity ? null : bb };
}

export class Viewer {
  constructor(el) {
    this.el = el;
    this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    el.prepend(this.renderer.domElement);
    this.scene = new THREE.Scene();
    this.camera = new THREE.PerspectiveCamera(38, 1, 0.1, 10000);
    this.camera.up.set(0, 0, 1);
    this.camera.position.set(-80, -160, 140);
    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.addEventListener('change', () => this.render());
    this.scene.add(new THREE.AmbientLight(0xffffff, 0.55));
    const d1 = new THREE.DirectionalLight(0xffffff, 1.1); d1.position.set(-1, -2, 3); this.scene.add(d1);
    const d2 = new THREE.DirectionalLight(0x88ccff, 0.35); d2.position.set(2, 1, 1); this.scene.add(d2);
    this.objs = {};
    this.box = null;
    new ResizeObserver(() => this.resize()).observe(el);
    this.resize();
  }

  resize() {
    const w = this.el.clientWidth || 300, h = this.el.clientHeight || 300;
    this.renderer.setSize(w, h, false);
    this.renderer.domElement.style.width = w + 'px';
    this.renderer.domElement.style.height = h + 'px';
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.render();
  }

  render() {
    if (this._raf) return;
    this._raf = requestAnimationFrame(() => { this._raf = 0; this.renderer.render(this.scene, this.camera); });
  }

  set(name, obj) {
    const old = this.objs[name];
    if (old) {
      this.scene.remove(old);
      old.traverse((o) => { o.geometry && o.geometry.dispose(); o.material && o.material.dispose(); });
    }
    if (obj) { this.scene.add(obj); this.objs[name] = obj; } else delete this.objs[name];
    this.render();
  }

  lines(arr, color, opacity = 1) {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(arr, 3));
    return new THREE.LineSegments(g, new THREE.LineBasicMaterial({ color, transparent: opacity < 1, opacity }));
  }

  setGrid(w, h, x0 = 0, y0 = 0, z = 0) {
    const a = [];
    for (let x = 0; x <= w + 1e-6; x += 10) a.push(x0 + x, y0, z, x0 + x, y0 + h, z);
    for (let y = 0; y <= h + 1e-6; y += 10) a.push(x0, y0 + y, z, x0 + w, y0 + y, z);
    this.set('grid', this.lines(new Float32Array(a), 0x1f2d38, 0.9));
  }

  setStock(x, y, z, show = true) {
    if (!show) return this.set('stock', null);
    const grp = new THREE.Group();
    const geo = new THREE.BoxGeometry(x, y, z);
    const mesh = new THREE.Mesh(geo, new THREE.MeshBasicMaterial({ color: 0xffb000, transparent: true, opacity: 0.05, depthWrite: false }));
    const edges = new THREE.LineSegments(new THREE.EdgesGeometry(geo), new THREE.LineBasicMaterial({ color: 0x8a6200 }));
    grp.add(mesh, edges);
    grp.position.set(x / 2, y / 2, -z / 2);
    this.set('stock', grp);
    this.box = [0, 0, -z, x, y, 0];
  }

  setPart(positions, ox, oy, oz) {
    if (!positions) return this.set('part', null);
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    g.computeVertexNormals();
    const m = new THREE.Mesh(g, new THREE.MeshStandardMaterial({ color: 0xc9d3da, metalness: 0.1, roughness: 0.7,
      transparent: true, opacity: 0.9, side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1 }));
    m.position.set(ox, oy, oz);
    this.set('part', m);
  }

  setPartVisible(v) { if (this.objs.part) { this.objs.part.visible = v; this.render(); } }

  setPaths(cut, rapid) {
    const grp = new THREE.Group();
    if (cut && cut.length) grp.add(this.lines(cut, 0x2dd4bf, 0.95));
    if (rapid && rapid.length) grp.add(this.lines(rapid, 0x56636d, 0.7));
    this.set('paths', grp.children.length ? grp : null);
  }

  setPathRange(range) {
    const g = this.objs.paths;
    if (!g) return;
    const [cut, rapid] = g.children;
    if (cut) cut.geometry.setDrawRange(range ? range[0] * 2 : 0, range ? range[1] * 2 : Infinity);
    if (rapid) rapid.geometry.setDrawRange(range ? range[2] * 2 : 0, range ? range[3] * 2 : Infinity);
    this.render();
  }

  setGcode(parsed) {
    this.gc = parsed;
    if (!parsed) { this.set('paths', null); this.set('done', null); return; }
    this.setPaths(parsed.cut, parsed.rapid);
    const done = this.lines(parsed.cut, 0xffb000, 1);
    done.material.transparent = true; // nach den (transparenten) Fräswegen zeichnen
    done.material.depthTest = false;
    done.geometry.setDrawRange(0, 0);
    done.renderOrder = 5;
    this.set('done', done);
  }

  setDone(line) {
    if (!this.gc || !this.objs.done) return;
    const n = line < 0 ? 0 : this.gc.cutIdx[Math.min(line + 1, this.gc.cutIdx.length - 1)];
    if (n !== this._doneN) { this._doneN = n; this.objs.done.geometry.setDrawRange(0, n * 2); this.render(); }
  }

  setOrigin(x, y, z = 0) {
    const grp = new THREE.Group();
    const a = new Float32Array([0, 0, 0, 12, 0, 0, 0, 0, 0, 0, 12, 0, 0, 0, 0, 0, 0, 12]);
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(a, 3));
    g.setAttribute('color', new THREE.BufferAttribute(new Float32Array([1, .3, .3, 1, .3, .3, .3, 1, .4, .3, 1, .4, .3, .6, 1, .3, .6, 1]), 3));
    grp.add(new THREE.LineSegments(g, new THREE.LineBasicMaterial({ vertexColors: true })));
    const dot = new THREE.Mesh(new THREE.SphereGeometry(1.2, 16, 12), new THREE.MeshBasicMaterial({ color: 0xffb000 }));
    grp.add(dot);
    grp.position.set(x, y, z);
    grp.renderOrder = 3;
    this.set('origin', grp);
  }

  setTool(x, y, z) {
    if (!this.objs.tool) {
      const grp = new THREE.Group();
      const cone = new THREE.Mesh(new THREE.ConeGeometry(2, 6, 20), new THREE.MeshBasicMaterial({ color: 0xff4d4f }));
      cone.rotation.x = -Math.PI / 2; cone.position.z = 3;
      const shaft = new THREE.Mesh(new THREE.CylinderGeometry(2, 2, 14, 20), new THREE.MeshBasicMaterial({ color: 0x7a2526, transparent: true, opacity: 0.8 }));
      shaft.rotation.x = Math.PI / 2; shaft.position.z = 13;
      grp.add(cone, shaft);
      this.set('tool', grp);
    }
    const t = this.objs.tool.position;
    if (t.x !== x || t.y !== y || t.z !== z) { t.set(x, y, z); this.render(); }
  }

  fit(view = 'iso', bb) {
    bb = bb || this.box || (this.gc && this.gc.bbox) || [0, 0, -10, 100, 100, 0];
    const c = new THREE.Vector3((bb[0] + bb[3]) / 2, (bb[1] + bb[4]) / 2, (bb[2] + bb[5]) / 2);
    const size = Math.max(bb[3] - bb[0], bb[4] - bb[1], (bb[5] - bb[2]) * 1.5, 20);
    const dist = size / (2 * Math.tan((this.camera.fov * Math.PI) / 360)) * 1.25;
    if (view === 'top') this.camera.position.set(c.x, c.y - dist * 0.001, c.z + dist);
    else this.camera.position.set(c.x - dist * 0.45, c.y - dist * 0.75, c.z + dist * 0.6);
    this.camera.near = dist / 100; this.camera.far = dist * 20; this.camera.updateProjectionMatrix();
    this.controls.target.copy(c);
    this.controls.update();
    this.render();
  }
}
