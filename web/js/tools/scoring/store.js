/**
 * store.js – the open observation and its events, shared by the Code and
 * Events views so both always show the same data and never save over each
 * other.
 *
 * Events are kept sorted (time, then STOP < POINT < START) and carry a
 * client-only ``_id``. Every change goes through ``apply(added, removed)``,
 * which records it for undo / redo and schedules an autosave (about a second
 * later). The backend refuses a save if the file changed elsewhere
 * (``conflict``), so nothing is silently overwritten.
 *
 * Events: 'loaded' (observation opened or closed), 'change' (events changed),
 * 'status' (saving state), 'time' (Code view playback time), 'seek' (another
 * view asks the Code view to jump to a time).
 */
import * as api from '../../api.js';
import { guard, toast } from '../../ui.js';

const ORDER = { STOP: 0, POINT: 1, START: 2 };
const SAVE_DELAY = 1000;
let nextId = 1;

/** @returns {number} A new client-only event id. */
export const newId = () => nextId++;

/**
 * Sort events like the backend: by time, STOP before POINT before START.
 * @param {Object[]} evs - Events (sorted in place).
 * @returns {Object[]} The same array.
 */
export function sortEvents(evs) {
  return evs.sort((a, b) => a.t - b.t || ORDER[a.type] - ORDER[b.type] || a._id - b._id);
}

/**
 * Identity of a state instance: subject + behavior + modifiers.
 * @param {Object} e - Event.
 * @returns {string}
 */
export const stateKey = (e) => `${e.subject}\u0001${e.behavior}\u0001${(e.modifiers || []).join('\u0002')}`;

/**
 * States running at a time (START at or before t without a STOP since).
 * @param {Object[]} evs - Sorted events.
 * @param {number} t - Time (s).
 * @returns {Map<string, Object>} state key -> START event.
 */
export function openStates(evs, t) {
  const open = new Map();
  for (const e of evs) {
    if (e.t > t + 1e-9) break;
    if (e.type === 'START') open.set(stateKey(e), e);
    else if (e.type === 'STOP') open.delete(stateKey(e));
  }
  return open;
}

/**
 * Pair STARTs with STOPs (same subject, behavior and modifiers) the way the
 * exports and analysis do.
 * @param {Object[]} evs - Sorted events.
 * @returns {{pairs:{start:Object, stop:Object|null}[], points:Object[], orphanStops:Object[]}}
 *   ``stop`` null = a START that is never stopped; ``orphanStops`` = STOPs with no START.
 */
export function pairStates(evs) {
  const open = new Map(), pairs = [], points = [], orphanStops = [];
  for (const e of evs) {
    if (e.type === 'POINT') { points.push(e); continue; }
    const k = stateKey(e);
    if (e.type === 'START') {
      if (open.has(k)) { pairs.push({ start: open.get(k), stop: null, restarted: true }); }
      open.set(k, e);
    } else if (open.has(k)) { pairs.push({ start: open.get(k), stop: e }); open.delete(k); } else orphanStops.push(e);
  }
  for (const s of open.values()) pairs.push({ start: s, stop: null });
  pairs.sort((a, b) => a.start.t - b.start.t);
  return { pairs, points, orphanStops };
}

/**
 * Short text for an event.
 * @param {Object} e - Event.
 * @returns {string}
 */
export const describe = (e) => `${e.subject ? `${e.subject} ` : ''}${e.behavior}${e.type !== 'POINT' ? ` ${e.type}` : ''}${e.modifiers?.length ? ` (${e.modifiers.join(', ')})` : ''}`;

export class ObsStore {
  /** @param {Object} shared - Shared scoring state (slug, ...). */
  constructor(shared) {
    this.shared = shared;
    this.obs = null;          // observation (without events)
    this.events = [];
    this.undoStack = []; this.redoStack = [];
    this.lastCoded = [];      // _ids in coding order
    this.dirty = false; this.saving = false; this.conflict = false;
    this.base = null; this.loading = null; this._timer = null;
    this.t = 0;               // Code view playback time
    this.liveTime = null;     // () => seconds, set by the Code view for live observations
    this._l = {};
  }

  /**
   * Listen for a store event.
   * @param {'loaded'|'change'|'status'|'time'|'seek'} what - Event name.
   * @param {Function} fn - Callback (gets an argument for 'time' / 'seek').
   */
  on(what, fn) { (this._l[what] ||= []).push(fn); }

  /**
   * @param {string} what - Event name.
   * @param {any} [arg] - Argument.
   */
  emit(what, arg) { for (const fn of this._l[what] || []) fn(arg); }

  /**
   * Open an observation (the current one is saved first).
   * @param {string} uid - Observation uid ('' or null closes it).
   * @returns {Promise<boolean>} True if it is open afterwards.
   */
  async open(uid) {
    uid = uid || '';
    if (uid && (uid === this.loading || (uid === this.obs?.uid && !this.loading))) return Boolean(this.obs);
    this.loading = uid;
    await this.flush();
    Object.assign(this, { obs: null, events: [], undoStack: [], redoStack: [], lastCoded: [], dirty: false, conflict: false, liveTime: null });
    if (!uid) { this.loading = null; this.shared.obsUid = null; this.emit('loaded'); this.emit('status'); return false; }
    const o = await guard(() => api.post('/api/scoring/obs/load', { slug: this.shared.slug, uid }));
    if (this.loading !== uid) return false;      // another open() started meanwhile
    this.loading = null;
    if (!o) { this.emit('loaded'); return false; }
    this.events = sortEvents((o.events || []).map((e) => ({ ...e, _id: newId() })));
    delete o.events;
    this.obs = o; this.base = o.modified;
    this.shared.obsUid = uid;
    this.emit('loaded'); this.emit('status');
    return true;
  }

