/**
 * limbs.js – Limb Measurement tool (port of RevampedLimbCollection).
 *
 * Frames come from Python (FrameSource), so the image you see is the exact
 * frame the pose model ran on. If the suite already pose-tracked the whole
 * video, those keypoints are used and no model runs ("Detect live instead"
 * switches back). The measurement method is shared with the Pose Viewer
 * (backend/measure.py) and both save into the same "Save to" folder.
 *
 * Click a fighter to select them (nearest keypoint centroid, as the original), step with A/D or the arrows, press S
 * to save: a small form asks for name and height (cm) and Python writes the
 * measurement JSON in the original format.
 *
 * Drawing matches the original: target in green (thick) with a magenta
 * nose -> mid-ankle reference line and "Ref H" label, everyone else in red.
 */
import * as api from '../api.js';
import { h, guard, toast, pickFile, EXT, formDialog, confirmDialog, DATA_DIR, measureOutRoot, setMeasureOutRoot } from '../ui.js';
import { Stage, Transport, FrameSource } from '../stage.js';
import { drawLabel, COCO17_EDGES } from '../skeleton.js';

const GREEN = '#22dd44', RED = '#ff3b3b', MAGENTA = '#ff00ff';

/**
 * Mean of the valid (x > 0 and y > 0) keypoints, as the original selection used.
 * @param {number[][]} k - Keypoints.
 * @returns {number[]|null} [x, y].
 */
function centroid(k) {
  const v = k.filter((p) => p[0] > 0 && p[1] > 0);
  if (!v.length) return null;
  return [v.reduce((s, p) => s + p[0], 0) / v.length, v.reduce((s, p) => s + p[1], 0) / v.length];
}

