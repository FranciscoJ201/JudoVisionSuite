/**
 * viewer3d.js – lightweight rotatable 3D skeleton view (no external libraries).
 *
 * Replaces the matplotlib 3D player (Qc_MartialArts_NN/3dSinglePersonPlot.py).
 * Joints are root-relative (centred on their centroid) and drawn with an
 * orthographic camera. Drag to rotate, wheel to zoom, ``resetView()`` (key R)
 * returns to the front view, which matches the image orientation (x right,
 * y down) so the 3D pose lines up with the 2D one.
 */
import { SMPL24_EDGES, COCO17_EDGES } from '../skeleton.js';

/**
 * Read a theme colour from the CSS variables in style.css, so the 3D view
 * follows the colour scheme.
 * @param {string} name - Variable name, e.g. '--stage'.
 * @param {string} fallback - Used if the variable is missing.
 * @returns {string} CSS colour.
 */
const themeColor = (name, fallback) =>
  getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fallback;

export class Viewer3D {
  /**
   * @param {HTMLCanvasElement} canvas - Canvas to draw into (sized to its CSS box).
   */
  constructor(canvas) {
    this.canvas = canvas; this.ctx = canvas.getContext('2d');
    this.pose = null; this.label = ''; this.color = '#4da3ff';
    this.fixedLimit = 1.5;       // same default as the old player (lim = ±1.5)
    this.autoScale = false;
    this.resetView();
    new ResizeObserver(() => this.draw()).observe(canvas);
    this._bind();
  }

  /** Front view, no zoom. */
  resetView() { this.yaw = 0; this.pitch = 0; this.zoom = 1; this.draw(); }

  /**
   * Set the pose to draw.
   * @param {number[][]|null} k3 - (J, 3) joints, or null to clear.
   * @param {string} [label] - Title text drawn top-left.
   * @param {string} [color] - Skeleton colour.
   */
  setPose(k3, label = '', color = this.color) {
    this.pose = k3; this.label = label; this.color = color; this.draw();
  }

  /** Drag-to-rotate and wheel-zoom handlers. */
  _bind() {
    let drag = null;
    this.canvas.addEventListener('mousedown', (e) => { drag = { x: e.clientX, y: e.clientY, yaw: this.yaw, pitch: this.pitch }; });
    window.addEventListener('mousemove', (e) => {
      if (!drag) return;
      this.yaw = drag.yaw + (e.clientX - drag.x) * 0.01;
      this.pitch = Math.max(-Math.PI / 2, Math.min(Math.PI / 2, drag.pitch - (e.clientY - drag.y) * 0.01));
      this.draw();
    });
    window.addEventListener('mouseup', () => { drag = null; });
    this.canvas.addEventListener('wheel', (e) => {
      e.preventDefault();
      this.zoom = Math.min(10, Math.max(0.2, this.zoom * Math.exp(-e.deltaY * 0.0015)));
      this.draw();
    }, { passive: false });
  }

  /**
   * Rotate a centred point by the camera angles.
   * @param {number[]} p - [x, y, z].
   * @returns {number[]} Rotated [x, y, z] (z = depth, larger is farther).
   */
  _rot([x, y, z]) {
    const cy = Math.cos(this.yaw), sy = Math.sin(this.yaw);
    const cp = Math.cos(this.pitch), sp = Math.sin(this.pitch);
    const x1 = cy * x + sy * z, z1 = -sy * x + cy * z;          // yaw about vertical axis
    const y2 = cp * y - sp * z1, z2 = sp * y + cp * z1;         // pitch about horizontal axis
    return [x1, y2, z2];
  }

