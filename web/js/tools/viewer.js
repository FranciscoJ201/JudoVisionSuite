/**
 * viewer.js – Pose Viewer tool.
 *
 * One viewer for everything the old 2dTrack / Scan2d PoseViewer2D, the
 * Qc_MartialArts_NN readers (single / two-person / 3D) and the matplotlib 3D
 * player did:
 *  - run YOLO pose tracking on a video (Python job) or open an existing JSON
 *    (2dTrack YOLO format or AlphaPose 2D/3D, detected automatically)
 *  - skeletons over the real video, or on a blank canvas like the old plots
 *  - target ID (click a skeleton), limb highlight, custom A–B line,
 *    limb measurement in cm with the suite's single method (RevampedLimbCollection,
 *    shared with the Limb Measurement tab, saved into the same "Save to" folder)
 *  - two-person distance, AlphaPose ID repair, frame-range export,
 *    overlay MP4 render, and a rotatable 3D view for AlphaPose-3D data.
 *
 * All computation that produces files happens in Python (backend/tools/pose_viewer.py).
 */
import * as api from '../api.js';
import { h, guard, toast, pickFile, runJob, EXT, basename, saveAs, DATA_DIR, choiceDialog, trackingSummary, formDialog,
  confirmDialog, measureOutRoot, setMeasureOutRoot, measureReference } from '../ui.js';
import { Stage, Transport, VideoSource, FrameSource, BlankSource } from '../stage.js';
import { idColor, drawSkeleton, drawLabel, kpOk, LIMB_SEGMENTS, TAB10, KEYPOINT_NAMES } from '../skeleton.js';
import { Viewer3D } from './viewer3d.js';

/**
 * Centre used for two-person distance (ported from Qc reader.get_center):
 * hip midpoint if both hips are visible, otherwise the nose.
 * @param {number[][]} k - Keypoints.
 * @param {number} minConf - Visibility threshold.
 * @returns {number[]|null} [x, y] or null.
 */
function bodyCenter(k, minConf) {
  if (kpOk(k[11], minConf) && kpOk(k[12], minConf)) return [(k[11][0] + k[12][0]) / 2, (k[11][1] + k[12][1]) / 2];
  return kpOk(k[0], minConf) ? [k[0][0], k[0][1]] : null;
}

/**
 * Mean position of a person's visible joints.
 * @param {number[][]} k - Keypoints.
 * @param {number} minConf - Visibility threshold.
 * @returns {number[]|null} [x, y] or null.
 */
function centroid(k, minConf) {
  const v = k.filter((p) => kpOk(p, minConf));
  if (!v.length) return null;
  return [v.reduce((s, p) => s + p[0], 0) / v.length, v.reduce((s, p) => s + p[1], 0) / v.length];
}

