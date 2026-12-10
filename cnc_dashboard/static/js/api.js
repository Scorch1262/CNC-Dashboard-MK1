// Gemeinsame Hilfsfunktionen: API-Aufrufe, Meldungen, Dialoge, Formatierung
export const $ = (s, r = document) => r.querySelector(s);
export const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));

export async function api(path, opts = {}) {
  const o = { method: opts.method || (opts.body !== undefined ? 'POST' : 'GET'), headers: {} };
  if (opts.body instanceof FormData) o.body = opts.body;
  else if (opts.body !== undefined) { o.body = JSON.stringify(opts.body); o.headers['Content-Type'] = 'application/json'; }
  const r = await fetch(path, o);
  const ct = r.headers.get('content-type') || '';
  const data = ct.includes('json') ? await r.json() : await r.text();
  if (!r.ok || (data && data.ok === false)) throw new Error((data && data.error) || `Fehler ${r.status}`);
  return data;
}

export function toast(msg, kind = '') {
  const t = document.createElement('div');
  t.className = 'toast ' + kind;
  t.textContent = msg;
  $('#toasts').appendChild(t);
  setTimeout(() => t.remove(), kind === 'err' ? 7000 : 3500);
}

export async function run(fn, okMsg) {
  try { const r = await fn(); if (okMsg) toast(okMsg); return r; } catch (e) { toast(e.message, 'err'); return null; }
}

export function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

export function fmtTime(sec) {
  if (sec == null || !isFinite(sec)) return '–';
  sec = Math.round(sec);
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
}

export const num = (v, d = 3) => (Number.isFinite(+v) ? (+v).toFixed(d) : '–');

/* Dialog: buttons = [{label, cls, value}] → Promise mit gewähltem value (oder null) */
export function dialog(title, bodyHtml, buttons = [{ label: 'OK', cls: 'primary', value: true }], onOpen) {
  return new Promise((resolve) => {
    $('#modal-title').textContent = title;
    $('#modal-body').innerHTML = bodyHtml;
    const acts = $('#modal-acts');
    acts.innerHTML = '';
    const close = (v) => { $('#modal').classList.add('hidden'); resolve(v); };
    for (const b of [{ label: 'Abbrechen', cls: '', value: null }, ...buttons]) {
      const el = document.createElement('button');
      el.className = 'btn ' + (b.cls || '');
      el.textContent = b.label;
      el.onclick = () => {
        const v = typeof b.value === 'function' ? b.value() : b.value;
        if (v === undefined) return; // Prüfung fehlgeschlagen → offen lassen
        close(v);
      };
      acts.appendChild(el);
    }
    $('#modal').classList.remove('hidden');
    if (onOpen) onOpen($('#modal-body'));
  });
}

export const confirmBox = (title, html, label = 'OK', cls = 'primary') => dialog(title, html, [{ label, cls, value: true }]);

/* Schnittwerte aus Materialprofil + Werkzeug + Maschine berechnen */
export function calc(mat, tool, s) {
  if (!mat || !tool) return null;
  const D = +tool.diameter || 3.175, z = Math.max(1, +tool.flutes || 1);
  const rpm = Math.min(+mat.rpm, +s.max_rpm || 10000);
  const scale = Math.min(2, Math.max(0.3, D / 3.175));
  let feed = rpm * z * mat.chipload * scale;
  let doc = Math.min(mat.doc_max, mat.doc_factor * D);
  if (tool.type === 'vbit') { feed = mat.feed_engrave; doc = mat.doc_engrave; }
  feed = Math.min(feed, mat.feed_max, +s.max_feed_xy || 1000);
  const plunge = Math.min(+s.max_feed_z || 500, feed * mat.plunge_factor);
  const r10 = (v) => Math.max(10, Math.round(v / 10) * 10);
  const r2 = (v) => Math.round(v * 100) / 100;
  return {
    rpm: Math.round(rpm / 100) * 100,
    feed: r10(feed),
    plunge: r10(plunge),
    doc: r2(Math.max(0.02, doc)),
    stepover: r2(mat.stepover * D),
    finish: r2(tool.type === 'flat' ? 0.3 * D : Math.max(0.05, mat.finish_stepover * D)),
    allowance: +mat.allowance,
  };
}

export const TOOL_TYPES = { flat: 'Schaftfräser', ball: 'Kugelfräser', vbit: 'V-Fräser / Stichel' };
