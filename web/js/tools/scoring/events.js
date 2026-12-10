/**
 * events.js – Behavior Scoring "Events" view.
 *
 * Shows the open observation's events two ways, both filterable:
 *  - a zoomable timeline (timeline.js): one lane per subject × behavior,
 *    states as bars, points as ticks;
 *  - a fast table that only draws the rows on screen, so tens of thousands
 *    of events scroll smoothly.
 * Selecting in one selects in the other. Events can be added, edited
 * (double-click or Enter), removed (Delete) and the changes undone
 * (Ctrl/⌘+Z). The "Issues" filter lists states that are never stopped,
 * STOPs without a START, and events whose subject or behavior is not (or no
 * longer) in the ethogram. Edits go through the shared store, so the Code
 * view sees them and they are saved automatically.
 */
import { h, toast } from '../../ui.js';
import { fieldsDialog, fmtTime } from './common.js';
import { newId, pairStates, describe } from './store.js';
import { Timeline } from './timeline.js';
import { exportDialog } from './exporter.js';

const ROW_H = 26;
const COLS = '52px 96px 1.1fr 1.4fr 62px 1.2fr 82px 1.6fr 28px';

export default {
  /**
   * Build the view.
   * @param {HTMLElement} el - Container.
   * @param {Object} shared - Shared scoring state; ``shared.store`` holds the observation.
   * @returns {Object} View instance.
   */
  create(el, shared) {
    const store = shared.store;
    const F = { subject: '*', behavior: '*', category: '*', type: '*', text: '', issues: false };
    let rows = [];               // filtered events (table order)
    let issues = new Map();      // _id -> problem text
    let pairOf = new Map();      // _id -> {start, stop}
    let selected = new Set();
    let anchor = null;           // index for Shift-click ranges
    let visible = false;

    // ------------------------------------------------------------------
    // Layout
    // ------------------------------------------------------------------
    const obsSelect = h('select', { onchange: () => store.open(obsSelect.value) });
    const sel = (key) => h('select', { onchange: (e) => { F[key] = e.target.value; refresh(); } });
    const subjSel = sel('subject'), behSel = sel('behavior'), catSel = sel('category');
    const typeSel = sel('type');
    typeSel.append(...[['*', 'All types'], ['POINT', 'POINT'], ['STATE', 'START / STOP']].map(([v, t]) => h('option', { value: v, text: t })));
    const textIn = h('input', { type: 'search', placeholder: 'Search comment, modifier…', style: { width: '170px' }, oninput: () => { F.text = textIn.value.trim().toLowerCase(); refresh(); } });
    const issuesBtn = h('button.btn.small', { onclick: () => { F.issues = !F.issues; refresh(); } });
    const countEl = h('span.muted');
    const saveEl = h('span.sc-save');
    const act = (text, title, fn) => h('button.btn.small', { text, title, onclick: fn });
    const toolbar = h('div.sc-ev-toolbar', {},
      h('label.muted', { text: 'Observation' }), obsSelect,
      subjSel, behSel, catSel, typeSel, textIn, issuesBtn, h('span.grow'),
      act('+ Add', 'Add an event', () => addEvent()), act('Edit', 'Edit the selected event (Enter)', () => editSelected()),
      act('Delete', 'Remove the selected events (Delete)', () => deleteSelected()),
      act('↶', 'Undo (Ctrl/⌘+Z)', () => store.undo()), act('↷', 'Redo (Ctrl/⌘+Shift+Z)', () => store.redo()),
      act('Show in Code', 'Open the Code view at the selected event', () => showInCode()),
      act('Export…', 'Export events tables', () => exportDialog(shared)));
    const tlEl = h('div.sc-tl');
    const header = h('div.sc-vt-head', { style: { gridTemplateColumns: COLS } },
      ...['#', 'Time', 'Subject', 'Behavior', 'Type', 'Modifiers', 'Duration', 'Comment', ''].map((t) => h('span', { text: t })));
    const spacer = h('div.sc-vt-spacer');
    const vt = h('div.sc-vt', { tabindex: 0 }, spacer);
    const status = h('div.sc-status', {}, countEl, h('span.grow'), saveEl);
    const empty = h('div.sc-empty-code', {}, h('div', { text: 'Choose an observation to see its events.' }));
    const main = h('div.sc-ev-main', {}, toolbar, tlEl, h('div.sc-vt-wrap', {}, header, vt), status);
    el.append(main, empty);

    const tl = new Timeline(tlEl, {
      onSelect: (ids, add) => selectIds(ids, add, true),
      onActivate: (ev) => editEvent(ev),
      onCursor: () => { selected = new Set(); syncSelection(); },
    });

    // ------------------------------------------------------------------
    // Data
    // ------------------------------------------------------------------
    const eth = () => shared.ethogram || { subjects: [], behaviors: [], categories: [], modifier_sets: [] };
    const behByCode = () => Object.fromEntries(eth().behaviors.map((b) => [b.code, b]));
    const catName = () => Object.fromEntries(eth().categories.map((c) => [c.id, c.name]));

    /** Rebuild the filter menus from the ethogram and the events. */
    function renderFilters() {
      const fill = (s, all, items, cur) => {
        s.replaceChildren(h('option', { value: '*', text: all }), ...items.map(([v, t]) => h('option', { value: v, text: t })));
        s.value = items.some(([v]) => v === cur) ? cur : '*';
      };
      const subj = new Set([...eth().subjects.map((s) => s.name), ...store.events.map((e) => e.subject)]);
      const beh = new Set([...eth().behaviors.map((b) => b.code), ...store.events.map((e) => e.behavior)]);
      fill(subjSel, 'All subjects', [...subj].map((s) => [s, s || '(no subject)']), F.subject);
      fill(behSel, 'All behaviors', [...beh].map((b) => [b, b]), F.behavior);
      fill(catSel, 'All categories', eth().categories.map((c) => [c.id, c.name]), F.category);
      F.subject = subjSel.value; F.behavior = behSel.value; F.category = catSel.value;
      obsSelect.replaceChildren(h('option', { value: '', text: '— choose —' }), ...shared.observations.map((o) => h('option', { value: o.uid, text: o.name })));
      obsSelect.value = store.obs?.uid || '';
    }

    /** Find problems: unstopped states, orphan STOPs, unknown subjects / behaviors, wrong types. */
    function findIssues() {
      issues = new Map(); pairOf = new Map();
      const p = pairStates(store.events);
      for (const pr of p.pairs) {
        pairOf.set(pr.start._id, pr);
        if (pr.stop) pairOf.set(pr.stop._id, pr);
        else issues.set(pr.start._id, pr.restarted ? 'Started again before it was stopped' : 'Never stopped');
      }
      for (const e of p.orphanStops) issues.set(e._id, 'STOP without a START');
      const bb = behByCode(), subs = new Set(eth().subjects.map((s) => s.name));
      for (const e of store.events) {
        const b = bb[e.behavior];
        if (!b) issues.set(e._id, 'Behavior not in the ethogram');
        else if (e.subject && !subs.has(e.subject)) issues.set(e._id, 'Subject not in the ethogram');
        else if ((b.type === 'POINT') !== (e.type === 'POINT')) issues.set(e._id, `Type ${e.type} does not match the ethogram (${b.type})`);
      }
    }

    /** Apply the filters and redraw table + timeline. */
    function refresh(refit = false) {
      findIssues();
      const bb = behByCode();
      rows = store.events.filter((e) => (F.subject === '*' || e.subject === F.subject)
        && (F.behavior === '*' || e.behavior === F.behavior)
        && (F.category === '*' || bb[e.behavior]?.category === F.category)
        && (F.type === '*' || (F.type === 'POINT' ? e.type === 'POINT' : e.type !== 'POINT'))
        && (!F.issues || issues.has(e._id))
        && (!F.text || `${e.comment} ${(e.modifiers || []).join(' ')} ${e.behavior} ${e.subject}`.toLowerCase().includes(F.text)));
      const ids = new Set(store.events.map((e) => e._id));
      selected = new Set([...selected].filter((i) => ids.has(i)));
      issuesBtn.textContent = issues.size ? `⚠ Issues (${issues.size})` : 'No issues';
      issuesBtn.classList.toggle('active', F.issues);
      issuesBtn.style.color = issues.size ? 'var(--warn)' : '';
      countEl.textContent = `${rows.length} of ${store.events.length} event(s) shown${selected.size ? ` · ${selected.size} selected` : ''}`;
      spacer.style.height = `${rows.length * ROW_H}px`;
      drawRows(true);
      tl.setData(timelineData(), refit);
      tl.setSelected(selected);
    }

    /** Lanes and items for the timeline, from the filtered events. */
    function timelineData() {
      const bb = behByCode();
      const shown = new Set(rows.map((e) => e._id));
      const subjOrder = new Map(eth().subjects.map((s, i) => [s.name, i]));
      const behOrder = new Map(eth().behaviors.map((b, i) => [b.code, i]));
      const laneKeys = new Map();
      // States get one lane per modifier combination, so e.g. left- and right-hand
      // grips held at the same time never hide each other; points share one lane.
      const laneOf = (e, mods = '') => {
        const k = `${e.subject}\u0001${e.behavior}\u0001${mods}`;
        if (!laneKeys.has(k)) laneKeys.set(k, { key: k, subject: e.subject, behavior: e.behavior, mods, color: bb[e.behavior]?.color || '#888', label: `${e.subject || '—'} · ${e.behavior}${mods ? ` (${mods})` : ''}` });
        return k;
      };
      const items = [];
      const dur = Math.max(store.obs?.media?.duration || 0, store.obs?.duration || 0, ...store.events.map((e) => e.t), 1);
      const p = pairStates(store.events);
      for (const e of p.points) if (shown.has(e._id)) items.push({ key: laneOf(e), t0: e.t, t1: null, color: bb[e.behavior]?.color || '#888', ids: [e._id], ev: e });
      for (const pr of p.pairs) {
        if (!shown.has(pr.start._id) && !(pr.stop && shown.has(pr.stop._id))) continue;
        items.push({ key: laneOf(pr.start, (pr.start.modifiers || []).join(', ')), t0: pr.start.t, t1: pr.stop ? pr.stop.t : dur, open: !pr.stop, color: bb[pr.start.behavior]?.color || '#888',
          ids: [pr.start._id, ...(pr.stop ? [pr.stop._id] : [])], ev: pr.start, label: '' });
      }
      for (const e of p.orphanStops) if (shown.has(e._id)) items.push({ key: laneOf(e, (e.modifiers || []).join(', ')), t0: e.t, t1: null, color: '#ff5d5d', ids: [e._id], ev: e });
      const lanes = [...laneKeys.values()].sort((a, b) => (subjOrder.get(a.subject) ?? 999) - (subjOrder.get(b.subject) ?? 999)
        || (behOrder.get(a.behavior) ?? 999) - (behOrder.get(b.behavior) ?? 999) || a.mods.localeCompare(b.mods));
      const idx = new Map(lanes.map((l, i) => [l.key, i]));
      for (const it of items) it.lane = idx.get(it.key);
      return { lanes, items, duration: dur, playhead: store.obs ? store.t : null };
    }

    // ------------------------------------------------------------------
    // Virtual table
    // ------------------------------------------------------------------
    const rowEls = new Map();   // row index -> element

    /**
     * Draw the rows in view (plus a margin); reuse nothing on full redraws.
     * @param {boolean} [full=false] - Data changed: rebuild every visible row.
     */
    function drawRows(full = false) {
      if (full) { for (const r of rowEls.values()) r.remove(); rowEls.clear(); }
      const top = vt.scrollTop, hgt = vt.clientHeight || 400;
      const first = Math.max(0, Math.floor(top / ROW_H) - 10), last = Math.min(rows.length - 1, Math.ceil((top + hgt) / ROW_H) + 10);
      for (const [i, r] of rowEls) if (i < first || i > last) { r.remove(); rowEls.delete(i); }
      const bb = behByCode();
      const subjColor = Object.fromEntries(eth().subjects.map((s) => [s.name, s.color]));
      for (let i = first; i <= last; i++) {
        if (rowEls.has(i)) continue;
        const e = rows[i];
        const pr = pairOf.get(e._id);
        const dur = pr?.stop ? fmtTime(pr.stop.t - pr.start.t, 2) : (e.type === 'START' ? 'open' : '');
        const issue = issues.get(e._id);
        const r = h('div.sc-vt-row', { class: selected.has(e._id) ? 'sel' : '', style: { top: `${i * ROW_H}px`, gridTemplateColumns: COLS } },
          h('span.muted', { text: String(store.events.indexOf(e) + 1) }),
          h('span.mono', { text: fmtTime(e.t) }),
          h('span', {}, e.subject ? h('span.sc-dot', { style: { background: subjColor[e.subject] || '#888', marginRight: '6px' } }) : null, e.subject || '—'),
          h('span', {}, h('span.sc-dot', { style: { background: bb[e.behavior]?.color || '#888', marginRight: '6px' } }), e.behavior),
          h('span', { text: e.type, class: e.type === 'POINT' ? 'muted' : '' }),
          h('span', { text: (e.modifiers || []).join(', ') }),
          h('span.mono', { text: dur }),
          h('span', { text: e.comment || '', title: e.comment || '' }),
          h('span', { text: issue ? '⚠' : '', title: issue || '', style: { color: 'var(--warn)' } }));
        r.addEventListener('mousedown', (ev) => { ev.preventDefault(); vt.focus(); clickRow(i, ev); });
        r.addEventListener('dblclick', () => editEvent(e));
        spacer.append(r); rowEls.set(i, r);
      }
    }
    vt.addEventListener('scroll', () => drawRows());
    new ResizeObserver(() => drawRows()).observe(vt);

    /**
     * Row click: select, Shift = range, Ctrl/⌘ = toggle.
     * @param {number} i - Row index.
     * @param {MouseEvent} ev - Mouse event.
     */
    function clickRow(i, ev) {
      const id = rows[i]._id;
      if (ev.shiftKey && anchor !== null) {
        const [a, b] = [Math.min(anchor, i), Math.max(anchor, i)];
        selected = new Set(rows.slice(a, b + 1).map((e) => e._id));
      } else if (ev.metaKey || ev.ctrlKey) {
        if (selected.has(id)) selected.delete(id); else selected.add(id);
        anchor = i;
      } else { selected = new Set([id]); anchor = i; }
      syncSelection(true);
    }

    /**
     * Select events by id (from the timeline).
     * @param {number[]} ids - Event ids.
     * @param {boolean} add - Add to the selection.
     * @param {boolean} scroll - Scroll the table to them.
     */
    function selectIds(ids, add, scroll) {
      if (!add) selected = new Set();
      for (const i of ids) selected.add(i);
      const idx = rows.findIndex((e) => e._id === ids[0]);
      if (idx >= 0) { anchor = idx; if (scroll) scrollToRow(idx); }
      syncSelection(false);
    }

    /** @param {number} i - Row index to bring into view. */
    function scrollToRow(i) {
      const y = i * ROW_H;
      if (y < vt.scrollTop || y + ROW_H > vt.scrollTop + vt.clientHeight) vt.scrollTop = y - vt.clientHeight / 2;
    }

    /**
     * Repaint selection in the table and timeline.
     * @param {boolean} [revealInTimeline=false] - Move the timeline to the first selected event.
     */
    function syncSelection(revealInTimeline = false) {
      for (const [i, r] of rowEls) r.classList.toggle('sel', selected.has(rows[i]?._id));
      tl.setSelected(selected);
      countEl.textContent = `${rows.length} of ${store.events.length} event(s) shown${selected.size ? ` · ${selected.size} selected` : ''}`;
      if (revealInTimeline && selected.size) {
        const e = store.events.find((x) => selected.has(x._id));
        const lane = tl.data.items.find((it) => it.ids.includes(e._id))?.lane;
        tl.reveal(e.t, lane);
      }
    }

    // ------------------------------------------------------------------
    // Editing
    // ------------------------------------------------------------------

    /**
     * Event form (add / edit).
     * @param {Object} e - Current values.
     * @param {string} title - Dialog title.
     * @returns {Promise<Object|null>} New field values, or null.
     */
    async function eventForm(e, title) {
      const subs = [...new Set(['', ...eth().subjects.map((s) => s.name), e.subject])];
      const behs = [...new Set([...eth().behaviors.map((b) => b.code), e.behavior].filter(Boolean))];
      const b = behByCode()[e.behavior];
      const modHelp = b?.modifier_sets?.length
        ? `Allowed: ${b.modifier_sets.map((id) => eth().modifier_sets.find((m) => m.id === id)).filter(Boolean).map((m) => `${m.name} = ${m.values.map((v) => v.name).join(' / ')}`).join('; ')}`
        : 'Comma-separated values';
      const v = await fieldsDialog(title, [
        { key: 't', label: 'Time (s)', type: 'number', value: e.t, min: 0, step: 0.001 },
        { key: 'subject', label: 'Subject', type: 'select', value: e.subject, options: subs.map((s) => ({ value: s, text: s || '(no subject)' })) },
        { key: 'behavior', label: 'Behavior', type: 'select', value: e.behavior, options: behs.map((c) => ({ value: c, text: c })) },
        { key: 'type', label: 'Type', type: 'select', value: e.type, options: ['POINT', 'START', 'STOP'].map((x) => ({ value: x, text: x })), help: 'POINT for point behaviors; START / STOP for state behaviors.' },
        { key: 'modifiers', label: 'Modifiers', value: (e.modifiers || []).join(', '), help: modHelp },
        { key: 'comment', label: 'Comment', type: 'textarea', value: e.comment || '' },
      ], 'Save');
      if (!v) return null;
      const nb = behByCode()[v.behavior];
      if (nb && (nb.type === 'POINT') !== (v.type === 'POINT')) toast(`Note: ${v.behavior} is a ${nb.type} behavior in the ethogram.`, 'warn', 5000);
      return { t: Math.round(v.t * 1000) / 1000, subject: v.subject, behavior: v.behavior, type: v.type,
        modifiers: v.modifiers.split(',').map((x) => x.trim()).filter(Boolean), comment: v.comment };
    }

    /** @param {Object} e - Event to edit. */
    async function editEvent(e) {
      const v = await eventForm(e, `Edit event at ${fmtTime(e.t)}`);
      if (!v) return;
      const ne = store.edit(e, v);
      selected = new Set([ne._id]);
    }

    /** Edit the single selected event. */
    function editSelected() {
      const list = store.events.filter((e) => selected.has(e._id));
      if (list.length !== 1) { toast(list.length ? 'Select one event to edit.' : 'Select an event first.', 'info', 2000); return; }
      editEvent(list[0]);
    }

    /** Add an event (at the selected event's time, or the Code view's time). */
    async function addEvent() {
      if (!store.obs) return;
      const at = store.events.find((e) => selected.has(e._id));
      const b0 = eth().behaviors[0];
      const v = await eventForm({ t: at ? at.t : store.t, subject: at?.subject || eth().subjects[0]?.name || '', behavior: b0?.code || '',
        type: b0?.type === 'STATE' ? 'START' : 'POINT', modifiers: [], comment: '' }, 'Add event');
      if (!v || !v.behavior) return;
      const ne = { ...v, _id: newId() };
      store.apply([ne]);
      selected = new Set([ne._id]);
    }

    /** Remove the selected events (undo restores them). */
    function deleteSelected() {
      const list = store.events.filter((e) => selected.has(e._id));
      if (!list.length) { toast('Select events first.', 'info', 2000); return; }
      store.apply([], list);
      selected = new Set();
      toast(`Removed ${list.length} event(s). Ctrl/⌘+Z undoes it.`, 'info', 3500);
    }

    /** Jump to the selected event in the Code view. */
    function showInCode() {
      const e = store.events.find((x) => selected.has(x._id));
      if (!e) { toast('Select an event first.', 'info', 2000); return; }
      store.pendingSeek = e.t;
      shared.show('code');
      store.emit('seek', e.t);
    }

    /**
     * Move the selection up or down by one row.
     * @param {number} d - +1 / -1.
     */
    function moveSel(d) {
      const cur = rows.findIndex((e) => selected.has(e._id));
      const i = Math.max(0, Math.min(rows.length - 1, (cur < 0 ? 0 : cur) + d));
      if (!rows[i]) return;
      selected = new Set([rows[i]._id]); anchor = i;
      scrollToRow(i); syncSelection(true);
    }

    // ------------------------------------------------------------------
    // Wiring
    // ------------------------------------------------------------------
    /** Show the empty message or the view. */
    function showEmpty() { const none = !store.obs; empty.hidden = !none; main.hidden = none; }

    store.on('loaded', () => { selected = new Set(); renderFilters(); showEmpty(); if (visible) refresh(true); });
    store.on('change', () => { if (visible) { renderFilters(); refresh(); } });
    store.on('status', () => { const s = store.statusText(); saveEl.textContent = s.text; saveEl.style.color = s.color; });
    let tlPending = false;
    store.on('time', (t) => { if (!visible || tlPending) return; tlPending = true; requestAnimationFrame(() => { tlPending = false; tl.setPlayhead(t); }); });
    shared.on('ethogram', () => { if (visible) { renderFilters(); refresh(); } });
    shared.on('observations', renderFilters);

    return {
      onShow() { visible = true; renderFilters(); showEmpty(); if (store.obs) refresh(); },
      onHide() { visible = false; },
      /** @param {KeyboardEvent} e */
      onKey(e) {
        if (!store.obs) return;
        const k = e.key;
        if (e.metaKey || e.ctrlKey) {
          if (k.toLowerCase() === 'z') { e.preventDefault(); if (e.shiftKey) store.redo(); else store.undo(); }
          else if (k.toLowerCase() === 'a') { e.preventDefault(); selected = new Set(rows.map((x) => x._id)); syncSelection(); }
          return;
        }
        if (k === 'Delete' || k === 'Backspace') { e.preventDefault(); deleteSelected(); }
        else if (k === 'Enter') { e.preventDefault(); editSelected(); }
        else if (k === 'ArrowDown' || k === 'ArrowUp') { e.preventDefault(); moveSel(k === 'ArrowDown' ? 1 : -1); }
        else if (k === 'Escape') { selected = new Set(); syncSelection(); }
      },
    };
  },
};