  /** Redraw the scene. */
  draw() {
    const dpr = window.devicePixelRatio || 1;
    const W = this.canvas.clientWidth, H = this.canvas.clientHeight;
    if (!W || !H) return;
    if (this.canvas.width !== Math.round(W * dpr)) { this.canvas.width = Math.round(W * dpr); this.canvas.height = Math.round(H * dpr); }
    const ctx = this.ctx;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = themeColor('--stage', '#0a0807'); ctx.fillRect(0, 0, W, H);

    const pts = this.pose || [];
    const c = pts.length ? [0, 1, 2].map((i) => pts.reduce((s, p) => s + p[i], 0) / pts.length) : [0, 0, 0];
    const rel = pts.map((p) => [p[0] - c[0], p[1] - c[1], p[2] - c[2]]);
    let lim = this.fixedLimit;
    if (this.autoScale && rel.length) lim = Math.max(1e-3, ...rel.flat().map(Math.abs)) * 1.3;
    const s = (Math.min(W, H) / 2 / lim) * this.zoom;
    const proj = (p) => { const [x, y, z] = this._rot(p); return [W / 2 + x * s, H / 2 + y * s, z]; };

    // Floor grid under the skeleton (at the lowest joint) for orientation.
    const floorY = rel.length ? Math.max(...rel.map((p) => p[1])) : lim * 0.8;
    ctx.strokeStyle = themeColor('--line', '#352c27'); ctx.lineWidth = 1; ctx.beginPath();
    for (let g = -lim; g <= lim + 1e-9; g += lim / 4) {
      let a = proj([g, floorY, -lim]), b = proj([g, floorY, lim]);
      ctx.moveTo(a[0], a[1]); ctx.lineTo(b[0], b[1]);
      a = proj([-lim, floorY, g]); b = proj([lim, floorY, g]);
      ctx.moveTo(a[0], a[1]); ctx.lineTo(b[0], b[1]);
    }
    ctx.stroke();

    // Axis gizmo (bottom-left): x red, y green, z blue.
    const g0 = [56, H - 56];
    for (const [v, col, name] of [[[1, 0, 0], '#ff6b6b', 'x'], [[0, 1, 0], '#6bff9e', 'y'], [[0, 0, 1], '#6bb5ff', 'z']]) {
      const [x, y] = this._rot(v);
      ctx.strokeStyle = col; ctx.fillStyle = col; ctx.lineWidth = 2; ctx.beginPath();
      ctx.moveTo(g0[0], g0[1]); ctx.lineTo(g0[0] + x * 34, g0[1] + y * 34); ctx.stroke();
      ctx.font = '11px sans-serif'; ctx.fillText(name, g0[0] + x * 40 - 3, g0[1] + y * 40 + 4);
    }

    if (!rel.length) {
      ctx.fillStyle = themeColor('--muted', '#a3968c'); ctx.font = '13px sans-serif';
      ctx.fillText('No 3D joints for the selected ID on this frame', 16, 26);
      return;
    }
    const P = rel.map(proj);
    const edges = rel.length === 24 ? SMPL24_EDGES : COCO17_EDGES.filter(([a, b]) => a < rel.length && b < rel.length);
    const zs = P.map((p) => p[2]); const zMin = Math.min(...zs), zMax = Math.max(...zs);
    const depth = (z) => (zMax - zMin < 1e-9 ? 1 : 1 - 0.55 * (z - zMin) / (zMax - zMin)); // near = bright
    ctx.lineCap = 'round';
    for (const [a, b] of edges) {
      ctx.globalAlpha = (depth(P[a][2]) + depth(P[b][2])) / 2;
      ctx.strokeStyle = this.color; ctx.lineWidth = 3; ctx.beginPath();
      ctx.moveTo(P[a][0], P[a][1]); ctx.lineTo(P[b][0], P[b][1]); ctx.stroke();
    }
    for (const p of P) {
      ctx.globalAlpha = depth(p[2]); ctx.fillStyle = '#fff';
      ctx.beginPath(); ctx.arc(p[0], p[1], 3.5, 0, Math.PI * 2); ctx.fill();
    }
    ctx.globalAlpha = 1;
    ctx.fillStyle = themeColor('--text', '#efe9e4'); ctx.font = '600 13px sans-serif';
    ctx.fillText(this.label, 16, 26);
    ctx.fillStyle = themeColor('--muted', '#a3968c'); ctx.font = '12px sans-serif';
    ctx.fillText('drag: rotate · wheel: zoom · R: reset view', 16, 44);
  }
}
