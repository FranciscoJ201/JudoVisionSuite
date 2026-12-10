/**
 * charts.js – small canvas charts for the Analysis view (no libraries).
 *
 * Every function draws onto a canvas at 2x resolution with a solid
 * background, so ``canvas.toDataURL()`` gives a clean PNG for papers and
 * posters. Colours follow the suite's theme.
 *   barChart, heatmap, networkChart, lineChart, dendrogram
 */

const SCALE = 2;

/** Theme colour. @param {string} n - CSS variable. @returns {string} */
const css = (n) => getComputedStyle(document.documentElement).getPropertyValue(n).trim();

/**
 * Size a canvas and get a context in CSS pixels, background filled.
 * @param {HTMLCanvasElement} c - Canvas.
 * @param {number} w - Width (CSS px).
 * @param {number} hgt - Height (CSS px).
 * @returns {CanvasRenderingContext2D}
 */
function setup(c, w, hgt) {
  c.width = w * SCALE; c.height = hgt * SCALE;
  c.style.width = `${w}px`; c.style.height = `${hgt}px`;
  const ctx = c.getContext('2d');
  ctx.setTransform(SCALE, 0, 0, SCALE, 0, 0);
  ctx.fillStyle = css('--panel'); ctx.fillRect(0, 0, w, hgt);
  ctx.font = '12px -apple-system, Segoe UI, sans-serif'; ctx.textBaseline = 'middle';
  return ctx;
}

/**
 * Title at the top of a chart.
 * @param {CanvasRenderingContext2D} ctx
 * @param {string} t - Title.
 * @param {number} w - Chart width.
 */
function title(ctx, t, w) {
  ctx.fillStyle = css('--text'); ctx.font = '600 14px -apple-system, Segoe UI, sans-serif'; ctx.textAlign = 'center';
  ctx.fillText(t, w / 2, 16); ctx.textAlign = 'left'; ctx.font = '12px -apple-system, Segoe UI, sans-serif';
}

/**
 * Text clipped to a width with an ellipsis.
 * @param {CanvasRenderingContext2D} ctx
 * @param {string} s - Text.
 * @param {number} max - Max width (px).
 * @returns {string}
 */
function fit(ctx, s, max) {
  s = String(s);
  if (ctx.measureText(s).width <= max) return s;
  while (s.length > 1 && ctx.measureText(`${s}…`).width > max) s = s.slice(0, -1);
  return `${s}…`;
}

/**
 * Horizontal bar chart.
 * @param {HTMLCanvasElement} c - Canvas.
 * @param {{labels:string[], values:number[], colors?:string[], title:string, unit?:string, width?:number}} o
 */
export function barChart(c, o) {
  const n = o.labels.length, w = o.width || 760, rowH = 20, top = 34, left = 210, right = 70;
  const hgt = top + Math.max(1, n) * rowH + 30;
  const ctx = setup(c, w, hgt); title(ctx, o.title, w);
  const max = Math.max(1e-9, ...o.values.map((v) => v || 0));
  const bw = w - left - right;
  o.labels.forEach((l, i) => {
    const y = top + i * rowH, v = o.values[i] || 0;
    ctx.fillStyle = css('--text'); ctx.textAlign = 'right'; ctx.fillText(fit(ctx, l, left - 12), left - 8, y + rowH / 2);
    ctx.fillStyle = o.colors?.[i] || css('--accent'); ctx.fillRect(left, y + 3, (v / max) * bw, rowH - 6);
    ctx.fillStyle = css('--muted'); ctx.textAlign = 'left';
    ctx.fillText(`${+v.toFixed(2)}${o.unit || ''}`, left + (v / max) * bw + 6, y + rowH / 2);
  });
  ctx.strokeStyle = css('--line'); ctx.beginPath(); ctx.moveTo(left, top); ctx.lineTo(left, top + n * rowH); ctx.stroke();
}

/**
 * Colour for a value on a scale.
 * @param {number|null} v - Value.
 * @param {{min:number, max:number, diverging:boolean}} s - Scale.
 * @returns {string} CSS colour.
 */
