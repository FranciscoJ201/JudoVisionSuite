/**
 * app.js – application shell.
 *
 * Builds the tool tabs, owns the global model picker (filtered to the model
 * tasks the active tool accepts), routes keyboard shortcuts to the active tool
 * and starts the jobs drawer.
 *
 * Tool modules export ``{ id, title, tasks, create(root, ctx) }`` where
 * ``create`` returns an object with optional ``onShow()``, ``onHide()``,
 * ``onKey(event)`` and ``onModelChange(name)``. Tools stay mounted when hidden
 * so switching tabs keeps their state.
 */
import * as api from './api.js';
import { h, guard, toast, initJobsDrawer, modalOpen, loadDataDir } from './ui.js';
import viewer from './tools/viewer.js';
import topdown from './tools/topdown.js';
import limbs from './tools/limbs.js';
import labeler from './tools/labeler.js';
import scoring from './tools/scoring/index.js';
import modelsTab from './tools/models.js';

const TOOLS = [
  viewer,
  topdown,
  limbs,
  labeler,
  scoring,
  modelsTab,
];

const state = {
  models: [],
  active: null,        // active tool definition
  instances: {},       // id -> {def, root, inst}
};

// ---------------------------------------------------------------------------
// Model picker
// ---------------------------------------------------------------------------
const modelSelect = document.getElementById('modelSelect');
const modelTask = document.getElementById('modelTask');

/** localStorage key holding the chosen model for a tool. @param {Object} def tool */
const modelKey = (def) => `jvs.model.${def.id}`;

/**
 * Selected model name for a tool, or '' if none.
 * @param {Object} def - Tool definition.
 * @returns {string}
 */
function modelFor(def) {
  const name = localStorage.getItem(modelKey(def)) || '';
  return state.models.some((m) => m.name === name) ? name : '';
}

/** Fetch the model list from the backend and rebuild the picker. */
async function loadModels() {
  const res = await guard(() => api.get('/api/models'));
  if (!res) return;
  state.models = res.models;
  renderModelPicker();
}

/** Rebuild the picker options for the active tool. */
function renderModelPicker() {
  const def = state.active;
  if (!def) return;
  // Tabs that use no model (the Models tab) hide the picker.
  document.querySelector('.model-picker').hidden = Boolean(def.noModel);
  const ok = state.models.filter((m) => !m.task_known || def.tasks.includes(m.task));
  modelSelect.replaceChildren(h('option', { value: '', text: ok.length ? '— choose a model —' : '(no matching models: see the Models tab)' }),
    ...ok.map((m) => h('option', {
      value: m.name,
      text: `${m.name}  ·  ${m.task_known ? m.task : '?'}  ·  ${m.size_mb} MB${m.offline ? '  ☁' : ''}`,
    })));
  modelSelect.value = modelFor(def);
  modelSelect.title = `Accepted by ${def.title}: ${def.tasks.join(' / ')} models.  ☁ = stored in iCloud, downloads on first use.`;
  updateTaskBadge();
}

/** Show the selected model's task next to the picker. */
function updateTaskBadge() {
  const m = state.models.find((x) => x.name === modelSelect.value);
  modelTask.textContent = m ? (m.task_known ? m.task : '?') : '';
  modelTask.className = `badge ${m && m.task_known ? m.task : ''}`;
  modelTask.hidden = !m;
}

modelSelect.addEventListener('change', async () => {
  const def = state.active;
  const name = modelSelect.value;
  let m = state.models.find((x) => x.name === name);
  if (m && !m.task_known) {
    // Custom weights (e.g. best.pt) – load once in Python to learn the task.
    modelSelect.disabled = true;
    toast(`Checking ${name} (loading it once to read its task)…`);
    const res = await guard(() => api.post('/api/models/probe', { name }));
    modelSelect.disabled = false;
    await loadModels();          // re-renders the picker, so restore the pending choice
    modelSelect.value = name;
    m = state.models.find((x) => x.name === name);
    if (!res || !def.tasks.includes(res.task)) {
      if (res) toast(`${name} is a ${res.task} model; ${def.title} needs ${def.tasks.join(' / ')}.`, 'warn');
      modelSelect.value = modelFor(def);
      updateTaskBadge();
      return;
    }
  }
  localStorage.setItem(modelKey(def), name);
  updateTaskBadge();
  const inst = state.instances[def.id]?.inst;
  if (inst?.onModelChange) inst.onModelChange(name);
});
document.getElementById('modelRefresh').onclick = loadModels;

// ---------------------------------------------------------------------------
// Tabs / tools
// ---------------------------------------------------------------------------
const tabsEl = document.getElementById('tabs');
const toolRoot = document.getElementById('toolRoot');

/**
 * Activate a tool tab, creating the tool the first time.
 * @param {string} id - Tool id.
 */
function activate(id) {
  const def = TOOLS.find((t) => t.id === id) || TOOLS[0];
  const prev = state.active && state.instances[state.active.id];
  if (prev && prev.def !== def) { prev.root.hidden = true; if (prev.inst.onHide) prev.inst.onHide(); }
  state.active = def;
  localStorage.setItem('jvs.tab', def.id);
  tabsEl.querySelectorAll('.tab').forEach((b) => b.classList.toggle('active', b.dataset.id === def.id));
  let entry = state.instances[def.id];
  if (!entry) {
    const root = h('div.tool');
    toolRoot.append(root);
    const ctx = { getModel: () => modelFor(def), models: () => state.models, reloadModels: loadModels };
    entry = { def, root, inst: def.create(root, ctx) };
    state.instances[def.id] = entry;
  }
  entry.root.hidden = false;
  renderModelPicker();
  if (entry.inst.onShow) entry.inst.onShow();
}

for (const t of TOOLS) {
  tabsEl.append(h('button.tab', { 'data-id': t.id, onclick: () => activate(t.id) },
    t.title, t.soon ? h('span.soon', { text: t.soon }) : null));
}

// Keyboard shortcuts go to the active tool unless the user is typing.
document.addEventListener('keydown', (e) => {
  if (modalOpen()) return;
  const tag = (e.target.tagName || '').toLowerCase();
  // (checkboxes, radios and sliders don't take typing, so shortcuts still work after clicking them)
  if (['input', 'textarea', 'select'].includes(tag) && !['range', 'checkbox', 'radio'].includes(e.target.type)) return;
  const inst = state.active && state.instances[state.active.id]?.inst;
  if (inst?.onKey) inst.onKey(e);
});

initJobsDrawer();
await loadDataDir();       // default folder for "Save as" dialogs
await loadModels();
activate(localStorage.getItem('jvs.tab') || TOOLS[0].id);
