// CNC-Dashboard-MK1 – Hauptlogik: Reiter, Status, Steuerung, Jobs, Konsole, Einstellungen, Update
import { $, $$, api, confirmBox, dialog, esc, fmtTime, num, run, toast } from './api.js';
import { initProfiles, loadProfiles, store } from './profiles.js';
import { initCam } from './cam.js';
import { Viewer, parseGcode } from './viewer.js';

const ST_NAME = { Idle: 'Bereit', Run: 'Läuft', Hold: 'Angehalten', Jog: 'Verfährt', Alarm: 'Alarm', Door: 'Tür offen',
  Check: 'Prüfmodus', Home: 'Referenzfahrt', Sleep: 'Ruhe', Getrennt: 'Getrennt', Verbinde: 'Verbinde' };
const JOB_NAME = { ready: 'bereit', running: 'läuft', paused: 'pausiert', done: 'fertig', stopped: 'gestoppt', error: 'Fehler' };

let status = null, logSeq = 0, viewer = null, loadedJob = null, jobs = [];
let jogMode = 'step', jogStep = 1;

/* ================================================================= Reiter */
function showTab(name) {
  $$('.tabs button').forEach((b) => b.classList.toggle('active', b.dataset.tab === name));
  $$('.tab').forEach((t) => t.classList.toggle('active', t.id === 'tab-' + name));
  try { localStorage.setItem('tab', name); } catch (e) { /* egal */ }
  if (name === 'jobs') loadJobs();
  if (name === 'settings') loadSystem();
  window.dispatchEvent(new Event('resize'));
}

/* ================================================================= Status */
async function poll() {
  try {
    status = await api('/api/status');
    renderStatus();
  } catch (e) {
    status = null;
    setPill('#pill-conn', 'bad', 'Server weg');
  }
  setTimeout(poll, status && status.job && status.job.state === 'running' ? 300 : 400);
}

function setPill(sel, cls, text) {
  const p = $(sel);
  p.className = 'pill ' + cls + (p.classList.contains('click') ? ' click' : '');
  p.textContent = text;
}

