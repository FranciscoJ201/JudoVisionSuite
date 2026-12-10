/**
 * projects.js – Behavior Scoring "Projects" view.
 *
 * A project is one folder holding an ethogram and its observations. This view
 * lists the projects and creates, opens, renames, duplicates and removes them
 * (removed projects go to data/scoring/trash, nothing is deleted).
 */
import * as api from '../../api.js';
import { h, guard, toast, confirmDialog } from '../../ui.js';
import { fieldsDialog } from './common.js';

export default {
  /**
   * Build the view.
   * @param {HTMLElement} el - Container.
   * @param {Object} shared - Shared scoring state (see index.js).
   * @returns {Object} View instance.
   */
  create(el, shared) {
    const listEl = h('div');
    const rootEl = h('div.path');
    el.append(h('div.sc-page', {},
      h('div.sc-head', {},
        h('h3', { text: 'Projects' }),
        h('button.btn.primary', { text: '+ New project…', onclick: () => createProject() })),
      h('div.note', { text: 'A project holds one ethogram (subjects, behaviors, modifiers) and all observations coded with it.' }),
      listEl,
      h('div.sc-foot', {}, h('span.muted', { text: 'Projects folder: ' }), rootEl)));

    let projects = [];

    /** Fetch and redraw the project list. */
    async function refresh() {
      const r = await guard(() => api.get('/api/scoring/projects'));
      if (!r) return;
      projects = r.projects; rootEl.textContent = r.root;
      render();
    }

    /** Draw the project table. */
    function render() {
      if (!projects.length) {
        listEl.replaceChildren(h('div.sc-empty', {},
          h('div', { text: 'No projects yet.' }),
          h('button.btn.primary', { text: 'Create your first project', onclick: () => createProject() })));
        return;
      }
      listEl.replaceChildren(h('table.sc-table', {},
        h('thead', {}, h('tr', {}, ...['Name', 'Observations', 'Subjects', 'Behaviors', 'Modified', ''].map((t) => h('th', { text: t })))),
        h('tbody', {}, ...projects.map((p) => {
          const open = p.slug === shared.slug;
          return h('tr', { class: open ? 'sel' : '' },
            h('td', {}, h('b', { text: p.name }), open ? h('span.badge', { text: 'open', style: { marginLeft: '8px' } }) : null,
              p.description ? h('div.note', { text: p.description }) : null),
            h('td.mono', { text: String(p.observations) }),
            h('td.mono', { text: String(p.subjects) }),
            h('td.mono', { text: String(p.behaviors) }),
            h('td.mono', { text: p.modified || '' }),
            h('td.sc-actions', {},
              h('button.btn.small', { text: open ? 'Opened' : 'Open', class: open ? 'active' : '', onclick: () => openProject(p.slug) }),
              h('button.btn.small', { text: 'Edit', onclick: () => editProject(p) }),
              h('button.btn.small', { text: 'Duplicate', onclick: () => duplicate(p) }),
              h('button.btn.small.danger', { text: 'Remove', onclick: () => remove(p) })));
        }))));
    }

    /**
     * Open a project and go to the view that makes sense next.
     * @param {string} slug - Project folder name.
     */
    async function openProject(slug) {
      if (!(await shared.openProject(slug))) return;
      render();
      shared.show(shared.ethogram.behaviors.length ? 'observations' : 'ethogram');
    }

    /** Ask for a name (and optionally an ethogram to copy), then create the project. */
    async function createProject() {
      const pr = await guard(() => api.get('/api/scoring/presets'));
      const presets = pr?.presets || [];
      const v = await fieldsDialog('New project', [
        { key: 'name', label: 'Name', required: true, placeholder: 'e.g. Focal follows 2026' },
        { key: 'description', label: 'Description', type: 'textarea' },
        { key: 'copy_from', label: 'Start from', type: 'select', value: '',
          help: 'Presets and copied ethograms are only a starting point: edit them freely, they become this project\'s own ethogram.',
          options: [{ value: '', text: 'An empty ethogram' },
            ...presets.map((p) => ({ value: `preset:${p.id}`, text: `Preset: ${p.name} (${p.behaviors} behaviors)` })),
            ...projects.map((p) => ({ value: p.slug, text: `The ethogram of "${p.name}"` }))] },
      ], 'Create');
      if (!v) return;
      const r = await guard(() => api.post('/api/scoring/project/create', v));
      if (!r) return;
      toast(`Created ${r.name}`, 'ok');
      await refresh();
      await openProject(r.slug);
    }

    /** @param {Object} p - Project summary to rename / describe. */
    async function editProject(p) {
      const v = await fieldsDialog('Edit project', [
        { key: 'name', label: 'Name', required: true, value: p.name },
        { key: 'description', label: 'Description', type: 'textarea', value: p.description },
      ], 'Save');
      if (!v) return;
      const r = await guard(() => api.post('/api/scoring/project/update', { slug: p.slug, ...v }));
      if (!r) return;
      if (p.slug === shared.slug) await shared.openProject(p.slug);
      refresh();
    }

    /** @param {Object} p - Project summary to copy. */
    async function duplicate(p) {
      const v = await fieldsDialog(`Duplicate "${p.name}"`, [
        { key: 'name', label: 'Name of the copy', required: true, value: `${p.name} (copy)` },
        { key: 'with_observations', label: 'Also copy observations and events', type: 'checkbox', value: false },
      ], 'Duplicate');
      if (!v) return;
      const r = await guard(() => api.post('/api/scoring/project/duplicate', { slug: p.slug, ...v }));
      if (r) { toast(`Created ${r.name}`, 'ok'); refresh(); }
    }

    /** @param {Object} p - Project summary to move to the trash. */
    async function remove(p) {
      if (!(await confirmDialog('Remove project?', `Remove "${p.name}" with its ${p.observations} observation(s)?\nThe folder is moved to data/scoring/trash, so it can be restored by hand.`, 'Remove', true))) return;
      const r = await guard(() => api.post('/api/scoring/project/remove', { slug: p.slug }));
      if (!r) return;
      if (p.slug === shared.slug) { await shared.openProject(null); localStorage.removeItem('jvs.scoring.project'); }
      toast(`Removed ${p.name}`, 'ok');
      refresh();
    }

    shared.on('project', render);
    shared.on('ethogram', refresh);
    return { onShow() { refresh(); } };
  },
};
