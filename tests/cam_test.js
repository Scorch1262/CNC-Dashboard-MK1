// CAM-Rechenkern testen (Node, ohne Browser): node tests/cam_test.js
'use strict';
const fs = require('fs'), vm = require('vm'), path = require('path'), assert = require('assert');
const ROOT = path.join(__dirname, '..', 'cnc_dashboard', 'static');
global.self = { location: { href: 'file://' + ROOT + '/js/cam-worker.js' }, postMessage: (m) => { if (m.progress === undefined) out.push(m); } };
global.importScripts = () => {};
const out = [];
const occt = require(path.join(ROOT, 'vendor', 'occt-import-js.js'));
self.occtimportjs = () => occt();
vm.runInThisContext(fs.readFileSync(path.join(ROOT, 'js', 'cam-worker.js'), 'utf8'));
const call = async (m) => { out.length = 0; await self.onmessage({ data: m }); return out[0]; };

(async () => {
  const buf = fs.readFileSync(path.join(__dirname, 'testteil.stp'));
  let r = await call({ id: 1, cmd: 'load', name: 'testteil.stp', buffer: buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.length) });
  assert.ok(r.ok, r.error);
  r = await call({ id: 2, cmd: 'prepare', up: '+Z', rotZ: 0 });
  assert.ok(Math.abs(r.w - 60) < 0.01 && Math.abs(r.d - 40) < 0.01 && Math.abs(r.h - 12) < 0.01, 'Teilmaße');
  const flat = { id: 'f', name: 'Schaft 3,175', type: 'flat', diameter: 3.175, flutes: 2, cut_length: 20 };
  const ball = { id: 'b', name: 'Kugel 3,175', type: 'ball', diameter: 3.175, flutes: 2, cut_length: 20 };
  const stock = { x: 70, y: 50, z: 14, top: 1 };
  const params = { version: 'test', partName: 'testteil.stp', origin: 'corner', safeZ: 5, res: 0.1,
    machine: { max_feed_xy: 1000, max_rpm: 10000, s_max: 1000, spindle_delay: 3 }, stock,
    ops: [{ type: 'face', enabled: true, tool: flat, feed: 900, plunge: 300, rpm: 10000, doc: 0.5, stepover: 1.9 },
      { type: 'rough', enabled: true, tool: flat, feed: 900, plunge: 300, rpm: 10000, doc: 2, stepover: 1.4, allowance: 0.3 },
      { type: 'finish', enabled: true, tool: ball, feed: 1000, plunge: 300, rpm: 10000, stepover: 0.4, direction: 'xy' },
      { type: 'contour', enabled: true, tool: flat, feed: 800, plunge: 250, rpm: 10000, doc: 2, overcut: 0.2, tabs: { count: 4, width: 4, height: 1.5 } }] };
  r = await call({ id: 3, cmd: 'cam', params });
  assert.ok(r.ok, r.error);
  const res = r.result;
  assert.strictEqual(res.files.length, 3, 'drei Dateien (Werkzeugwechsel)');
  for (const f of res.files) {
    assert.ok(!/NaN|Infinity|undefined/.test(f.gcode), 'ungültige Zahl in ' + f.name);
    let x = 0, y = 0, z = 5;
    for (const line of f.gcode.split('\n')) {
      if (line.startsWith('(')) continue;
      for (const m of line.matchAll(/([XYZ])(-?[\d.]+)/g)) { const v = +m[2]; if (m[1] === 'X') x = v; else if (m[1] === 'Y') y = v; else z = v; }
      assert.ok(x >= -4 && x <= stock.x + 4 && y >= -4 && y <= stock.y + 4, `XY außerhalb: ${line}`);
      assert.ok(z <= 5 + 1e-6 && z >= -(stock.z + 0.2) - 1e-6, `Z außerhalb: ${line}`);
    }
    assert.ok(f.gcode.includes('M3 S1000') && f.gcode.trim().endsWith('M2'), 'Spindel/Ende');
  }
  // Haltestege: letzte Kontur-Ebene muss auf Steghöhe angehoben werden
  assert.ok(res.files[2].gcode.includes('Z-12.5'), 'Haltestege fehlen');
  console.log(`CAM-Test ok: ${res.files.map((f) => f.name + ' ' + f.lines + ' Zeilen').join(', ')}, ${res.ms} ms`);
})().catch((e) => { console.error(e); process.exit(1); });
