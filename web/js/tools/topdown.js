/**
 * topdown.js – TopDown Tracker tool (port of TopDownView).
 *
 * Left: the match video with tracked boxes. Right: the 600x600 top-down mat
 * map with the 2 m / 4 m circles and each fighter's live distance from the
 * mat centre. Calibration = click the 4 mat corners on the video in the order
 * the panel asks for (top-left, top-right, bottom-right, bottom-left).
 *
 * Python (backend/tools/topdown.py) does the tracking, computes the homography
 * and maps every foot point; this file only draws and collects clicks.
 */
import * as api from '../api.js';
import { h, guard, toast, pickFile, runJob, EXT, basename, confirmDialog, choiceDialog, saveAs, safeName, DATA_DIR, trackingSummary,
  openModal, closeModal } from '../ui.js';
import { Stage, Transport, VideoSource, FrameSource } from '../stage.js';
import { idColor, drawLabel } from '../skeleton.js';

const TRAIL_FRAMES = 45;   // map trail length when "Trails" is on

export default {
  id: 'topdown',
  title: 'TopDown Tracker',
  tasks: ['detect'],

  /**
   * Build the tool UI.
   * @param {HTMLElement} root - Container for the tool.
   * @param {{getModel:()=>string}} ctx - Shell context.
   * @returns {Object} Tool instance.
   */
  create(root, ctx) {
    // ------------------------------------------------------------------
    // State
    // ------------------------------------------------------------------
    const S = {
      d: null,               // /api/topdown/open result
      calibrating: false,
      points: [],            // clicks while calibrating ([x, y] video px)
      showOff: true,         // draw off-mat detections
      showPoly: true,        // draw the calibrated mat outline on the video
      trails: false,
      ids: null,             // null = all ids, otherwise Set of ids to show
    };

    // ------------------------------------------------------------------
    // Layout: side | stage+transport | map column
    // ------------------------------------------------------------------
    const side = h('div.side');
    const stageEl = h('div');
    const transportEl = h('div');
    const mapCanvas = h('canvas.td-map-canvas');
    const statsEl = h('div.td-stats');
    const mapTitle = h('div.td-map-title', { text: 'Top-down arena' });
    const mapCol = h('div.td-map', {}, mapTitle, mapCanvas,
      h('div.td-map-title', { text: 'Distance from arena centre' }), statsEl);
    const workspace = h('div.workspace', {}, h('div.td-row', {}, stageEl, mapCol), transportEl);
    root.append(side, workspace);

    const stage = new Stage(stageEl, {
      onDraw: drawVideo,
      onFrame: () => { transport.update(); drawMap(); },
      onPointerDown: ({ x, y, button }) => { if (button === 0 && S.calibrating) addPoint(x, y); },
    }, '');
    const transport = new Transport(transportEl, stage);
    stage.setEmpty(
      h('div', { text: 'Open a match video to start.', style: { fontSize: '14px' } }),
      h('button.btn.primary', { text: 'Open video…', onclick: () => openVideo() }));
    new ResizeObserver(() => drawMap()).observe(mapCanvas);

    // ------------------------------------------------------------------
    // Side panel
    // ------------------------------------------------------------------
    const progress = h('div.note.mono');
    const info = h('div.kv');
    const confInput = h('input', { type: 'number', value: 0.5, min: 0.05, max: 0.95, step: 0.05, title: 'Detection confidence (default 0.5)' });
    const trackBtn = h('button.btn.primary', { text: 'Run tracking', disabled: true, onclick: () => runTracking() });
    const importBtn = h('button.btn', { text: 'Import existing tracks JSON…', disabled: true, onclick: () => importTracks() });
    const csvBtn = h('button.btn', { text: 'Export distances CSV', disabled: true, onclick: () => exportCsv() });
    const calStatus = h('div.note');
    const arenaEl = h('span.note.grow');
    const calPrompt = h('div.td-prompt', { hidden: true });
    const calBtn = h('button.btn.primary', { text: 'Calibrate arena', disabled: true, onclick: () => startCalibration() });
    const undoBtn = h('button.btn.small', { text: 'Undo point', hidden: true, onclick: () => { S.points.pop(); updateCalUI(); stage.redraw(); } });
    const cancelBtn = h('button.btn.small', { text: 'Cancel', hidden: true, onclick: () => stopCalibration() });
    const matrixBtn = h('button.btn', { text: 'Import homography .npy…', disabled: true, onclick: () => importMatrix() });
    const idsEl = h('div.row');
    const outputEl = h('div.note');
    const chk = (label, key, title) => {
      const c = h('input', { type: 'checkbox', checked: S[key], onchange: () => { S[key] = c.checked; stage.redraw(); drawMap(); } });
      return h('label.row', { title }, c, label);
    };

    side.append(
      h('h4', { text: 'Video' }),
      h('div.stack', {}, h('button.btn', { text: 'Open video…', onclick: () => openVideo() })),
      info,
      h('h4', { text: 'Tracking' }),
      h('div.row', {}, h('label', { text: 'conf' }), confInput, h('span.note', { text: 'detect model from the top bar' })),
      h('div.stack', {}, trackBtn, importBtn),
      progress,
      h('h4', { text: 'Arena calibration' }),
      h('div.note', { text: 'The arena is the rectangle you calibrate on the video, with your own size and zones. Judo: the 10 m × 10 m contest area of the mat. Mice: e.g. the 40 cm × 40 cm floor of an open-field box.' }),
      h('div.row', {}, arenaEl, h('button.btn.small', { text: 'Change size…', title: 'Arena width, height, unit and zone circles', onclick: () => editArena() })),
      calStatus,
      h('div.stack', {}, calBtn), calPrompt, h('div.row', {}, undoBtn, cancelBtn),
      h('div.stack', {}, matrixBtn),
      h('h4', { text: 'Display' }),
      chk('Show detections outside the arena', 'showOff', 'Grey boxes / dots for anyone outside the calibrated square (judo: referees, coaches, crowd; mice: e.g. the experimenter\'s hand)'),
      chk('Show arena outline on video', 'showPoly'),
      chk('Trails on map', 'trails', `Last ${TRAIL_FRAMES} frames of each ID inside the arena`),
      h('div.field', {}, h('span', { text: 'IDs (click to hide/show)' }), idsEl),
      h('h4', { text: 'Export' }),
      h('div.stack', {}, csvBtn), outputEl,
      h('h4', { text: 'Shortcuts' }),
      h('div.note', { html: '←/→ step · Shift+←/→ 10 frames · Space play · Home/End<br>While calibrating: click corners · Backspace undo · Esc cancel<br>Wheel zoom · Alt+drag pan · R reset zoom' }));

    // ------------------------------------------------------------------
    // Loading
    // ------------------------------------------------------------------

    /** Pick a match video and load its tracks / calibration. */
    async function openVideo() {
      const vp = await pickFile({ title: 'Match video', exts: EXT.video, memoryKey: 'video' });
      if (!vp) return;
      await load(vp, true);
      if (S.d?.video.path !== vp || !S.d.frames) return;
      // Already tracked: say how, and offer to track again.
      const m = S.d.meta || {};
      const model = ctx.getModel();
      const lines = [trackingSummary(m, `${Object.keys(S.d.frames).length} frames, ${S.d.ids.length} IDs`)];
      if (model && m.model && model !== m.model) lines.push(`The model chosen in the top bar is ${model}.`);
      lines.push('', 'Use these tracks, or track the video again (this replaces them)?');
      const pick = await choiceDialog('Video already tracked', lines.join('\n'), [
        { key: 'retrack', text: 'Re-track', kind: 'danger' },
        { key: 'load', text: 'Load previous', kind: 'primary' },
      ]);
      if (pick === 'retrack') await runTracking(true);
    }

    /**
     * Load (or reload) everything for a video from Python.
     * @param {string} videoPath - Absolute path.
     * @param {boolean} [newVideo=false] - True when switching videos (rebuilds the player).
     */
    async function load(videoPath, newVideo = false) {
      const d = await guard(() => api.post('/api/topdown/open', { video_path: videoPath }));
      if (!d) return;
      S.d = d;
      if (newVideo) {
        S.ids = null;
        const src = new VideoSource(d.video, () => {
          toast('Chrome cannot decode this video; switching to exact frames from Python.', 'warn');
          stage.setSource(new FrameSource(d.video), stage.frame); transport.update();
        });
        stage.setSource(src, 0);
      }
      for (const b of [trackBtn, importBtn, calBtn, matrixBtn]) b.disabled = false;
      csvBtn.disabled = !(d.frames && d.calibration.matrix);
      renderInfo(); renderIds(); updateCalUI(); renderArena(); stage.redraw(); drawMap(); transport.update();
      if (newVideo && !d.frames) toast('No tracks for this video yet: run tracking or import an existing tracks JSON.', 'warn', 6000);
    }

    /** Fill the video info box. */
    function renderInfo() {
      const d = S.d; const v = d.video; const m = d.meta || {};
      info.replaceChildren(
        h('span', { text: 'Video' }), h('span.path', { text: v.name, title: v.path }),
        h('span', { text: 'Size' }), h('span', { text: `${v.width}×${v.height} · ${v.fps.toFixed(2)} fps · ${v.frame_count} fr` }),
        h('span', { text: 'Tracks' }), h('span', { text: d.frames ? `${Object.keys(d.frames).length} frames, ${d.ids.length} IDs` : 'none' }),
        h('span', { text: 'Source' }), h('span.path', { text: m.model ? `${m.model} · conf ${m.conf} · ${m.created}` : (m.imported_from ? `imported: ${basename(m.imported_from)}` : '–') }));
    }

    /** ID chips that toggle visibility. */
    function renderIds() {
      const ids = S.d?.ids || [];
      idsEl.replaceChildren(...(ids.length ? ids.map((id) => {
        const on = !S.ids || S.ids.has(id);
        return h('button.btn.small', {
          text: `ID ${id}`, style: { borderColor: on ? idColor(id) : undefined, opacity: on ? 1 : 0.4 },
          onclick: () => {
            if (!S.ids) S.ids = new Set(ids);
            if (S.ids.has(id)) S.ids.delete(id); else S.ids.add(id);
            renderIds(); stage.redraw(); drawMap();
          },
        });
      }) : [h('span.note', { text: '–' })]));
    }

    // ------------------------------------------------------------------
    // Python actions
    // ------------------------------------------------------------------

    /** Run YOLO + ByteTrack tracking on the whole video (background job). */
    /**
     * @param {boolean} [confirmed=false] - Skip the "replace tracks?" question
     *   (already answered in the open-video prompt).
     */
    async function runTracking(confirmed = false) {
      const model = ctx.getModel();
      if (!model) { toast('Pick a detect model in the top bar first (larger models such as yolo26x.pt track best).', 'warn'); return; }
      if (S.d.frames && !confirmed && !(await confirmDialog('Re-run tracking?',
        `${trackingSummary(S.d.meta || {})}\nRunning tracking again with ${model} replaces these tracks.`, 'Re-run'))) return;
      const res = await runJob(api.post('/api/topdown/track', { video_path: S.d.video.path, model, conf: Number(confInput.value) }), progress);
      if (res) { toast(`Tracked ${res.frames} frames`, 'ok'); await load(S.d.video.path); }
    }

    /** Copy an existing TopDownView <video>_tracks.json into the suite. */
    async function importTracks() {
      const p = await pickFile({ title: 'Existing tracks JSON (<video>_tracks.json)', exts: EXT.json, memoryKey: 'tracks' });
      if (!p) return;
      const d = await guard(() => api.post('/api/topdown/import_tracks', { video_path: S.d.video.path, tracks_path: p }));
      if (d) { toast('Tracks imported (copied into the suite)', 'ok'); await load(S.d.video.path); }
    }

    /** Use an existing homography_matrix.npy for this video. */
    async function importMatrix() {
      const p = await pickFile({ title: 'Homography matrix (.npy)', exts: ['.npy'], memoryKey: 'npy' });
      if (!p) return;
      const d = await guard(() => api.post('/api/topdown/import_matrix', { video_path: S.d.video.path, npy_path: p }));
      if (d) { toast('Homography imported', 'ok'); await load(S.d.video.path); }
    }

    /** Write radial distances for every tracked point to CSV. */
    async function exportCsv() {
      const out = await saveAs({
        title: 'Export distances CSV', kind: 'topdown_csv', ext: '.csv',
        defaultDir: `${DATA_DIR}/topdown/${safeName(S.d.video.stem)}`, defaultName: 'radial_distances.csv',
      });
      if (!out) return;
      const r = await guard(() => api.post('/api/topdown/export_csv', { video_path: S.d.video.path, out_path: out }));
      if (!r) return;
      outputEl.replaceChildren(h('div', { text: `${r.rows} rows` }), h('div.path', { text: r.path }),
        h('div.row', {}, h('a.btn.small', { href: api.fileUrl(r.path, true), text: 'Download' })));
      toast('CSV exported', 'ok');
    }

    // ------------------------------------------------------------------
    // Calibration
    // ------------------------------------------------------------------

    /** Enter calibration mode (pauses playback). */
    function startCalibration() {
      stage.pause(); S.calibrating = true; S.points = [];
      updateCalUI(); stage.redraw();
    }

    /** Leave calibration mode without saving. */
    function stopCalibration() {
      S.calibrating = false; S.points = []; updateCalUI(); stage.redraw();
    }

    /**
     * Record one corner click; on the 4th, ask Python for the homography.
     * @param {number} x - Video x (original pixels).
     * @param {number} y - Video y.
     */
    async function addPoint(x, y) {
      const v = S.d.video;
      if (x < 0 || y < 0 || x > v.width || y > v.height) return;
      // a click on (almost) the same spot as an earlier corner is a double click, not a new corner
      if (S.points.some(([px, py]) => Math.hypot(px - x, py - y) < 10)) {
        toast('That is the same spot as an earlier corner. Click the next corner.', 'warn'); return;
      }
      S.points.push([Math.round(x * 10) / 10, Math.round(y * 10) / 10]);
      updateCalUI(); stage.redraw();
      if (S.points.length < 4) return;
      const d = await guard(() => api.post('/api/topdown/calibrate', { video_path: v.path, points: S.points }));
      S.points = [];
      if (d) { S.calibrating = false; toast('Arena calibrated and saved for this video', 'ok'); await load(v.path); }
      else { updateCalUI(); stage.redraw(); }   // rejected (error shown): stay in calibration and click the 4 corners again
    }

    /** Refresh calibration status text, prompt and buttons. */
    function updateCalUI() {
      const c = S.d?.calibration;
      calStatus.textContent = !c ? '' : c.source === 'video' ? '✓ Calibrated for this video.'
        : c.source === 'default' ? 'Using the last calibration made (another video). Recalibrate if the camera differs.'
          : 'Not calibrated: the map is empty until you calibrate.';
      calStatus.className = `note${c && c.source !== 'video' ? ' warn' : ''}`;
      calBtn.textContent = c?.matrix ? 'Re-calibrate arena' : 'Calibrate arena';
      calBtn.hidden = S.calibrating;
      undoBtn.hidden = cancelBtn.hidden = calPrompt.hidden = !S.calibrating;
      undoBtn.disabled = !S.points.length;
      if (S.calibrating) {
        const n = S.points.length;
        if (n >= 4) { calPrompt.replaceChildren(h('b', { text: 'Computing homography…' })); return; }
        calPrompt.replaceChildren(h('b', { text: `Click the ${S.d.corners[n].toUpperCase()} corner` }), ` (${n + 1}/4)`,
          h('div.note', { text: 'Corners of the arena (judo: the 10 m × 10 m contest area, outer edge of the red zone), in the order top-left → top-right → bottom-right → bottom-left as seen in the video. The top-left → top-right side is the arena\'s width.' }));
      }
    }

    // ------------------------------------------------------------------
    // Drawing
    // ------------------------------------------------------------------

    /** Rows for the current frame, filtered by visible ids. */
    function rows(frame = stage.frame) {
      const r = S.d?.frames?.[String(frame)] || [];
      return S.ids ? r.filter((x) => S.ids.has(x[0])) : r;
    }

    /**
     * Video overlay: boxes, IDs, mat outline, calibration clicks.
     * @param {CanvasRenderingContext2D} c - Image-space context.
     * @param {{scale:number}} view - Scale.
     */
    function drawVideo(c, { scale }) {
      if (!S.d) return;
      if (S.calibrating) { drawPoints(c, S.points, scale, '#ff4d4d', true); return; }
      const cal = S.d.calibration;
      if (S.showPoly && cal.points) drawPoints(c, cal.points, scale, 'rgba(255,77,77,.7)', false);
      const calibrated = Boolean(cal.matrix);
      for (const [id, x1, y1, x2, y2, , , , inside] of rows()) {
        const on = inside || !calibrated;
        if (!on && !S.showOff) continue;
        c.save();
        c.strokeStyle = on ? idColor(id) : 'rgba(170,170,170,.8)';
        c.lineWidth = (on ? 2.5 : 1) / scale;
        if (!on) c.setLineDash([5 / scale, 4 / scale]);
        c.strokeRect(x1, y1, x2 - x1, y2 - y1);
        c.restore();
        if (on) drawLabel(c, `ID:${id}`, x1, y1 - 6 / scale, idColor(id), scale);
      }
    }

    /**
     * Draw numbered corner points and the polygon through them.
     * @param {CanvasRenderingContext2D} c - Context.
     * @param {number[][]} pts - Points in video px.
     * @param {number} scale - Image->screen scale.
     * @param {string} color - Colour.
     * @param {boolean} labels - Draw corner numbers.
     */
    function drawPoints(c, pts, scale, color, labels) {
      if (!pts.length) return;
      c.save(); c.strokeStyle = color; c.fillStyle = color; c.lineWidth = 2 / scale;
      c.beginPath(); pts.forEach(([x, y], i) => (i ? c.lineTo(x, y) : c.moveTo(x, y)));
      if (pts.length === 4) c.closePath();
      c.stroke();
      for (const [i, [x, y]] of pts.entries()) {
        c.beginPath(); c.arc(x, y, 6 / scale, 0, Math.PI * 2); c.fill();
        if (labels) drawLabel(c, `${i + 1} ${S.d.corners[i]}`, x + 9 / scale, y - 9 / scale, '#fff', scale);
      }
      c.restore();
    }

    /** Arena settings of the open video (judo 10 m default before one is open). */
    const arena = () => S.d?.arena || { width: 10, height: 10, unit: 'm', zones: [2, 4] };

    /**
     * Number without trailing zeros.
     * @param {number} v - Value.
     * @returns {string}
     */
    const num = (v) => String(+Number(v).toFixed(3));

    /**
     * Zone label for a distance, e.g. "within 2 m", "2–4 m", "outside 4 m".
     * @param {number} d - Distance from the centre.
     * @returns {string}
     */
    function zoneLabel(d) {
      const { zones, unit } = arena();
      if (!zones.length) return '';
      const k = zones.filter((z) => d > z).length;
      if (k === 0) return `within ${num(zones[0])} ${unit}`;
      if (k === zones.length) return `outside ${num(zones[k - 1])} ${unit}`;
      return `${num(zones[k - 1])}–${num(zones[k])} ${unit}`;
    }

    /** Show the arena size in the side panel and map title. */
    function renderArena() {
      const a = arena();
      const src = S.d?.arena_source === 'video' ? '' : S.d?.arena_source === 'default' ? ' (default)' : ' (judo default)';
      arenaEl.textContent = `Size ${num(a.width)} × ${num(a.height)} ${a.unit}${a.zones.length ? ` · zones ${a.zones.map(num).join(', ')} ${a.unit}` : ''}${src}`;
      mapTitle.textContent = `Top-down arena (${num(a.width)} × ${num(a.height)} ${a.unit})`;
    }

    /** Ask for the arena size, unit and zone radii, then save them. */
    async function editArena() {
      if (!S.d) { toast('Open a video first.', 'warn'); return; }
      const a = arena();
      const w = h('input', { type: 'number', value: a.width, min: 0, step: 'any' });
      const hh = h('input', { type: 'number', value: a.height, min: 0, step: 'any' });
      const unit = h('select', {}, ...['m', 'cm', 'mm', 'in', 'ft'].map((u) => h('option', { value: u, text: u })));
      unit.value = a.unit;
      const zones = h('input', { type: 'text', value: a.zones.map(num).join(', '), placeholder: 'e.g. 2, 4' });
      const def = h('input', { type: 'checkbox', checked: true });
      const preset = (pw, ph, pu, pz) => { w.value = pw; hh.value = ph; unit.value = pu; zones.value = pz; };
      const body = h('div', {},
        h('div.form-grid', {},
          h('label', { text: 'Width' }), w, h('label', { text: 'Height' }), hh, h('label', { text: 'Unit' }), unit,
          h('label', { text: 'Zone radii' }), h('div', {}, zones, h('div.note', { text: 'Circles around the centre, in the same unit, comma-separated (up to 4; leave empty for none).' })),
          h('label', { text: 'Other videos' }), h('label.row', {}, def, 'Also use for videos without their own size')),
        h('div.row', { style: { marginTop: '10px' } }, h('span.muted', { text: 'Examples:' }),
          h('button.btn.small', { text: 'Judo mat 10 × 10 m', onclick: () => preset(10, 10, 'm', '2, 4') }),
          h('button.btn.small', { text: 'Mouse open field 40 × 40 cm', onclick: () => preset(40, 40, 'cm', '10, 15') })),
        h('div.note', { text: 'Width = the top-left → top-right side of the calibrated area. Changing the size does not need a new calibration: positions and distances are rescaled.' }));
      const ok = await openModal('Arena size', body, [h('button.btn', { text: 'Cancel', onclick: () => closeModal(null) }),
        h('button.btn.primary', { text: 'Save', onclick: () => closeModal(true) })]);
      if (!ok) return;
      const z = zones.value.split(',').map((x) => x.trim()).filter(Boolean).map(Number);
      const d = await guard(() => api.post('/api/topdown/arena', { video_path: S.d.video.path, make_default: def.checked,
        arena: { width: Number(w.value), height: Number(hh.value), unit: unit.value, zones: z } }));
      if (!d) return;
      S.d = d; renderArena(); renderInfo(); drawMap(); stage.redraw();
      toast('Arena size saved', 'ok');
    }

    /** Draw the top-down map and the distance list for the current frame. */
    function drawMap() {
      const dpr = window.devicePixelRatio || 1;
      const W = mapCanvas.clientWidth;
      if (!W) return;
      if (mapCanvas.width !== Math.round(W * dpr)) { mapCanvas.width = Math.round(W * dpr); mapCanvas.height = Math.round(W * dpr); }
      const c = mapCanvas.getContext('2d');
      const M = S.d?.map_size || 600;
      const k = (W * dpr) / M;
      c.setTransform(k, 0, 0, k, 0, 0);
      // The calibrated area always spans 0..M map units on both axes; draw it with the arena's real proportions.
      const a = arena();
      const big = Math.max(a.width, a.height);
      const rw = (M * a.width) / big, rh = (M * a.height) / big, ox = (M - rw) / 2, oy = (M - rh) / 2;
      const X = (mx) => ox + (mx / M) * rw, Y = (my) => oy + (my / M) * rh;
      const perUnit = rw / a.width;
      c.fillStyle = '#d0d0d0'; c.fillRect(0, 0, M, M);
      c.fillStyle = '#fff'; c.fillRect(ox, oy, rw, rh);
      const zc = ['#2f9e44', '#f08c00', '#e03131', '#9c36b5'];
      a.zones.forEach((r, i) => {
        c.lineWidth = i === a.zones.length - 1 ? 2 : 1; c.strokeStyle = a.zones.length === 2 ? ['#2f9e44', '#e03131'][i] : zc[i];
        c.beginPath(); c.arc(M / 2, M / 2, r * perUnit, 0, Math.PI * 2); c.stroke();
      });
      c.fillStyle = '#adb5bd'; c.beginPath(); c.arc(M / 2, M / 2, 3, 0, Math.PI * 2); c.fill();

      const stats = [];
      if (!S.d?.calibration?.matrix || !S.d.frames) {
        c.fillStyle = '#868e96'; c.font = '20px sans-serif'; c.textAlign = 'center';
        c.fillText(!S.d ? 'Open a video' : !S.d.frames ? 'No tracks yet' : 'Calibrate the arena', M / 2, M / 2 - 30);
        statsEl.replaceChildren(h('div.note', { text: '–' }));
        return;
      }
      if (S.trails) {
        const trail = new Map();
        for (let f = Math.max(0, stage.frame - TRAIL_FRAMES); f <= stage.frame; f++) {
          for (const [id, , , , , mx, my, , inside] of rows(f)) if (inside) (trail.get(id) || trail.set(id, []).get(id)).push([X(mx), Y(my)]);
        }
        for (const [id, pts] of trail) {
          c.strokeStyle = idColor(id); c.globalAlpha = 0.5; c.lineWidth = 2; c.beginPath();
          pts.forEach(([x, y], i) => (i ? c.lineTo(x, y) : c.moveTo(x, y))); c.stroke(); c.globalAlpha = 1;
        }
      }
      for (const [id, , , , , mx, my, dist, inside] of rows()) {
        if (inside) {
          c.fillStyle = idColor(id); c.beginPath(); c.arc(X(mx), Y(my), 9, 0, Math.PI * 2); c.fill();
          c.strokeStyle = '#000'; c.lineWidth = 1; c.stroke();
          c.fillStyle = '#000'; c.font = '600 14px sans-serif'; c.textAlign = 'left'; c.fillText(String(id), X(mx) + 12, Y(my) + 5);
          stats.push([id, dist]);
        } else if (S.showOff && mx >= -10 && mx <= M + 10 && my >= -10 && my <= M + 10) {
          c.fillStyle = '#adb5bd'; c.beginPath(); c.arc(X(mx), Y(my), 6, 0, Math.PI * 2); c.fill();
        }
      }
      statsEl.replaceChildren(...(stats.length
        ? stats.sort((x, y) => x[0] - y[0]).map(([id, dist]) => h('div.td-stat', {},
          h('span.td-dot', { style: { background: idColor(id) } }), h('span', { text: `ID ${id}` }),
          h('span.mono', { text: `${num(dist.toFixed(2))} ${a.unit}` }),
          h('span.note', { text: zoneLabel(dist) })))
        : [h('div.note', { text: 'Nobody inside the arena this frame' })]));
    }

    // ------------------------------------------------------------------
    // Tool instance
    // ------------------------------------------------------------------
    return {
      onShow() { stage.layout(); drawMap(); },
      onHide() { stage.pause(); },
      /** @param {KeyboardEvent} e */
      onKey(e) {
        const k = e.key;
        if (S.calibrating && k === 'Escape') { stopCalibration(); return; }
        if (S.calibrating && k === 'Backspace') { S.points.pop(); updateCalUI(); stage.redraw(); e.preventDefault(); return; }
        if (k === 'ArrowRight' || k === 'ArrowLeft') { stage.step((k === 'ArrowRight' ? 1 : -1) * (e.shiftKey ? 10 : 1)); e.preventDefault(); }
        else if (k === ' ') { if (!S.calibrating) { stage.togglePlay(); transport.update(); } e.preventDefault(); }
        else if (k === 'Home') stage.source && stage.source.seek(0);
        else if (k === 'End') stage.source && stage.source.seek(stage.source.count - 1);
        else if (k === 'r' || k === 'R') stage.resetView();
      },
    };
  },
};