function renderStatus() {
  const s = status;
  setPill('#pill-conn', s.connected ? 'ok' : 'bad', s.connected ? (s.simulated ? 'Simulator' : 'Verbunden') : 'Getrennt');
  const stCls = { Idle: 'ok', Run: 'warn', Jog: 'warn', Home: 'warn', Hold: 'warn', Alarm: 'bad', Door: 'bad' }[s.state] || '';
  setPill('#pill-state', stCls, ST_NAME[s.state] || s.state);
  setPill('#pill-spindle', s.spindle_on ? 'warn' : '', s.spindle_on ? `Spindel ${Math.round(s.speed)}` : 'Spindel aus');
  const w = s.wpos, m = s.mpos;
  $('#pill-pos').textContent = `X ${num(w[0], 2)}  Y ${num(w[1], 2)}  Z ${num(w[2], 2)}`;
  $('#dro-x').textContent = num(w[0]); $('#dro-y').textContent = num(w[1]); $('#dro-z').textContent = num(w[2]);
  $('#dro-m').textContent = `${num(m[0], 2)} / ${num(m[1], 2)} / ${num(m[2], 2)}`;
  $('#dro-f').textContent = `${Math.round(s.feed)} mm/min`;
  $('#dro-s').textContent = s.spindle_on ? `${Math.round(s.speed)} (S)` : 'aus';
  $('#ov-f').textContent = s.ov[0] + ' %'; $('#ov-r').textContent = s.ov[1] + ' %'; $('#ov-s').textContent = s.ov[2] + ' %';
  const alarm = s.state === 'Alarm';
  $('#alarm-bar').classList.toggle('hidden', !alarm);
  if (alarm) $('#alarm-text').textContent = `ALARM${s.alarm ? ':' + s.alarm : ''} – ${s.alarm_text || 'Steuerung gesperrt (z. B. nach dem Einschalten). Entsperren oder Referenzfahrt.'}`;
  if (s.probe && s.probe.t !== (renderStatus._pt || 0)) {
    renderStatus._pt = s.probe.t;
    $('#probe-res').textContent = s.probe.ok ? `Angetastet bei Maschinen-Z ${num(s.probe.pos[2])} – Z-Nullpunkt gesetzt.` : 'Antasten fehlgeschlagen.';
  }
  // Job
  const j = s.job;
  const running = j && (j.state === 'running' || j.state === 'paused');
  $('#job-state').textContent = j ? `${j.name} · ${JOB_NAME[j.state] || j.state}` : 'kein Job';
  $('#job-state').style.color = j ? ({ running: 'var(--amber)', paused: 'var(--amber)', done: 'var(--teal)', error: 'var(--red)', stopped: 'var(--red)' }[j.state] || '') : '';
  $('#js-pct').textContent = j ? `${j.percent.toFixed(1)} %` : '0 %';
  $('#js-el').textContent = j ? fmtTime(j.elapsed) : '0:00';
  $('#js-eta').textContent = j && j.eta != null ? fmtTime(j.eta) : (s.job_info && j && j.state === 'ready' ? '≈ ' + fmtTime(s.job_info.seconds) : '–');
  $('#js-lines').textContent = j ? `${j.acked.toLocaleString('de-DE')}/${j.total.toLocaleString('de-DE')}` : '–';
  $('#job-bar').style.width = (j ? j.percent : 0) + '%';
  $('#job-msg').textContent = j ? [j.message, j.error_count ? `${j.error_count} Fehler – siehe Konsole` : ''].filter(Boolean).join(' · ') : '';
  $('#job-start').disabled = !s.connected || !j || running || s.state === 'Alarm';
  $('#job-pause').disabled = !j || j.state !== 'running';
  $('#job-resume').disabled = !j || j.state !== 'paused';
  $('#job-stop').disabled = !running;
  $$('[data-jog]').forEach((b) => (b.disabled = !s.connected || running));
  $('#job-load').disabled = running;
  if (viewer) {
    viewer.setTool(w[0], w[1], w[2]);
    if (j && loadedJob === j.name) viewer.setDone(j.state === 'ready' ? -1 : j.current_line);
  }
  if (j && loadedJob !== j.name && s.job_info && s.job_info.name === j.name) fetchJobGcode(j.name);
  if (s.log_seq !== logSeq) pollLog();
}

/* ================================================================= Steuerung */
async function action(name, extra = {}) {
  if (name === 'reset' || name === 'home') {
    if (name === 'home' && !(await confirmBox('Referenzfahrt', 'Die Fräse fährt alle Achsen auf ihre Endschalter. Nur ausführen, wenn Endschalter montiert und in GRBL aktiviert sind ($22=1).', 'Referenzfahrt starten'))) return;
  }
  if (name === 'frame' && !(await confirmBox('Rahmen abfahren', 'Die Fräse fährt in sicherer Höhe den Umriss des geladenen Jobs ab (Spindel bleibt aus). Nullpunkt muss gesetzt sein.', 'Abfahren'))) return;
  await run(() => api('/api/action', { body: { name, ...extra } }));
}

