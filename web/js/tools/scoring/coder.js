/**
 * coder.js – Behavior Scoring "Code" view: log events while media plays (or
 * while a live observation's clock runs).
 *
 * Keys (behavior and subject keys come from the ethogram, case-sensitive):
 *   subject key      make that subject current (press again to clear)
 *   behavior key     POINT: log it now. STATE: start it, or stop it if it is
 *                    already running for the current subject (and modifiers).
 *                    Starting a state stops the other running states of the
 *                    same exclusion group for that subject.
 *   Space            play / pause (live: start / pause the clock)
 *   ← / →            one frame (audio: 0.1 s); with Shift: 1 s
 *   ↑ / ↓            faster / slower
 *   Enter            comment on the last event
 *   Delete / ⌫       remove the last event
 *   Ctrl/⌘+Z, +Shift undo / redo
 *
 * Behaviors with modifier sets open a picker (values have their own keys);
 * playback pauses meanwhile unless the project setting says otherwise.
 * The observation and its events live in the shared store (store.js), which
 * the Events view uses too; it saves automatically.
 */
import * as api from '../../api.js';
import { h, guard, toast, confirmDialog, formDialog, openModal, closeModal } from '../../ui.js';
import { ScoringPlayer } from './player.js';
import { fmtTime } from './common.js';
import { newId, openStates, stateKey, describe } from './store.js';

const RATES = [0.1, 0.25, 0.5, 0.75, 1, 1.5, 2, 3, 4];