export default {
  id: 'limbs',
  title: 'Limb Measurement',
  tasks: ['pose'],

  /**
   * Build the tool UI.
   * @param {HTMLElement} root - Container.
   * @param {{getModel:()=>string}} ctx - Shell context.
   * @returns {Object} Tool instance.
   */
  create(root, ctx) {
    // ------------------------------------------------------------------
    // State
    // ------------------------------------------------------------------
    const S = {
      video: null,           // /api/video/info
      dets: [],              // detections for the displayed frame
      detsFrame: null,       // frame those detections belong to
      detSource: 'auto',     // 'auto' (tracking file) or 'live', as used for the shown detections
      model: '',             // model they came from
      selected: null,        // detection index (per-frame ID, as the original)
      follow: false,         // re-select the nearest fighter after moving
      lastCentroid: null,
      status: 'Ready',
      fighter: localStorage.getItem('jvs.limbs.fighter') || '',
      height: Number(localStorage.getItem('jvs.limbs.height')) || 180,
      saved: [],
      reqId: 0,
      outRoot: measureOutRoot(),   // shared with Pose Viewer; '' = the suite's data/limbs
      tracked: null,               // complete pose tracking for this video (/api/limbs/source), or null
      forceLive: false,            // run the model even when tracking exists
    };

    // ------------------------------------------------------------------
    // Layout
    // ------------------------------------------------------------------
    const side = h('div.side');
    const stageEl = h('div');
    const transportEl = h('div');
    root.append(side, h('div.workspace', {}, stageEl, transportEl));

    const stage = new Stage(stageEl, {
      onDraw: draw,
      // While playing, the source's gate runs detection on each frame (see openVideo).
      onFrame: (f) => { transport.update(); if (!stage.source?.playing) scheduleDetect(f); },
      onPointerDown: ({ x, y, button }) => { if (button === 0) selectAt(x, y); },
    }, '');
    const transport = new Transport(transportEl, stage);
    stage.setEmpty(h('div', { text: 'Open a video to measure subjects (judo: athletes).', style: { fontSize: '14px' } }),
      h('button.btn.primary', { text: 'Open video…', onclick: () => openVideo() }));

    // ------------------------------------------------------------------
    // Side panel (same sections as the original OpenCV sidebar)
    // ------------------------------------------------------------------
    const info = h('div.kv');
    const stateEl = h('div.kv');
    const statusEl = h('div.limb-status');
    const savedEl = h('div.limb-saved');
    const followChk = h('input', { type: 'checkbox', onchange: () => { S.follow = followChk.checked; } });
    const outEl = h('div.path');
    const sourceEl = h('div.note');
    const liveChk = h('input', { type: 'checkbox', onchange: () => { S.forceLive = liveChk.checked; renderSource(); S.detsFrame = null; S.selected = null; scheduleDetect(stage.frame); } });
    const liveRow = h('label.row', { hidden: true, title: 'Run the pose model on each frame instead of using the earlier tracking' }, liveChk, 'Detect live instead');

    side.append(
      h('h4', { text: 'Measurement tool' }),
      h('div.stack', {}, h('button.btn', { text: 'Open video…', onclick: () => openVideo() })),
      info,
      h('h4', { text: 'Detections' }), sourceEl, liveRow,
      h('h4', { text: 'Controls' }),
      h('div.kv.mono', {},
        h('span', { text: '[A] / [←]' }), h('span', { text: 'Prev frame' }),
        h('span', { text: '[D] / [→]' }), h('span', { text: 'Next frame' }),
        h('span', { text: 'Shift' }), h('span', { text: '±10 frames' }),
        h('span', { text: '[Click]' }), h('span', { text: 'Select subject' }),
        h('span', { text: '[S]' }), h('span', { text: 'Save JSON' }),
        h('span', { text: '[Esc]' }), h('span', { text: 'Clear selection' })),
      h('label.row', { title: 'Live detection IDs are per-frame indices, so a subject can get a different ID after moving. With this on, the nearest subject to the previous selection is selected automatically.' },
        followChk, 'Follow selected subject between frames'),
      h('h4', { text: 'Current state' }), stateEl,
      h('h4', { text: 'Status' }), statusEl,
      h('div.row', {}, h('button.btn.primary', { text: 'Save measurement (S)', onclick: () => save() })),
      h('h4', { text: 'Save to' }), outEl,
      h('div.row', {},
        h('button.btn.small', { text: 'Change folder…', onclick: () => chooseOutRoot() }),
        h('button.btn.small', { text: 'Use suite folder', title: 'Save into JudoVisionSuite/data/limbs', onclick: () => setOutRoot('') })),
      h('div.note', { text: 'Each measurement is saved as <Subject_Name>/<video>_frame_<n>.json inside this folder (one folder per subject, e.g. per athlete). Pose Viewer saves to the same folder.' }),
      h('h4', { text: 'Saved for this video' }), savedEl);

    // ------------------------------------------------------------------
    // Loading / detection
    // ------------------------------------------------------------------

    /** Pick a video and show its first frame. */
    async function openVideo() {
      const vp = await pickFile({ title: 'Video to measure', exts: EXT.video, memoryKey: 'video' });
      if (!vp) return;
      const v = await guard(() => api.get('/api/video/info', { path: vp }));
      if (!v) return;
      S.video = v; S.dets = []; S.detsFrame = null; S.selected = null; S.lastCentroid = null;
      const t = await guard(() => api.post('/api/limbs/source', { video_path: vp }));
      S.tracked = t?.tracked || null; S.forceLive = false; liveChk.checked = false;
      renderSource();
      info.replaceChildren(h('span', { text: 'Video' }), h('span.path', { text: v.name, title: v.path }),
        h('span', { text: 'Frames' }), h('span', { text: `${v.frame_count} · ${v.fps.toFixed(2)} fps` }));
      const src = new FrameSource(v, 92);
      // Play waits for each frame's detections before showing the next one,
      // so skeletons are drawn on every frame (the original ran the model per frame too).
      src.gate = (f) => { clearTimeout(detectTimer); return detect(f); };
      stage.setSource(src, 0);
      setStatus('Ready');
      refreshSaved();
    }

    let detectTimer = null;
    /**
     * Ask Python for detections on a frame shortly after it is displayed
     * (debounced so fast scrubbing does not queue hundreds of inferences).
     * Used when paused; during playback the FrameSource gate calls ``detect``.
     * @param {number} f - Frame index.
     */
    function scheduleDetect(f) {
      clearTimeout(detectTimer);
      detectTimer = setTimeout(() => detect(f), 60);
    }

    /**
     * Run (cached) inference on frame f and draw it.
     * @param {number} f - Frame index.
     * @returns {Promise<void>} Settles once the result is drawn (or dropped).
     */
    async function detect(f) {
      const live = useLive();
      const model = ctx.getModel();
      if (live && !model) { setStatus('Pick a pose model in the top bar'); return; }
      const id = ++S.reqId;
      const prev = S.lastCentroid;
      const tag = live ? model : 'tracked';
      if (live && S.model !== tag) setStatus(`Loading ${model} (first frame takes a few seconds)…`);
      const res = await guard(() => api.post('/api/limbs/detect', { video_path: S.video.path, frame: f, model: model || null, source: live ? 'live' : 'auto' }));
      if (!res || id !== S.reqId || res.frame !== stage.frame) return;   // a newer frame is showing
      if (S.model !== tag) setStatus('Ready');
      S.dets = res.detections; S.detsFrame = res.frame; S.model = tag; S.detSource = live ? 'live' : 'auto';
      if (S.follow && prev) {
        // Re-pick the detection nearest the previous selection's centroid.
        let best = null, bestD = Infinity;
        for (const d of S.dets) { const c = centroid(d.k); if (c) { const dd = Math.hypot(c[0] - prev[0], c[1] - prev[1]); if (dd < bestD) { bestD = dd; best = d.id; } } }
        S.selected = best;
      }
      const sel = S.dets[S.selected];
      if (sel) S.lastCentroid = centroid(sel.k);
      renderState(); stage.redraw();
    }

    /**
     * Select the fighter nearest to a click (no distance limit, as the original).
     * @param {number} x - Image x.
     * @param {number} y - Image y.
     */
    function selectAt(x, y) {
      if (!S.dets.length) return;
      let best = null, bestD = Infinity;
      for (const d of S.dets) {
        const c = centroid(d.k); if (!c) continue;
        const dd = Math.hypot(c[0] - x, c[1] - y);
        if (dd < bestD) { bestD = dd; best = d; }
      }
      if (!best) return;
      S.selected = best.id; S.lastCentroid = centroid(best.k);
      setStatus(`Selected ID: ${best.id}`);
      stage.redraw();
    }

    // ------------------------------------------------------------------
    // Drawing
    // ------------------------------------------------------------------

    /**
     * Skeletons (target green / others red), IDs, reference line.
     * @param {CanvasRenderingContext2D} c - Image-space context.
     * @param {{scale:number, frame:number}} view - View.
     */
    function draw(c, { scale, frame }) {
      if (S.detsFrame !== frame) return;   // detections not ready for this frame yet
      for (const d of S.dets) {
        const isT = d.id === S.selected;
        const color = isT ? GREEN : RED;
        c.save(); c.strokeStyle = color; c.lineWidth = (isT ? 3 : 1.25) / scale; c.lineCap = 'round';
        c.beginPath();
        for (const [a, b] of COCO17_EDGES) {
          const A = d.k[a], B = d.k[b];
          if (!(A[0] === 0 && A[1] === 0) && !(B[0] === 0 && B[1] === 0)) { c.moveTo(A[0], A[1]); c.lineTo(B[0], B[1]); }
        }
        c.stroke(); c.restore();
        const head = d.k[0];
        if (!(head[0] === 0 && head[1] === 0)) drawLabel(c, `ID: ${d.id}`, head[0] - 20 / scale, head[1] - 20 / scale, color, scale, 15);
        if (isT && d.ref) {
          const [hx, hy] = d.ref.head, [bx, by] = d.ref.base;
          c.save(); c.strokeStyle = MAGENTA; c.fillStyle = MAGENTA; c.lineWidth = 2 / scale;
          c.beginPath(); c.moveTo(hx, hy); c.lineTo(bx, by); c.stroke();
          c.beginPath(); c.arc(bx, by, 4 / scale, 0, Math.PI * 2); c.fill(); c.restore();
          drawLabel(c, `Ref H: ${d.ref.px.toFixed(1)} px`, (hx + bx) / 2 + 15 / scale, (hy + by) / 2, MAGENTA, scale, 14);
        }
      }
    }

    /** Refresh the "Current state" box. */
    function renderState() {
      const total = S.video ? S.video.frame_count - 1 : 0;
      const ok = S.selected !== null && S.dets[S.selected];
      stateEl.replaceChildren(
        h('span', { text: 'Frame' }), h('span', { text: `${stage.frame} / ${total}` }),
        h('span', { text: 'Target ID' }), h('span', { text: S.selected === null ? 'None' : `${S.selected}${ok ? '' : ' (not on this frame)'}`, style: { color: ok ? GREEN : RED } }),
        h('span', { text: 'People in frame' }), h('span', { text: S.detsFrame === stage.frame ? String(S.dets.length) : '…' }),
        h('span', { text: 'Ref height' }), h('span', { text: ok && S.dets[S.selected].ref ? `${S.dets[S.selected].ref.px.toFixed(1)} px` : '–' }));
    }

    /** @param {string} msg - Status line text. */
    function setStatus(msg) { S.status = msg; statusEl.textContent = msg; renderState(); }

    // ------------------------------------------------------------------
    // Saving
    // ------------------------------------------------------------------

    /** Ask for name + height, then save in Python (asks before overwriting). */
    async function save() {
      if (!S.video) return;
      if (S.selected === null) { setStatus('Select a subject first!'); toast('Select a subject first (click on them).', 'warn'); return; }
      if (S.detsFrame !== stage.frame || !S.dets[S.selected]) { setStatus('Selected ID is not on this frame'); toast('The selected ID is not on this frame; click the subject again.', 'warn'); return; }
      const frame = stage.frame, target = S.selected, source = S.detSource;
      const model = source === 'live' ? S.model : null;
      const form = await formDialog(`Save measurement · frame ${frame} · ID ${target}`, [
        { key: 'fighter', label: 'Subject name', value: S.fighter },
        { key: 'height', label: 'Height (cm)', type: 'number', value: S.height, min: 50, max: 300 },
      ], 'Save');
      if (!form) return;
      if (!form.fighter) { toast('Enter the subject name.', 'warn'); return; }
      S.fighter = form.fighter; S.height = form.height;
      localStorage.setItem('jvs.limbs.fighter', S.fighter); localStorage.setItem('jvs.limbs.height', String(S.height));
      const body = { video_path: S.video.path, frame, model, target_id: target, fighter_name: S.fighter, height_cm: S.height, out_root: S.outRoot || null, source };
      let res = await guard(() => api.post('/api/limbs/save', body));
      if (res?.exists) {
        if (!(await confirmDialog('Replace measurement?', `${S.fighter} already has a measurement for frame ${frame} of this video. Replace it?`, 'Replace', true))) return;
        res = await guard(() => api.post('/api/limbs/save', { ...body, overwrite: true }));
      }
      if (!res) { setStatus('Error: not saved'); return; }
      setStatus(`Saved: ${S.fighter} (frame ${frame})`);
      toast(`Saved ${res.path.split('/').slice(-2).join('/')}`, 'ok');
      refreshSaved();
    }

    /** Reload the list of measurements saved for this video. */
    async function refreshSaved() {
      const r = await guard(() => api.post('/api/limbs/saved', { video_path: S.video.path, out_root: S.outRoot || null }));
      if (!r) return;
      savedEl.replaceChildren(
        h('div.path', { text: r.root }),
        ...(r.items.length ? r.items.map((it) => h('div.limb-saved-item', { title: it.path, onclick: () => stage.seekFrame(it.frame) },
          h('span.mono', { text: `#${it.frame}` }), h('span', { text: it.fighter }), h('span.muted', { text: `ID ${it.target_id} · ${it.height_cm} cm` })))
          : [h('div.note', { text: 'Nothing saved for this video yet.' })]),
        h('div.note', { text: Object.keys(r.fighters).length ? `All subjects: ${Object.entries(r.fighters).map(([f, n]) => `${f} (${n})`).join(', ')}` : '' }));
    }

    /** True when this frame's people come from the live model (no complete tracking, or forced). */
    function useLive() { return !S.tracked || S.forceLive; }

    /** Say where the detections come from. */
    function renderSource() {
      liveRow.hidden = !S.tracked;
      if (!S.video) { sourceEl.textContent = ''; return; }
      if (useLive()) {
        sourceEl.textContent = `Live: the pose model in the top bar (${ctx.getModel() || 'none chosen'}) runs on each frame. IDs are per-frame detection numbers.`;
      } else {
        const t = S.tracked;
        sourceEl.textContent = `Using pose tracking from ${t.created || 'an earlier run'}${t.model ? ` (${t.model})` : ''}: no model runs. IDs are tracker IDs and stay the same across frames.`;
      }
    }

    /** Show the folder measurements are saved into. */
    function renderOutRoot() {
      outEl.textContent = S.outRoot || `${DATA_DIR}/limbs (suite folder)`;
    }

    /**
     * Change where measurements are saved (remembered between sessions).
     * @param {string} root - Folder path, or '' for the suite's data/limbs.
     */
    function setOutRoot(root) {
      S.outRoot = root;
      setMeasureOutRoot(root);   // shared with Pose Viewer
      renderOutRoot();
      if (S.video) refreshSaved();
    }

    /** Pick a folder to save measurements into. */
    async function chooseOutRoot() {
      const p = await pickFile({ title: 'Folder to save limb measurements in', folder: true, memoryKey: 'limbsOut', startDir: S.outRoot || `${DATA_DIR}/limbs` });
      if (p) { setOutRoot(p); toast(`Measurements will be saved in ${p}`, 'ok'); }
    }

    renderOutRoot();
    renderState(); setStatus('Open a video to start');

    // ------------------------------------------------------------------
    // Tool instance
    // ------------------------------------------------------------------
    return {
      onShow() {
        stage.layout();
        // The Save to folder is shared with Pose Viewer and may have changed there.
        if (S.outRoot !== measureOutRoot()) { S.outRoot = measureOutRoot(); renderOutRoot(); if (S.video) refreshSaved(); }
      },
      onHide() { stage.pause(); },
      /** Re-run detection with the newly chosen model. */
      onModelChange() { if (S.video) { renderSource(); if (useLive()) { S.detsFrame = null; scheduleDetect(stage.frame); } } },
      /** @param {KeyboardEvent} e */
      onKey(e) {
        if (!S.video) return;
        const k = e.key.toLowerCase();
        const n = e.shiftKey ? 10 : 1;
        if (k === 'a' || k === 'arrowleft') { stage.step(-n); e.preventDefault(); }
        else if (k === 'd' || k === 'arrowright') { stage.step(n); e.preventDefault(); }
        else if (k === 's') { e.preventDefault(); save(); }
        else if (k === 'escape') { S.selected = null; S.lastCentroid = null; setStatus('Ready'); stage.redraw(); }
        else if (k === ' ') { stage.togglePlay(); transport.update(); e.preventDefault(); }
        else if (k === 'home') stage.source.seek(0);
        else if (k === 'end') stage.source.seek(stage.source.count - 1);
        else if (k === 'r') stage.resetView();
      },
    };
  },
};
