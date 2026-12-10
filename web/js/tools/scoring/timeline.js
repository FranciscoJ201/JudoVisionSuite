/**
 * timeline.js – zoomable event timeline for the Events view.
 *
 * One lane per subject × behavior. STATE events are bars from START to STOP
 * (a START that is never stopped runs to the end, drawn with a red edge);
 * POINT events are ticks. Above the lanes: a minimap of the whole
 * observation (drag to move the view) and a time axis.
 *
 * Mouse: drag to pan, Ctrl/⌘ + wheel (or pinch) to zoom around the pointer,
 * Shift + wheel or a sideways trackpad swipe to pan, plain wheel scrolls the
 * lanes. Click an item to select it (Shift / ⌘ adds), double-click to edit.
 * Only what is on screen is drawn, so thousands of events stay smooth.
 */
import { h } from '../../ui.js';
import { fmtTime } from './common.js';

const LABEL_W = 190, LANE_H = 20, AXIS_H = 22, MINI_H = 30;

/**
 * A "nice" tick step for the axis.
 * @param {number} span - Visible seconds.
 * @param {number} px - Available pixels.
 * @returns {number} Seconds between ticks.
 */
function niceStep(span, px) {
  const target = span / Math.max(1, px / 90);
  const steps = [0.01, 0.02, 0.05, 0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600];
  return steps.find((s) => s >= target) || 3600;
}

export class Timeline {
  /**
   * @param {HTMLElement} container - Where the timeline goes.
   * @param {{onSelect?:(ids:number[], additive:boolean)=>void, onActivate?:(ev:Object)=>void,
   *          onCursor?:(t:number)=>void}} hooks - Click / double-click / empty-click callbacks.
   */
  constructor(container, hooks = {}) {
    this.hooks = hooks;
    this.mini = h('canvas.sc-tl-mini');
    this.axis = h('canvas.sc-tl-axis');
    this.lanesCanvas = h('canvas');
    this.scroller = h('div.sc-tl-scroll', {}, this.lanesCanvas);
    this.info = h('span.muted');
    const btn = (text, title, fn) => h('button.btn.small', { text, title, onclick: fn });
    this.bar = h('div.sc-tl-bar', {},
      btn('−', 'Zoom out', () => this.zoomBy(1 / 1.6)), btn('+', 'Zoom in', () => this.zoomBy(1.6)),
      btn('Fit', 'Show the whole observation', () => this.fit()), this.info);
    container.append(this.bar, this.mini, this.axis, this.scroller);
    this.data = { lanes: [], items: [], duration: 1, playhead: null, selected: new Set() };
    this.t0 = 0; this.pps = 50;            // left edge (s), pixels per second
    this._hits = [];
    new ResizeObserver(() => this.draw()).observe(this.scroller);
    this.scroller.addEventListener('scroll', () => this.draw());
    this._bind();
  }

  /**
   * Replace the data.
   * @param {{lanes:{key:string,label:string,color:string}[], items:Object[], duration:number}} d
   *   ``items``: ``{lane, t0, t1 (null for points), color, open, ids:number[], ev:Object, label}``.
   * @param {boolean} [refit=false] - Fit the whole duration into view.
   */
  setData(d, refit = false) {
    this.data = { ...this.data, ...d };
    this.data.duration = Math.max(1, d.duration || 1);
    // Index items per lane, sorted by start, for fast drawing.
    this.byLane = this.data.lanes.map(() => []);
    for (const it of this.data.items) this.byLane[it.lane]?.push(it);
    for (const l of this.byLane) l.sort((a, b) => a.t0 - b.t0);
    if (refit || !this._fitted) { this._fitted = true; this.fit(false); }
    this.draw();
  }

  /** @param {Set<number>} sel - Selected event ids. */
  setSelected(sel) { this.data.selected = sel; this.draw(); }

  /** @param {number|null} t - Playback position to mark (s). */
  setPlayhead(t) { this.data.playhead = t; this.draw(); }

  /** Width of the time area in px. @returns {number} */
  get timeW() { return Math.max(50, this.scroller.clientWidth - LABEL_W); }