  /**
   * Apply a change (and remember it for undo).
   * @param {Object[]} added - Events to add (with _id).
   * @param {Object[]} [removed] - Events to remove.
   * @param {boolean} [record=true] - Push to the undo stack.
   */
  apply(added, removed = [], record = true) {
    if (!this.obs) return;
    if (removed.length) { const ids = new Set(removed.map((e) => e._id)); this.events = this.events.filter((e) => !ids.has(e._id)); }
    if (added.length) { this.events.push(...added); sortEvents(this.events); }
    if (record) { this.undoStack.push({ added, removed }); if (this.undoStack.length > 500) this.undoStack.shift(); this.redoStack = []; }
    for (const e of added) this.lastCoded.push(e._id);
    this.dirty = true;
    this.emit('change'); this.emit('status');
    clearTimeout(this._timer);
    this._timer = setTimeout(() => this.save(), SAVE_DELAY);
  }

  /**
   * Replace one event by an edited copy (one undo step).
   * @param {Object} oldEv - Event in the store.
   * @param {Object} fields - Changed fields.
   * @returns {Object} The new event.
   */
  edit(oldEv, fields) {
    const ne = { ...oldEv, ...fields, _id: newId() };
    this.apply([ne], [oldEv]);
    return ne;
  }

  /** Undo the last change. @returns {Object|null} The undone change. */
  undo() {
    const a = this.undoStack.pop();
    if (!a) { toast('Nothing to undo', 'info', 1500); return null; }
    this.apply(a.removed, a.added, false); this.redoStack.push(a);
    toast(`Undone: ${a.added.length ? a.added.map(describe).join(', ') : `restored ${a.removed.length} event(s)`}`, 'info', 1800);
    return a;
  }

  /** Redo the last undone change. @returns {Object|null} */
  redo() {
    const a = this.redoStack.pop();
    if (!a) return null;
    this.apply(a.added, a.removed, false); this.undoStack.push(a);
    return a;
  }

  /**
   * Save now.
   * @param {Object} [extra] - Extra fields for the backend (e.g. ``{closed: true}``).
   * @returns {Promise<boolean>} True when nothing is left unsaved.
   */
  async save(extra = {}) {
    if (!this.obs || this.conflict) return false;
    clearTimeout(this._timer);
    if (this.saving) { this._timer = setTimeout(() => this.save(extra), 300); return false; }
    const live = this.obs.type === 'live' && this.liveTime;
    if (!this.dirty && !Object.keys(extra).length && !live) return true;
    this.saving = true; this.emit('status');
    const uid = this.obs.uid;
    const body = { slug: this.shared.slug, uid, events: this.events.map(({ _id, ...e }) => e), base_modified: this.base, ...extra };
    if (live) body.duration = this.liveTime();
    const wasDirty = this.dirty; this.dirty = false;
    try {
      const r = await api.post('/api/scoring/obs/save_events', body);
      if (r.conflict) {
        this.conflict = true; this.dirty = wasDirty;
        toast('This observation was changed elsewhere (another window?). Reopen it before editing more.', 'err', 10000);
      } else if (this.obs?.uid === uid) { this.base = r.modified; Object.assign(this.obs, extra); }
    } catch (e) {
      this.dirty = this.dirty || wasDirty;
      toast(`Not saved: ${e.message}`, 'err');
    }
    this.saving = false; this.emit('status');
    if (this.dirty && !this.conflict) { clearTimeout(this._timer); this._timer = setTimeout(() => this.save(), SAVE_DELAY); }
    return !this.dirty;
  }

  /** Save right away if anything is pending. @returns {Promise<void>} */
  async flush() { if (this.obs && (this.dirty || this.obs.type === 'live')) await this.save(); }

  /**
   * Text for the save indicator.
   * @returns {{text:string, color:string}}
   */
  statusText() {
    if (this.conflict) return { text: '⚠ changed elsewhere: reopen the observation', color: 'var(--err)' };
    if (this.saving) return { text: 'Saving…', color: '' };
    if (this.dirty) return { text: 'Unsaved changes', color: 'var(--warn)' };
    return { text: this.obs ? 'All changes saved' : '', color: '' };
  }

  /** Save synchronously-ish when the page closes (keepalive request). */
  saveOnUnload() {
    if (!this.obs || !this.dirty) return;
    fetch('/api/scoring/obs/save_events', {
      method: 'POST', keepalive: true,
      headers: { 'Content-Type': 'application/json', 'X-Suite-Token': document.querySelector('meta[name="suite-token"]').content },
      body: JSON.stringify({ slug: this.shared.slug, uid: this.obs.uid, events: this.events.map(({ _id, ...e }) => e),
        base_modified: this.base, ...(this.obs.type === 'live' && this.liveTime ? { duration: this.liveTime() } : {}) }),
    });
  }
}