function scaleColor(v, s) {
  if (v === null || v === undefined || Number.isNaN(v)) return css('--panel-2');
  if (s.diverging) {
    const m = Math.max(Math.abs(s.min), Math.abs(s.max), 1e-9);
    const f = Math.max(-1, Math.min(1, v / m));
    return f >= 0 ? `rgba(232, 96, 79, ${0.08 + 0.85 * f})` : `rgba(77, 163, 255, ${0.08 + 0.85 * -f})`;
  }
  const f = (v - s.min) / Math.max(1e-9, s.max - s.min);
  return `rgba(232, 96, 79, ${0.06 + 0.9 * Math.max(0, Math.min(1, f))})`;
}

/**
 * Matrix heatmap with values in the cells.
 * @param {HTMLCanvasElement} c - Canvas.
 * @param {{rows:string[], cols:string[], values:(number|null)[][], title:string, diverging?:boolean,
 *          digits?:number, bold?:(i:number,j:number)=>boolean, rowTitle?:string, colTitle?:string, legend?:string}} o
 */
export function heatmap(c, o) {
  const nr = o.rows.length, nc = o.cols.length;
  const left = 170, top = 130, cell = Math.max(26, Math.min(56, Math.floor(620 / Math.max(1, nc))));
  const w = Math.max(420, left + nc * cell + 30), hgt = top + nr * cell + 50;
  const ctx = setup(c, w, hgt); title(ctx, o.title, w);
  const flat = o.values.flat().filter((v) => v !== null && Number.isFinite(v));
  const scale = { min: Math.min(0, ...flat), max: Math.max(0, ...flat), diverging: Boolean(o.diverging) };
  ctx.save(); ctx.fillStyle = css('--text');
  o.cols.forEach((l, j) => {
    ctx.save(); ctx.translate(left + j * cell + cell / 2, top - 6); ctx.rotate(-Math.PI / 3);
    ctx.textAlign = 'left'; ctx.fillText(fit(ctx, l, 120), 0, 0); ctx.restore();
  });
  ctx.restore();
  o.rows.forEach((l, i) => {
    ctx.fillStyle = css('--text'); ctx.textAlign = 'right'; ctx.fillText(fit(ctx, l, left - 12), left - 8, top + i * cell + cell / 2);
    o.cols.forEach((_, j) => {
      const v = o.values[i]?.[j];
      ctx.fillStyle = scaleColor(v, scale); ctx.fillRect(left + j * cell + 1, top + i * cell + 1, cell - 2, cell - 2);
      if (v !== null && v !== undefined && Number.isFinite(v)) {
        const b = o.bold?.(i, j);
        ctx.fillStyle = css('--text'); ctx.textAlign = 'center';
        ctx.font = `${b ? '700 ' : ''}${cell < 34 ? 10 : 11}px -apple-system, Segoe UI, sans-serif`;
        ctx.fillText(`${+v.toFixed(o.digits ?? 2)}${b ? '*' : ''}`, left + j * cell + cell / 2, top + i * cell + cell / 2);
        ctx.font = '12px -apple-system, Segoe UI, sans-serif';
      }
    });
  });
  ctx.fillStyle = css('--muted'); ctx.textAlign = 'left';
  if (o.rowTitle) ctx.fillText(o.rowTitle, 8, top - 14);
  if (o.colTitle) { ctx.textAlign = 'center'; ctx.fillText(o.colTitle, left + (nc * cell) / 2, 34); ctx.textAlign = 'left'; }
  if (o.legend) ctx.fillText(o.legend, 8, hgt - 18);
}

/**
 * Transition diagram: behaviors on a circle, arrows for transitions.
 * @param {HTMLCanvasElement} c - Canvas.
 * @param {{nodes:string[], colors?:string[], edges:{from:number,to:number,w:number,label:string}[], title:string, sizes?:number[]}} o
 */