  /**
   * Show the whole observation.
   * @param {boolean} [redraw=true] - Draw now.
   */
  fit(redraw = true) { this.t0 = 0; this.pps = this.timeW / this.data.duration; if (redraw) this.draw(); }

  /**
   * Zoom by a factor around a time.
   * @param {number} f - >1 zooms in.
   * @param {number} [aroundT] - Time that stays put (default: view centre).
   */
  zoomBy(f, aroundT) {
    const c = aroundT ?? (this.t0 + this.timeW / this.pps / 2);
    const minPps = this.timeW / (this.data.duration * 1.05), maxPps = 4000;
    const np = Math.min(maxPps, Math.max(minPps, this.pps * f));
    this.t0 = c - (c - this.t0) * (this.pps / np);
    this.pps = np; this._clamp(); this.draw();
  }

  /**
   * Make a time visible (and its lane), keeping the zoom.
   * @param {number} t - Seconds.
   * @param {number} [lane] - Lane index to scroll to.
   */
  reveal(t, lane) {
    const span = this.timeW / this.pps;
    if (t < this.t0 || t > this.t0 + span) { this.t0 = t - span / 2; this._clamp(); }
    if (lane !== undefined) {
      const y = lane * LANE_H, top = this.scroller.scrollTop, hgt = this.scroller.clientHeight;
      if (y < top || y + LANE_H > top + hgt) this.scroller.scrollTop = y - hgt / 2;
    }
    this.draw();
  }

  /** Keep the view inside the observation. */
  _clamp() {
    const span = this.timeW / this.pps;
    this.t0 = Math.max(-span * 0.02, Math.min(this.t0, this.data.duration - span * 0.98));
  }

  /**
   * Size a canvas to its CSS box (device pixels), clear it, and return its 2D context.
   * @param {HTMLCanvasElement} c - Canvas.
   * @param {number} w - CSS width.
   * @param {number} hgt - CSS height.
   * @returns {CanvasRenderingContext2D}
   */
  _ctx(c, w, hgt) {
    const dpr = window.devicePixelRatio || 1;
    if (c.width !== Math.round(w * dpr) || c.height !== Math.round(hgt * dpr)) { c.width = Math.round(w * dpr); c.height = Math.round(hgt * dpr); }
    c.style.width = `${w}px`; c.style.height = `${hgt}px`;
    const ctx = c.getContext('2d'); ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    // Start every redraw from a blank canvas; otherwise panning / zooming / dragging the
    // overview paints each new frame over the old ones (a canvas is only cleared when resized).
    ctx.clearRect(0, 0, w, hgt);
    return ctx;
  }

  /** Theme colour from the CSS variables. @param {string} n @returns {string} */
  _css(n) { return getComputedStyle(document.documentElement).getPropertyValue(n).trim(); }

