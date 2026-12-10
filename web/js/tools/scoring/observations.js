/**
 * observations.js – Behavior Scoring "Observations" view.
 *
 * Lists the open project's observations (one coding session each: a video,
 * an audio file, or a live session timed by the clock) and creates, edits,
 * relinks (when a media file moved) and removes them. **Code** opens one in
 * the Code view. Removed observations go to data/scoring/trash.
 */
import * as api from '../../api.js';
import { h, guard, toast, confirmDialog, pickFile, EXT, basename } from '../../ui.js';
import { fieldsDialog, fmtTime, nowStamp } from './common.js';
import { exportDialog } from './exporter.js';

const MEDIA_EXTS = [...EXT.video, ...EXT.audio];

export default {
  /**
   * Build the view.
   * @param {HTMLElement} el - Container.
   * @param {Object} shared - Shared scoring state (see index.js).
   * @returns {Object} View instance.
   */
  create(el, shared) {
    const filterInput = h('input', { type: 'search', placeholder: 'Filter by name, file or variable', style: { width: '260px' }, oninput: () => render() });
    const tableEl = h('div');
    el.append(h('div.sc-page', {},
      h('div.sc-head', {}, h('h3', { text: 'Observations' }),
        h('button.btn.primary', { text: '+ Video / audio…', onclick: () => createMedia() }),
        h('button.btn', { text: '+ All media in a folder…', onclick: () => createFolder() }),
        h('button.btn', { text: '+ Live observation…', onclick: () => createLive() }),
        h('button.btn', { text: 'Export tables…', onclick: () => exportDialog(shared, shared.observations.map((o) => o.uid)) }),
        h('span.grow'), filterInput),
      h('div.note', { text: 'An observation is one coding session: a video or audio file, or a live session timed by the clock (for observing in person). Media files stay where they are; the project stores their path.' }),
      tableEl));

    /** Variable names defined in the ethogram. @returns {string[]} */
    const varNames = () => (shared.ethogram?.variables || []).map((v) => v.name);

    /** Draw the observation table (filtered). */
    function render() {
      const q = filterInput.value.trim().toLowerCase();
      const vars = varNames();
      const rows = shared.observations.filter((o) => !q || [o.name, o.description, o.media?.name, ...Object.values(o.variables || {})]
        .some((x) => (x || '').toLowerCase().includes(q)));
      if (!shared.observations.length) {
        tableEl.replaceChildren(h('div.sc-empty', {}, h('div', { text: 'No observations yet.' }),
          h('div.note', { text: 'Add a video or audio file to code, or start a live observation.' })));
        return;
      }
      tableEl.replaceChildren(h('table.sc-table', {},
        h('thead', {}, h('tr', {}, ...['Name', 'Date', 'Type', 'Media', 'Duration', 'Events', ...vars, 'Status', ''].map((t) => h('th', { text: t })))),
        h('tbody', {}, ...rows.map((o) => {
          const kind = o.type === 'live' ? 'live' : (o.media?.kind || 'video');
          const sel = o.uid === shared.store.obs?.uid;
          return h('tr', { class: sel ? 'sel' : '' },
            h('td', {}, h('b', { text: o.name }), o.description ? h('div.note', { text: o.description }) : null),
            h('td.mono', { text: o.date || '' }),
            h('td', {}, h('span.badge', { text: kind })),
            h('td', {}, o.media ? h('span.path', { text: o.media.name, title: o.media.path }) : h('span.muted', { text: '–' }),
              o.media?.missing ? h('div.note.warn', { text: 'File not found' }) : null),
            h('td.mono', { text: o.duration ? fmtTime(o.duration, 1) : '–' }),
            h('td.mono', { text: String(o.events) }),
            ...vars.map((v) => h('td', { text: o.variables?.[v] ?? '' })),
            h('td', { text: o.closed ? 'done' : (o.events ? 'in progress' : 'new') }),
            h('td.sc-actions', {},
              h('button.btn.small.primary', { text: 'Code', disabled: Boolean(o.media?.missing), title: o.media?.missing ? 'Locate the media file first' : 'Open in the Code view', onclick: () => shared.openObservation(o.uid) }),
              o.media?.missing ? h('button.btn.small', { text: 'Locate…', onclick: () => relink(o) }) : null,
              h('button.btn.small', { text: 'Edit', onclick: () => edit(o) }),
              h('button.btn.small.danger', { text: 'Remove', onclick: () => remove(o) })));
        }))),
      ...(rows.length < shared.observations.length ? [h('div.note', { text: `${shared.observations.length - rows.length} hidden by the filter` })] : []));
    }

    /**
     * Dialog fields for an observation's details.
     * @param {Object} o - Current values.
     * @param {boolean} [withOffset=true] - Include the time offset field.
     * @returns {Object[]} Field list for fieldsDialog.
     */
    function detailFields(o, withOffset = true) {
      return [
        { key: 'name', label: 'Name', required: true, value: o.name },
        { key: 'date', label: 'Date', value: o.date || nowStamp(), placeholder: 'YYYY-MM-DD HH:MM:SS' },
        { key: 'description', label: 'Description', type: 'textarea', value: o.description || '' },
        ...(withOffset ? [{ key: 'time_offset', label: 'Time offset (s)', type: 'number', value: o.time_offset ?? 0, help: 'Added to every event time in exports, e.g. when the file starts partway through a session.' }] : []),
        ...varNames().map((v) => ({ key: `var:${v}`, label: v, value: o.variables?.[v] ?? '' })),
      ];
    }

    /**
     * Split dialog values into details and variables.
     * @param {Object} v - Dialog result.
     * @returns {Object} Body fields for the API.
     */
    function splitValues(v) {
      const variables = {};
      for (const [k, val] of Object.entries(v)) if (k.startsWith('var:')) variables[k.slice(4)] = val;
      return { name: v.name, date: v.date, description: v.description, time_offset: v.time_offset, variables };
    }

    /** Pick a media file, ask for details, create the observation. */
    async function createMedia() {
      const p = await pickFile({ title: 'Video or audio file to code', exts: MEDIA_EXTS, memoryKey: 'scoring-media' });
      if (!p) return;
      const stem = basename(p).replace(/\.[^.]+$/, '');
      const v = await fieldsDialog('New observation', detailFields({ name: stem }), 'Create');
      if (!v) return;
      const r = await guard(() => api.post('/api/scoring/obs/create', { slug: shared.slug, type: 'media', media_path: p, ...splitValues(v) }));
      if (r) { toast(`Created ${r.name}`, 'ok'); await shared.refreshObservations(); }
    }

    /** One observation per media file in a chosen folder. */
    async function createFolder() {
      const p = await pickFile({ title: 'Folder with video / audio files', folder: true, memoryKey: 'scoring-media' });
      if (!p) return;
      const r = await guard(() => api.post('/api/scoring/obs/create_folder', { slug: shared.slug, folder: p }));
      if (!r) return;
      toast(`Created ${r.created.length} observation(s)${r.skipped.length ? `, skipped ${r.skipped.length} (already there or unreadable)` : ''}`, r.created.length ? 'ok' : 'warn', 7000);
      await shared.refreshObservations();
    }

    /** Ask for details, create a live observation. */
    async function createLive() {
      const v = await fieldsDialog('New live observation', detailFields({ name: `Live ${nowStamp()}` }, false), 'Create');
      if (!v) return;
      const r = await guard(() => api.post('/api/scoring/obs/create', { slug: shared.slug, type: 'live', ...splitValues(v) }));
      if (r) { toast(`Created ${r.name}`, 'ok'); await shared.refreshObservations(); }
    }

    /** @param {Object} o - Observation summary to edit. */
    async function edit(o) {
      const full = await guard(() => api.post('/api/scoring/obs/load', { slug: shared.slug, uid: o.uid }));
      if (!full) return;
      const v = await fieldsDialog(`Edit "${o.name}"`, detailFields(full, full.type === 'media'), 'Save');
      if (!v) return;
      const r = await guard(() => api.post('/api/scoring/obs/update', { slug: shared.slug, uid: o.uid, ...splitValues(v) }));
      if (r) { toast('Saved', 'ok'); await shared.refreshObservations(); shared.emit('obs-meta'); }
    }

    /** @param {Object} o - Observation whose media file moved. */
    async function relink(o) {
      const p = await pickFile({ title: `Locate ${o.media?.name || 'the media file'}`, exts: MEDIA_EXTS, memoryKey: 'scoring-media' });
      if (!p) return;
      const r = await guard(() => api.post('/api/scoring/obs/relink', { slug: shared.slug, uid: o.uid, media_path: p }));
      if (!r) return;
      toast(r.warning || 'Media file found', r.warning ? 'warn' : 'ok', r.warning ? 9000 : 4000);
      await shared.refreshObservations();
    }

    /** @param {Object} o - Observation to move to the trash. */
    async function remove(o) {
      if (!(await confirmDialog('Remove observation?', `Remove "${o.name}" and its ${o.events} event(s)?\nIt is moved to data/scoring/trash, so it can be restored by hand. The media file is not touched.`, 'Remove', true))) return;
      const r = await guard(() => api.post('/api/scoring/obs/remove', { slug: shared.slug, uid: o.uid }));
      if (!r) return;
      if (shared.store.obs?.uid === o.uid) await shared.store.open(null);
      toast(`Removed ${o.name}`, 'ok');
      await shared.refreshObservations();
    }

    shared.on('observations', render);
    shared.on('project', render);
    shared.on('ethogram', render);
    return { onShow() { shared.refreshObservations(); } };
  },
};
