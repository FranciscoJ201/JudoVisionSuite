/**
 * models.js – Models tab.
 *
 * One place to manage the YOLO weights every tool picks from:
 *  - Installed: the files in the suite's models folder, with their task and
 *    size. Unknown tasks (custom weights such as best.pt) can be checked, and
 *    any model can be removed (moved to data/trash/models, not deleted).
 *  - Add your own: copy a .pt / .onnx / .engine from anywhere on disk.
 *  - Download: tick official YOLO pose / detect models and Python downloads
 *    them from the ultralytics GitHub release as a background job.
 *
 * The top-bar model picker is hidden on this tab (``noModel``) and refreshed
 * through ``ctx.reloadModels()`` after every change.
 */
import * as api from '../api.js';
import { h, guard, toast, pickFile, runJob, confirmDialog, formDialog, basename } from '../ui.js';

const MODEL_EXTS = ['.pt', '.onnx', '.engine'];
const SIZE_HINT = { n: 'nano', s: 'small', m: 'medium', l: 'large', x: 'extra large' };

export default {
  id: 'models',
  title: 'Models',
  tasks: [],
  noModel: true,

  /**
   * Build the tool UI.
   * @param {HTMLElement} root - Container.
   * @param {{models:()=>Object[], reloadModels:()=>Promise<void>}} ctx - Shell context.
   * @returns {Object} Tool instance.
   */
  create(root, ctx) {
    const S = { cat: null, picked: new Set(), busy: false, modelsDir: '' };

    // ------------------------------------------------------------------
    // Layout
    // ------------------------------------------------------------------
    const side = h('div.side');
    const page = h('div.models-page');
    root.append(side, h('div.workspace', {}, page));

    const dirEl = h('div.path');
    const progress = h('div.note');
    side.append(
      h('h4', { text: 'Models' }),
      h('div.note', { text: 'Every tool picks its model from the suite\'s models folder. Download official YOLO models here, add your own weights, or remove ones you no longer need.' }),
      h('h4', { text: 'Models folder' }), dirEl,
      h('h4', { text: 'Your own models' }),
      h('div.stack', {}, h('button.btn', { text: 'Add model file…', onclick: () => addOwn() })),
      h('div.note', { text: 'Copies a .pt / .onnx / .engine file (for example a best.pt from training) into the models folder.' }),
      h('h4', { text: 'Which size?' }),
      h('div.kv.mono', {},
        h('span', { text: 'n' }), h('span', { text: 'nano: fastest, least accurate' }),
        h('span', { text: 's / m' }), h('span', { text: 'small / medium: balanced' }),
        h('span', { text: 'l / x' }), h('span', { text: 'large / extra: most accurate, slowest' })),
      h('div.note', { text: 'Pose models (-pose) are used by Pose Viewer, Limb Measurement and the Labeler\'s pose mode. Detect models are used by TopDown and the Labeler\'s detect mode.' }),
      h('h4', { text: 'Status' }), progress);

    const installedEl = h('div');
    const catEl = h('div');
    const dlBtn = h('button.btn.primary', { text: 'Download selected', disabled: true, onclick: () => download() });
    const dlCount = h('span.muted');
    page.append(
      h('h3', { text: 'Installed' }), installedEl,
      h('h3', { text: 'Download official YOLO models' }),
      h('div.note', { text: 'Tick the models you want. They download from the ultralytics GitHub release straight into the models folder. Installed models are marked ✓.' }),
      catEl,
      h('div.row', {}, dlBtn, dlCount));

    // ------------------------------------------------------------------
    // Rendering
    // ------------------------------------------------------------------

    /** Rebuild the installed-models table from the shell's model list. */
    function renderInstalled() {
      const list = ctx.models();
      if (!list.length) {
        installedEl.replaceChildren(h('div.note.warn', { text: 'No models yet. Download one below or add your own.' }));
        return;
      }
      installedEl.replaceChildren(h('table.mtable', {},
        h('thead', {}, h('tr', {}, ...['Name', 'Task', 'Size', ''].map((t) => h('th', { text: t })))),
        h('tbody', {}, ...list.map((m) => h('tr', {},
          h('td.mono', { text: m.name + (m.offline ? '  ☁' : ''), title: m.offline ? 'Stored in iCloud; downloads on first use' : '' }),
          h('td', {}, m.task_known ? h('span', { class: `badge ${m.task}`, text: m.task })
            : h('button.btn.small', { text: 'Check task', title: 'Load the model once to read its task', onclick: () => probe(m.name) })),
          h('td.mono', { text: `${m.size_mb} MB` }),
          h('td', {}, h('button.btn.small.danger', { text: 'Remove', onclick: () => remove(m.name) })))))));
    }

    /** Rebuild the download grid (one table per task: family rows x size columns). */
    function renderCatalogue() {
      const c = S.cat;
      if (!c) { catEl.replaceChildren(h('div.note', { text: 'Loading the model list…' })); return; }
      const installed = new Set(ctx.models().map((m) => m.name));
      const byName = new Map(c.models.map((m) => [m.name, m]));
      catEl.replaceChildren(...c.tasks.map((task) => h('div.mgrid-block', {},
        h('div.mgrid-title', {}, h('span', { class: `badge ${task}`, text: task })),
        h('table.mgrid', {},
          h('thead', {}, h('tr', {}, h('th'), ...c.sizes.map((s) => h('th', { text: s, title: SIZE_HINT[s] })))),
          h('tbody', {}, ...c.families.map((f) => h('tr', {}, h('th', { text: f.label }),
            ...c.sizes.map((s) => {
              const name = `${f.id}${s}${task === 'pose' ? '-pose' : ''}.pt`;
              if (!byName.has(name)) return h('td.muted', { text: '–' });
              if (installed.has(name)) return h('td.mgrid-have', { text: '✓', title: `${name} is installed` });
              const box = h('input', { type: 'checkbox', checked: S.picked.has(name), title: name,
                onchange: () => { if (box.checked) S.picked.add(name); else S.picked.delete(name); updateDl(); } });
              return h('td', {}, h('label', { title: name }, box));
            }))))))));
      updateDl();
    }

    /** Enable the download button and show how many models are ticked. */
    function updateDl() {
      const installed = new Set(ctx.models().map((m) => m.name));
      for (const n of [...S.picked]) if (installed.has(n)) S.picked.delete(n);
      dlBtn.disabled = S.busy || !S.picked.size;
      dlCount.textContent = S.picked.size ? `${S.picked.size} selected: ${[...S.picked].join(', ')}` : '';
    }

    /** Reload the shell's model list, then redraw both sections. */
    async function refresh() {
      await ctx.reloadModels();
      const health = await guard(() => api.get('/api/health'));
      if (health) dirEl.textContent = health.models_dir;
      renderInstalled(); renderCatalogue();
    }

    // ------------------------------------------------------------------
    // Actions
    // ------------------------------------------------------------------

    /** Download the ticked official models (background job). */
    async function download() {
      const names = [...S.picked];
      if (!names.length) return;
      S.busy = true; updateDl();
      const res = await runJob(api.post('/api/models/download', { names }), progress);
      S.busy = false;
      if (res) {
        S.picked.clear();
        toast(res.downloaded.length ? `Downloaded ${res.downloaded.join(', ')}` : 'Nothing new to download', 'ok');
      }
      await refresh();
    }

    /** Copy a model file from disk into the models folder. */
    async function addOwn() {
      const p = await pickFile({ title: 'Model file to add (.pt / .onnx / .engine)', exts: MODEL_EXTS, memoryKey: 'modelfile' });
      if (!p) return;
      const v = await formDialog('Add model', [
        { key: 'name', label: 'Name in models folder', value: basename(p) },
      ], 'Add');
      if (!v) return;
      let r = await guard(() => api.post('/api/models/add', { path: p, name: v.name }));
      if (r?.exists) {
        if (!(await confirmDialog('Replace model?', `A model named ${r.name} is already installed. Replace it?`, 'Replace', true))) return;
        r = await guard(() => api.post('/api/models/add', { path: p, name: v.name, overwrite: true }));
      }
      if (r) { toast(`Added ${r.name}`, 'ok'); await refresh(); }
    }

    /**
     * Move a model out of the models folder.
     * @param {string} name - Model filename.
     */
    async function remove(name) {
      if (!(await confirmDialog('Remove model?', `Remove ${name} from the models folder?\nIt is moved to data/trash/models, so you can put it back by hand.`, 'Remove', true))) return;
      const r = await guard(() => api.post('/api/models/remove', { name }));
      if (r) { toast(`Removed ${name}`, 'ok'); await refresh(); }
    }

    /**
     * Load a model once to learn its task (custom weights).
     * @param {string} name - Model filename.
     */
    async function probe(name) {
      progress.textContent = `Checking ${name}…`;
      const r = await guard(() => api.post('/api/models/probe', { name }));
      progress.textContent = '';
      if (r) toast(`${name} is a ${r.task} model`, 'ok');
      await refresh();
    }

    /** Fetch the official model list once. */
    async function loadCatalogue() {
      S.cat = await guard(() => api.get('/api/models/catalogue'));
      renderCatalogue();
    }

    renderInstalled(); renderCatalogue();
    loadCatalogue();
    refresh();

    return {
      /** Refresh when the tab is shown (models may have changed elsewhere). */
      onShow() { refresh(); },
    };
  },
};
