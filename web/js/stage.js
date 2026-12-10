/**
 * stage.js – the shared "video + overlay canvas" component used by every tool.
 *
 * A Stage shows a frame source and an overlay canvas on top of it. Tools draw
 * in *source-image pixel coordinates*; the stage handles fitting, zoom/pan,
 * high-DPI and mapping mouse positions back to image pixels.
 *
 * Frame sources (all expose the same interface):
 *  - VideoSource : Chrome's <video> decoder (smooth playback). Frame index is
 *                  derived from requestVideoFrameCallback's mediaTime.
 *  - FrameSource : exact frames fetched from Python as JPEG (frame-accurate;
 *                  used by Limbs/Labeler and as fallback when Chrome cannot
 *                  decode a codec).
 *  - BlankSource : no image, white canvas with a pixel grid (old matplotlib
 *                  look); steps through an explicit list of frame numbers.
 *
 * Source interface: ``el`` (media element or null), ``width``, ``height``,
 * ``fps``, ``count`` (positions), ``frameAt(pos)``, ``posOf(frame)``,
 * ``seek(pos)``, ``play()``, ``pause()``, ``playing``, ``rate``,
 * ``onframe(frame)`` (set by the stage), ``destroy()``.
 */
import { h } from './ui.js';
import { videoUrl, frameUrl } from './api.js';

// ===========================================================================
// Sources
// ===========================================================================

/** Chrome-decoded video. */
export class VideoSource {
  /**
   * @param {Object} info - From /api/video/info: path, fps, frame_count, width, height.
   * @param {()=>void} [onError] - Called if Chrome cannot play the file.
   * @param {{muted?:boolean}} [opts] - ``muted`` (default true); Behavior Scoring plays sound.
   */
  constructor(info, onError, opts = {}) {
    this.info = info; this.fps = info.fps; this.width = info.width; this.height = info.height;
    this.count = Math.max(1, info.frame_count);
    this.playing = false; this.rate = 1; this.frame = 0; this.onframe = null;
    this.el = h('video', { muted: opts.muted ?? true, playsInline: true, preload: 'auto' });
    this.el.src = videoUrl(info.path);
    this.el.addEventListener('error', () => onError && onError());
    this.el.addEventListener('ended', () => { this.playing = false; this._emit(this.count - 1); });
    const tick = (_now, md) => {
      if (this._dead) return;
      this._emit(Math.min(this.count - 1, Math.max(0, Math.round(md.mediaTime * this.fps))));
      this.el.requestVideoFrameCallback(tick);
    };
    this.el.requestVideoFrameCallback(tick);
    this.el.addEventListener('seeked', () => this._emit(this.frame));
  }

  _emit(f) { this.frame = f; if (this.onframe) this.onframe(f); }
  frameAt(pos) { return Math.round(pos); }
  posOf(frame) { return Math.min(this.count - 1, Math.max(0, Math.round(frame))); }

  /** Seek so frame ``pos`` is shown (aim mid-frame to avoid boundary rounding). */
  seek(pos) {
    const f = this.posOf(pos);
    this.frame = f;
    this.el.currentTime = (f + 0.5) / this.fps;
  }

  play() { this.el.playbackRate = this.rate; this.el.play(); this.playing = true; }
  pause() { this.el.pause(); this.playing = false; }
  setRate(r) { this.rate = r; this.el.playbackRate = r; }
  destroy() { this._dead = true; this.el.pause(); this.el.removeAttribute('src'); this.el.load(); }
}

/** Exact frames from Python (JPEG per frame). */
export class FrameSource {
  /**
   * @param {Object} info - From /api/video/info.
   * @param {number} [quality=90] - JPEG quality.
   */
  constructor(info, quality = 90) {
    this.info = info; this.fps = info.fps; this.width = info.width; this.height = info.height;
    this.count = Math.max(1, info.frame_count);
    this.quality = quality; this.playing = false; this.rate = 1; this.frame = 0; this.target = 0; this.onframe = null;
    // Optional ``(frame) => Promise``: while playing, the next frame is only
    // requested after this settles (e.g. Limb Measurement waits for detections).
    this.gate = null;
    this.el = h('img.frame', { draggable: false, alt: '' });
    this._loading = false; this._pending = null;
    this.el.onload = () => {
      this._loading = false;
      this._emit(this._shown);
      if (this._pending !== null) { const p = this._pending; this._pending = null; this._load(p); return; }
      if (!this.playing) return;
      if (!this.gate) { this._scheduleNext(); return; }
      const f = this._shown;
      Promise.resolve().then(() => this.gate(f)).catch(() => {}).then(() => {
        if (this.playing && this.frame === f && !this._loading) this._scheduleNext();
      });
    };
    this.el.onerror = () => { this._loading = false; this.playing = false; };
  }

