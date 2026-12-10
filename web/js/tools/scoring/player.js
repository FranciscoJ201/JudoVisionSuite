/**
 * player.js – one player interface for the three kinds of observation.
 *
 * - video: the shared Stage with a VideoSource (sound on, zoom / pan). If the
 *   browser cannot decode the codec it falls back to exact frames from Python
 *   (no sound).
 * - audio: an <audio> element with a large clock and a progress bar.
 * - live:  a clock (start / pause) for observing in person; no media.
 *
 * Everything the Code view needs is in seconds: ``time()``, ``duration()``,
 * ``seek(t)``, ``step(direction, big)``, ``play()``, ``pause()``,
 * ``toggle()``, ``setRate(r)``, ``setVolume(v)``, ``playing``, ``kind``.
 */
import * as api from '../../api.js';
import { h, toast } from '../../ui.js';
import { Stage, VideoSource, FrameSource } from '../../stage.js';
import { fmtTime } from './common.js';

export class ScoringPlayer {
  /**
   * @param {HTMLElement} container - Area the player fills.
   * @param {{onTime?:(t:number)=>void, onDuration?:(d:number)=>void}} [hooks]
   *   ``onTime`` fires about 30 times a second while playing and after seeks;
   *   ``onDuration`` once the media length is known.
   */
  constructor(container, hooks = {}) {
    this.root = container; this.hooks = hooks;
    this.kind = null; this.stage = null; this.audio = null;
    this.live = { acc: 0, t0: null };
    this.rate = 1; this.volume = 1;
    this._raf = null;
  }

  /**
   * Load an observation's media (or the live clock).
   * @param {Object} obs - Observation (type, media, duration).
   * @returns {Promise<void>}
   */
  async load(obs) {
    this.destroy();
    this.root.replaceChildren();
    if (obs.type === 'live') {
      this.kind = 'live';
      this.live = { acc: obs.duration || 0, t0: null };
      this.clockEl = h('div.sc-clock', { text: fmtTime(this.live.acc, 1) });
      this.root.append(h('div.sc-bigpanel', {}, h('div.sc-kind', { text: 'Live observation' }), this.clockEl,
        h('div.note', { text: 'Space starts / pauses the clock. Events are timed from the start of the observation.' })));
    } else if (obs.media?.kind === 'audio') {
      this.kind = 'audio';
      this.audio = h('audio', { preload: 'auto' });
      this.audio.src = api.videoUrl(obs.media.path);
      this.audio.volume = this.volume;
      this.audio.addEventListener('loadedmetadata', () => { if (this.hooks.onDuration) this.hooks.onDuration(this.audio.duration); this._emit(); });
      this.audio.addEventListener('ended', () => this._emit());
      this.audio.addEventListener('seeked', () => this._emit());
      this.audio.addEventListener('error', () => toast('This audio file cannot be played in the browser.', 'err'));
      this.clockEl = h('div.sc-clock', { text: '0:00.0' });
      this.barFill = h('div');
      this.root.append(h('div.sc-bigpanel', {}, h('div.sc-kind', { text: `Audio · ${obs.media.name}` }), this.clockEl,
        h('div.sc-audiobar', { onclick: (e) => { const b = e.currentTarget.getBoundingClientRect(); this.seek(((e.clientX - b.left) / b.width) * this.duration()); } }, this.barFill),
        this.audio));
    } else {
      this.kind = 'video';
      const info = await api.get('/api/video/info', { path: obs.media.path });
      this.fps = info.fps;
      const el = h('div');
      this.root.append(el);
      this.stage = new Stage(el, { onFrame: () => this._emit() }, '');
      const src = new VideoSource(info, () => {
        toast('The browser cannot decode this video; showing exact frames from Python instead (no sound).', 'warn', 8000);
        this.stage.setSource(new FrameSource(info), Math.round(this.time() * this.fps));
      }, { muted: false });
      this.stage.setSource(src, 0);
      src.el.volume = this.volume;
      if (this.hooks.onDuration && info.frame_count) this.hooks.onDuration(info.frame_count / info.fps);
    }
    this._emit();
  }

  /** @returns {number} Current time in seconds. */
  time() {
    if (this.kind === 'live') return this.live.acc + (this.live.t0 !== null ? (performance.now() - this.live.t0) / 1000 : 0);
    if (this.kind === 'audio') return this.audio.currentTime || 0;
    if (this.kind === 'video' && this.stage?.source) {
      const s = this.stage.source;
      // Playing: the exact playback time. Paused (e.g. after stepping): the
      // start of the frame on screen, so times are exact and repeatable.
      return s instanceof VideoSource && s.playing ? s.el.currentTime : s.frame / s.fps;
    }
    return 0;
  }

