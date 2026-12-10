/**
 * exporter.js – the "Export tables" dialog (used by the Events and
 * Observations views): choose observations, table type and format, then
 * where to save. Python writes the files (``/api/scoring/export``).
 */
import * as api from '../../api.js';
import { h, guard, toast, openModal, closeModal, saveAs, basename } from '../../ui.js';

/**
 * Ask what to export, then where, then export.
 * @param {Object} shared - Shared scoring state (slug, project, observations, store).
 * @param {string[]} [preselect] - Observation uids ticked at the start (default: the open one, else all).
 * @returns {Promise<void>}
 */
export async function exportDialog(shared, preselect) {
  if (!shared.observations.length) { toast('There are no observations to export.', 'warn'); return; }
  await shared.store.flush();
  const pre = new Set(preselect?.length ? preselect : (shared.store.obs ? [shared.store.obs.uid] : shared.observations.map((o) => o.uid)));
  const boxes = shared.observations.map((o) => h('input', { type: 'checkbox', checked: pre.has(o.uid), value: o.uid }));
  const list = h('div.sc-export-list', {}, ...shared.observations.map((o, i) => h('label.row', {}, boxes[i], `${o.name}  (${o.events} events)`)));
  const kind = h('select', {}, h('option', { value: 'events', text: 'Events (one row per event, BORIS column order)' }),
    h('option', { value: 'aggregated', text: 'Aggregated (one row per point / state with start, stop, duration)' }),
    h('option', { value: 'both', text: 'Both tables (two files)' }));
  const fmt = h('select', {}, h('option', { value: 'tsv', text: 'Tab-separated (.tsv)' }), h('option', { value: 'csv', text: 'Comma-separated (.csv)' }));
  const all = (on) => boxes.forEach((b) => { b.checked = on; });
  const body = h('div', {},
    h('div.row', {}, h('b', { text: 'Observations' }), h('span.grow'),
      h('button.btn.small', { text: 'All', onclick: () => all(true) }), h('button.btn.small', { text: 'None', onclick: () => all(false) })),
    list,
    h('div.form-grid', { style: { marginTop: '10px' } }, h('label', { text: 'Table' }), kind, h('label', { text: 'Format' }), fmt),
    h('div.note', { text: 'Times include each observation\'s time offset. Modifiers and observation variables are added as extra columns at the end.' }));
  const ok = await openModal('Export tables', body, [h('button.btn', { text: 'Cancel', onclick: () => closeModal(null) }),
    h('button.btn.primary', { text: 'Choose file…', onclick: () => closeModal(true) })]);
  if (!ok) return;
  const uids = boxes.filter((b) => b.checked).map((b) => b.value);
  if (!uids.length) { toast('Tick at least one observation.', 'warn'); return; }
  const one = uids.length === 1 ? shared.observations.find((o) => o.uid === uids[0]).name : shared.project.name;
  const base = `${one.replace(/[^\w.-]+/g, '_')}${kind.value === 'aggregated' ? '_aggregated' : '_events'}`;
  const out = await saveAs({ title: 'Save table', kind: 'scoring_export', ext: `.${fmt.value}`,
    defaultDir: `${shared.project.path}/exports`, defaultName: `${base}.${fmt.value}` });
  if (!out) return;
  const r = await guard(() => api.post('/api/scoring/export', { slug: shared.slug, uids, out_path: out, fmt: fmt.value, kind: kind.value }));
  if (r) toast(`Exported ${r.rows.join(' + ')} row(s): ${r.files.map((f) => basename(f)).join(', ')}`, 'ok', 7000);
}
