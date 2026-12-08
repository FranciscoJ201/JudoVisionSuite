/**
 * skeleton.js – keypoint constants and drawing helpers.
 * Mirrors backend/skeleton.py; keep the two in sync.
 */

export const KEYPOINT_NAMES = [
  'Nose', 'L-Eye', 'R-Eye', 'L-Ear', 'R-Ear',
  'L-Shoulder', 'R-Shoulder', 'L-Elbow', 'R-Elbow', 'L-Wrist', 'R-Wrist',
  'L-Hip', 'R-Hip', 'L-Knee', 'R-Knee', 'L-Ankle', 'R-Ankle',
];

export const COCO17_EDGES = [
  [15, 13], [13, 11], [16, 14], [14, 12],
  [11, 12], [5, 11], [6, 12],
  [5, 6], [5, 7], [6, 8], [7, 9], [8, 10],
  [1, 2], [0, 1], [0, 2], [1, 3], [2, 4],
];

export const SMPL24_EDGES = [
  [0, 1], [1, 4], [4, 7], [7, 10],
  [0, 2], [2, 5], [5, 8], [8, 11],
  [0, 3], [3, 6], [6, 9], [9, 12], [12, 15],
  [12, 13], [13, 16], [16, 18], [18, 20], [20, 22],
  [12, 14], [14, 17], [17, 19], [19, 21], [21, 23],
];

export const LIMB_SEGMENTS = [
  [14, 16, 'Right_Knee_to_Ankle'], [14, 12, 'Right_Knee_to_Hip'],
  [10, 8, 'Right_Wrist_to_Elbow'], [8, 6, 'Right_Elbow_to_Shoulder'],
  [13, 15, 'Left_Knee_to_Ankle'], [13, 11, 'Left_Knee_to_Hip'],
  [9, 7, 'Left_Wrist_to_Elbow'], [7, 5, 'Left_Elbow_to_Shoulder'],
];

/** matplotlib tab10 colours, used for the highlighted limb segments. */
export const TAB10 = ['#1f77b4', '#ff7f0e', '#2ca02c', '#d62728', '#9467bd',
  '#8c564b', '#e377c2', '#7f7f7f', '#bcbd22', '#17becf'];

/**
 * Colour per track id: 10-step hue wheel like 2dTrack's ``hsv`` colormap and
 * the backend renderer.
 * @param {number} id - Track id.
 * @returns {string} CSS colour.
 */
export function idColor(id) {
  const hue = (((Number(id) % 10) + 10) % 10) * 36;
  return `hsl(${hue} 90% 55%)`;
}

/**
 * True if a keypoint should be drawn.
 * @param {number[]} kp - [x, y, conf].
 * @param {number} minConf - Confidence threshold.
 * @returns {boolean}
 */
export const kpOk = (kp, minConf) => kp && kp[2] >= minConf && !(kp[0] === 0 && kp[1] === 0);

/**
 * Draw one 2D skeleton. Coordinates are in source-image pixels (the stage
 * applies the image -> screen transform).
 * @param {CanvasRenderingContext2D} ctx - Context.
 * @param {number[][]} k - Keypoints [[x, y, conf], ...].
 * @param {Object} o - Options.
 * @param {string} o.color - Stroke / fill colour.
 * @param {number} [o.minConf=0.3] - Hide joints below this confidence.
 * @param {number} [o.lineWidth=2] - Line width in screen pixels.
 * @param {number} [o.radius=3] - Joint radius in screen pixels.
 * @param {number} [o.scale=1] - Current image->screen scale (to keep sizes constant).
 * @param {number} [o.alpha=1] - Opacity.
 */
export function drawSkeleton(ctx, k, { color, minConf = 0.3, lineWidth = 2, radius = 3, scale = 1, alpha = 1 }) {
  ctx.save();
  ctx.globalAlpha = alpha;
  ctx.strokeStyle = color; ctx.fillStyle = color;
  ctx.lineWidth = lineWidth / scale; ctx.lineCap = 'round';
  ctx.beginPath();
  for (const [a, b] of COCO17_EDGES) {
    if (a < k.length && b < k.length && kpOk(k[a], minConf) && kpOk(k[b], minConf)) {
      ctx.moveTo(k[a][0], k[a][1]); ctx.lineTo(k[b][0], k[b][1]);
    }
  }
  ctx.stroke();
  for (const p of k) {
    if (!kpOk(p, minConf)) continue;
    ctx.beginPath(); ctx.arc(p[0], p[1], radius / scale, 0, Math.PI * 2); ctx.fill();
  }
  ctx.restore();
}

/**
 * Draw a text label with a dark outline (readable on any background).
 * @param {CanvasRenderingContext2D} ctx - Context (image coordinates).
 * @param {string} text - Label.
 * @param {number} x - Image x.
 * @param {number} y - Image y.
 * @param {string} color - Fill colour.
 * @param {number} scale - Image->screen scale.
 * @param {number} [size=13] - Font size in screen px.
 */
export function drawLabel(ctx, text, x, y, color, scale, size = 13) {
  ctx.save();
  ctx.font = `600 ${size / scale}px -apple-system, sans-serif`;
  ctx.lineWidth = 3 / scale; ctx.strokeStyle = 'rgba(0,0,0,.85)'; ctx.fillStyle = color;
  ctx.strokeText(text, x, y); ctx.fillText(text, x, y);
  ctx.restore();
}