  /** @returns {number} Length in seconds (live: elapsed so far). */
  duration() {
    if (this.kind === 'live') return this.time();
    if (this.kind === 'audio') return Number.isFinite(this.audio.duration) ? this.audio.duration : 0;
    if (this.kind === 'video' && this.stage?.source) return this.stage.source.count / this.stage.source.fps;
    return 0;
  }

  /** @returns {boolean} True while playing (or the live clock runs). */
  get playing() {
    if (this.kind === 'live') return this.live.t0 !== null;
    if (this.kind === 'audio') return !this.audio.paused;
    return Boolean(this.stage?.source?.playing);
  }

  /** Current frame (video) or null. @returns {number|null} */
  frame() { return this.kind === 'video' && this.stage?.source ? this.stage.source.frame : null; }

  /** Start playback (or the live clock). */
  play() {
    if (this.kind === 'live') { if (this.live.t0 === null) this.live.t0 = performance.now(); }
    else if (this.kind === 'audio') { this.audio.playbackRate = this.rate; this.audio.play(); }
    else if (this.stage?.source && !this.stage.source.playing) { this.stage.source.setRate?.(this.rate); this.stage.source.play(); }
    this._loop();
  }

  /** Pause playback (or the live clock). */
  pause() {
    if (this.kind === 'live') { this.live.acc = this.time(); this.live.t0 = null; }
    else if (this.kind === 'audio') this.audio.pause();
    else this.stage?.pause();
    this._emit();
  }

  /** Play or pause. */
  toggle() { if (this.playing) this.pause(); else this.play(); }

  /**
   * Jump to a time (not for live observations).
   * @param {number} t - Seconds.
   */
  seek(t) {
    t = Math.max(0, Math.min(this.duration() || t, t));
    if (this.kind === 'audio') this.audio.currentTime = t;
    else if (this.kind === 'video' && this.stage?.source) {
      // Go to the nearest frame (event times are rounded to the millisecond,
      // so 0.433 s means frame 13 at 30 fps, not the end of frame 12).
      const s = this.stage.source;
      s.seek(s.posOf(Math.round(t * s.fps)));
    }
    this._emit();
  }

  /**
   * Step: one frame (video) or 0.1 s (audio); ``big`` = 1 s. Pauses first.
   * @param {number} dir - +1 / -1.
   * @param {boolean} [big=false] - Step a whole second.
   */
  step(dir, big = false) {
    if (this.kind === 'live') return;
    this.pause();
    if (this.kind === 'video' && !big) { this.stage.step(dir); return; }
    this.seek(this.time() + dir * (big ? 1 : 0.1));
  }

  /** @param {number} r - Playback speed (not for live). */
  setRate(r) {
    this.rate = r;
    if (this.kind === 'audio') this.audio.playbackRate = r;
    else if (this.stage?.source?.setRate) this.stage.source.setRate(r);
  }

  /** @param {number} v - Volume 0–1. */
  setVolume(v) {
    this.volume = v;
    if (this.audio) this.audio.volume = v;
    if (this.stage?.source?.el && this.stage.source instanceof VideoSource) this.stage.source.el.volume = v;
  }

  /** Report the time and keep the clock / bar current while playing. */
  _emit() {
    const t = this.time();
    if (this.clockEl) this.clockEl.textContent = fmtTime(t, 1);
    if (this.barFill) this.barFill.style.width = `${this.duration() ? (100 * t) / this.duration() : 0}%`;
    if (this.hooks.onTime) this.hooks.onTime(t);
  }

  /** Animation loop while playing. */
  _loop() {
    cancelAnimationFrame(this._raf);
    const tick = () => {
      this._emit();
      if (this.playing) this._raf = requestAnimationFrame(tick);
    };
    this._raf = requestAnimationFrame(tick);
  }

  /** Stop and release the media. */
  destroy() {
    cancelAnimationFrame(this._raf);
    if (this.audio) { this.audio.pause(); this.audio.removeAttribute('src'); this.audio.load(); this.audio = null; }
    if (this.stage) { this.stage.setSource(null); this.stage = null; }
    this.clockEl = null; this.barFill = null; this.kind = null;
  }
}
