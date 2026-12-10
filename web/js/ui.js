/**
 * ui.js – shared UI pieces: element builder, toasts, modal dialogs, the
 * server-side file picker and the background-jobs drawer.
 */
import * as api from './api.js';

/**
 * Tiny element builder.
 * @param {string} tag - Tag name, optionally with classes: "button.btn.primary".
 * @param {Object} [attrs] - Attributes / properties. ``on*`` keys add listeners,
 *   ``text`` sets textContent, ``html`` sets innerHTML, ``style`` may be an object.
 * @param {...(Node|string)} children - Child nodes or strings.
 * @returns {HTMLElement} The element.
 */
export function h(tag, attrs = {}, ...children) {
  const [name, ...classes] = tag.split('.');
  const el = document.createElement(name);
  if (classes.length) el.className = classes.join(' ');
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
    else if (k === 'text') el.textContent = v;
    else if (k === 'html') el.innerHTML = v;
    else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
    else if (k === 'class') el.className += ` ${v}`;
    else if (k in el && typeof v !== 'string') el[k] = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

/**
 * Show a toast message.
 * @param {string} msg - Text.
 * @param {'info'|'ok'|'err'|'warn'} [kind='info'] - Colour.
 * @param {number} [ms=4000] - Auto-hide delay (errors stay 8 s).
 */
export function toast(msg, kind = 'info', ms = 4000) {
  const el = h(`div.toast.${kind}`, { text: msg });
  document.getElementById('toasts').append(el);
  setTimeout(() => el.remove(), kind === 'err' ? Math.max(ms, 8000) : ms);
}

/**
 * Run an async action and report its error as a toast.
 * @param {()=>Promise<any>} fn - Action.
 * @returns {Promise<any>} The action result, or undefined on error.
 */
export async function guard(fn) {
  try { return await fn(); } catch (e) { console.error(e); toast(e.message || String(e), 'err'); return undefined; }
}

// ---------------------------------------------------------------------------
// Modal
// ---------------------------------------------------------------------------
let modalResolve = null;

/**
 * Open the modal with custom content. Only one modal at a time.
 * @param {string} title - Header text.
 * @param {HTMLElement} body - Body content.
 * @param {HTMLElement[]} footer - Footer elements (buttons).
 * @returns {Promise<any>} Resolves with whatever ``closeModal(value)`` passes.
 */
export function openModal(title, body, footer) {
  const backdrop = document.getElementById('modalBackdrop');
  const modal = document.getElementById('modal');
  modal.replaceChildren(h('div.modal-head', { text: title }), h('div.modal-body', {}, body),
    h('div.modal-foot', {}, ...footer));
  backdrop.hidden = false;
  return new Promise((resolve) => { modalResolve = resolve; });
}

/**
 * Close the modal and resolve its promise.
 * @param {any} value - Result value (null for cancel).
 */
export function closeModal(value = null) {
  document.getElementById('modalBackdrop').hidden = true;
  const r = modalResolve; modalResolve = null;
  if (r) r(value);
}

/** True while a modal is open (tools ignore shortcut keys then). */
export const modalOpen = () => !document.getElementById('modalBackdrop').hidden;

document.addEventListener('keydown', (e) => {
  if (modalOpen() && e.key === 'Escape') closeModal(null);
});

/**
 * Yes/No confirmation dialog.
 * @param {string} title - Header.
 * @param {string} message - Explanation.
 * @param {string} [okText='OK'] - Confirm button text.
 * @param {boolean} [danger=false] - Style the confirm button as destructive.
 * @returns {Promise<boolean>} True if confirmed.
 */
export async function confirmDialog(title, message, okText = 'OK', danger = false) {
  const ok = h(`button.btn.${danger ? 'danger' : 'primary'}`, { text: okText, onclick: () => closeModal(true) });
  const res = openModal(title, h('div.note', { text: message, style: { fontSize: '13px', whiteSpace: 'pre-line' } }),
    [h('button.btn', { text: 'Cancel', onclick: () => closeModal(false) }), ok]);
  ok.focus();
  return Boolean(await res);
}

/**
 * Small form dialog.
 * @param {string} title - Header.
 * @param {{key:string,label:string,type?:string,value?:any,min?:number,max?:number,step?:number}[]} fields
 * @param {string} [okText='OK'] - Submit text.
 * @returns {Promise<Object|null>} Values keyed by field key, or null if cancelled.
 */
export async function formDialog(title, fields, okText = 'OK') {
  const inputs = {};
  const grid = h('div.form-grid');
  for (const f of fields) {
    const inp = h('input', { type: f.type || 'text', value: f.value ?? '', min: f.min, max: f.max, step: f.step || 'any' });
    inputs[f.key] = inp;
    grid.append(h('label', { text: f.label }), inp);
  }
  const submit = () => {
    const out = {};
    for (const f of fields) {
      const v = inputs[f.key].value.trim();
      if (f.type === 'number') {
        const n = Number(v);
        if (v === '' || Number.isNaN(n) || (f.min !== undefined && n < f.min) || (f.max !== undefined && n > f.max)) {
          toast(`${f.label}: enter a number${f.min !== undefined ? ` between ${f.min} and ${f.max}` : ''}`, 'warn');
          inputs[f.key].focus();
          return;
        }
        out[f.key] = n;
      } else out[f.key] = v;
    }
    closeModal(out);
  };
  grid.addEventListener('keydown', (e) => { if (e.key === 'Enter') submit(); });
  const res = openModal(title, grid, [h('button.btn', { text: 'Cancel', onclick: () => closeModal(null) }),
    h('button.btn.primary', { text: okText, onclick: submit })]);
  setTimeout(() => inputs[fields[0].key]?.focus(), 0);
  return res;
}

// ---------------------------------------------------------------------------
// File picker (server-side, gives real absolute paths)
// ---------------------------------------------------------------------------
export const EXT = {
  video: ['.mp4', '.mov', '.avi', '.mkv', '.m4v', '.webm'],
  json: ['.json'],
  image: ['.jpg', '.jpeg', '.png', '.bmp'],
  audio: ['.mp3', '.wav', '.m4a', '.aac', '.ogg', '.oga', '.flac', '.opus'],
};

/**
 * Let the user pick a file (or folder) from disk, or choose where to save one.
 * @param {Object} opts
 * @param {string} opts.title - Dialog title.
 * @param {string[]} [opts.exts] - Allowed extensions (files only).
 * @param {boolean} [opts.folder=false] - Pick a folder instead of a file.
 * @param {string} [opts.memoryKey] - localStorage key remembering the last folder.
 * @param {string} [opts.startDir] - Folder to open first.
 * @param {boolean} [opts.save=false] - "Save as" mode: browse to a folder and type
 *   a file name; an existing file is only replaced after a second click.
 * @param {string} [opts.defaultName] - File name pre-filled in save mode.
 * @returns {Promise<string|null>} Absolute path, or null if cancelled.
 */
export async function pickFile({ title, exts = null, folder = false, memoryKey = 'pick', startDir = null,
  save = false, defaultName = '' }) {
  const memKey = `jvs.pick.${memoryKey}`;
  // Open mode: an explicit startDir wins. Save mode: the last folder used for this kind of output wins.
  let current = (save ? (localStorage.getItem(memKey) || startDir) : (startDir || localStorage.getItem(memKey))) || '';
  let selected = null;
  let names = new Set();          // files in the listed folder (save mode: overwrite check)
  let armed = null;               // save mode: path whose replacement was asked for once

  const pathInput = h('input', { type: 'text' });
  const list = h('div.picker-list');
  const roots = h('div.picker-roots');
  const status = h('span.grow.path');
  const nameInput = h('input', { type: 'text', value: defaultName, spellcheck: false });
  const okBtn = h('button.btn.primary', { text: save ? 'Save' : folder ? 'Use this folder' : 'Open' });

  let sep = '/';                  // path separator reported by Python ('\\' on Windows)
  // Remember the folder being shown (never cut a file path apart: Windows uses '\\').
  const choose = (p) => { localStorage.setItem(memKey, folder ? p : current); closeModal(p); };

  /** Save mode: validate the typed name, ask once before replacing, then close. */
  function trySave() {
    let name = nameInput.value.trim();
    if (!name || /[/\\]/.test(name) || /^\.+$/.test(name)) { toast('Enter a file name (no slashes).', 'warn'); nameInput.focus(); return; }
    const ext = exts && exts[0];
    if (ext && !exts.some((e) => name.toLowerCase().endsWith(e))) name += ext;
    const full = current.endsWith(sep) ? `${current}${name}` : `${current}${sep}${name}`;
    const exists = sep === '\\' ? [...names].some((n) => n.toLowerCase() === name.toLowerCase()) : names.has(name);   // Windows names ignore case
    if (exists && armed !== full) {
      armed = full;
      status.textContent = `${name} already exists here. Click Replace to overwrite it.`;
      status.style.color = 'var(--warn)';
      okBtn.textContent = 'Replace';
      return;
    }
    choose(full);
  }

  /** Save mode: forget a pending "Replace" once the name or folder changes. */
  function disarm() {
    armed = null; okBtn.textContent = 'Save'; status.style.color = '';
    status.textContent = current;
  }

  async function load(dir) {
    const res = await guard(() => api.get('/api/fs/list', { path: dir, exts: (exts || []).join(','), nearest: save ? '1' : '' }));
    if (!res) return;
    current = res.path; selected = folder ? res.path : null; sep = res.sep || '/';
    names = new Set(res.entries.filter((e) => !e.is_dir).map((e) => e.name));
    pathInput.value = res.path;
    status.textContent = folder || save ? res.path : '';
    if (save) disarm();
    list.replaceChildren();
    if (res.parent) list.append(h('div.picker-item', { ondblclick: () => load(res.parent), onclick: () => load(res.parent) },
      h('span', { text: '↩' }), h('span.name', { text: '..' })));
    for (const e of res.entries) {
      const item = h('div.picker-item', {},
        h('span', { text: e.is_dir ? '📁' : '📄' }), h('span.name', { text: e.name }),
        h('span.meta', { text: e.is_dir ? '' : fmtSize(e.size) }), h('span.meta', { text: e.mtime }));
      item.addEventListener('click', () => {
        if (e.is_dir) { load(e.path); return; }
        if (folder) return;
        if (save) { nameInput.value = e.name; disarm(); return; }
        list.querySelectorAll('.sel').forEach((x) => x.classList.remove('sel'));
        item.classList.add('sel'); selected = e.path; status.textContent = e.path;
      });
      item.addEventListener('dblclick', () => { if (!e.is_dir && !folder && !save) choose(e.path); });
      list.append(item);
    }
    if (!res.entries.length) list.append(h('div.picker-item.muted', { text: exts ? `No ${exts.join(' ')} files here` : 'Empty folder' }));
  }

  pathInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') load(pathInput.value); });
  nameInput.addEventListener('input', disarm);
  nameInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') trySave(); });
  okBtn.addEventListener('click', () => {
    if (save) trySave();
    else if (selected) choose(selected);
    else toast('Select a file first', 'warn');
  });
  const rootsRes = await guard(() => api.get('/api/fs/roots'));
  for (const r of rootsRes?.roots || []) roots.append(h('button', { text: r.label, title: r.path, onclick: () => load(r.path) }));

  const main = h('div.picker-main', {},
    h('div.picker-path', {}, pathInput, h('button.btn.small', { text: 'Go', onclick: () => load(pathInput.value) })), list);
  if (save) main.append(h('div.saveas-name', {}, h('span.muted', { text: 'File name' }), nameInput));
  const body = h('div.picker', {}, roots, main);
  const res = openModal(title, body, [status, h('button.btn', { text: 'Cancel', onclick: () => closeModal(null) }), okBtn]);
  await load(current);
  if (save) { nameInput.focus(); nameInput.setSelectionRange(0, nameInput.value.replace(/\.[^.]*$/, '').length); }
  return res;
}

/**
 * "Save as" dialog for an export: pick the folder and file name.
 * @param {Object} opts
 * @param {string} opts.title - Dialog title.
 * @param {string} opts.defaultName - Suggested file name (with extension).
 * @param {string} opts.defaultDir - Folder used the first time (the suite's usual place).
 * @param {string} opts.kind - Remembers the last folder per kind of output (e.g. 'csv').
 * @param {string} opts.ext - Extension the file must have (e.g. '.csv').
 * @returns {Promise<string|null>} Absolute path to write, or null if cancelled.
 */
export function saveAs({ title, defaultName, defaultDir, kind, ext }) {
  return pickFile({ title, exts: [ext], memoryKey: `save.${kind}`, startDir: defaultDir, save: true, defaultName });
}

/**
 * Dialog with several answers (e.g. Load previous / Re-track / Cancel).
 * @param {string} title - Header.
 * @param {string} message - Explanation (line breaks kept).
 * @param {{key:string,text:string,kind?:'primary'|'danger'}[]} choices - Buttons, left to right.
 * @returns {Promise<string|null>} Key of the chosen button, or null if cancelled (Esc / Cancel).
 */
export async function choiceDialog(title, message, choices) {
  const btns = choices.map((c) => h(`button.btn${c.kind ? `.${c.kind}` : ''}`, { text: c.text, onclick: () => closeModal(c.key) }));
  const res = openModal(title, h('div.note', { text: message, style: { fontSize: '13px', whiteSpace: 'pre-line' } }),
    [h('button.btn', { text: 'Cancel', onclick: () => closeModal(null) }), ...btns]);
  (btns.find((b) => b.classList.contains('primary')) || btns[0])?.focus();
  return (await res) ?? null;
}

/**
 * One-line description of earlier tracking, for the "Load previous / Re-track" prompt.
 * @param {Object} meta - Sidecar saved with the tracking (model, conf, created, frames / frame_count, imported_from).
 * @param {string} [count] - Extra size text, e.g. "4,120 frames".
 * @returns {string}
 */
export function trackingSummary(meta = {}, count = '') {
  if (meta.imported_from) return `Tracks imported from ${basename(meta.imported_from)}${meta.imported ? ` on ${meta.imported}` : ''}${count ? `, ${count}` : ''}.`;
  const when = meta.created ? ` on ${meta.created}` : '';
  const model = meta.model ? ` with ${meta.model}` : ' (model not recorded)';
  const conf = meta.conf !== undefined ? ` (conf ${meta.conf})` : '';
  return `Already tracked${when}${model}${conf}${count ? `, ${count}` : ''}.`;
}

/**
 * Make a string safe as a file name, like the backend's ``sanitize_filename``
 * (spaces -> "_", only letters, digits, "_", "-", "." kept, no leading dots).
 * @param {string} name - Any text.
 * @param {string} [fallback='unnamed'] - Used when nothing is left.
 * @returns {string}
 */
export function safeName(name, fallback = 'unnamed') {
  const s = String(name || '').replace(/ /g, '_').replace(/[^\w\-.]/g, '').replace(/^\.+/, '');
  return s || fallback;
}

/**
 * "Save to" folder for limb measurements, shared by Pose Viewer and Limb
 * Measurement so every measurement lands in the same place ('' = data/limbs).
 * @returns {string}
 */
export function measureOutRoot() {
  const old = localStorage.getItem('jvs.limbs.outRoot');       // setting from before it was shared
  if (old !== null) { localStorage.setItem('jvs.measure.outRoot', old); localStorage.removeItem('jvs.limbs.outRoot'); }
  return localStorage.getItem('jvs.measure.outRoot') || '';
}

/**
 * Change the shared measurement folder.
 * @param {string} root - Folder path, or '' for the suite's data/limbs.
 */
export function setMeasureOutRoot(root) {
  if (root) localStorage.setItem('jvs.measure.outRoot', root); else localStorage.removeItem('jvs.measure.outRoot');
}

/**
 * Reference line used for limb measurement (same as backend ``measure.reference``):
 * nose to the midpoint of both ankles (or the one valid ankle), vertical pixels only.
 * @param {number[][]} k - 17 keypoints [x, y, conf].
 * @returns {{px:number, head:number[], base:number[]}|null}
 */
export function measureReference(k) {
  if (!k || k.length !== 17) return null;
  const ok = (p) => p[0] > 0 && p[1] > 0;
  const la = k[15], ra = k[16];
  let base = null;
  if (ok(la) && ok(ra)) base = [(la[0] + ra[0]) / 2, (la[1] + ra[1]) / 2];
  else if (ok(la)) base = [la[0], la[1]];
  else if (ok(ra)) base = [ra[0], ra[1]];
  const head = k[0];
  if (head[1] === 0 || !base) return null;
  return { px: Math.abs(base[1] - head[1]), head: [head[0], head[1]], base };
}

/** Folder that holds the suite's data (filled by ``loadDataDir``). */
export let DATA_DIR = '';

/** Ask the backend once where the data folder is (used as the default save place). */
export async function loadDataDir() {
  const r = await guard(() => api.get('/api/health'));
  if (r) DATA_DIR = r.data_dir;
  return DATA_DIR;
}

/** Human-readable size. @param {number} n bytes @returns {string} */
export function fmtSize(n) {
  if (n == null) return '';
  if (n < 1024) return `${n} B`;
  if (n < 1048576) return `${(n / 1024).toFixed(0)} KB`;
  if (n < 1073741824) return `${(n / 1048576).toFixed(1)} MB`;
  return `${(n / 1073741824).toFixed(2)} GB`;
}

/** Last path component. @param {string} p @returns {string} */
/**
 * Last part(s) of a path, for display; works with "/" and Windows "\\" paths.
 * @param {string} p - Path.
 * @param {number} [n=1] - How many trailing parts (joined with "/").
 * @returns {string}
 */
export const pathTail = (p, n = 1) => (p || '').split(/[\\/]/).filter(Boolean).slice(-n).join('/');

/** File name of a path ("/" or "\\" separators). @param {string} p @returns {string} */
export const basename = (p) => pathTail(p, 1);

// ---------------------------------------------------------------------------
// Jobs drawer
// ---------------------------------------------------------------------------
let jobsTimer = null;

/**
 * Refresh the jobs drawer and the running-count pill. Polls quickly while
 * jobs run or the drawer is open, slowly otherwise.
 */
export async function refreshJobs() {
  clearTimeout(jobsTimer);
  const drawer = document.getElementById('jobsDrawer');
  let running = 0;
  try {
    const { jobs } = await api.get('/api/jobs');
    running = jobs.filter((j) => ['queued', 'running'].includes(j.status)).length;
    const pill = document.getElementById('jobsCount');
    pill.textContent = running; pill.className = `pill${running ? '' : ' idle'}`;
    if (!drawer.hidden) {
      const list = document.getElementById('jobsList');
      list.replaceChildren(...(jobs.length ? jobs.map(renderJob) : [h('div.note', { text: 'No jobs yet. Long tasks (tracking, rendering, training) appear here.' })]));
    }
  } catch { /* server restarting */ }
  jobsTimer = setTimeout(refreshJobs, running || !drawer.hidden ? 1000 : 4000);
}

/**
 * Build one job card.
 * @param {Object} j - Job state from the API.
 * @returns {HTMLElement} Card.
 */
function renderJob(j) {
  const card = h('div.job', {},
    h('div.job-head', {}, h('span.job-title', { text: j.title }), h(`span.job-status.${j.status}`, { text: j.status }),
      ['queued', 'running'].includes(j.status)
        ? h('button.btn.small.danger', { text: 'Cancel', onclick: () => guard(() => api.post(`/api/jobs/${j.id}/cancel`)) }) : null),
    h('div.progress', {}, h('div', { style: { width: `${j.progress}%` } })),
    h('div.muted', { text: `${j.progress}%  ·  started ${new Date(j.created * 1000).toLocaleTimeString()}` }));
  if (j.error) card.append(h('div', { text: j.error, style: { color: 'var(--err)', marginTop: '4px' } }));
  const pre = h('pre', { text: (j.logs || []).join('\n') });
  card.append(h('button.btn.small.ghost', {
    text: 'Show log', style: { marginTop: '4px' },
    onclick: async () => { const full = await guard(() => api.get(`/api/jobs/${j.id}`, { tail: 300 })); if (full) { pre.textContent = full.logs.join('\n'); card.append(pre); } },
  }));
  return card;
}

/** Wire the jobs button / drawer; call once at startup. */
export function initJobsDrawer() {
  const drawer = document.getElementById('jobsDrawer');
  document.getElementById('jobsBtn').onclick = () => { drawer.hidden = !drawer.hidden; refreshJobs(); };
  document.getElementById('jobsClose').onclick = () => { drawer.hidden = true; };
  refreshJobs();
}

/**
 * Start a job from a tool, show progress in the given element and resolve
 * when it finishes.
 * @param {Promise<{job:Object}>} startPromise - The API call that starts the job.
 * @param {HTMLElement} [progressEl] - Element whose text shows progress.
 * @returns {Promise<Object|null>} Job result on success, null otherwise.
 */
export async function runJob(startPromise, progressEl) {
  const started = await guard(() => startPromise);
  if (!started) return null;
  refreshJobs();
  const job = await api.waitJob(started.job.id, (j) => {
    if (progressEl) progressEl.textContent = `${j.title}: ${j.progress}%  ${(j.logs || []).slice(-1)[0] || ''}`;
  });
  if (progressEl) progressEl.textContent = '';
  refreshJobs();
  if (job.status === 'done') return job.result;
  if (job.status === 'error') toast(job.error, 'err');
  else toast(`${job.title}: ${job.status}`, 'warn');
  return null;
}