  /** @param {number} f - Frame now on screen. */
  _emit(f) { this.frame = f; if (this._pending === null) this.target = f; if (this.onframe) this.onframe(f); }
  /**
   * Request frame f. ``target`` is the last frame asked for, so stepping
   * keys add up while a frame is still loading (``frame`` lags behind).
   * @param {number} f - Frame index.
   */
  _load(f) {
    this.target = f;
    if (this._loading) { this._pending = f; return; }
    this._loading = true; this._shown = f; this._t0 = performance.now();
    this.el.src = frameUrl(this.info.path, f, this.quality);
  }
  _scheduleNext() {
    const wait = Math.max(0, 1000 / (this.fps * this.rate) - (performance.now() - this._t0));
    clearTimeout(this._timer);
    this._timer = setTimeout(() => {
      if (!this.playing) return;
      if (this.frame >= this.count - 1) { this.playing = false; this._emit(this.frame); return; }
      this._load(this.frame + 1);
    }, wait);
  }

  frameAt(pos) { return Math.round(pos); }
  posOf(frame) { return Math.min(this.count - 1, Math.max(0, Math.round(frame))); }
  seek(pos) { this._load(this.posOf(pos)); }
  play() { this.playing = true; this._load(Math.min(this.count - 1, this.frame + 1)); }
  pause() { this.playing = false; clearTimeout(this._timer); }
  setRate(r) { this.rate = r; }
  destroy() { this.pause(); this.el.onload = null; }
}

/** No image: a white canvas that steps through an explicit list of frames. */
export class BlankSource {
  /**
   * @param {number} width - Canvas width in "image" pixels.
   * @param {number} height - Canvas height.
   * @param {number[]} frames - Sorted frame numbers to step through.
   * @param {number} [fps=15] - Playback rate.
   */
  constructor(width, height, frames, fps = 15) {
    this.el = null; this.blank = true;
    this.width = width; this.height = height; this.frames = frames.length ? frames : [0];
    this.fps = fps; this.count = this.frames.length;
    this.playing = false; this.rate = 1; this.pos = 0; this.frame = this.frames[0]; this.onframe = null;
  }

  frameAt(pos) { return this.frames[Math.min(this.count - 1, Math.max(0, Math.round(pos)))]; }
  /** Position of the nearest listed frame (binary search). */
  posOf(frame) {
    let lo = 0, hi = this.count - 1;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (this.frames[mid] < frame) lo = mid + 1; else hi = mid; }
    if (lo > 0 && Math.abs(this.frames[lo - 1] - frame) < Math.abs(this.frames[lo] - frame)) lo -= 1;
    return lo;
  }
  seek(pos) {
    this.pos = Math.min(this.count - 1, Math.max(0, Math.round(pos)));
    this.frame = this.frames[this.pos];
    if (this.onframe) this.onframe(this.frame);
  }
  play() {
    this.playing = true; clearInterval(this._timer);
    this._timer = setInterval(() => {
      if (this.pos >= this.count - 1) { this.pause(); this.seek(this.pos); return; }
      this.seek(this.pos + 1);
    }, 1000 / (this.fps * this.rate));
  }
  pause() { this.playing = false; clearInterval(this._timer); }
  setRate(r) { this.rate = r; if (this.playing) this.play(); }
  destroy() { this.pause(); }
}

// ===========================================================================
// Stage
// ===========================================================================

export class Stage {
  /**
   * @param {HTMLElement} container - Element that becomes the stage (gets class "stage").
   * @param {Object} hooks
   * @param {(ctx:CanvasRenderingContext2D, view:{scale:number, frame:number})=>void} [hooks.onDraw]
   *   Draw the overlay in image coordinates.
   * @param {(frame:number)=>void} [hooks.onFrame] - New frame displayed.
   * @param {(ev:{x:number,y:number,button:number,event:MouseEvent})=>void} [hooks.onPointerDown]
   * @param {(ev:{x:number,y:number,event:MouseEvent})=>void} [hooks.onPointerMove]
   * @param {(ev:{x:number,y:number,event:MouseEvent})=>void} [hooks.onPointerUp]
   * @param {string} [emptyText] - Message shown when no source is loaded.
   */
  constructor(container, hooks = {}, emptyText = 'Nothing loaded') {
    this.root = container; this.root.classList.add('stage');
    this.hooks = hooks; this.source = null;
    this.zoom = 1; this.panX = 0; this.panY = 0;
    this.canvas = h('canvas');
    this.ctx = this.canvas.getContext('2d');
    this.emptyEl = h('div.empty', {}, h('div', { text: emptyText }));
    this.hud = h('div.hud', { hidden: true });
    this.hudRight = h('div.hud.hud-right', { hidden: true });
    this.root.append(this.canvas, this.emptyEl, this.hud, this.hudRight);
    this.rect = { x: 0, y: 0, w: 0, h: 0, s: 1 };
    new ResizeObserver(() => this.layout()).observe(this.root);
    this._bindPointer();
  }