export function networkChart(c, o) {
  const w = 760, hgt = 620, cx = w / 2, cy = hgt / 2 + 14, R = Math.min(w, hgt) / 2 - 90;
  const ctx = setup(c, w, hgt); title(ctx, o.title, w);
  const n = o.nodes.length;
  const pos = o.nodes.map((_, i) => [cx + R * Math.cos(-Math.PI / 2 + (2 * Math.PI * i) / n), cy + R * Math.sin(-Math.PI / 2 + (2 * Math.PI * i) / n)]);
  const maxS = Math.max(1, ...(o.sizes || [1]));
  const rad = (i) => 10 + 14 * Math.sqrt((o.sizes?.[i] || 1) / maxS);
  const maxW = Math.max(1e-9, ...o.edges.map((e) => e.w));
  for (const e of o.edges) {
    if (e.from === e.to) continue;
    const [x1, y1] = pos[e.from], [x2, y2] = pos[e.to];
    // curve a little so A->B and B->A do not overlap
    const mx = (x1 + x2) / 2 + (y2 - y1) * 0.12, my = (y1 + y2) / 2 - (x2 - x1) * 0.12;
    const lw = 1 + 6 * (e.w / maxW);
    ctx.strokeStyle = css('--accent'); ctx.globalAlpha = 0.35 + 0.6 * (e.w / maxW); ctx.lineWidth = lw;
    ctx.beginPath(); ctx.moveTo(x1, y1); ctx.quadraticCurveTo(mx, my, x2, y2); ctx.stroke();
    // arrow head at the target node's edge
    const ang = Math.atan2(y2 - my, x2 - mx), r2 = rad(e.to) + 2;
    const ax = x2 - r2 * Math.cos(ang), ay = y2 - r2 * Math.sin(ang);
    ctx.fillStyle = css('--accent'); ctx.beginPath(); ctx.moveTo(ax, ay);
    ctx.lineTo(ax - (8 + lw) * Math.cos(ang - 0.4), ay - (8 + lw) * Math.sin(ang - 0.4));
    ctx.lineTo(ax - (8 + lw) * Math.cos(ang + 0.4), ay - (8 + lw) * Math.sin(ang + 0.4)); ctx.fill();
    ctx.globalAlpha = 1;
    ctx.fillStyle = css('--text'); ctx.font = '10px -apple-system, Segoe UI, sans-serif'; ctx.textAlign = 'center';
    ctx.fillText(e.label, (mx + (x1 + x2) / 2) / 2, (my + (y1 + y2) / 2) / 2);
  }
  ctx.font = '12px -apple-system, Segoe UI, sans-serif';
  o.nodes.forEach((l, i) => {
    const [x, y] = pos[i];
    ctx.fillStyle = o.colors?.[i] || css('--accent-2'); ctx.beginPath(); ctx.arc(x, y, rad(i), 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = css('--text'); ctx.textAlign = x < cx - 5 ? 'right' : x > cx + 5 ? 'left' : 'center';
    const dx = x < cx - 5 ? -rad(i) - 6 : x > cx + 5 ? rad(i) + 6 : 0, dy = Math.abs(x - cx) <= 5 ? (y < cy ? -rad(i) - 10 : rad(i) + 10) : 0;
    ctx.fillText(l, x + dx, y + dy);
  });
  ctx.textAlign = 'left'; ctx.fillStyle = css('--muted');
  ctx.fillText('Arrow width = transition probability; node size = how often the behavior occurs.', 10, hgt - 14);
}

/**
 * Line chart (one line per series).
 * @param {HTMLCanvasElement} c - Canvas.
 * @param {{x:string[], series:{name:string,color:string,values:(number|null)[]}[], title:string, yLabel:string, refs?:number[]}} o
 */
export function lineChart(c, o) {
  const w = 760, hgt = 420, left = 60, right = 170, top = 40, bottom = 50;
  const ctx = setup(c, w, hgt); title(ctx, o.title, w);
  const vals = o.series.flatMap((s) => s.values).filter((v) => v !== null && Number.isFinite(v)).concat(o.refs || []);
  let lo = Math.min(0, ...vals), hi = Math.max(0, ...vals);
  if (hi - lo < 1e-9) hi = lo + 1;
  const pw = w - left - right, ph = hgt - top - bottom;
  const X = (i) => left + (o.x.length === 1 ? pw / 2 : (i * pw) / (o.x.length - 1));
  const Y = (v) => top + ph - ((v - lo) / (hi - lo)) * ph;
  ctx.strokeStyle = css('--line'); ctx.fillStyle = css('--muted'); ctx.lineWidth = 1;
  for (let k = 0; k <= 5; k++) {
    const v = lo + ((hi - lo) * k) / 5, y = Y(v);
    ctx.beginPath(); ctx.moveTo(left, y); ctx.lineTo(left + pw, y); ctx.stroke();
    ctx.textAlign = 'right'; ctx.fillText(v.toFixed(2), left - 6, y);
  }
  ctx.textAlign = 'center';
  o.x.forEach((l, i) => ctx.fillText(l, X(i), top + ph + 16));
  for (const r of o.refs || []) {
    ctx.strokeStyle = css('--warn'); ctx.setLineDash([5, 4]); ctx.beginPath(); ctx.moveTo(left, Y(r)); ctx.lineTo(left + pw, Y(r)); ctx.stroke(); ctx.setLineDash([]);
  }
  o.series.forEach((s, k) => {
    ctx.strokeStyle = s.color; ctx.fillStyle = s.color; ctx.lineWidth = 2; ctx.beginPath();
    let started = false;
    s.values.forEach((v, i) => { if (v === null || !Number.isFinite(v)) { started = false; return; } if (!started) { ctx.moveTo(X(i), Y(v)); started = true; } else ctx.lineTo(X(i), Y(v)); });
    ctx.stroke();
    s.values.forEach((v, i) => { if (v !== null && Number.isFinite(v)) { ctx.beginPath(); ctx.arc(X(i), Y(v), 3, 0, Math.PI * 2); ctx.fill(); } });
    ctx.fillRect(left + pw + 16, top + k * 18 - 4, 12, 8);
    ctx.fillStyle = css('--text'); ctx.textAlign = 'left'; ctx.fillText(fit(ctx, s.name, right - 40), left + pw + 34, top + k * 18);
  });
  ctx.save(); ctx.translate(16, top + ph / 2); ctx.rotate(-Math.PI / 2); ctx.textAlign = 'center'; ctx.fillStyle = css('--muted');
  ctx.fillText(o.yLabel, 0, 0); ctx.restore();
  ctx.fillStyle = css('--muted'); ctx.textAlign = 'center'; ctx.fillText('Lag', left + pw / 2, hgt - 14);
}

/**
 * Dendrogram (scipy's icoord / dcoord), leaves on the left, similarity axis at the bottom.
 * @param {HTMLCanvasElement} c - Canvas.
 * @param {{icoord:number[][], dcoord:number[][], leaves:string[], title:string, axis:string, colors?:Object}} o
 */
export function dendrogram(c, o) {
  const n = o.leaves.length, w = 760, rowH = 24, left = 190, right = 40, top = 40, bottom = 50;
  const hgt = top + n * rowH + bottom;
  const ctx = setup(c, w, hgt); title(ctx, o.title, w);
  const maxD = Math.max(1e-9, ...o.dcoord.flat());
  const pw = w - left - right;
  const X = (d) => left + 10 + (d / maxD) * (pw - 10);
  const Y = (i) => top + ((i - 5) / 10) * rowH + rowH / 2;   // scipy leaves sit at 5, 15, 25, ...
  ctx.strokeStyle = css('--accent'); ctx.lineWidth = 2;
  o.icoord.forEach((ic, k) => {
    const dc = o.dcoord[k];
    ctx.beginPath(); ctx.moveTo(X(dc[0]), Y(ic[0])); ctx.lineTo(X(dc[1]), Y(ic[1])); ctx.lineTo(X(dc[2]), Y(ic[2])); ctx.lineTo(X(dc[3]), Y(ic[3])); ctx.stroke();
  });
  o.leaves.forEach((l, i) => {
    ctx.fillStyle = o.colors?.[l] || css('--text'); ctx.beginPath(); ctx.arc(left + 4, top + i * rowH + rowH / 2, 4, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = css('--text'); ctx.textAlign = 'right'; ctx.fillText(fit(ctx, l, left - 16), left - 6, top + i * rowH + rowH / 2);
  });
  const ay = top + n * rowH + 10;
  ctx.strokeStyle = css('--line'); ctx.lineWidth = 1; ctx.beginPath(); ctx.moveTo(X(0), ay); ctx.lineTo(X(maxD), ay); ctx.stroke();
  ctx.fillStyle = css('--muted'); ctx.textAlign = 'center';
  for (let k = 0; k <= 4; k++) { const d = (maxD * k) / 4; ctx.fillText((1 - d).toFixed(2), X(d), ay + 12); }
  ctx.fillText(o.axis, left + pw / 2, hgt - 12);
}