export default {
  /**
   * Build the view.
   * @param {HTMLElement} el - Container.
   * @param {Object} shared - Shared scoring state (see index.js); ``shared.store`` holds the observation.
   * @returns {Object} View instance.
   */
  create(el, shared) {
    const store = shared.store;
    const S = {
      subject: '',           // current subject name ('' = none)
      t: 0,                  // playback time
      playerUid: null,       // observation whose media is loaded in the player
      ready: false,          // that media has finished loading
      visible: false,
    };

    // ------------------------------------------------------------------
    // Layout
    // ------------------------------------------------------------------
    const obsSelect = h('select', { style: { width: '100%' }, onchange: () => store.open(obsSelect.value) });
    const subjectEl = h('div.sc-subject');
    const statesEl = h('div.sc-states');
    const recentEl = h('div.sc-recent');
    const legendFilter = h('input', { type: 'search', placeholder: 'Filter keys', style: { width: '100%' }, oninput: () => renderLegend() });
    const legendEl = h('div.sc-legend');
    const side = h('div.side.sc-side', {},
      h('h4', { text: 'Observation' }), obsSelect,
      h('h4', { text: 'Current subject' }), subjectEl,
      h('h4', { text: 'Running states' }), statesEl,
      h('h4', { text: 'Last events' }), recentEl,
      h('h4', { text: 'Keys' }), legendFilter, legendEl);

    const playerEl = h('div.sc-player');
    const playBtn = h('button.btn.small', { text: '▶', title: 'Play / pause (Space)', onclick: () => { player.toggle(); updateTransport(); } });
    const timeEl = h('span.sc-time');
    const slider = h('input', { type: 'range', min: 0, max: 1000, value: 0, step: 1 });
    slider.addEventListener('input', () => { player.seek((Number(slider.value) / 1000) * player.duration()); });
    const rateSel = h('select', { title: 'Speed (↑ / ↓)', onchange: () => player.setRate(Number(rateSel.value)) },
      ...RATES.map((r) => h('option', { value: r, text: `${r}×` })));
    rateSel.value = '1';
    const volume = h('input', { type: 'range', min: 0, max: 1, step: 0.05, value: 1, title: 'Volume', style: { width: '80px' }, oninput: () => player.setVolume(Number(volume.value)) });
    const saveEl = h('span.sc-save');
    const finishBtn = h('button.btn.small', { text: 'Finish observation', onclick: () => finish() });
    const seekBtns = [
      h('button.btn.small', { text: '⏮', title: 'Start', onclick: () => player.seek(0) }),
      h('button.btn.small', { text: '◀', title: 'Back (←)', onclick: () => player.step(-1) }),
      h('button.btn.small', { text: '▶|', title: 'Forward (→)', onclick: () => player.step(1) })];
    const transport = h('div.transport', {}, seekBtns[0], seekBtns[1], playBtn, seekBtns[2], slider, timeEl, rateSel, volume);
    const statusBar = h('div.sc-status', {}, saveEl, h('span.grow'), finishBtn);
    const empty = h('div.sc-empty-code', {}, h('div', { text: 'Choose an observation to code.' }),
      h('button.btn', { text: 'Go to Observations', onclick: () => shared.show('observations') }));
    const workspace = h('div.workspace', {}, playerEl, transport, statusBar);
    el.append(side, workspace, empty);

    const player = new ScoringPlayer(playerEl, {
      onTime: (t) => { S.t = t; store.t = t; store.emit('time', t); updateTransport(); renderStatesThrottled(); },
      onDuration: (d) => reportDuration(d),
    });

    // ------------------------------------------------------------------
    // Ethogram lookups
    // ------------------------------------------------------------------
    const eth = () => shared.ethogram || { subjects: [], behaviors: [], categories: [], modifier_sets: [] };
    const behaviorByKey = (k) => eth().behaviors.find((b) => b.key === k);
    const subjectByKey = (k) => eth().subjects.find((s) => s.key === k);
    const behaviorByCode = (c) => eth().behaviors.find((b) => b.code === c);
    const colorOf = (code) => behaviorByCode(code)?.color || '#888';

    // ------------------------------------------------------------------
    // Observation / media
    // ------------------------------------------------------------------

    /** Fill the observation selector. */
    function renderObsSelect() {
      obsSelect.replaceChildren(h('option', { value: '', text: '— choose —' }),
        ...shared.observations.map((o) => h('option', { value: o.uid, text: `${o.name}${o.media?.missing ? ' (file missing)' : ''}`, disabled: Boolean(o.media?.missing) })));
      obsSelect.value = store.obs?.uid || '';
    }

    /** Load the store's observation into the player (only while this view is visible). */
    async function syncPlayer() {
      const o = store.obs;
      if (!o) { player.destroy(); playerEl.replaceChildren(); S.playerUid = null; store.liveTime = null; showEmpty(true); render(); return; }
      if (!S.visible || S.playerUid === o.uid) { render(); return; }
      if (o.media?.missing) { toast('The media file is missing: use Locate… in Observations.', 'warn'); showEmpty(true); return; }
      S.playerUid = o.uid; S.ready = false;
      showEmpty(false);
      try {
        await player.load(o);
      } catch (e) {
        S.playerUid = null; toast(`Cannot open the media: ${e.message}`, 'err'); showEmpty(true); return;
      }
      if (S.playerUid !== o.uid) return;    // another observation was opened meanwhile
      S.ready = true;
      store.liveTime = o.type === 'live' ? () => player.time() : null;
      player.setRate(Number(rateSel.value)); player.setVolume(Number(volume.value));
      if (store.pendingSeek != null && o.type !== 'live') { player.seek(store.pendingSeek); store.pendingSeek = null; }
      for (const x of [volume, rateSel, slider, ...seekBtns]) x.hidden = o.type === 'live';
      render();
    }

    /** @param {boolean} on - Show the "choose an observation" message instead of the player. */
    function showEmpty(on) { empty.hidden = !on; workspace.hidden = on; side.classList.toggle('dim', on && !store.obs); }

    /**
     * Store the media length reported by the player (audio files).
     * @param {number} d - Seconds.
     */
    async function reportDuration(d) {
      const o = store.obs;
      if (!o || o.type !== 'media' || !Number.isFinite(d) || d <= 0) return;
      if (o.media.duration && Math.abs(o.media.duration - d) < 0.01) return;
      await store.flush();
      const r = await guard(() => api.post('/api/scoring/obs/update', { slug: shared.slug, uid: o.uid, media_duration: d }));
      if (r && store.obs?.uid === o.uid) {
        o.media.duration = d;
        const fresh = await api.post('/api/scoring/obs/load', { slug: shared.slug, uid: o.uid });
        store.base = fresh.modified;
      }
    }

    // ------------------------------------------------------------------
    // Coding
    // ------------------------------------------------------------------

    /**
     * Log a behavior at the current time for the current subject.
     * @param {Object} b - Behavior from the ethogram.
     */
    async function codeBehavior(b) {
      const o = store.obs;
      if (!o) return;
      if (o.type === 'live' && !player.playing && player.time() === 0) { toast('Start the clock first (Space).', 'warn'); return; }
      const t = Math.round(player.time() * 1000) / 1000;
      let mods = [];
      if (b.modifier_sets?.length) {
        const wasPlaying = player.playing && o.type !== 'live';
        const pause = shared.settings?.pause_for_modifiers !== false;
        if (wasPlaying && pause) player.pause();
        mods = await pickModifiers(b);
        if (wasPlaying && pause) { player.play(); updateTransport(); }
        if (mods === null) return;     // cancelled
      }
      const ev = { t, subject: S.subject, behavior: b.code, modifiers: mods, comment: '', _id: newId() };
      if (b.type === 'POINT') { store.apply([{ ...ev, type: 'POINT' }]); flash(ev); return; }
      const open = openStates(store.events, t);
      if (open.has(stateKey(ev))) { store.apply([{ ...ev, type: 'STOP' }]); flash({ ...ev, type: 'STOP' }); return; }
      const stops = [];
      if (b.exclusion_group) {
        for (const [, s] of open) {
          if (s.subject === S.subject && behaviorByCode(s.behavior)?.exclusion_group === b.exclusion_group) {
            stops.push({ t, subject: s.subject, behavior: s.behavior, modifiers: [...(s.modifiers || [])], comment: '', type: 'STOP', _id: newId() });
          }
        }
      }
      store.apply([...stops, { ...ev, type: 'START' }]);
      flash({ ...ev, type: 'START' });
    }

    /**
     * Pick modifier values for a behavior (keyboard or mouse).
     * @param {Object} b - Behavior with modifier sets.
     * @returns {Promise<string[]|null>} Chosen values, or null if cancelled.
     */
    function pickModifiers(b) {
      const sets = b.modifier_sets.map((id) => eth().modifier_sets.find((m) => m.id === id)).filter(Boolean);
      const chosen = sets.map(() => new Set());
      let cur = 0;
      const rows = h('div.sc-picker');
      const draw = () => rows.replaceChildren(...sets.map((m, i) => h('div.sc-pick-set', { class: i === cur ? 'cur' : '' },
        h('div.sc-pick-name', { text: `${m.name}${m.multiple ? ' (several allowed)' : ''}` }),
        h('div.sc-values', {}, ...m.values.map((v) => h('button.btn.small', {
          class: chosen[i].has(v.name) ? 'active' : '', onclick: () => choose(i, v.name),
        }, v.key ? h('span.sc-kbd', { text: v.key }) : null, v.name)),
        h('button.btn.small.ghost', { text: 'none', onclick: () => { chosen[i].clear(); next(i); } })))));
      const finishPick = () => { document.removeEventListener('keydown', onKey, true); closeModal(sets.map((_, i) => [...chosen[i]]).flat()); };
      const next = (i) => { cur = i + 1; if (cur >= sets.length) finishPick(); else draw(); };
      const choose = (i, name) => {
        if (sets[i].multiple) { if (chosen[i].has(name)) chosen[i].delete(name); else chosen[i].add(name); cur = i; draw(); return; }
        chosen[i] = new Set([name]); next(i);
      };
      const onKey = (e) => {
        if (e.key === 'Escape') { document.removeEventListener('keydown', onKey, true); return; }   // ui.js closes the modal
        if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); if (sets[cur]?.multiple) next(cur); else finishPick(); return; }
        const m = sets[cur]; if (!m) return;
        const v = m.values.find((x) => x.key && x.key === e.key);
        if (v) { e.preventDefault(); e.stopPropagation(); choose(cur, v.name); }
      };
      document.addEventListener('keydown', onKey, true);
      draw();
      const res = openModal(`${b.code}: choose modifiers`, h('div', {}, rows,
        h('div.note', { text: 'Press a value\'s key (or click it). Several-value sets: Enter to go on. Esc cancels the event.' })),
      [h('button.btn', { text: 'Cancel', onclick: () => { document.removeEventListener('keydown', onKey, true); closeModal(null); } }),
        h('button.btn.primary', { text: 'OK', onclick: () => finishPick() })]);
      return res.then((v) => { document.removeEventListener('keydown', onKey, true); return v; });
    }

    /**
     * Make a subject current (or clear it).
     * @param {Object|null} s - Subject, or null for none.
     */
    function setSubject(s) {
      S.subject = s && S.subject !== s.name ? s.name : '';
      renderSubject(); renderLegend(); renderStates();
    }

    /** The most recently coded event that still exists. @returns {Object|undefined} */
    function lastEvent() {
      const ids = new Set(store.events.map((e) => e._id));
      const id = [...store.lastCoded].reverse().find((x) => ids.has(x));
      return store.events.find((e) => e._id === id);
    }

    /** Remove the most recently coded event. */
    function deleteLast() {
      const e = lastEvent();
      if (!e) { toast('No event to remove here (use the Events view for older ones).', 'info', 2500); return; }
      store.lastCoded = store.lastCoded.filter((x) => x !== e._id);
      store.apply([], [e]);
      toast(`Removed ${describe(e)} at ${fmtTime(e.t)}`, 'info', 2500);
    }

    /** Add or edit the comment of the most recently coded event. */
    async function commentLast() {
      const e = lastEvent();
      if (!e) { toast('Code an event first.', 'info', 2000); return; }
      const wasPlaying = player.playing && store.obs.type !== 'live';
      if (wasPlaying) player.pause();
      const v = await formDialog(`Comment on ${describe(e)} at ${fmtTime(e.t)}`, [{ key: 'comment', label: 'Comment', value: e.comment || '' }], 'Save');
      if (wasPlaying) player.play();
      if (v) store.edit(e, { comment: v.comment });
    }

    /** Close the observation: stop running states (asks), mark it finished. */
    async function finish() {
      if (!store.obs) return;
      player.pause();
      const t = Math.round(player.time() * 1000) / 1000;
      const open = [...openStates(store.events, Infinity).values()];
      if (open.length) {
        const ok = await confirmDialog('Stop running states?', `${open.length} state(s) are still running:\n${open.map(describe).join('\n')}\n\nAdd a STOP for each at ${fmtTime(t)}?`, 'Stop them and finish');
        if (!ok) return;
        store.apply(open.map((s) => ({ t: Math.max(t, s.t), subject: s.subject, behavior: s.behavior, modifiers: [...(s.modifiers || [])], comment: '', type: 'STOP', _id: newId() })));
      }
      await store.save({ closed: true });
      renderFinish();
      toast('Observation finished and saved', 'ok');
      shared.refreshObservations();
    }

    // ------------------------------------------------------------------
    // Rendering
    // ------------------------------------------------------------------

    /** Redraw everything that depends on the events. */
    function render() {
      renderObsSelect(); renderSubject(); renderStates(); renderRecent(); renderLegend(); renderSave(); renderFinish(); updateTransport();
    }

    /** Time / slider / play button. */
    function updateTransport() {
      const d = player.duration();
      const f = player.frame();
      timeEl.textContent = `${fmtTime(S.t)}${store.obs?.type !== 'live' ? ` / ${fmtTime(d, 1)}` : ''}${f !== null ? `  ·  frame ${f}` : ''}`;
      if (d && document.activeElement !== slider) slider.value = String(Math.round((1000 * S.t) / d));
      playBtn.textContent = player.playing ? '❚❚' : '▶';
    }

    /** Big current-subject card. */
    function renderSubject() {
      const s = eth().subjects.find((x) => x.name === S.subject);
      subjectEl.replaceChildren(s ? h('div.sc-subject-name', { style: { borderColor: s.color } }, h('span.sc-dot', { style: { background: s.color } }), s.name)
        : h('div.note', { text: eth().subjects.length ? 'None: press a subject key to choose' : 'No subjects in the ethogram (events are logged without a subject).' }));
    }

    let statesTimer = null;
    /** Redraw the running states at most ~6 times a second. */
    function renderStatesThrottled() { if (!statesTimer) statesTimer = setTimeout(() => { statesTimer = null; renderStates(); }, 160); }

    /** Running states at the current time, with elapsed time. */
    function renderStates() {
      const open = [...openStates(store.events, S.t).values()];
      statesEl.replaceChildren(...(open.length ? open.map((s) => h('div.sc-state', { style: { borderLeftColor: colorOf(s.behavior) } },
        h('span', { text: `${s.subject || '—'} · ${s.behavior}${s.modifiers?.length ? ` (${s.modifiers.join(', ')})` : ''}` }),
        h('span.mono', { text: fmtTime(Math.max(0, S.t - s.t), 1) })))
        : [h('div.note', { text: 'None' })]));
    }

    /** The newest events (by time), click to jump there. */
    function renderRecent() {
      const last = store.events.slice(-25).reverse();
      recentEl.replaceChildren(h('div.note', { text: `${store.events.length} event(s)` }),
        ...(last.length ? last.map((e) => h('div.sc-ev', {
          title: e.comment || '', onclick: () => { if (store.obs?.type !== 'live') player.seek(e.t); },
        }, h('span.mono', { text: fmtTime(e.t) }), h('span.sc-dot', { style: { background: colorOf(e.behavior) } }),
        h('span', { text: describe(e) + (e.comment ? ' 💬' : '') })))
          : [h('div.note', { text: 'No events yet.' })]));
    }

    /** Subjects and behaviors with their keys; click works like the key. */
    function renderLegend() {
      const q = legendFilter.value.trim().toLowerCase();
      const cats = Object.fromEntries(eth().categories.map((c) => [c.id, c.name]));
      const subs = eth().subjects.filter((s) => !q || s.name.toLowerCase().includes(q));
      const behs = eth().behaviors.filter((b) => !q || b.code.toLowerCase().includes(q) || (cats[b.category] || '').toLowerCase().includes(q));
      const groups = {};
      for (const b of behs) (groups[cats[b.category] || 'Other'] ||= []).push(b);
      legendEl.replaceChildren(
        ...(subs.length ? [h('div.sc-leg-cat', { text: 'Subjects' }), ...subs.map((s) => h('div.sc-leg', { class: S.subject === s.name ? 'on' : '', onclick: () => setSubject(s) },
          h('span.sc-kbd', { text: s.key || '·' }), h('span.sc-dot', { style: { background: s.color } }), h('span', { text: s.name })))] : []),
        ...Object.entries(groups).flatMap(([cat, list]) => [h('div.sc-leg-cat', { text: cat }), ...list.map((b) => h('div.sc-leg', { title: b.description || '', onclick: () => codeBehavior(b) },
          h('span.sc-kbd', { text: b.key || '·' }), h('span.sc-dot', { style: { background: b.color } }), h('span', { text: b.code }),
          h('span.sc-leg-type', { text: `${b.type === 'STATE' ? 'state' : 'point'}${b.modifier_sets?.length ? ' + mod' : ''}${b.exclusion_group ? ` · ${b.exclusion_group}` : ''}` })))]));
    }

    /** Save status text. */
    function renderSave() { const s = store.statusText(); saveEl.textContent = s.text; saveEl.style.color = s.color; }

    /** Finish button label. */
    function renderFinish() { finishBtn.textContent = store.obs?.closed ? 'Finished ✓' : 'Finish observation'; }

    /**
     * Brief highlight of what was just coded.
     * @param {Object} e - Event.
     */
    function flash(e) {
      const tag = h('div.sc-flash', { style: { borderColor: colorOf(e.behavior) }, text: `${describe(e)}  ${fmtTime(e.t)}` });
      playerEl.append(tag);
      setTimeout(() => tag.remove(), 900);
    }

    // ------------------------------------------------------------------
    // Wiring
    // ------------------------------------------------------------------
    store.on('loaded', () => { S.playerUid = null; syncPlayer(); });
    store.on('change', () => { renderStates(); renderRecent(); });
    store.on('status', renderSave);
    store.on('seek', (t) => {
      if (store.obs?.type === 'live' || !S.ready || S.playerUid !== store.obs?.uid) return;   // applied after the media loads
      store.pendingSeek = null; player.pause(); player.seek(t);
    });
    shared.on('observations', renderObsSelect);
    shared.on('ethogram', () => { if (!eth().subjects.some((s) => s.name === S.subject)) S.subject = ''; render(); });

    showEmpty(true);
    render();

    return {
      onShow() {
        S.visible = true; renderObsSelect();
        if (store.obs && S.playerUid !== store.obs.uid) syncPlayer(); else { player.stage?.layout(); showEmpty(!store.obs); }
      },
      onHide() { S.visible = false; if (store.obs?.type !== 'live') player.pause(); store.flush(); },
      /** @param {KeyboardEvent} e */
      onKey(e) {
        if (!store.obs || !S.ready || S.playerUid !== store.obs.uid) return;
        const k = e.key;
        if (e.metaKey || e.ctrlKey) {
          if (k.toLowerCase() === 'z') { e.preventDefault(); if (e.shiftKey) store.redo(); else store.undo(); }
          return;
        }
        if (e.altKey) return;
        if (k === ' ') { e.preventDefault(); if (!e.repeat) { player.toggle(); updateTransport(); } return; }
        if (k === 'ArrowLeft' || k === 'ArrowRight') { e.preventDefault(); player.step(k === 'ArrowRight' ? 1 : -1, e.shiftKey); return; }
        if (k === 'ArrowUp' || k === 'ArrowDown') {
          e.preventDefault();
          const i = Math.max(0, Math.min(RATES.length - 1, RATES.indexOf(Number(rateSel.value)) + (k === 'ArrowUp' ? 1 : -1)));
          rateSel.value = String(RATES[i]); player.setRate(RATES[i]); toast(`Speed ${RATES[i]}×`, 'info', 900); return;
        }
        if (k === 'Enter') { e.preventDefault(); commentLast(); return; }
        if (k === 'Delete' || k === 'Backspace') { e.preventDefault(); deleteLast(); return; }
        if (k.length !== 1 || e.repeat) return;
        const s = subjectByKey(k);
        if (s) { e.preventDefault(); setSubject(s); return; }
        const b = behaviorByKey(k);
        if (b) { e.preventDefault(); codeBehavior(b); return; }
        toast(`No subject or behavior uses the key "${k}"`, 'info', 1200);
      },
    };
  },
};