  /** Current frame number (or 0 when nothing is loaded). */
  get frame() { return this.source ? this.source.frame : 0; }

  /**
   * Replace the frame source.
   * @param {VideoSource|FrameSource|BlankSource|null} src - New source.
   * @param {number} [startFrame] - Frame to show first.
   */
  setSource(src, startFrame = null) {
    if (this.source) { this.source.destroy(); if (this.source.el) this.source.el.remove(); }
    this.source = src;
    this.emptyEl.hidden = Boolean(src);
    if (!src) { this.redraw(); return; }
    if (src.el) this.root.insertBefore(src.el, this.canvas);
    src.onframe = (f) => { if (this.hooks.onFrame) this.hooks.onFrame(f); this.redraw(); };
    this.resetView();
    src.seek(startFrame === null ? 0 : src.posOf(startFrame));
  }

  /** Set the empty-state content. @param {...(Node|string)} nodes */
  setEmpty(...nodes) { this.emptyEl.replaceChildren(...nodes); }

  /** Reset zoom and pan. */
  resetView() { this.zoom = 1; this.panX = 0; this.panY = 0; this.layout(); }

  /** Recompute the fitted image rectangle and resize the canvas. */
  layout() {
    const W = this.root.clientWidth, H = this.root.clientHeight;
    const dpr = window.devicePixelRatio || 1;
    if (this.canvas.width !== Math.round(W * dpr) || this.canvas.height !== Math.round(H * dpr)) {
      this.canvas.width = Math.round(W * dpr); this.canvas.height = Math.round(H * dpr);
    }
    if (this.source) {
      const iw = this.source.width, ih = this.source.height;
      const fit = Math.min(W / iw, H / ih) * 0.98;
      const s = fit * this.zoom;
      const w = iw * s, hgt = ih * s;
      this.rect = { x: (W - w) / 2 + this.panX, y: (H - hgt) / 2 + this.panY, w, h: hgt, s };
      if (this.source.el) Object.assign(this.source.el.style, {
        left: `${this.rect.x}px`, top: `${this.rect.y}px`, width: `${w}px`, height: `${hgt}px`,
      });
    }
    this.redraw();
  }

  /** Redraw the overlay (cheap; called on every frame and interaction). */
  redraw() {
    const dpr = window.devicePixelRatio || 1;
    const ctx = this.ctx;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    if (!this.source) return;
    const { x, y, s } = this.rect;
    ctx.setTransform(dpr * s, 0, 0, dpr * s, dpr * x, dpr * y);
    if (this.source.blank) this._drawBlank(ctx, s);
    if (this.hooks.onDraw) this.hooks.onDraw(ctx, { scale: s, frame: this.source.frame });
  }

