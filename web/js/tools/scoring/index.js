/**
 * Behavior Scoring tool – tab shell.
 *
 * Event logging for video / audio coding and live observations, in the style
 * of BORIS. The tool has its own sub-tabs:
 *   Projects | Ethogram | Observations | Code | Events | Analysis
 * and one ``shared`` object they all use: the open project, its ethogram and
 * its observation list, plus small helpers to open a project or observation
 * and switch sub-tab. Terminology is general (subjects, behaviors,
 * observations), so it works for people and animals alike.
 *
 * Each view module exports ``create(container, shared)`` returning an object
 * with optional ``onShow()``, ``onHide()``, ``onKey(event)`` and
 * ``leaveWarning()`` (text shown when leaving the view with unsaved work).
 */
import * as api from '../../api.js';
import { h, guard, toast } from '../../ui.js';
import projectsView from './projects.js';
import ethogramView from './ethogram.js';
import observationsView from './observations.js';
import coderView from './coder.js';
import eventsView from './events.js';
import analysisView from './analysis.js';
import { ObsStore } from './store.js';

/**
 * A view that is not built yet.
 * @param {string} what - Feature name.
 * @returns {{create:Function}}
 */
const soon = (what) => ({
  create(el) {
    el.append(h('div.placeholder', {}, h('h2', { text: what }), h('div', { text: 'Coming in the next build step.' })));
    return {};
  },
});

const VIEWS = [
  { id: 'projects', title: 'Projects', mod: projectsView },
  { id: 'ethogram', title: 'Ethogram', mod: ethogramView, needsProject: true },
  { id: 'observations', title: 'Observations', mod: observationsView, needsProject: true },
  { id: 'code', title: 'Code', mod: coderView, needsProject: true },
  { id: 'events', title: 'Events', mod: eventsView, needsProject: true },
  { id: 'analysis', title: 'Analysis', mod: analysisView, needsProject: true },
];

export default {
  id: 'scoring',
  title: 'Behavior Scoring',
  tasks: [],
  noModel: true,

  /**
   * Build the tool.
   * @param {HTMLElement} root - Container.
   * @returns {Object} Tool instance.
   */
  create(root) {
    root.classList.add('sc-root');
    const tabsEl = h('div.sc-tabs');
    const projectLabel = h('span.sc-project');
    const body = h('div.sc-body');
    root.append(h('div.sc-bar', {}, tabsEl, projectLabel), body);

    /** State and helpers every view uses. */
    const shared = {
      slug: null,           // open project folder name
      project: null,        // summary
      ethogram: null,       // saved ethogram
      settings: {},
      observations: [],     // summaries
      obsUid: null,         // observation chosen for Code / Events
      _listeners: {},

      /**
       * Listen for a change.
       * @param {'project'|'ethogram'|'observations'|'obs'} what - Event name.
       * @param {Function} fn - Callback.
       */
      on(what, fn) { (this._listeners[what] ||= []).push(fn); },
      /** @param {string} what - Event name to fire. */
      emit(what) { for (const fn of this._listeners[what] || []) fn(); },

      /**
       * Open a project (remembered for next time).
       * @param {string|null} slug - Project folder name, or null to close.
       * @returns {Promise<boolean>} True if loaded.
       */
      async openProject(slug) {
        await this.store.open(null);
        if (!slug) { Object.assign(this, { slug: null, project: null, ethogram: null, observations: [], obsUid: null }); this.emit('project'); renderBar(); return false; }
        const r = await guard(() => api.post('/api/scoring/project/load', { slug }));
        if (!r) return false;
        Object.assign(this, { slug, project: r.project, ethogram: r.ethogram, settings: r.settings, observations: r.observations, obsUid: null });
        localStorage.setItem('jvs.scoring.project', slug);
        this.emit('project'); renderBar();
        return true;
      },

      /** Reload the observation list of the open project. */
      async refreshObservations() {
        if (!this.slug) return;
        const r = await guard(() => api.post('/api/scoring/obs/list', { slug: this.slug }));
        if (r) { this.observations = r.observations; this.emit('observations'); }
      },

      /**
       * Store a newly saved ethogram and tell the views.
       * @param {Object} eth - Saved ethogram.
       * @param {Object} [project] - Updated project summary.
       */
      setEthogram(eth, project) { this.ethogram = eth; if (project) this.project = project; this.emit('ethogram'); renderBar(); },

      /**
       * Choose the observation to code, then show the Code view.
       * @param {string} uid - Observation uid.
       */
      openObservation(uid) { this.store.open(uid); show('code'); },

      /** @param {string} id - Sub-tab to show. */
      show(id) { show(id); },
    };

    shared.store = new ObsStore(shared);
    window.addEventListener('beforeunload', () => shared.store.saveOnUnload());

    const views = {};
    let active = null;

    /**
     * Switch sub-tab, creating the view the first time.
     * @param {string} id - View id.
     */
    function show(id) {
      const def = VIEWS.find((v) => v.id === id) || VIEWS[0];
      if (def.needsProject && !shared.slug) { toast('Open or create a project first.', 'warn'); return; }
      if (active && active.id !== def.id) {
        const prev = views[active.id];
        const warn = prev.inst.leaveWarning && prev.inst.leaveWarning();
        if (warn) toast(warn, 'warn', 6000);
        prev.el.hidden = true;
        if (prev.inst.onHide) prev.inst.onHide();
      }
      if (!views[def.id]) {
        const el = h('div.sc-view');
        body.append(el);
        views[def.id] = { el, inst: def.mod.create(el, shared) || {} };
      }
      active = def;
      localStorage.setItem('jvs.scoring.tab', def.id);
      views[def.id].el.hidden = false;
      if (views[def.id].inst.onShow) views[def.id].inst.onShow();
      renderBar();
    }

    /** Redraw the sub-tab buttons and the open-project label. */
    function renderBar() {
      tabsEl.replaceChildren(...VIEWS.map((v) => h('button.sc-tab', {
        text: v.title, class: [active?.id === v.id ? 'active' : '', v.needsProject && !shared.slug ? 'off' : ''].join(' '),
        onclick: () => show(v.id),
      })));
      projectLabel.textContent = shared.project ? `Project: ${shared.project.name}` : 'No project open';
    }

    renderBar();
    (async () => {
      const last = localStorage.getItem('jvs.scoring.project');
      const ok = last ? await shared.openProject(last) : false;
      if (!ok && last) localStorage.removeItem('jvs.scoring.project');
      const tab = localStorage.getItem('jvs.scoring.tab') || 'projects';
      show(ok || !VIEWS.find((v) => v.id === tab)?.needsProject ? tab : 'projects');
    })();

    return {
      onShow() { if (active && views[active.id]?.inst.onShow) views[active.id].inst.onShow(); },
      onHide() { if (active && views[active.id]?.inst.onHide) views[active.id].inst.onHide(); },
      /** @param {KeyboardEvent} e */
      onKey(e) { if (active && views[active.id]?.inst.onKey) views[active.id].inst.onKey(e); },
    };
  },
};