  /** Redraw minimap, axis and the visible part of the lanes. */
  draw() {
    if (!this.scroller.isConnected || !this.scroller.clientWidth) return;
    const W = this.scroller.clientWidth, TW = this.timeW;
    const D = this.data, x = (t) => LABEL_W + (t - this.t0) * this.pps;
    const line = this._css('--line'), muted = this._css('--muted'), text = this._css('--text'), panel = this._css('--panel-2');
    const span = TW / this.pps;
    this.info.textContent = `${D.items.length} item(s) in ${D.lanes.length} lane(s) · showing ${fmtTime(Math.max(0, this.t0), 1)}–${fmtTime(this.t0 + span, 1)}`;

    // Minimap: event density over the whole observation + the visible window.
    let ctx = this._ctx(this.mini, W, MINI_H);
    ctx.fillStyle = panel; ctx.fillRect(LABEL_W, 0, TW, MINI_H);
    const bins = new Float32Array(Math.max(1, Math.floor(TW / 2)));
    for (const it of D.items) { const b = Math.floor((it.t0 / D.duration) * bins.length); if (b >= 0 && b < bins.length) bins[b]++; }
    const mx = Math.max(1, ...bins);
    ctx.fillStyle = this._css('--accent');
    bins.forEach((v, i) => { if (v) { const hh = Math.max(2, (v / mx) * (MINI_H - 6)); ctx.fillRect(LABEL_W + i * 2, MINI_H - 3 - hh, 2, hh); } });
    const vx = LABEL_W + (Math.max(0, this.t0) / D.duration) * TW, vw = Math.max(4, (span / D.duration) * TW);
    ctx.strokeStyle = text; ctx.lineWidth = 1.5; ctx.strokeRect(vx, 1, Math.min(vw, LABEL_W + TW - vx), MINI_H - 2);
    ctx.fillStyle = muted; ctx.font = '11px sans-serif'; ctx.textBaseline = 'middle';
    ctx.fillText('Overview (drag)', 8, MINI_H / 2);

    // Axis
    ctx = this._ctx(this.axis, W, AXIS_H);
    ctx.fillStyle = muted; ctx.strokeStyle = line; ctx.font = '11px sans-serif'; ctx.textBaseline = 'middle';
    const step = niceStep(span, TW);
    for (let t = Math.ceil(this.t0 / step) * step; t <= this.t0 + span; t += step) {
      const px = x(t); if (px < LABEL_W) continue;
      ctx.beginPath(); ctx.moveTo(px, AXIS_H - 6); ctx.lineTo(px, AXIS_H); ctx.stroke();
      ctx.fillText(fmtTime(t, step < 1 ? 2 : 0), px + 3, AXIS_H / 2 - 1);
    }

    // Lanes (canvas as tall as all lanes; draw only the rows in view)
    const H = Math.max(this.scroller.clientHeight, D.lanes.length * LANE_H);
    ctx = this._ctx(this.lanesCanvas, W, H);
    const first = Math.max(0, Math.floor(this.scroller.scrollTop / LANE_H) - 1);
    const last = Math.min(D.lanes.length - 1, Math.ceil((this.scroller.scrollTop + this.scroller.clientHeight) / LANE_H) + 1);
    const tEnd = this.t0 + span;
    this._hits = [];
    for (let li = first; li <= last; li++) {
      const y = li * LANE_H, lane = D.lanes[li];
      if (li % 2) { ctx.fillStyle = panel; ctx.fillRect(0, y, W, LANE_H); }
      ctx.fillStyle = lane.color; ctx.fillRect(4, y + 6, 8, 8);
      ctx.fillStyle = text; ctx.font = '12px sans-serif'; ctx.textBaseline = 'middle';
      ctx.save(); ctx.beginPath(); ctx.rect(0, y, LABEL_W - 6, LANE_H); ctx.clip();
      ctx.fillText(lane.label, 18, y + LANE_H / 2); ctx.restore();
      ctx.save(); ctx.beginPath(); ctx.rect(LABEL_W, y, TW, LANE_H); ctx.clip();
      for (const it of this.byLane[li] || []) {
        const end = it.t1 ?? it.t0;
        if (it.t0 > tEnd) break;
        if (end < this.t0) continue;
        const sel = it.ids.some((i) => D.selected.has(i));
        if (it.t1 === null) {   // point
          const px = x(it.t0);
          ctx.fillStyle = it.color; ctx.fillRect(px - 1, y + 3, 3, LANE_H - 6);
          if (sel) { ctx.strokeStyle = text; ctx.lineWidth = 2; ctx.strokeRect(px - 3, y + 1, 7, LANE_H - 2); }
          this._hits.push({ x0: px - 4, x1: px + 4, y, it });
        } else {
          const x0 = x(it.t0), x1 = Math.max(x0 + 2, x(it.t1));
          ctx.globalAlpha = 0.8; ctx.fillStyle = it.color; ctx.fillRect(x0, y + 4, x1 - x0, LANE_H - 8); ctx.globalAlpha = 1;
          if (it.open) { ctx.strokeStyle = this._css('--err'); ctx.lineWidth = 2; ctx.strokeRect(x0, y + 4, x1 - x0, LANE_H - 8); }
          if (sel) { ctx.strokeStyle = text; ctx.lineWidth = 2; ctx.strokeRect(x0 - 1, y + 2, x1 - x0 + 2, LANE_H - 4); }
          if (it.label && x1 - x0 > 40) { ctx.fillStyle = '#000'; ctx.font = '10px sans-serif'; ctx.fillText(it.label, x0 + 3, y + LANE_H / 2, x1 - x0 - 6); }
          this._hits.push({ x0: x0 - 2, x1: x1 + 2, y, it });
        }
      }
      ctx.restore();
      ctx.strokeStyle = line; ctx.lineWidth = 1; ctx.beginPath(); ctx.moveTo(0, y + LANE_H - 0.5); ctx.lineTo(W, y + LANE_H - 0.5); ctx.stroke();
    }
    ctx.strokeStyle = line; ctx.beginPath(); ctx.moveTo(LABEL_W - 0.5, 0); ctx.lineTo(LABEL_W - 0.5, H); ctx.stroke();
    if (!D.lanes.length) { ctx.fillStyle = muted; ctx.font = '13px sans-serif'; ctx.fillText('No events match the filters.', LABEL_W + 12, 24); }
    if (D.playhead !== null && D.playhead >= this.t0 && D.playhead <= tEnd) {
      ctx.strokeStyle = this._css('--accent'); ctx.lineWidth = 2;
      ctx.beginPath(); ctx.moveTo(x(D.playhead), 0); ctx.lineTo(x(D.playhead), H); ctx.stroke();
    }
  }