export default {
  id: 'viewer',
  title: 'Pose Viewer',
  tasks: ['pose'],

  /**
   * Build the tool UI.
   * @param {HTMLElement} root - Container for the tool.
   * @param {{getModel:()=>string}} ctx - Shell context.
   * @returns {Object} Tool instance (onKey, onShow).
   */
  create(root, ctx) {
    // ------------------------------------------------------------------
    // State
    // ------------------------------------------------------------------
    const S = {
      data: null,            // result of /api/pose/load
      byFrame: new Map(),    // frame -> persons
      video: null,           // /api/video/info result
      background: 'video',   // 'video' | 'blank'
      mode: '2d',            // '2d' | '3d'
      minConf: 0.3, showIds: true, showBoxes: false, onlyTarget: false,
      targetId: null, showLimbs: false, pointA: 0, pointB: 15,
      heightCm: Number(localStorage.getItem('jvs.limbs.height')) || 180,   // shared with Limb Measurement
      distOn: false, distA: null, distB: null,
      lastOutput: null,
    };

    // ------------------------------------------------------------------
    // Layout: side panel | (stage + 3D canvas) + transport
    // ------------------------------------------------------------------
    const side = h('div.side');
    const stageEl = h('div');
    const canvas3d = h('canvas', { hidden: true, style: { position: 'absolute', inset: '0', width: '100%', height: '100%' } });
    const transportEl = h('div');
    const workspace = h('div.workspace', {}, stageEl, transportEl);
    root.append(side, workspace);

    const stage = new Stage(stageEl, {
      onDraw: draw2d,
      onFrame: () => { transport.update(); updateFrameInfo(); updateScaleInfo(); if (S.mode === '3d') update3d(); },
      onPointerDown: ({ x, y, button }) => { if (button === 0) selectAt(x, y); },
    }, '');
    stageEl.append(canvas3d);
    const transport = new Transport(transportEl, stage);
    const v3d = new Viewer3D(canvas3d);
    stage.setEmpty(
      h('div', { text: 'Run pose tracking on a video, or open an existing pose JSON.', style: { fontSize: '14px' } }),
      h('div', { style: { display: 'flex', gap: '8px' } },
        h('button.btn.primary', { text: 'Run pose on video…', onclick: () => runPose() }),
        h('button.btn', { text: 'Open pose JSON…', onclick: () => openJson() })),
      h('div.note', { text: 'Opens pose tracking JSON made by the suite.' }));

    // ------------------------------------------------------------------
    // Side panel controls
    // ------------------------------------------------------------------
    const progress = h('div.note.mono');
    const fileInfo = h('div.kv');
    const confInput = h('input', { type: 'number', value: 0.3, min: 0.05, max: 0.95, step: 0.05, title: 'Detection confidence for tracking' });
    // Repair IDs and 3D view only apply to some file types; they stay hidden unless the loaded file supports them.
    const repairBtn = h('button.btn', { text: 'Repair IDs', hidden: true, title: 'Fix IDs that swap between people', onclick: () => repair() });

    const bgSelect = h('select', { onchange: () => { S.background = bgSelect.value; rebuildSource(); } },
      h('option', { value: 'video', text: 'Video' }), h('option', { value: 'blank', text: 'Blank canvas (old plot look)' }));
    const modeBtn3d = h('button.btn.small', { text: '3D view', disabled: true, onclick: () => setMode(S.mode === '3d' ? '2d' : '3d') });
    const view3dRow = h('div.row', { hidden: true }, modeBtn3d, h('span.note', { text: 'drag to rotate, R to reset' }));
    const confSlider = h('input', { type: 'range', min: 0, max: 1, step: 0.05, value: S.minConf });
    const confVal = h('span.mono', { text: S.minConf.toFixed(2) });
    confSlider.oninput = () => { S.minConf = Number(confSlider.value); confVal.textContent = S.minConf.toFixed(2); stage.redraw(); };
    const chk = (label, key, title) => {
      const c = h('input', { type: 'checkbox', checked: S[key], onchange: () => { S[key] = c.checked; stage.redraw(); } });
      return h('label.row', { title }, c, label);
    };

    const targetSelect = h('select', { onchange: () => setTarget(targetSelect.value === '' ? null : Number(targetSelect.value)) });
    const fighterInput = h('input', { type: 'text', placeholder: 'Subject name (judo: athlete; mice: animal ID)', value: localStorage.getItem('jvs.limbs.fighter') || '' });
    const heightInput = h('input', { type: 'number', value: S.heightCm, min: 50, max: 300, step: 0.5, title: 'Subject height in cm (standing height, nose to feet reference)' });
    heightInput.oninput = () => { const v = Number(heightInput.value); if (v >= 50 && v <= 300) { S.heightCm = v; stage.redraw(); updateScaleInfo(); } };
    const scaleInfo = h('div.note');
    const outRootEl = h('div.path');
    const pointsInput = h('input', { type: 'text', value: '0,15', style: { width: '70px' }, title: 'Keypoint indices A,B for the custom line' });
    pointsInput.onchange = () => {
      const [a, b] = pointsInput.value.split(',').map((x) => parseInt(x.trim(), 10));
      if ([a, b].every((n) => Number.isInteger(n) && n >= 0 && n < 17)) { S.pointA = a; S.pointB = b; stage.redraw(); }
      else { toast('Points must be two keypoint indices 0–16, e.g. 0,15', 'warn'); pointsInput.value = `${S.pointA},${S.pointB}`; }
    };
    const limbsBtn = h('button.btn.small', { text: 'Toggle limbs', onclick: () => { S.showLimbs = !S.showLimbs; limbsBtn.classList.toggle('active', S.showLimbs); stage.redraw(); } });

    const distChk = h('input', { type: 'checkbox', onchange: () => { S.distOn = distChk.checked; stage.redraw(); } });
    const distA = h('select', { onchange: () => { S.distA = Number(distA.value); stage.redraw(); } });
    const distB = h('select', { onchange: () => { S.distB = Number(distB.value); stage.redraw(); } });

    const startInput = h('input', { type: 'number', value: 0, min: 0, step: 1 });
    const endInput = h('input', { type: 'number', value: 0, min: 0, step: 1 });
    const onlyIdsChk = h('input', { type: 'checkbox' });
    const outputEl = h('div.note');
    const frameInfo = h('div.kv');

    side.append(
      h('h4', { text: 'Data' }),
      h('div.stack', {},
        h('button.btn.primary', { text: 'Run pose tracking on video…', onclick: () => runPose() }),
        h('div.row', {}, h('label', { text: 'conf' }), confInput, h('span.note', { text: 'uses the pose model picked in the top bar' })),
        h('button.btn', { text: 'Open pose JSON…', onclick: () => openJson() }),
        h('button.btn', { text: 'Attach / change video…', onclick: () => attachVideo() }),
        repairBtn),
      progress, fileInfo,

      h('h4', { text: 'Display' }),
      h('div.row', {}, h('label', { text: 'Background' }), bgSelect),
      h('div.row', {}, h('label', { text: 'Min joint conf' }), confSlider, confVal),
      chk('Show IDs', 'showIds'), chk('Show boxes', 'showBoxes'),
      chk('Only show target', 'onlyTarget', 'Hide everyone except the target ID'),
      view3dRow,

      h('h4', { text: 'Target & measurement' }),
      h('div.row', {}, h('label', { text: 'Target ID' }), targetSelect, h('span.note', { text: 'or click a skeleton' })),
      h('div.field', {}, h('span', { text: 'Subject name' }), fighterInput),
      h('div.row', {}, h('label', { text: 'Height (cm)' }), heightInput),
      scaleInfo,
      h('div.row', {}, h('label', { text: 'Line A,B' }), pointsInput, limbsBtn),
      h('div.note', { text: 'Keypoints: ' + KEYPOINT_NAMES.map((n, i) => `${i} ${n}`).join(', ') }),
      h('div.row', {}, h('button.btn.primary', { text: 'Save measurement (S)', onclick: () => saveMeasurement() })),
      h('div.note', { text: 'Same method as Limb Measurement: scale from nose → ankle midpoint on this frame, lengths in cm.' }),
      h('div.row', {}, h('span.muted', { text: 'Save to' }),
        h('button.btn.small', { text: 'Change folder…', onclick: () => chooseOutRoot() }),
        h('button.btn.small', { text: 'Use suite folder', onclick: () => { setMeasureOutRoot(''); renderOutRoot(); } })),
      outRootEl,

      h('h4', { text: 'Two-person distance' }),
      h('label.row', {}, distChk, 'Show distance between'),
      h('div.row', {}, distA, h('span', { text: 'and' }), distB),

      h('h4', { text: 'Export' }),
      h('div.row', {}, h('label', { text: 'Start' }), startInput,
        h('button.btn.small', { text: '= current', onclick: () => { startInput.value = stage.frame; } })),
      h('div.row', {}, h('label', { text: 'End' }), endInput,
        h('button.btn.small', { text: '= current', onclick: () => { endInput.value = stage.frame; } })),
      h('label.row', {}, onlyIdsChk, 'Only the target ID'),
      h('div.stack', {},
        h('button.btn', { text: 'Export frame range (JSON)', onclick: () => exportRange() }),
        h('button.btn', { text: 'Render overlay MP4', onclick: () => render() })),
      outputEl,

      h('h4', { text: 'Frame' }), frameInfo,
      h('h4', { text: 'Shortcuts' }),
      h('div.note', { html: '←/→ step · Shift+←/→ 10 frames · Space play · Home/End · R reset view · S save measurement<br>Wheel zoom · Alt+drag or middle-drag pan' }));

    // ------------------------------------------------------------------
    // Loading
    // ------------------------------------------------------------------

    /**
     * Ask for a video, then run YOLO pose tracking on it in Python. If the
     * suite already tracked this video, offer to load that instead.
     */
    async function runPose() {
      const model = ctx.getModel();
      const vp = await pickFile({ title: 'Video (or image) to run pose tracking on', exts: [...EXT.video, ...EXT.image], memoryKey: 'video' });
      if (!vp) return;
      const prev = await guard(() => api.post('/api/pose/previous', { video_path: vp }));
      if (prev?.exists) {
        const m = prev.meta || {};
        const lines = [trackingSummary(m, m.frame_count ? `${m.frame_count} frames` : '')];
        if (!prev.same_video) lines.push(`Note: that file was made from ${m.video_path}, a video with the same name.`);
        if (model && m.model && model !== m.model) lines.push(`The model chosen in the top bar is ${model}.`);
        lines.push('', 'Load the previous result, or track the video again (this replaces it)?');
        const pick = await choiceDialog('Video already tracked', lines.join('\n'), [
          { key: 'retrack', text: 'Re-track', kind: 'danger' },
          { key: 'load', text: 'Load previous', kind: 'primary' },
        ]);
        if (!pick) return;
        if (pick === 'load') { await loadJson(prev.json_path, vp); return; }
      }
      if (!model) { toast('Pick a pose model in the top bar first.', 'warn'); return; }
      const res = await runJob(api.post('/api/pose/track', { video_path: vp, model, conf: Number(confInput.value) }), progress);
      if (!res) return;
      toast(`Saved ${res.detections} detections`, 'ok');
      await loadJson(res.json_path, vp);
    }

    /** Ask for a pose JSON and load it. */
    async function openJson() {
      const p = await pickFile({ title: 'Open pose JSON', exts: EXT.json, memoryKey: 'posejson' });
      if (p) await loadJson(p);
    }

    /**
     * Load a pose JSON and (optionally) its video.
     * @param {string} path - JSON path.
     * @param {string} [videoPath] - Video to attach; defaults to the one recorded in the sidecar.
     */
    async function loadJson(path, videoPath = null) {
      progress.textContent = 'Loading…';
      const data = await guard(() => api.post('/api/pose/load', { path }));
      progress.textContent = '';
      if (!data) return;
      S.data = data;
      S.byFrame = new Map(data.frames.map((fr) => [fr.f, fr.p]));
      const ids = data.ids;
      const fill = (sel, val) => sel.replaceChildren(...ids.map((i) => h('option', { value: i, text: `ID ${i}`, selected: i === val })));
      targetSelect.replaceChildren(h('option', { value: '', text: '—' }), ...ids.map((i) => h('option', { value: i, text: `ID ${i}` })));
      // default target: someone actually on the first frame (not just the first ID in the file)
      const firstPeople = data.frames.find((f) => f.p.length)?.p || [];
      S.targetId = firstPeople.length ? firstPeople[0].id : (ids.length ? ids[0] : null); targetSelect.value = S.targetId ?? '';
      S.distA = ids[0] ?? null; S.distB = ids[1] ?? ids[0] ?? null; fill(distA, S.distA); fill(distB, S.distB);
      const frames = data.frames.map((f) => f.f);
      startInput.value = frames[0] ?? 0; endInput.value = frames[frames.length - 1] ?? 0;
      repairBtn.hidden = data.format !== 'alphapose';
      modeBtn3d.disabled = !data.has_3d; view3dRow.hidden = !data.has_3d;
      if (!data.has_3d && S.mode === '3d') setMode('2d');

      const vp = videoPath || data.meta?.video_path;
      S.video = null;
      if (vp) S.video = await guard(() => api.get('/api/video/info', { path: vp })) || null;
      if (vp && !S.video) toast('Recorded video not found; showing blank canvas. Use "Attach video".', 'warn');
      renderFileInfo();
      rebuildSource(frames[0] ?? 0);   // a new file starts at its first frame
      checkVideoMatch();
      toast(`Loaded ${data.format} JSON: ${frames.length} frames, ${ids.length} IDs`, 'ok');
    }

    /** Pick a video to show under the skeletons. */
    async function attachVideo() {
      const vp = await pickFile({ title: 'Video to show under the skeletons', exts: EXT.video, memoryKey: 'video' });
      if (!vp) return;
      const info = await guard(() => api.get('/api/video/info', { path: vp }));
      if (!info) return;
      S.video = info; S.background = 'video'; bgSelect.value = 'video';
      renderFileInfo(); rebuildSource();
      checkVideoMatch();
    }

    /**
     * Warn when the attached video does not look like the one the JSON was
     * made from (different size, or the JSON has frames past the video's end),
     * because the skeletons would then be drawn in the wrong place.
     */
    function checkVideoMatch() {
      if (!S.data || !S.video) return;
      const m = S.data.meta || {};
      const issues = [];
      if (m.width && m.height && (m.width !== S.video.width || m.height !== S.video.height)) {
        issues.push(`the JSON was made on a ${m.width}×${m.height} video, this one is ${S.video.width}×${S.video.height}`);
      } else if (!m.width && (S.data.extent.w / 1.1 > S.video.width * 1.05 || S.data.extent.h / 1.1 > S.video.height * 1.05)) {   // extent = max keypoint × 1.1
        issues.push(`keypoints reach ${Math.round(S.data.extent.w / 1.1)}×${Math.round(S.data.extent.h / 1.1)} px but the video is ${S.video.width}×${S.video.height}`);
      }
      const lastFrame = S.data.frames.length ? S.data.frames[S.data.frames.length - 1].f : 0;
      if (lastFrame >= S.video.frame_count) issues.push(`the JSON goes to frame ${lastFrame} but the video has ${S.video.frame_count} frames`);
      if (issues.length) toast(`This video may not match the JSON: ${issues.join('; ')}.`, 'warn', 9000);
    }

    /**
     * Build the right frame source for the current data / video / background.
     * @param {number|null} [startFrame] - Frame to show; default keeps the current frame.
     */
    function rebuildSource(startFrame = null) {
      const keep = startFrame !== null ? startFrame : (stage.source ? stage.frame : null);
      // Keep the Background dropdown truthful: "Video" only exists once a video is attached.
      bgSelect.options[0].disabled = !S.video;
      bgSelect.value = S.video && S.background === 'video' ? 'video' : 'blank';
      if (S.video && S.background === 'video') {
        const src = new VideoSource(S.video, () => {
          toast('Chrome cannot decode this video; switching to exact frames from Python.', 'warn');
          stage.setSource(new FrameSource(S.video), stage.frame);
          transport.update();
        });
        stage.setSource(src, keep);
      } else if (S.data) {
        const frames = S.data.frames.map((f) => f.f);
        const w = S.video?.width || S.data.meta?.width || S.data.extent.w;
        const hh = S.video?.height || S.data.meta?.height || S.data.extent.h;
        stage.setSource(new BlankSource(Math.round(w), Math.round(hh), frames, S.video?.fps || S.data.meta?.fps || 15), keep);
      } else stage.setSource(null);
      transport.update(); updateFrameInfo();
    }

    /** Fill the "Data" info box. */
    function renderFileInfo() {
      const d = S.data;
      fileInfo.replaceChildren(
        h('span', { text: 'JSON' }), h('span.path', { text: d ? basename(d.path) : '–', title: d?.path || '' }),
        h('span', { text: 'Format' }), h('span', { text: d ? `${d.format}${d.has_3d ? ` + 3D (${d.joints3d} joints)` : ''}` : '–' }),
        h('span', { text: 'Frames' }), h('span', { text: d ? String(d.frames.length) : '–' }),
        h('span', { text: 'IDs' }), h('span', { text: d ? d.ids.join(', ') : '–' }),
        h('span', { text: 'Video' }), h('span.path', { text: S.video ? `${S.video.name} (${S.video.fps.toFixed(2)} fps)` : 'none', title: S.video?.path || '' }));
    }

    // ------------------------------------------------------------------
    // Drawing
    // ------------------------------------------------------------------

    /** Persons on the current frame. @returns {Object[]} */
    const persons = () => (S.byFrame.get(stage.frame) || []);
    /** Target person on the current frame. @returns {Object|undefined} */
    const targetPerson = () => persons().find((p) => p.id === S.targetId);
    /**
     * Measurement scale on the current frame (cm per px), from the target's
     * nose → ankle-midpoint reference and the height entered; null if not possible.
     * @returns {number|null}
     */
    const frameScale = () => {
      const ref = measureReference(targetPerson()?.k);
      return ref && ref.px > 1e-6 ? S.heightCm / ref.px : null;
    };
    /** Pixel length -> display string (cm when the target's reference is visible). */
    const fmtLen = (px) => { const sf = frameScale(); return sf ? `${(px * sf).toFixed(1)} cm` : `${px.toFixed(1)} px`; };

    /**
     * Stage draw hook: skeletons, boxes, labels, limbs, A–B line, distance.
     * @param {CanvasRenderingContext2D} c - Context in image coordinates.
     * @param {{scale:number}} view - Current scale.
     */
    function draw2d(c, { scale }) {
      if (!S.data || S.mode === '3d') return;
      const ps = persons();
      for (const p of ps) {
        const isT = p.id === S.targetId;
        if (S.onlyTarget && !isT) continue;
        const color = idColor(p.id);
        if (S.showBoxes && p.b) {
          c.save(); c.strokeStyle = color; c.lineWidth = 1.5 / scale; c.setLineDash([6 / scale, 4 / scale]);
          c.strokeRect(p.b[0], p.b[1], p.b[2] - p.b[0], p.b[3] - p.b[1]); c.restore();
        }
        drawSkeleton(c, p.k, { color, minConf: S.minConf, lineWidth: isT ? 3.5 : 2, radius: isT ? 4 : 3, scale, alpha: isT || S.targetId === null ? 1 : 0.8 });
        if (S.showIds) {
          const anchor = kpOk(p.k[0], S.minConf) ? p.k[0] : (p.b ? [p.b[0], p.b[1]] : centroid(p.k, S.minConf));
          if (anchor) drawLabel(c, `ID:${p.id}${isT ? ' ★' : ''}`, anchor[0], anchor[1] - 12 / scale, color, scale);
        }
      }
      const t = targetPerson();
      if (t) {
        if (S.showLimbs) {
          LIMB_SEGMENTS.forEach(([a, b, name], i) => {
            const A = t.k[a], B = t.k[b];
            if (!kpOk(A, S.minConf) || !kpOk(B, S.minConf)) return;
            c.save(); c.strokeStyle = TAB10[i]; c.lineWidth = 6 / scale; c.lineCap = 'round';
            c.beginPath(); c.moveTo(A[0], A[1]); c.lineTo(B[0], B[1]); c.stroke(); c.restore();
            drawLabel(c, fmtLen(Math.hypot(B[0] - A[0], B[1] - A[1])), (A[0] + B[0]) / 2 + 6 / scale, (A[1] + B[1]) / 2, TAB10[i], scale, 11);
          });
        }
        // Measurement reference (as Limb Measurement): magenta nose → ankle midpoint.
        const ref = measureReference(t.k);
        if (ref) {
          const [hx, hy] = ref.head, [bx, by] = ref.base;
          c.save(); c.strokeStyle = 'magenta'; c.fillStyle = 'magenta'; c.lineWidth = 2 / scale;
          c.beginPath(); c.moveTo(hx, hy); c.lineTo(bx, by); c.stroke();
          c.beginPath(); c.arc(bx, by, 4 / scale, 0, Math.PI * 2); c.fill(); c.restore();
          drawLabel(c, `Ref H: ${ref.px.toFixed(1)} px`, (hx + bx) / 2 + 15 / scale, (hy + by) / 2, 'magenta', scale, 14);
        }
        // Custom A–B line (any two keypoints).
        const A = t.k[S.pointA], B = t.k[S.pointB];
        if (A && B && !(A[0] === 0 && A[1] === 0) && !(B[0] === 0 && B[1] === 0)) {
          c.save(); c.strokeStyle = '#ffd400'; c.lineWidth = 2.5 / scale; c.setLineDash([8 / scale, 5 / scale]);
          c.beginPath(); c.moveTo(A[0], A[1]); c.lineTo(B[0], B[1]); c.stroke(); c.restore();
          drawLabel(c, fmtLen(Math.hypot(B[0] - A[0], B[1] - A[1])), (A[0] + B[0]) / 2 + 8 / scale, (A[1] + B[1]) / 2, '#ffd400', scale);
        }
      }
      if (S.distOn) {
        const pa = ps.find((p) => p.id === S.distA), pb = ps.find((p) => p.id === S.distB);
        const ca = pa && bodyCenter(pa.k, S.minConf), cb = pb && bodyCenter(pb.k, S.minConf);
        if (ca && cb) {
          c.save(); c.strokeStyle = '#fff'; c.lineWidth = 2.5 / scale;
          c.beginPath(); c.moveTo(ca[0], ca[1]); c.lineTo(cb[0], cb[1]); c.stroke(); c.restore();
          drawLabel(c, `dist ${fmtLen(Math.hypot(cb[0] - ca[0], cb[1] - ca[1]))}`, (ca[0] + cb[0]) / 2, (ca[1] + cb[1]) / 2 - 8 / scale, '#fff', scale);
        } else {
          drawLabel(c, `ID ${S.distA} / ${S.distB} missing on this frame`, 10 / scale, 40 / scale, '#ffb547', scale);
        }
      }
    }

    /** Push the target's 3D joints for this frame into the 3D view. */
    function update3d() {
      const t = targetPerson() || persons().find((p) => p.k3);
      v3d.setPose(t?.k3 || null, t ? `Frame ${stage.frame} · ID ${t.id}` : `Frame ${stage.frame}`, t ? idColor(t.id) : undefined);
    }

    /**
     * Switch 2D / 3D view.
     * @param {'2d'|'3d'} m - Mode.
     */
    function setMode(m) {
      S.mode = m;
      canvas3d.hidden = m !== '3d';
      modeBtn3d.classList.toggle('active', m === '3d');
      modeBtn3d.textContent = m === '3d' ? '2D view' : '3D view';
      if (m === '3d') update3d();
      stage.redraw();
    }

    /** Refresh the "Frame" info box. */
    function updateFrameInfo() {
      const ps = persons();
      frameInfo.replaceChildren(
        h('span', { text: 'Frame' }), h('span', { text: String(stage.frame) }),
        h('span', { text: 'People' }), h('span', { text: ps.length ? ps.map((p) => p.id).join(', ') : 'none' }),
        h('span', { text: 'Target' }), h('span', { text: S.targetId === null ? '–' : `ID ${S.targetId}${targetPerson() ? '' : ' (not in frame)'}` }));
    }

    /**
     * Set the target ID.
     * @param {number|null} id - Track id.
     */
    function setTarget(id) {
      S.targetId = id; targetSelect.value = id ?? '';
      updateFrameInfo(); updateScaleInfo(); stage.redraw(); if (S.mode === '3d') update3d();
    }

    /**
     * Select the person whose joint centroid is nearest to a click.
     * @param {number} x - Image x.
     * @param {number} y - Image y.
     */
    function selectAt(x, y) {
      let best = null, bestD = Infinity;
      for (const p of persons()) {
        const c = centroid(p.k, S.minConf);
        if (!c) continue;
        const d = Math.hypot(c[0] - x, c[1] - y);
        if (d < bestD) { bestD = d; best = p; }
      }
      if (best) setTarget(best.id);
    }

    // ------------------------------------------------------------------
    // Python actions
    // ------------------------------------------------------------------

    /** File name of the loaded pose JSON without its extension. */
    const jsonStem = () => basename(S.data.path).replace(/\.[^.]*$/, '');

    /** Show this frame's measurement scale under the height field. */
    function updateScaleInfo() {
      if (!S.data) { scaleInfo.textContent = ''; return; }
      const t = targetPerson();
      const ref = measureReference(t?.k);
      scaleInfo.textContent = !t ? 'Target is not on this frame.'
        : !ref ? 'Nose or ankles not detected on this frame: lengths shown in px.'
          : `Scale ${(S.heightCm / ref.px).toFixed(4)} cm/px (nose → ankle midpoint ${ref.px.toFixed(1)} px, this frame)`;
    }

    /** Show the shared "Save to" folder. */
    function renderOutRoot() { outRootEl.textContent = measureOutRoot() || `${DATA_DIR}/limbs (suite folder)`; }

    /** Pick the folder measurements are saved in (shared with Limb Measurement). */
    async function chooseOutRoot() {
      const p = await pickFile({ title: 'Folder to save limb measurements in', folder: true, memoryKey: 'limbsOut', startDir: measureOutRoot() || `${DATA_DIR}/limbs` });
      if (p) { setMeasureOutRoot(p); renderOutRoot(); toast(`Measurements will be saved in ${p}`, 'ok'); }
    }

    /**
     * Save the target's 8 limb lengths on this frame in cm (shared method,
     * RevampedLimbCollection format) into the shared "Save to" folder.
     */
    async function saveMeasurement() {
      if (!S.data) return;
      if (S.data.format !== 'yolo') { toast('Limb measurement needs a YOLO pose tracking file.', 'warn'); return; }
      if (S.targetId === null || !targetPerson()) { toast('Choose a target that is on this frame (click a skeleton).', 'warn'); return; }
      const frame = stage.frame, target = S.targetId;
      const form = await formDialog(`Save measurement · frame ${frame} · ID ${target}`, [
        { key: 'fighter', label: 'Subject name', value: fighterInput.value.trim() },
        { key: 'height', label: 'Height (cm)', type: 'number', value: S.heightCm, min: 50, max: 300 },
      ], 'Save');
      if (!form) return;
      if (!form.fighter) { toast('Enter the subject name.', 'warn'); return; }
      fighterInput.value = form.fighter; heightInput.value = form.height; S.heightCm = form.height;
      localStorage.setItem('jvs.limbs.fighter', form.fighter); localStorage.setItem('jvs.limbs.height', String(form.height));
      const body = { path: S.data.path, frame, target_id: target, height_cm: form.height, fighter_name: form.fighter,
        video_path: S.video?.path || null, out_root: measureOutRoot() || null };
      let res = await guard(() => api.post('/api/pose/save_measurement', body));
      if (res?.exists) {
        if (!(await confirmDialog('Replace measurement?', `${form.fighter} already has a measurement for frame ${frame} of this video. Replace it?`, 'Replace', true))) return;
        res = await guard(() => api.post('/api/pose/save_measurement', { ...body, overwrite: true }));
      }
      if (res) { showOutput('Measurement saved', res.path); toast(`Saved ${res.path.split('/').slice(-2).join('/')}`, 'ok'); stage.redraw(); updateScaleInfo(); }
    }

    /** Export the chosen frame range in the original JSON format. */
    async function exportRange() {
      if (!S.data) return;
      const ids = onlyIdsChk.checked && S.targetId !== null ? [S.targetId] : null;
      const [s, e] = [Number(startInput.value), Number(endInput.value)].sort((a, b) => a - b);
      const out = await saveAs({
        title: 'Export frame range', kind: 'pose_range', ext: '.json', defaultDir: `${DATA_DIR}/pose/exports`,
        defaultName: `${jsonStem()}_frames_${s}-${e}${ids ? `_ids_${ids.join('-')}` : ''}.json`,
      });
      if (!out) return;
      const res = await guard(() => api.post('/api/pose/export_range', { path: S.data.path, start: s, end: e, ids, out_path: out }));
      if (res) { showOutput(`Exported ${res.records} records`, res.path); toast('Range exported', 'ok'); }
    }

    /** Render an MP4 of the overlay in Python. */
    async function render() {
      if (!S.data) return;
      const blank = S.background === 'blank' || !S.video;
      const out = await saveAs({
        title: 'Save rendered video', kind: 'pose_render', ext: '.mp4', defaultDir: `${DATA_DIR}/pose/renders`,
        defaultName: `${jsonStem()}_${blank ? 'blank' : 'overlay'}.mp4`,
      });
      if (!out) return;
      const res = await runJob(api.post('/api/pose/render', {
        path: S.data.path, video_path: blank ? null : S.video.path, blank, min_conf: S.minConf,
        target_id: S.targetId, show_ids: S.showIds, out_path: out,
      }), progress);
      if (res) { showOutput('Rendered video', res.path); toast('Render finished', 'ok'); }
    }

    /** Run AlphaPose ID repair, then load the repaired file. */
    async function repair() {
      if (!S.data) return;
      const out = await saveAs({
        title: 'Save repaired JSON', kind: 'pose_repair', ext: '.json', defaultDir: `${DATA_DIR}/pose/repaired`,
        defaultName: `${jsonStem()}_repaired.json`,
      });
      if (!out) return;
      const res = await runJob(api.post('/api/pose/repair', { path: S.data.path, out_path: out }), progress);
      if (res) { toast(`Repaired: ${res.records} records`, 'ok'); await loadJson(res.json_path, S.video?.path); }
    }

    /**
     * Show the last output file with open / download links.
     * @param {string} label - What was produced.
     * @param {string} path - Absolute path.
     */
    function showOutput(label, path) {
      outputEl.replaceChildren(h('div', { text: label }), h('div.path', { text: path }),
        h('div.row', {}, h('a.btn.small', { href: api.fileUrl(path), target: '_blank', text: 'Open' }),
          h('a.btn.small', { href: api.fileUrl(path, true), text: 'Download' })));
    }

    renderFileInfo(); updateFrameInfo(); renderOutRoot();
    bgSelect.options[0].disabled = true;   // enabled once a video is attached (see rebuildSource)

    // ------------------------------------------------------------------
    // Tool instance
    // ------------------------------------------------------------------
    return {
      onShow() { stage.layout(); if (S.mode === '3d') v3d.draw(); },
      onHide() { stage.pause(); },
      /** Keyboard shortcuts (see side panel). @param {KeyboardEvent} e */
      onKey(e) {
        const k = e.key;
        if (k === 'ArrowRight' || k === 'ArrowLeft') { stage.step((k === 'ArrowRight' ? 1 : -1) * (e.shiftKey ? 10 : 1)); e.preventDefault(); }
        else if (k === ' ') { stage.togglePlay(); transport.update(); e.preventDefault(); }
        else if (k === 'Home') stage.source && stage.source.seek(0);
        else if (k === 'End') stage.source && stage.source.seek(stage.source.count - 1);
        else if (k === 'r' || k === 'R') { if (S.mode === '3d') v3d.resetView(); else stage.resetView(); }
        else if ((k === 's' || k === 'S') && S.data) { e.preventDefault(); saveMeasurement(); }
      },
    };
  },
};