function initControl() {
  viewer = new Viewer($('#ctrl-view'));
  window.cncViewer = viewer; // zur Fehlersuche in der Browser-Konsole
  viewer.setGrid(300, 180);
  viewer.fit('iso', [0, 0, -10, 300, 180, 0]);
  viewer.setOrigin(0, 0, 0);
  $$('[data-view]').forEach((b) => b.addEventListener('click', () => viewer.fit(b.dataset.view)));
  document.addEventListener('click', (e) => {
    const a = e.target.closest('[data-action]');
    if (a) action(a.dataset.action);
    const r = e.target.closest('[data-rt]');
    if (r) run(() => api('/api/realtime', { body: { cmd: r.dataset.rt } }));
  });
  // Jog
  $$('[data-jogmode]').forEach((b) => b.addEventListener('click', () => { jogMode = b.dataset.jogmode; $$('[data-jogmode]').forEach((x) => x.classList.toggle('on', x === b)); }));
  $$('#jog-steps [data-step]').forEach((b) => b.addEventListener('click', () => { jogStep = +b.dataset.step; $$('#jog-steps .chip').forEach((x) => x.classList.toggle('on', x === b)); }));
  $$('[data-jog]').forEach((b) => {
    const dir = b.dataset.jog.split(',').map(Number);
    b.addEventListener('pointerdown', (e) => { e.preventDefault(); jogStart(dir); });
    ['pointerup', 'pointerleave', 'pointercancel'].forEach((ev) => b.addEventListener(ev, jogEnd));
  });
  document.addEventListener('keydown', (e) => {
    if (!$('#tab-control').classList.contains('active') || e.target.closest('input,select,textarea') || e.repeat) return;
    const map = { ArrowLeft: [-1, 0, 0], ArrowRight: [1, 0, 0], ArrowUp: [0, 1, 0], ArrowDown: [0, -1, 0], PageUp: [0, 0, 1], PageDown: [0, 0, -1] };
    if (map[e.key]) { e.preventDefault(); jogStart(map[e.key]); }
  });
  document.addEventListener('keyup', (e) => { if (['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'PageUp', 'PageDown'].includes(e.key)) jogEnd(); });
  // Spindel / Antasten
  $('#sp-range').addEventListener('input', () => ($('#sp-rpm').value = $('#sp-range').value));
  $('#sp-rpm').addEventListener('input', () => ($('#sp-range').value = $('#sp-rpm').value));
  $('#sp-on').addEventListener('click', () => action('spindle_on', { rpm: +$('#sp-rpm').value }));
  $('#sp-off').addEventListener('click', () => action('spindle_off'));
  $('#btn-probe').addEventListener('click', async () => {
    const th = parseFloat($('#probe-th').value);
    if (!(th >= 0)) return toast('Plattendicke eingeben', 'err');
    if (!(await confirmBox('Z antasten', `<ul class="checklist"><li>Tasterplatte liegt unter dem Fräser</li><li>Krokodilklemme am Fräser</li><li>Spindel ist aus</li></ul><div class="help">Der Fräser fährt langsam nach unten, bis er die Platte berührt (max. ${store.settings.probe_distance} mm). Danach wird Z = ${th} mm gesetzt.</div>`, 'Antasten'))) return;
    $('#probe-res').textContent = 'Taste an …';
    action('probe_z', { thickness: th });
  });
  // Job
  $('#job-load').addEventListener('click', () => loadJob($('#job-select').value));
  $('#job-start').addEventListener('click', startJob);
  $('#job-pause').addEventListener('click', () => run(() => api('/api/job/pause', { body: {} })));
  $('#job-resume').addEventListener('click', () => run(() => api('/api/job/resume', { body: {} })));
  $('#job-stop').addEventListener('click', async () => {
    if (await confirmBox('Job stoppen', 'Job wirklich abbrechen? Die Fräse hält an, die Spindel geht aus.', 'Stoppen', 'stop')) run(() => api('/api/job/stop', { body: {} }));
  });
}

let jogTimer = null;
function jogStart(dir) {
  if (!status || !status.connected) return;
  const feedXY = parseFloat($('#jog-feed').value) || 1000, feedZ = parseFloat($('#jog-feed-z').value) || 400;
  const feed = dir[2] ? feedZ : feedXY;
  if (jogMode === 'step') {
    run(() => api('/api/jog', { body: { x: dir[0] * jogStep, y: dir[1] * jogStep, z: dir[2] * jogStep, feed } }));
    return;
  }
  const far = 400;
  run(() => api('/api/jog', { body: { mode: 'start', x: dir[0] * far, y: dir[1] * far, z: dir[2] * Math.min(far, 60), feed } }));
  clearInterval(jogTimer);
  jogTimer = setInterval(() => api('/api/jog', { body: { mode: 'keep' } }).catch(() => {}), 250);
}
function jogEnd() {
  if (jogMode !== 'cont' || !jogTimer) return;
  clearInterval(jogTimer); jogTimer = null;
  api('/api/jog', { body: { mode: 'stop' } }).catch(() => {});
}

async function startJob() {
  const j = status && status.job;
  if (!j) return;
  if (store.settings.confirm_start) {
    const meta = jobs.find((x) => x.name === j.name) || {};
    const ok = await confirmBox('Job starten', `<div><b>${esc(j.name)}</b></div>
      <ul class="checklist">
        <li>Werkstück fest gespannt, Spannmittel außerhalb des Fräswegs</li>
        <li>Werkzeug eingespannt: <b>${esc(meta.tool || 'laut Job')}</b></li>
        <li>Nullpunkt gesetzt (X/Y vorne links bzw. Mitte, Z auf Oberkante Rohteil)</li>
        <li>Absaugung an, Schutzbrille auf</li>
        <li>Die Spindel startet automatisch</li></ul>
      ${status.job_info ? `<div class="help">Geschätzte Dauer ≈ ${fmtTime(status.job_info.seconds)}</div>` : ''}`, 'START', 'primary');
    if (!ok) return;
  }
  run(() => api('/api/job/start', { body: {} }));
}

async function loadJob(name) {
  if (!name) return false;
  const r = await run(() => api('/api/job/load', { body: { name } }));
  if (!r) return false;
  toast(`Job geladen: ${name}`);
  await fetchJobGcode(name);
  return true;
}

async function fetchJobGcode(name) {
  loadedJob = name;
  try {
    const txt = await api('/api/job/gcode');
    const parsed = parseGcode(txt);
    viewer.setGcode(parsed);
    $('#ctrl-empty').classList.toggle('hidden', !!parsed.bbox);
    if (parsed.bbox) viewer.fit('iso', parsed.bbox);
    $('#job-select').value = name;
  } catch (e) { toast(e.message, 'err'); }
}

/* ================================================================= Jobs */
async function loadJobs() {
  jobs = await api('/api/jobs').catch(() => []);
  const sel = $('#job-select');
  const cur = sel.value;
  sel.innerHTML = jobs.length ? jobs.map((j) => `<option>${esc(j.name)}</option>`).join('') : '<option value="">– keine Jobs –</option>';
  if (jobs.some((j) => j.name === cur)) sel.value = cur;
  const loaded = status && status.job ? status.job.name : '';
  $('#job-table').innerHTML = jobs.map((j) => `<tr class="${j.name === loaded ? 'loaded' : ''}">
    <td class="mono">${esc(j.name)}${j.ops ? `<div class="small muted">${esc(j.ops.join(', '))}${j.seconds ? ' · ≈ ' + fmtTime(j.seconds) : ''}</div>` : ''}</td>
    <td>${esc(j.tool || '–')}</td><td>${esc(j.material || '–')}</td>
    <td class="mono">${(j.size / 1024).toFixed(1)} KB</td><td class="mono small">${new Date(j.mtime * 1000).toLocaleString('de-DE')}</td>
    <td style="text-align:right;white-space:nowrap">
      <button class="btn sm primary" data-jact="load" data-n="${esc(j.name)}">Laden</button>
      <a class="btn sm" href="/api/jobs/${encodeURIComponent(j.name)}?dl=1">Download</a>
      <button class="btn sm danger" data-jact="del" data-n="${esc(j.name)}">Löschen</button></td></tr>`).join('');
  $('#job-empty').classList.toggle('hidden', jobs.length > 0);
}

function initJobs() {
  $('#job-upload-btn').addEventListener('click', () => $('#job-upload').click());
  $('#job-upload').addEventListener('change', async (e) => {
    for (const f of e.target.files) {
      const fd = new FormData(); fd.append('file', f);
      await run(() => api('/api/jobs', { body: fd }), `Hochgeladen: ${f.name}`);
    }
    e.target.value = '';
    loadJobs();
  });
  $('#job-table').addEventListener('click', async (e) => {
    const b = e.target.closest('[data-jact]');
    if (!b) return;
    const n = b.dataset.n;
    if (b.dataset.jact === 'load') { if (await loadJob(n)) showTab('control'); }
    else if (await confirmBox('Job löschen', `„${esc(n)}“ löschen?`, 'Löschen', 'danger')) {
      await run(() => api('/api/jobs/' + encodeURIComponent(n), { method: 'DELETE' }), 'Gelöscht');
      loadJobs();
    }
  });
}

/* ================================================================= Konsole */
async function pollLog() {
  try {
    const items = await api('/api/log?since=' + logSeq);
    if (!items.length) return;
    const out = $('#console-out');
    const stick = out.scrollTop + out.clientHeight >= out.scrollHeight - 20;
    const frag = document.createDocumentFragment();
    for (const it of items) {
      logSeq = Math.max(logSeq, it.n);
      const d = document.createElement('div');
      d.className = it.k;
      d.innerHTML = `<span class="ts">${new Date(it.t * 1000).toLocaleTimeString('de-DE')}</span>${it.k === 'tx' ? '&gt; ' : ''}${esc(it.m)}`;
      frag.appendChild(d);
      if (it.k === 'err' && !$('#tab-console').classList.contains('active')) toast(it.m, 'err');
    }
    out.appendChild(frag);
    while (out.childElementCount > 1500) out.firstElementChild.remove();
    if (stick) out.scrollTop = out.scrollHeight;
  } catch (e) { /* nächster Versuch */ }
}

function initConsole() {
  const hist = [];
  let hi = 0;
  const send = async (line) => {
    line = line.trim();
    if (!line) return;
    hist.push(line); hi = hist.length;
    await run(() => api('/api/command', { body: { line } }));
  };
  $('#console-in').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { send(e.target.value); e.target.value = ''; }
    else if (e.key === 'ArrowUp') { hi = Math.max(0, hi - 1); e.target.value = hist[hi] || ''; e.preventDefault(); }
    else if (e.key === 'ArrowDown') { hi = Math.min(hist.length, hi + 1); e.target.value = hist[hi] || ''; e.preventDefault(); }
  });
  $('#console-send').addEventListener('click', () => { send($('#console-in').value); $('#console-in').value = ''; });
  $$('[data-cmd]').forEach((b) => b.addEventListener('click', () => send(b.dataset.cmd)));
  $('#console-clear').addEventListener('click', () => ($('#console-out').innerHTML = ''));
}

/* ================================================================= Einstellungen */
const GRBL_DESC = {
  0: 'Schrittimpuls (µs)', 1: 'Schrittmotor-Leerlaufverzögerung (ms, 255 = immer an)', 2: 'Schrittimpuls invertieren', 3: 'Richtung invertieren (Maske)',
  4: 'Enable invertieren', 5: 'Endschalter invertieren', 6: 'Taster invertieren', 10: 'Statusbericht', 11: 'Kurvenabweichung (mm)',
  12: 'Bogentoleranz (mm)', 13: 'Angaben in Zoll', 20: 'Soft-Limits', 21: 'Hard-Limits (Endschalter)', 22: 'Referenzfahrt aktiv',
  23: 'Referenzfahrt-Richtung (Maske)', 24: 'Referenz-Vorschub fein', 25: 'Referenz-Suchvorschub', 26: 'Entprellen (ms)', 27: 'Freifahren (mm)',
  30: 'Max. Spindeldrehzahl (S)', 31: 'Min. Spindeldrehzahl (S)', 32: 'Lasermodus (bei Fräse 0!)',
  100: 'Schritte/mm X', 101: 'Schritte/mm Y', 102: 'Schritte/mm Z', 110: 'Max. Geschwindigkeit X', 111: 'Max. Geschwindigkeit Y',
  112: 'Max. Geschwindigkeit Z', 120: 'Beschleunigung X (mm/s²)', 121: 'Beschleunigung Y', 122: 'Beschleunigung Z',
  130: 'Max. Weg X (mm)', 131: 'Max. Weg Y', 132: 'Max. Weg Z',
};

async function loadSettings() {
  store.settings = await api('/api/settings');
  const s = store.settings;
  $$('[data-set]').forEach((el) => {
    const v = s[el.dataset.set];
    if (el.type === 'checkbox') el.checked = !!v; else el.value = v;
  });
  $('#probe-th').value = s.probe_thickness;
  $('#jog-feed').value = s.jog_feed; $('#jog-feed-z').value = s.jog_feed_z;
  $('#sp-range').max = s.max_rpm; $('#sp-rpm').value = $('#sp-rpm').value || Math.round(s.max_rpm * 0.8);
  $('#sp-range').value = $('#sp-rpm').value;
  window.dispatchEvent(new Event('profiles-changed'));
}

async function loadPorts() {
  const ports = await api('/api/ports').catch(() => []);
  const sel = $('#set-port');
  const cur = store.settings.port || '';
  sel.innerHTML = `<option value="">Automatisch (erster USB-Port)</option>` + ports.map((p) => `<option>${esc(p)}</option>`).join('');
  if (cur && !ports.includes(cur)) sel.insertAdjacentHTML('beforeend', `<option>${esc(cur)}</option>`);
  sel.value = cur;
}

function initSettings() {
  $('#set-save').addEventListener('click', saveSettings);
  $('#ports-refresh').addEventListener('click', loadPorts);
  $('#btn-connect').addEventListener('click', async () => {
    await saveSettings(true);
    run(() => api('/api/connect', { body: { port: $('#set-port').value } }), 'Verbinde …');
  });
  $('#btn-disconnect').addEventListener('click', () => run(() => api('/api/disconnect', { body: {} }), 'Getrennt'));
  $('#grbl-read').addEventListener('click', readGrbl);
  $('#grbl-body').addEventListener('click', async (e) => {
    const b = e.target.closest('[data-gset]');
    if (!b) return;
    const key = b.dataset.gset, value = $(`#g-${key}`).value;
    if (await confirmBox('GRBL-Einstellung ändern', `$${key} = ${esc(value)} in der Steuerung speichern?`, 'Speichern'))
      if (await run(() => api('/api/grbl/settings', { body: { key, value } }), `$${key} gespeichert`)) readGrbl();
  });
  // Update
  $('#upd-check').addEventListener('click', checkUpdate);
  $('#upd-install').addEventListener('click', async () => {
    if (await confirmBox('Update installieren', 'Die neue Version wird geladen, geprüft und installiert. Danach startet das Programm neu (ca. 10 s).', 'Installieren'))
      if (await run(() => api('/api/system/update', { body: {} }))) watchUpdate();
  });
  $('#upd-zip-btn').addEventListener('click', () => $('#upd-zip').click());
  $('#upd-zip').addEventListener('change', async (e) => {
    const f = e.target.files[0];
    if (!f) return;
    const fd = new FormData(); fd.append('file', f);
    if (await run(() => api('/api/system/update', { body: fd }))) watchUpdate();
    e.target.value = '';
  });
  $('#upd-rollback').addEventListener('click', async () => {
    const n = $('#upd-backups').value;
    if (!n) return toast('Keine Sicherung vorhanden', 'warn');
    if (await confirmBox('Sicherung wiederherstellen', `${esc(n)} wiederherstellen? Das Programm startet danach neu.`, 'Wiederherstellen'))
      if (await run(() => api('/api/system/rollback', { body: { name: n } }))) watchUpdate();
  });
  $('#pill-update').addEventListener('click', () => showTab('settings'));
}

async function saveSettings(silent) {
  const o = {};
  $$('[data-set]').forEach((el) => { o[el.dataset.set] = el.type === 'checkbox' ? el.checked : el.value; });
  o.port = $('#set-port').value;
  const r = await run(() => api('/api/settings', { body: o }), silent === true ? null : 'Einstellungen gespeichert');
  if (r) { store.settings = r.settings; window.dispatchEvent(new Event('profiles-changed')); }
}

async function readGrbl() {
  $('#grbl-body').innerHTML = '<tr><td class="muted">Lese …</td></tr>';
  const r = await run(() => api('/api/grbl/settings'));
  if (!r) { $('#grbl-body').innerHTML = '<tr><td class="muted">Nicht verbunden?</td></tr>'; return; }
  $('#grbl-body').innerHTML = Object.entries(r).map(([k, v]) => `<tr><td>$${k}</td><td class="muted small">${GRBL_DESC[k] || ''}</td>
    <td><input id="g-${k}" value="${esc(v)}"></td><td><button class="btn sm" data-gset="${k}">Setzen</button></td></tr>`).join('');
}

async function loadSystem() {
  const r = await api('/api/system').catch(() => null);
  if (!r) return;
  $('#upd-cur').textContent = 'v' + r.version;
  $('#upd-backups').innerHTML = r.backups.length ? r.backups.map((b) => `<option>${esc(b)}</option>`).join('') : '<option value="">– keine –</option>';
  if (r.update.log.length) { $('#upd-log').classList.remove('hidden'); $('#upd-log').textContent = r.update.log.join('\n'); }
  loadPorts();
  return r;
}

async function checkUpdate(silent) {
  try {
    const r = await api('/api/system/check', { body: {} });
    $('#upd-install').disabled = !r.available;
    $('#pill-update').classList.toggle('hidden', !r.available);
    $('#upd-info').innerHTML = r.available ? `<span style="color:var(--amber)">Neue Version v${esc(r.latest)} verfügbar</span> (installiert: v${esc(r.current)})`
      : `Aktuell (v${esc(r.current)}, Repo: v${esc(r.latest)})`;
  } catch (e) {
    if (silent !== true) $('#upd-info').innerHTML = `<span style="color:var(--red)">Prüfung fehlgeschlagen: ${esc(e.message)}</span>`;
  }
}

function watchUpdate() {
  $('#upd-log').classList.remove('hidden');
  const tick = async () => {
    try {
      const r = await api('/api/system');
      $('#upd-log').textContent = r.update.log.join('\n');
      if (r.update.running || r.update.result === 'ok') {
        if (r.update.result === 'ok') return waitRestart();
        return setTimeout(tick, 800);
      }
    } catch (e) { return waitRestart(); }
  };
  tick();
}

function waitRestart() {
  $('#upd-log').textContent += '\nWarte auf Neustart …';
  const t0 = Date.now();
  const tryIt = async () => {
    await new Promise((r) => setTimeout(r, 2000));
    try { await api('/api/system'); if (Date.now() - t0 > 3000) return location.reload(); } catch (e) { /* noch nicht da */ }
    if (Date.now() - t0 < 90000) tryIt(); else $('#upd-log').textContent += '\nKein Neustart erkannt – bitte Seite manuell neu laden.';
  };
  tryIt();
}

/* ================================================================= Start */
async function init() {
  $$('.tabs button').forEach((b) => b.addEventListener('click', () => showTab(b.dataset.tab)));
  initControl();
  initJobs();
  initConsole();
  initSettings();
  initProfiles();
  initCam({ loadJobs, loadJob, showTab });
  await loadSettings().catch((e) => toast(e.message, 'err'));
  await loadProfiles().catch((e) => toast(e.message, 'err'));
  await loadJobs();
  let tab = 'control';
  try { tab = localStorage.getItem('tab') || 'control'; } catch (e) { /* egal */ }
  showTab(tab);
  poll();
  setTimeout(() => checkUpdate(true), 4000);
  setInterval(() => checkUpdate(true), 6 * 3600 * 1000);
}

init();