  /**
   * Item under a point of the lanes canvas.
   * @param {MouseEvent} e - Mouse event.
   * @returns {Object|null} Item.
   */
  _hit(e) {
    const b = this.lanesCanvas.getBoundingClientRect();
    const px = e.clientX - b.left, py = e.clientY - b.top;
    let best = null, bestD = Infinity;
    for (const hh of this._hits) {
      if (py < hh.y || py > hh.y + LANE_H || px < hh.x0 || px > hh.x1) continue;
      const d = hh.it.t1 === null ? Math.abs(px - (hh.x0 + hh.x1) / 2) : 0;
      if (d < bestD) { bestD = d; best = hh.it; }
    }
    return best;
  }

  /** Mouse and wheel handling. */
  _bind() {
    let drag = null;
    this.lanesCanvas.addEventListener('mousedown', (e) => { if (e.button === 0) drag = { x: e.clientX, t0: this.t0, moved: false }; });
    window.addEventListener('mousemove', (e) => {
      if (!drag) return;
      const dx = e.clientX - drag.x;
      if (Math.abs(dx) > 3) drag.moved = true;
      if (drag.moved) { this.t0 = drag.t0 - dx / this.pps; this._clamp(); this.draw(); }
    });
    window.addEventListener('mouseup', (e) => {
      if (!drag) return;
      const moved = drag.moved; drag = null;
      if (moved || e.target !== this.lanesCanvas) return;
      const it = this._hit(e);
      if (it) { if (this.hooks.onSelect) this.hooks.onSelect(it.ids, e.shiftKey || e.metaKey || e.ctrlKey); }
      else {
        const b = this.lanesCanvas.getBoundingClientRect();
        const t = this.t0 + (e.clientX - b.left - LABEL_W) / this.pps;
        if (e.clientX - b.left > LABEL_W && this.hooks.onCursor) this.hooks.onCursor(t);
      }
    });
    this.lanesCanvas.addEventListener('dblclick', (e) => { const it = this._hit(e); if (it && this.hooks.onActivate) this.hooks.onActivate(it.ev); });
    this.scroller.addEventListener('wheel', (e) => {
      const b = this.lanesCanvas.getBoundingClientRect();
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        this.zoomBy(Math.exp(-e.deltaY * 0.004), this.t0 + (e.clientX - b.left - LABEL_W) / this.pps);
      } else if (e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
        e.preventDefault();
        this.t0 += (e.shiftKey ? e.deltaY : e.deltaX) / this.pps; this._clamp(); this.draw();
      }
    }, { passive: false });
    let miniDrag = false;
    const miniTo = (e) => {
      const b = this.mini.getBoundingClientRect();
      const frac = (e.clientX - b.left - LABEL_W) / this.timeW;
      const span = this.timeW / this.pps;
      this.t0 = frac * this.data.duration - span / 2; this._clamp(); this.draw();
    };
    this.mini.addEventListener('mousedown', (e) => { miniDrag = true; miniTo(e); });
    window.addEventListener('mousemove', (e) => { if (miniDrag) miniTo(e); });
    window.addEventListener('mouseup', () => { miniDrag = false; });
  }
}
