/**
 * ethogram.js – Behavior Scoring "Ethogram" view.
 *
 * Edits the open project's ethogram: subjects, behaviors (POINT or STATE,
 * key, category, modifier sets, exclusion group), categories, modifier sets
 * and observation variables. Changes are kept in a draft until **Save**;
 * Python validates them (unique names and keys, references) and renames
 * subjects / behaviors / modifier values in every observation when they are
 * renamed here.
 */
import * as api from '../../api.js';
import { h, guard, toast, confirmDialog, pickFile, saveAs, DATA_DIR, basename } from '../../ui.js';
import { clone, uid, fieldsDialog } from './common.js';

const PALETTE = ['#e8604f', '#4da3ff', '#3ccf8e', '#ffb547', '#b37feb', '#2ec4b0', '#ff7eb6', '#c9b458', '#8fd3ff', '#ff9f40', '#9be15d', '#f06595'];
const RESERVED = { ' ': 'Space (play / pause)' };

export default {
  /**
   * Build the view.
   * @param {HTMLElement} el - Container.
   * @param {Object} shared - Shared scoring state (see index.js).
   * @returns {Object} View instance.
   */
  create(el, shared) {
    let E = null;          // draft ethogram
    let dirty = false;

    const saveBtn = h('button.btn.primary', { text: 'Save ethogram', onclick: () => save() });
    const discardBtn = h('button.btn', { text: 'Discard changes', onclick: () => discard() });
    const statusEl = h('span.muted');
    const errorsEl = h('div.sc-errors', { hidden: true });
    const sections = h('div');
    el.append(h('div.sc-page', {},
      h('div.sc-head', {}, h('h3', { text: 'Ethogram' }), saveBtn, discardBtn, statusEl,
        h('span.grow'),
        h('button.btn.small', { text: 'Import…', title: 'Load an ethogram file into the editor', onclick: () => importFile() }),
        h('button.btn.small', { text: 'Export…', title: 'Save this ethogram as a file', onclick: () => exportFile() }),
        h('button.btn.small', { text: 'Copy from project…', onclick: () => copyFromProject() }),
        h('button.btn.small', { text: 'Load preset…', title: 'Start from a ready-made ethogram (judo, mice, primates)', onclick: () => loadPreset() })),
      h('div.note', { text: 'Define who you observe (subjects) and what they do (behaviors), and bind keys for coding. Keys are case-sensitive single characters; Space is reserved for play / pause.' }),
      errorsEl, sections));

    // ------------------------------------------------------------------
    // Draft handling
    // ------------------------------------------------------------------

    /** Start a draft from the saved ethogram. */
    function reset() {
      E = clone(shared.ethogram || { subjects: [], behaviors: [], categories: [], modifier_sets: [], variables: [] });
      dirty = false; errorsEl.hidden = true;
      render();
    }

    /** Mark the draft as changed. */
    function touch() { dirty = true; updateStatus(); checkKeys(); }

    /** Enable Save / Discard and show the unsaved marker. */
    function updateStatus() {
      saveBtn.disabled = !dirty; discardBtn.disabled = !dirty;
      statusEl.textContent = dirty ? '• unsaved changes' : 'saved';
      statusEl.style.color = dirty ? 'var(--warn)' : '';
    }

    /** Highlight key inputs that clash (live, before saving). */
    function checkKeys() {
      const owners = {};
      const all = [...E.subjects.map((s) => s.key), ...E.behaviors.map((b) => b.key)].filter(Boolean);
      for (const k of all) owners[k] = (owners[k] || 0) + 1;
      sections.querySelectorAll('input.sc-key').forEach((inp) => {
        const k = inp.value;
        const bad = (k && owners[k] > 1) || RESERVED[k];
        inp.classList.toggle('bad', Boolean(bad));
        inp.title = RESERVED[k] ? `Reserved for ${RESERVED[k]}` : (bad ? 'This key is used more than once' : 'Key (one character)');
      });
    }

    // ------------------------------------------------------------------
    // Rendering
    // ------------------------------------------------------------------

    /**
     * A text input bound to ``obj[field]``.
     * @param {Object} obj - Item.
     * @param {string} field - Property.
     * @param {Object} [attrs] - Extra attributes.
     * @returns {HTMLInputElement}
     */
    const text = (obj, field, attrs = {}) => h('input', { type: 'text', value: obj[field] ?? '', ...attrs,
      oninput: (e) => { obj[field] = e.target.value; touch(); } });
    /** Key input (one character). @param {Object} obj @returns {HTMLInputElement} */
    const keyInput = (obj) => h('input.sc-key', { type: 'text', maxlength: 1, value: obj.key ?? '',
      oninput: (e) => { obj.key = e.target.value; touch(); } });
    /** Colour picker. @param {Object} obj @returns {HTMLInputElement} */
    const color = (obj) => h('input.sc-color', { type: 'color', value: obj.color || '#888888',
      oninput: (e) => { obj.color = e.target.value; touch(); } });

    /**
     * Row buttons: move up / down, remove.
     * @param {Object[]} list - The list the item is in.
     * @param {number} i - Index.
     * @returns {HTMLElement}
     */
    function rowTools(list, i) {
      const move = (d) => { const j = i + d; if (j < 0 || j >= list.length) return; [list[i], list[j]] = [list[j], list[i]]; touch(); render(); };
      return h('td.sc-actions', {},
        h('button.icon-btn', { text: '↑', title: 'Move up', onclick: () => move(-1) }),
        h('button.icon-btn', { text: '↓', title: 'Move down', onclick: () => move(1) }),
        h('button.icon-btn', { text: '✕', title: 'Remove', onclick: () => { list.splice(i, 1); touch(); render(); } }));
    }

    /**
     * A section: heading, help, table, add button.
     * @param {string} title - Heading.
     * @param {string} help - One-line explanation.
     * @param {string[]} cols - Column titles.
     * @param {HTMLElement[]} rows - Table rows.
     * @param {string} addText - Add button text.
     * @param {Function} onAdd - Adds an item.
     * @returns {HTMLElement}
     */
    function section(title, help, cols, rows, addText, onAdd) {
      return h('div.sc-section', {},
        h('h4', { text: title }), h('div.note', { text: help }),
        rows.length ? h('table.sc-table.sc-edit', {}, h('thead', {}, h('tr', {}, ...cols.map((c) => h('th', { text: c })))), h('tbody', {}, ...rows))
          : h('div.note.muted', { text: 'None yet.' }),
        h('button.btn.small', { text: addText, onclick: () => { onAdd(); touch(); render(); } }));
    }

    /** Redraw every section from the draft. */
    function render() {
      if (!E) return;
      const catOpts = [{ value: '', text: '—' }, ...E.categories.map((c) => ({ value: c.id, text: c.name || '(unnamed)' }))];
      const groups = [...new Set(E.behaviors.map((b) => b.exclusion_group).filter(Boolean))];
      const groupList = h('datalist', { id: 'sc-groups' }, ...groups.map((g) => h('option', { value: g })));

      const subjects = section('Subjects', 'Who is observed. Judo example: fighter_1, fighter_2 (or the athletes\' names). Mouse example: mouse_A, mouse_B. Press a subject\'s key while coding to make it the current subject.',
        ['', 'Name', 'Key', 'Description', ''],
        E.subjects.map((s, i) => h('tr', {}, h('td', {}, color(s)), h('td', {}, text(s, 'name', { placeholder: 'subject_1' })),
          h('td', {}, keyInput(s)), h('td', {}, text(s, 'description', { class: 'wide' })), rowTools(E.subjects, i))),
        '+ Add subject', () => E.subjects.push({ id: uid(), name: '', key: '', color: PALETTE[E.subjects.length % PALETTE.length], description: '' }));

      const behaviors = section('Behaviors', 'What is coded. POINT = an instant (e.g. judo: a step forward; mice: a rear). STATE = has a start and a stop, press the key once to start and again to stop (e.g. judo: holding a sleeve grip; mice: grooming). STATE behaviors in the same exclusion group cannot overlap for a subject: starting one stops the others (e.g. stance: left / right).',
        ['', 'Code', 'Type', 'Key', 'Category', 'Modifiers', 'Exclusion group', 'Description', ''],
        E.behaviors.map((b, i) => {
          const typeSel = h('select', { onchange: (e) => { b.type = e.target.value; if (b.type !== 'STATE') b.exclusion_group = ''; touch(); render(); } },
            h('option', { value: 'POINT', text: 'POINT' }), h('option', { value: 'STATE', text: 'STATE' }));
          typeSel.value = b.type || 'POINT';
          const catSel = h('select', { onchange: (e) => { b.category = e.target.value || null; touch(); } }, ...catOpts.map((o) => h('option', { value: o.value, text: o.text })));
          catSel.value = b.category || '';
          const modNames = (b.modifier_sets || []).map((id) => E.modifier_sets.find((m) => m.id === id)?.name).filter(Boolean);
          const modBtn = h('button.btn.small', { text: modNames.length ? modNames.join(', ') : 'none', title: 'Choose modifier sets', onclick: () => chooseModifiers(b) });
          const group = text(b, 'exclusion_group', { list: 'sc-groups', placeholder: b.type === 'STATE' ? 'optional' : 'STATE only', disabled: b.type !== 'STATE' });
          return h('tr', {}, h('td', {}, color(b)), h('td', {}, text(b, 'code', { placeholder: 'approach' })), h('td', {}, typeSel),
            h('td', {}, keyInput(b)), h('td', {}, catSel), h('td', {}, modBtn), h('td', {}, group),
            h('td', {}, text(b, 'description', { class: 'wide' })), rowTools(E.behaviors, i));
        }),
        '+ Add behavior', () => E.behaviors.push({ id: uid(), code: '', type: 'POINT', key: '', category: null, modifier_sets: [], exclusion_group: '', color: PALETTE[E.behaviors.length % PALETTE.length], description: '' }));

      const categories = section('Behavior categories', 'Optional groups of behaviors, e.g. judo: Grips, Footwork, Attacks; mice: Social, Exploration, Self-care. Used in exports, filters and charts.',
        ['', 'Name', ''],
        E.categories.map((c, i) => h('tr', {}, h('td', {}, color(c)), h('td', {}, text(c, 'name')), rowTools(E.categories, i))),
        '+ Add category', () => E.categories.push({ id: uid(), name: '', color: PALETTE[E.categories.length % PALETTE.length] }));

      const modifiers = section('Modifier sets', 'Extra details picked when a behavior is coded, e.g. judo: grip hand (left / right); mice: target (cage mate / object). Attach a set to behaviors in the Behaviors table. Value keys only apply while the modifier picker is open.',
        ['Name', 'Choice', 'Values (name and key)', ''],
        E.modifier_sets.map((m, i) => {
          const multi = h('select', { onchange: (e) => { m.multiple = e.target.value === 'multi'; touch(); } },
            h('option', { value: 'single', text: 'one value' }), h('option', { value: 'multi', text: 'several values' }));
          multi.value = m.multiple ? 'multi' : 'single';
          const vals = h('div.sc-values', {},
            ...m.values.map((v, j) => h('span.sc-value', {}, text(v, 'name', { placeholder: 'value', style: { width: '110px' } }),
              h('input.sc-key', { type: 'text', maxlength: 1, value: v.key ?? '', title: 'Key in the picker', oninput: (e) => { v.key = e.target.value; touch(); } }),
              h('button.icon-btn', { text: '✕', onclick: () => { m.values.splice(j, 1); touch(); render(); } }))),
            h('button.btn.small', { text: '+ value', onclick: () => { m.values.push({ id: uid(), name: '', key: '' }); touch(); render(); } }));
          return h('tr', {}, h('td', {}, text(m, 'name', { placeholder: 'hand' })), h('td', {}, multi), h('td', {}, vals), rowTools(E.modifier_sets, i));
        }),
        '+ Add modifier set', () => E.modifier_sets.push({ id: uid(), name: '', multiple: false, values: [{ id: uid(), name: '', key: '' }] }));

      const variables = section('Observation variables', 'Facts recorded once per observation and used to group observations in Analysis, e.g. judo: year, round, winner; mice: genotype, treatment, cage.',
        ['Name', 'Description', ''],
        E.variables.map((v, i) => h('tr', {}, h('td', {}, text(v, 'name')), h('td', {}, text(v, 'description', { class: 'wide' })), rowTools(E.variables, i))),
        '+ Add variable', () => E.variables.push({ id: uid(), name: '', description: '' }));

      sections.replaceChildren(groupList, subjects, behaviors, categories, modifiers, variables);
      updateStatus(); checkKeys();
    }

    /**
     * Tick which modifier sets a behavior uses.
     * @param {Object} b - Behavior (draft).
     */
    async function chooseModifiers(b) {
      if (!E.modifier_sets.length) { toast('Add a modifier set first (section below).', 'warn'); return; }
      const v = await fieldsDialog(`Modifiers for "${b.code || 'behavior'}"`,
        E.modifier_sets.map((m) => ({ key: m.id, label: m.name || '(unnamed set)', type: 'checkbox', value: (b.modifier_sets || []).includes(m.id) })), 'Apply');
      if (!v) return;
      b.modifier_sets = E.modifier_sets.filter((m) => v[m.id]).map((m) => m.id);
      touch(); render();
    }

    // ------------------------------------------------------------------
    // Saving / import / export
    // ------------------------------------------------------------------

    /**
     * Save the draft; asks first if removed subjects / behaviors still have events.
     * @param {boolean} [confirmRemovals=false] - Already confirmed.
     */
    async function save(confirmRemovals = false) {
      errorsEl.hidden = true;
      let r;
      try {
        r = await api.post('/api/scoring/ethogram/save', { slug: shared.slug, ethogram: E, confirm_removals: confirmRemovals });
      } catch (e) {
        errorsEl.replaceChildren(h('b', { text: 'Not saved. Fix these first:' }), ...String(e.message).replace(/^ValueError: /, '').split('\n').map((l) => h('div', { text: `• ${l}` })));
        errorsEl.hidden = false; errorsEl.scrollIntoView({ block: 'nearest' });
        return;
      }
      if (r.needs_confirm) {
        const lines = [...Object.entries(r.removed.subjects).map(([n, c]) => `subject ${n}: ${c} event(s)`),
          ...Object.entries(r.removed.behaviors).map(([n, c]) => `behavior ${n}: ${c} event(s)`)];
        if (await confirmDialog('Remove items that have events?', `These items are used in observations:\n${lines.join('\n')}\n\nThe events are kept and show as "not in ethogram" until you add the item back or edit them.`, 'Remove anyway', true)) save(true);
        return;
      }
      shared.setEthogram(r.ethogram, r.project);
      reset();
      toast(r.renamed ? `Ethogram saved; ${r.renamed} event(s) renamed to match` : 'Ethogram saved', 'ok');
    }

    /** Throw away the draft. */
    async function discard() {
      if (dirty && !(await confirmDialog('Discard changes?', 'Go back to the saved ethogram?', 'Discard', true))) return;
      reset();
    }

    /**
     * Replace the draft with another ethogram (not saved until Save).
     * @param {Object} eth - Ethogram.
     * @param {string} from - Where it came from (for the message).
     */
    async function loadIntoDraft(eth, from) {
      if ((E.subjects.length || E.behaviors.length) && !(await confirmDialog('Replace the ethogram?', `Replace the editor's contents with the ethogram from ${from}? Nothing is saved until you press Save.`, 'Replace'))) return;
      E = clone(eth); dirty = true; render();
      toast('Loaded into the editor. Review it, then press Save.', 'ok');
    }

    /** Read an ethogram file into the draft. */
    async function importFile() {
      const p = await pickFile({ title: 'Ethogram file (.json)', exts: ['.json'], memoryKey: 'ethogram' });
      if (!p) return;
      const r = await guard(() => api.post('/api/scoring/ethogram/read', { path: p }));
      if (r) loadIntoDraft(r.ethogram, basename(p));
    }

    /** Write the saved ethogram to a file. */
    async function exportFile() {
      if (dirty) { toast('Save the ethogram first.', 'warn'); return; }
      const out = await saveAs({ title: 'Export ethogram', kind: 'ethogram', ext: '.json',
        defaultDir: `${DATA_DIR}/scoring`, defaultName: `${shared.project.name.replace(/[^\w.-]+/g, '_')}_ethogram.json` });
      if (!out) return;
      const r = await guard(() => api.post('/api/scoring/ethogram/export', { slug: shared.slug, out_path: out }));
      if (r) toast(`Exported ${r.path}`, 'ok');
    }

    /** Copy another project's ethogram into the draft. */
    async function copyFromProject() {
      const r = await guard(() => api.get('/api/scoring/projects'));
      const others = (r?.projects || []).filter((p) => p.slug !== shared.slug);
      if (!others.length) { toast('There is no other project to copy from.', 'warn'); return; }
      const v = await fieldsDialog('Copy ethogram from…', [{ key: 'slug', label: 'Project', type: 'select', value: others[0].slug, options: others.map((p) => ({ value: p.slug, text: p.name })) }], 'Copy');
      if (!v) return;
      const p = await guard(() => api.post('/api/scoring/project/load', { slug: v.slug }));
      if (!p) return;
      // New ids, so the copy is never mistaken for renames of this project's items.
      const eth = clone(p.ethogram);
      const catMap = {}, modMap = {};
      eth.categories.forEach((c) => { catMap[c.id] = c.id = uid(); });
      eth.modifier_sets.forEach((m) => { modMap[m.id] = m.id = uid(); m.values.forEach((x) => { x.id = uid(); }); });
      eth.subjects.forEach((s) => { s.id = uid(); });
      eth.variables.forEach((x) => { x.id = uid(); });
      eth.behaviors.forEach((b) => { b.id = uid(); b.category = b.category ? catMap[b.category] : null; b.modifier_sets = (b.modifier_sets || []).map((m) => modMap[m]).filter(Boolean); });
      loadIntoDraft(eth, `"${p.project.name}"`);
    }

    /** Put a preset ethogram in the editor (it becomes this project's own once saved). */
    async function loadPreset() {
      const r = await guard(() => api.get('/api/scoring/presets'));
      if (!r?.presets.length) { toast('No presets found.', 'warn'); return; }
      const v = await fieldsDialog('Load preset ethogram', [{ key: 'id', label: 'Preset', type: 'select', value: r.presets[0].id,
        options: r.presets.map((p) => ({ value: p.id, text: `${p.name} (${p.subjects} subjects, ${p.behaviors} behaviors)` })),
        help: 'Edit it as you like after loading; it becomes this project\'s own ethogram when you save.' }], 'Load');
      if (!v) return;
      const p = await guard(() => api.post('/api/scoring/preset/load', { id: v.id }));
      if (p) loadIntoDraft(p.ethogram, `the "${p.name}" preset`);
    }

    shared.on('project', () => { if (shared.slug) reset(); });
    if (shared.slug) reset();

    return {
      onShow() { if (!E && shared.slug) reset(); },
      leaveWarning() { return dirty ? 'The ethogram has unsaved changes (kept in the editor). Coding uses the saved version.' : ''; },
    };
  },
};