  /** White background + 100 px grid with labels (like Qc's draw_axes). */
  _drawBlank(ctx, s) {
    const { width: w, height: hgt } = this.source;
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, w, hgt);
    ctx.strokeStyle = '#ddd'; ctx.lineWidth = 1 / s; ctx.beginPath();
    for (let gx = 0; gx <= w; gx += 100) { ctx.moveTo(gx, 0); ctx.lineTo(gx, hgt); }
    for (let gy = 0; gy <= hgt; gy += 100) { ctx.moveTo(0, gy); ctx.lineTo(w, gy); }
    ctx.stroke();
    ctx.fillStyle = '#999'; ctx.font = `${10 / s}px sans-serif`;
    for (let gx = 0; gx <= w; gx += 100) ctx.fillText(String(gx), gx + 2 / s, 11 / s);
    for (let gy = 100; gy <= hgt; gy += 100) ctx.fillText(String(gy), 2 / s, gy - 2 / s);
  }

  /**
   * Convert a mouse event to image coordinates.
   * @param {MouseEvent} e
   * @returns {{x:number,y:number}} Image pixel position.
   */
  toImage(e) {
    const b = this.canvas.getBoundingClientRect();
    return { x: (e.clientX - b.left - this.rect.x) / this.rect.s, y: (e.clientY - b.top - this.rect.y) / this.rect.s };
  }

  /** Mouse handling: tool hooks, wheel zoom, middle-drag or Alt+drag pan. */
  _bindPointer() {
    let panning = null;
    this.canvas.addEventListener('contextmenu', (e) => e.preventDefault());
    this.canvas.addEventListener('mousedown', (e) => {
      if (!this.source) return;
      if (e.button === 1 || (e.button === 0 && e.altKey)) {
        panning = { x: e.clientX, y: e.clientY, px: this.panX, py: this.panY }; e.preventDefault(); return;
      }
      if (this.hooks.onPointerDown) this.hooks.onPointerDown({ ...this.toImage(e), button: e.button, event: e });
    });
    window.addEventListener('mousemove', (e) => {
      if (panning) { this.panX = panning.px + e.clientX - panning.x; this.panY = panning.py + e.clientY - panning.y; this.layout(); return; }
      if (this.source && this.hooks.onPointerMove) this.hooks.onPointerMove({ ...this.toImage(e), event: e });
    });
    window.addEventListener('mouseup', (e) => {
      if (panning) { panning = null; return; }
      if (this.source && this.hooks.onPointerUp) this.hooks.onPointerUp({ ...this.toImage(e), event: e });
    });
    this.canvas.addEventListener('wheel', (e) => {
      if (!this.source) return;
      e.preventDefault();
      const b = this.canvas.getBoundingClientRect();
      const mx = e.clientX - b.left, my = e.clientY - b.top;
      const factor = Math.exp(-e.deltaY * 0.0015);
      const newZoom = Math.min(20, Math.max(1, this.zoom * factor));
      const k = newZoom / this.zoom;
      // keep the point under the cursor fixed
      const W = this.root.clientWidth, H = this.root.clientHeight;
      const cx = W / 2 + this.panX, cy = H / 2 + this.panY;
      this.panX += (mx - cx) * (1 - k); this.panY += (my - cy) * (1 - k);
      this.zoom = newZoom;
      if (this.zoom === 1) { this.panX = 0; this.panY = 0; }
      this.layout();
    }, { passive: false });
  }

  // ---- playback helpers used by tools / transport ----
  /** Toggle play/pause. */
  togglePlay() { if (!this.source) return; if (this.source.playing) this.source.pause(); else this.source.play(); this.redraw(); }
  /** Pause playback. */
  pause() { if (this.source && this.source.playing) this.source.pause(); }
  /**
   * Step by positions (frames, or listed frames for BlankSource).
   * @param {number} d - +1 / -1 (or more).
   */
  step(d) {
    if (!this.source) return;
    this.pause();
    // step from the last requested frame (sources that load asynchronously
    // expose it as ``target``), so fast key presses are not lost
    const from = this.source.target ?? this.source.frame;
    const pos = this.source.posOf(from) + d;
    this.source.seek(Math.min(this.source.count - 1, Math.max(0, pos)));
  }
  /** Seek to a frame number. @param {number} frame */
  seekFrame(frame) { if (this.source) { this.pause(); this.source.seek(this.source.posOf(frame)); } }
}

// ===========================================================================
// Transport bar (play / step / scrub / speed)
// ===========================================================================

export class Transport {
  /**
   * @param {HTMLElement} container - Element to fill.
   * @param {Stage} stage - Stage to control.
   */
  constructor(container, stage) {
    this.stage = stage;
    container.classList.add('transport');
    this.playBtn = h('button.btn.small', { text: '▶', title: 'Play / Pause (Space)', onclick: () => { stage.togglePlay(); this.update(); } });
    this.slider = h('input', { type: 'range', min: 0, max: 0, value: 0, step: 1 });
    this.label = h('span.frame-label', { text: '–' });
    this.speed = h('select', { title: 'Playback speed' },
      ...[0.25, 0.5, 1, 2, 4].map((r) => h('option', { value: r, text: `${r}×`, selected: r === 1 })));
    this.speed.onchange = () => stage.source && stage.source.setRate(Number(this.speed.value));
    let wasPlaying = false;
    this.slider.addEventListener('pointerdown', () => { wasPlaying = stage.source?.playing; stage.pause(); });
    this.slider.addEventListener('input', () => stage.source && stage.source.seek(Number(this.slider.value)));
    this.slider.addEventListener('change', () => { if (wasPlaying) stage.source.play(); });
    container.append(
      h('button.btn.small', { text: '⏮', title: 'Previous frame (←)', onclick: () => stage.step(-1) }),
      this.playBtn,
      h('button.btn.small', { text: '⏭', title: 'Next frame (→)', onclick: () => stage.step(1) }),
      this.slider, this.label, this.speed);
  }

  /** Refresh after the source changes or a frame is shown. */
  update() {
    const src = this.stage.source;
    if (!src) { this.slider.max = 0; this.label.textContent = '–'; return; }
    this.slider.max = src.count - 1;
    const pos = src.posOf(src.frame);
    if (Number(this.slider.value) !== pos) this.slider.value = pos;
    this.playBtn.textContent = src.playing ? '❚❚' : '▶';
    const t = src.blank ? '' : `  ${(src.frame / src.fps).toFixed(2)}s`;
    const last = src.blank ? src.frames[src.count - 1] : src.count - 1;
    this.label.textContent = `frame ${src.frame} / ${last}${t}`;
  }
}
