/**
 * labeler.js – Labeler tool (port of CustomLabeler).
 *
 * Three modes, as the original:
 *   Pose    – 17-keypoint skeletons + boxes, saved as YOLO pose labels.
 *   Detect  – class-labelled boxes, saved as YOLO detect labels.
 *   Review  – step through saved image/label pairs, fix and re-save them.
 *
 * The browser only draws and edits. Python reads the exact frames, runs the
 * auto-guess model (the one picked in the top bar) and the optional compare
 * model, writes the image/label pairs, builds the train/val split and trains.
 *
 * Annotations are kept in normalised coordinates (0-1), exactly as in the
 * label files: {type, class_id, label, bbox:[cx,cy,w,h], keypoints:[[x,y,v]*17]|null}.
 *
 * Mouse (as annotator.py): left-drag a keypoint or a yellow box handle, click
 * inside a box to select it, right-click a keypoint to cycle visibility
 * visible (green) -> occluded (red) -> hidden (grey). New: drag inside a
 * selected box to move the whole item.
 */
import * as api from '../api.js';
import { h, guard, toast, pickFile, EXT, formDialog, confirmDialog, runJob, fmtSize } from '../ui.js';
import { Stage, Transport, FrameSource } from '../stage.js';
import { KEYPOINT_NAMES, COCO17_EDGES } from '../skeleton.js';

const VIS_COLOR = { 2: '#00ff00', 1: '#ff0000', 0: '#646464' };
const VIS_NAME = { 2: 'visible', 1: 'occluded', 0: 'hidden' };
const YELLOW = '#ffff00';
const COMPARE_COLOR = '#ff66ff';
const KP_RADIUS = 6, HANDLE = 8;           // screen pixels (annotator.py radius / handle_size)
const KP_HIT = 20, HANDLE_HIT = 15;        // screen pixels (Manhattan, as annotator.py)

/** Deep copy of an annotation list. @param {Object[]} a @returns {Object[]} */
const clone = (a) => JSON.parse(JSON.stringify(a || []));

/**
 * New person in the middle of the image (main.py manual_add_item template).
 * @returns {Object} Annotation.
 */
function templatePerson() {
  const cx = 0.5, cy = 0.5, head = cy - 0.3, sh = cy - 0.2, hip = cy + 0.05, knee = cy + 0.2, ank = cy + 0.35, w = 0.05;
  const k = [
    [cx, head], [cx + 0.01, head - 0.01], [cx - 0.01, head - 0.01], [cx + 0.02, head], [cx - 0.02, head],
    [cx + w, sh], [cx - w, sh], [cx + w + 0.05, sh + 0.1], [cx - w - 0.05, sh + 0.1],
    [cx + w + 0.05, sh + 0.2], [cx - w - 0.05, sh + 0.2],
    [cx + w, hip], [cx - w, hip], [cx + w, knee], [cx - w, knee], [cx + w, ank], [cx - w, ank],
  ];
  return { type: 'person', class_id: 0, label: 'person', bbox: [0.5, 0.5, 0.3, 0.8], keypoints: k.map(([x, y]) => [x, y, 2]) };
}

/**
 * Frame source for review mode: a list of dataset images shown one by one.
 * Same interface as FrameSource (frame = position in the list).
 */
class ImageListSource {
  /**
   * @param {string} folder - Review folder (holds images/).
   * @param {string[]} names - Pair names.
   * @param {number} width - First image width.
   * @param {number} height - First image height.
   * @param {()=>void} onResize - Called if an image has a different size.
   */
  constructor(folder, names, width, height, onResize) {
    this.folder = folder; this.names = names; this.onResize = onResize;
    this.width = width || 640; this.height = height || 480;
    this.count = Math.max(1, names.length); this.fps = 1; this.frame = 0; this.playing = false; this.onframe = null;
    this.el = h('img.frame', { draggable: false, alt: '' });
    this.el.onload = () => {
      const { naturalWidth: w, naturalHeight: hh } = this.el;
      if (w && (w !== this.width || hh !== this.height)) { this.width = w; this.height = hh; this.onResize(); }
      this.frame = this._shown; if (this.onframe) this.onframe(this.frame);
    };
  }

  frameAt(pos) { return Math.round(pos); }
  posOf(frame) { return Math.min(this.count - 1, Math.max(0, Math.round(frame))); }
  /** @param {number} pos - List position. */
  seek(pos) {
    this._shown = this.target = this.posOf(pos);
    const n = this.names[this._shown];
    if (n) this.el.src = api.fileUrl(`${this.folder}/images/${n}.jpg`) + `&v=${Date.now() % 1e6}`;
  }
  play() { /* stepping only in review */ }
  pause() {}
  setRate() {}
  destroy() { this.el.onload = null; }
}

export default {
  id: 'labeler',
  title: 'Labeler',
  tasks: ['pose', 'detect'],

  /**
   * Build the tool UI.
   * @param {HTMLElement} root - Container.
   * @param {{getModel:()=>string, models:()=>Object[]}} ctx - Shell context.
   * @returns {Object} Tool instance.
   */
  create(root, ctx) {
    // ------------------------------------------------------------------
    // State
    // ------------------------------------------------------------------
    const S = {
      mode: localStorage.getItem('jvs.labeler.mode') || 'pose',   // pose | detect | review
      video: null,            // /api/labeler/open result
      saved: { pose: [], detect: [] },
      anns: [],               // annotations shown on the current frame/image
      annsFrame: null,        // frame (or review position) they belong to
      source: '',             // saved | guess | draft | new | review
      dirty: false,
      drafts: new Map(),      // `${mode}:${frame}` -> unsaved annotations (kept when moving between frames)
      compare: [], compareFrame: null,
      sel: -1, selKp: -1,
      drag: null,             // {kind:'kp'|'handle'|'move', handle, start, orig}
      focus: false, nums: false,
      autoGuess: localStorage.getItem('jvs.labeler.auto') !== '0',
      compareModel: '',
      review: null,           // {folder, writable, pairs:[...]}
      classes: ['person'],
      reqId: 0,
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
      onFrame: (f) => { transport.update(); if (S.mode === 'review') reviewLabel(); onFrameShown(f); },
      onPointerDown: pointerDown,
      onPointerMove: pointerMove,
      onPointerUp: pointerUp,
    }, '');
    const transport = new Transport(transportEl, stage);

    // ---- side panel elements ----
    const modeBtns = {};
    const modeRow = h('div.row', {}, ...['pose', 'detect', 'review'].map((m) => {
      modeBtns[m] = h('button.btn.small', { text: { pose: 'Pose', detect: 'Detect', review: 'Review' }[m], onclick: () => setMode(m) });
      return modeBtns[m];
    }));
    const statusEl = h('div.limb-status');
    const selEl = h('div.note');

    // Annotate (pose / detect) section
    const videoSelect = h('select', { style: { width: '100%' }, onchange: () => { if (videoSelect.value) openVideo(videoSelect.value); } });
    const videoInfo = h('div.kv');
    const autoChk = h('input', { type: 'checkbox', checked: S.autoGuess, onchange: () => { S.autoGuess = autoChk.checked; localStorage.setItem('jvs.labeler.auto', S.autoGuess ? '1' : '0'); } });
    const compareSelect = h('select', { style: { width: '100%' }, onchange: () => { S.compareModel = compareSelect.value; S.compare = []; S.compareFrame = null; runCompare(stage.frame); } });
    const savedEl = h('div.limb-saved');
    const annotateBox = h('div', {},
      h('h4', { text: 'Video' }),
      h('div.stack', {}, h('button.btn', { text: 'Import video…', onclick: importVideo })),
      h('div.field', {}, h('span', { text: 'Imported videos' }), videoSelect),
      videoInfo,
      h('h4', { text: 'Auto-guess' }),
      h('label.row', { title: 'When a frame has no saved labels, guess them with the model picked in the top bar.' }, autoChk, 'Auto-guess unlabelled frames'),
      h('div.row', {}, h('button.btn.small', { text: 'Guess this frame again', onclick: () => doGuess(stage.frame, true) })),
      h('div.field', { title: 'Draws a second model\'s predictions as a dashed pink overlay so you can compare it with the editable guesses (the original "2b. Load Base Model to Compare"). Not saved.' },
        h('span', { text: 'Compare model (overlay only)' }), compareSelect),
      h('h4', { text: 'Saved frames' }), savedEl);

    // Review section
    const reviewSelect = h('select', { style: { width: '100%' }, onchange: () => { if (reviewSelect.value) openReview(reviewSelect.value); } });
    const reviewInfo = h('div.note');
    const reviewBox = h('div', {},
      h('h4', { text: 'Review folder' }),
      h('div.field', {}, h('span', { text: 'Labelled folders in the suite dataset' }), reviewSelect),
      h('div.stack', {}, h('button.btn', { text: 'Other folder…', onclick: async () => {
        const p = await pickFile({ title: 'Folder with images/ and labels/', folder: true, memoryKey: 'labeler-review' });
        if (p) openReview(p);
      } })),
      reviewInfo);

    // Items section (all modes)
    const addBtn = h('button.btn.small', { text: '+ Add person', onclick: addItem });
    const focusChk = h('input', { type: 'checkbox', onchange: () => { S.focus = focusChk.checked; stage.redraw(); } });
    const numsChk = h('input', { type: 'checkbox', onchange: () => { S.nums = numsChk.checked; stage.redraw(); } });
    const saveBtn = h('button.btn.primary', { text: '💾 Save pair (S)', onclick: () => save() });
    const legend = h('div.kv.mono', {}, ...KEYPOINT_NAMES.flatMap((n, i) => [h('span', { text: String(i) }), h('span', { text: n })]));
    const legendBox = h('div', {}, h('h4', { text: 'Keypoint legend' }),
      h('div.row', {}, ...[2, 1, 0].map((v) => h('span.row', {}, h('span', { style: { display: 'inline-block', width: '10px', height: '10px', borderRadius: '50%', background: VIS_COLOR[v] } }), VIS_NAME[v]))),
      legend);
    const keysEl = h('div.kv.mono');

    // Dataset & training section
    const splitTask = h('select', {}, h('option', { value: 'pose', text: 'pose' }), h('option', { value: 'detect', text: 'detect' }));
    const ratioIn = h('input', { type: 'number', value: 0.8, min: 0.05, max: 0.95, step: 0.05, style: { width: '64px' } });
    const seedIn = h('input', { type: 'number', placeholder: 'random', style: { width: '80px' } });
    const trainFields = {
      epochs: h('input', { type: 'number', value: 150, min: 1, style: { width: '64px' } }),
      patience: h('input', { type: 'number', value: 20, min: 0, style: { width: '64px' } }),
      batch: h('input', { type: 'number', value: 16, min: 1, style: { width: '64px' } }),
      imgsz: h('input', { type: 'number', value: 640, min: 32, step: 32, style: { width: '64px' } }),
    };
    const deviceSel = h('select', {}, ...[['', 'auto'], ['cpu', 'cpu'], ['mps', 'mps (Apple GPU)'], ['0', 'cuda:0']].map(([v, t]) => h('option', { value: v, text: t })));
    const includeVideos = h('input', { type: 'checkbox' });
    const jobEl = h('div.note');
    const runsEl = h('div.limb-saved');
    const datasetBox = h('div', {},
      h('h4', { text: 'Dataset & training' }),
      h('div.note', { text: 'Pairs are saved in data/labeler/dataset/<video>/<mode>/images|labels.' }),
      h('div.row', {}, h('button.btn.small', { text: 'Import CustomLabeler dataset…', onclick: importDataset })),
      h('label.row', { title: 'Also copy the videos/ folder of the dataset you import.' }, includeVideos, 'Include its videos'),
      h('div.row', {}, h('label', { text: 'Split' }), splitTask, h('label', { text: 'train' }), ratioIn, h('label', { text: 'seed' }), seedIn),
      h('div.row', {}, h('button.btn.small', { text: 'Build train/val split', onclick: buildSplit })),
      h('div.row', {}, ...Object.entries(trainFields).flatMap(([k, el]) => [h('label', { text: k }), el])),
      h('div.row', {}, h('label', { text: 'device' }), deviceSel),
      h('div.row', {}, h('button.btn.small', { text: 'Train (base = top-bar model)', onclick: train })),
      jobEl,
      h('h4', { text: 'Training runs' }), runsEl);

    side.append(
      h('h4', { text: 'Mode' }), modeRow,
      h('h4', { text: 'Status' }), statusEl, selEl,
      annotateBox, reviewBox,
      h('h4', { text: 'Items' }),
      h('div.row', {}, addBtn, h('button.btn.small.danger', { text: '🗑 Delete selected', onclick: deleteSelected })),
      h('label.row', {}, focusChk, 'Focus selected (F)'),
      h('label.row', {}, numsChk, 'Show keypoint #'),
      h('div.row', {}, saveBtn),
      h('h4', { text: 'Controls' }), keysEl,
      legendBox,
      datasetBox);

    // ------------------------------------------------------------------
    // Mode handling
    // ------------------------------------------------------------------

    /**
     * Switch Pose / Detect / Review.
     * @param {string} m - New mode.
     */
    async function setMode(m) {
      if (m === S.mode && stage.source) return;
      // Pose/Detect edits are kept as per-frame drafts, so only Review edits can be lost here.
      if (S.dirty && S.mode === 'review' && !(await confirmDialog('Unsaved changes', 'This image has unsaved label edits. Switch mode and discard them?', 'Discard', true))) return;
      if (S.dirty && S.mode !== 'review') toast(`Unsaved ${S.mode} edits are kept as a draft; they are there when you come back to this mode.`);
      S.mode = m; localStorage.setItem('jvs.labeler.mode', m);
      S.dirty = false; S.sel = -1; S.selKp = -1; S.anns = []; S.annsFrame = null; S.compare = []; S.compareFrame = null;
      for (const [k, b] of Object.entries(modeBtns)) b.classList.toggle('active', k === m);
      annotateBox.hidden = m === 'review';
      reviewBox.hidden = m !== 'review';
      legendBox.hidden = m === 'detect';
      numsChk.parentElement.hidden = m === 'detect';
      addBtn.textContent = m === 'detect' ? '+ Add object' : '+ Add person';
      saveBtn.textContent = m === 'review' ? '💾 Save labels (S = save & next)' : '💾 Save pair (S)';
      if (m !== 'review') splitTask.value = m;
      renderKeys();
      renderCompareOptions();
      if (m === 'review') {
        stage.setSource(null); transport.update(); S.review = null; reviewInfo.textContent = '';
        stage.setEmpty(h('div', { text: 'Pick a labelled folder to review.', style: { fontSize: '14px' } }));
        await refreshReviewFolders();
      } else {
        stage.setEmpty(h('div', { text: 'Import a video (it is copied into data/labeler/dataset/videos), or pick one already imported.', style: { fontSize: '14px' } }),
          h('button.btn.primary', { text: 'Import video…', onclick: importVideo }));
        if (S.video) {
          stage.setSource(new FrameSource(S.video, 95), stage.source ? stage.frame : 0);
          renderSaved();
        } else { stage.setSource(null); transport.update(); }
      }
      setStatus(m === 'review' ? 'Pick a folder' : (S.video ? '' : 'Import or pick a video'));
    }

    /** Shortcut list for the current mode. */
    function renderKeys() {
      const rows = S.mode === 'review'
        ? [['S', 'Save & next'], ['D', 'Skip (next)'], ['A', 'Previous'], ['Backspace', 'Remove pair (to trash)'], ['Del', 'Delete item']]
        : [['A / ←', 'Prev frame'], ['D / →', 'Next frame'], ['Shift', '±10 frames'], ['S', 'Save pair'], ['Del / ⌫', 'Delete item'], ['Space', 'Play / pause']];
      rows.push(['F', 'Focus selected'], ['L-drag', 'Move point / handle'], ['R-click', 'Cycle visibility'], ['Alt-drag', 'Pan'], ['R', 'Reset zoom']);
      keysEl.replaceChildren(...rows.flatMap(([k, v]) => [h('span', { text: k }), h('span', { text: v })]));
    }

    /** Fill the compare-model list with models of the current mode's task. */
    function renderCompareOptions() {
      const task = S.mode === 'review' ? null : S.mode;
      const ok = ctx.models().filter((m) => task && (!m.task_known || m.task === task));
      compareSelect.replaceChildren(h('option', { value: '', text: '— none —' }),
        ...ok.map((m) => h('option', { value: m.name, text: `${m.name}${m.task_known ? '' : ' (?)'}` })));
      compareSelect.value = ok.some((m) => m.name === S.compareModel) ? S.compareModel : '';
      S.compareModel = compareSelect.value;
    }

    // ------------------------------------------------------------------
    // Videos (pose / detect)
    // ------------------------------------------------------------------

    /** Reload the imported-videos list and classes. */
    async function refreshVideos() {
      const r = await guard(() => api.get('/api/labeler/videos'));
      if (!r) return;
      S.classes = r.classes;
      videoSelect.replaceChildren(h('option', { value: '', text: r.videos.length ? '— choose —' : '(none imported yet)' }),
        ...r.videos.map((v) => h('option', { value: v.path, text: `${v.name}  ·  pose ${v.pose} / detect ${v.detect}` })));
      videoSelect.value = S.video?.path || '';
    }

    /** Copy a video into the dataset (background job), then open it. */
    async function importVideo() {
      if (S.mode === 'review') await setMode('pose');
      const p = await pickFile({ title: 'Import video', exts: EXT.video, memoryKey: 'video' });
      if (!p) return;
      const res = await runJob(api.post('/api/labeler/import_video', { path: p }), jobEl);
      if (!res) return;
      await refreshVideos();
      await openVideo(res.path, res);
    }

    /**
     * Open an imported video.
     * @param {string} path - Video path.
     * @param {Object} [info] - Already-fetched /api/labeler/open result.
     */
    async function openVideo(path, info) {
      if (S.drafts.size && !(await confirmDialog('Unsaved drafts', `${S.drafts.size} frame(s) have unsaved edits. Open another video and discard them?`, 'Discard', true))) {
        videoSelect.value = S.video?.path || ''; return;
      }
      const v = info || await guard(() => api.post('/api/labeler/open', { video_path: path }));
      if (!v) return;
      S.video = v; S.saved = v.saved; S.drafts.clear(); S.dirty = false;
      S.anns = []; S.annsFrame = null; S.compare = []; S.compareFrame = null; S.sel = -1;
      videoSelect.value = v.path;
      videoInfo.replaceChildren(
        h('span', { text: 'Video' }), h('span.path', { text: v.video_name, title: v.path }),
        h('span', { text: 'Frames' }), h('span', { text: `${v.frame_count} · ${v.fps.toFixed(2)} fps · ${v.width}×${v.height}` }));
      if (!v.in_dataset) videoInfo.append(h('span'), h('span.note.warn', { text: 'Not in the dataset folder; use Import video to copy it.' }));
      stage.setSource(new FrameSource(v, 95), 0);
      renderSaved();
    }

    /** Saved-frame chips for the current mode (click to jump). */
    function renderSaved() {
      if (!S.video || S.mode === 'review') return;
      const frames = S.saved[S.mode] || [];
      const drafts = [...S.drafts.keys()].filter((k) => k.startsWith(`${S.mode}:`)).map((k) => Number(k.split(':')[1]));
      savedEl.replaceChildren(
        h('div.note', { text: `${frames.length} saved in ${S.mode}${drafts.length ? ` · ${drafts.length} unsaved draft(s)` : ''}` }),
        h('div.row', {}, ...frames.slice(0, 400).map((f) => h('button.btn.small', { text: String(f), onclick: () => stage.seekFrame(f) })),
          ...drafts.map((f) => h('button.btn.small', { text: `${f}*`, title: 'Unsaved draft', style: { borderColor: '#ffb020' }, onclick: () => stage.seekFrame(f) }))));
    }

    // ------------------------------------------------------------------
    // Frame loading: draft -> saved labels -> auto-guess -> empty
    // ------------------------------------------------------------------
    let frameTimer = null;
    /**
     * Called whenever a new frame/image is displayed.
     * @param {number} f - Frame (or review position).
     */
    function onFrameShown(f) {
      // keep unsaved edits of the frame we are leaving
      if (S.dirty && S.annsFrame !== null && S.annsFrame !== f && S.mode !== 'review') {
        S.drafts.set(`${S.mode}:${S.annsFrame}`, clone(S.anns)); renderSaved();
      }
      if (S.annsFrame !== f) { S.sel = -1; S.selKp = -1; S.drag = null; }
      clearTimeout(frameTimer);
      if (stage.source?.playing) { S.anns = []; S.annsFrame = null; S.dirty = false; stage.redraw(); return; }
      frameTimer = setTimeout(() => (S.mode === 'review' ? loadReview(f) : loadFrame(f)), 40);
    }

    /**
     * Load labels for frame f of the video.
     * @param {number} f - Frame index.
     */
    async function loadFrame(f) {
      if (!S.video) return;
      const id = ++S.reqId;
      const key = `${S.mode}:${f}`;
      runCompare(f);
      if (S.drafts.has(key)) {
        setAnns(f, S.drafts.get(key), 'draft', true);
        setStatus(`Frame ${f}: unsaved draft ✏️`); return;
      }
      const r = await guard(() => api.post('/api/labeler/frame', { video_path: S.video.path, frame: f, task: S.mode }));
      if (!r || id !== S.reqId || f !== stage.frame) return;
      if (r.saved) { setAnns(f, r.annotations, 'saved', false); setStatus(`Frame ${f}: loaded saved (${S.mode}) ✅`); return; }
      if (S.autoGuess && ctx.getModel()) { await doGuess(f, false, id); return; }
      setAnns(f, [], 'new', false);
      setStatus(`Frame ${f}: no data${S.autoGuess && !ctx.getModel() ? ' (pick a model in the top bar to auto-guess)' : ''}`);
    }

    /**
     * Run the top-bar model on frame f and show its guesses (editable, unsaved).
     * @param {number} f - Frame index.
     * @param {boolean} [force=false] - Replace saved/edited labels (button).
     * @param {number} [id] - Request id (to drop stale replies).
     */
    async function doGuess(f, force = false, id = ++S.reqId) {
      if (!S.video || S.mode === 'review') return;
      const model = ctx.getModel();
      if (!model) { toast('Pick a model in the top bar first.', 'warn'); return; }
      const m = ctx.models().find((x) => x.name === model);
      if (m?.task_known && m.task !== S.mode) { setAnns(f, force ? S.anns : [], 'new', false); setStatus(`${model} is a ${m.task} model; pick a ${S.mode} model to auto-guess`); return; }
      if (force && S.source === 'saved' && !(await confirmDialog('Replace labels?', 'Replace the saved labels shown with fresh guesses? (Nothing is written until you save.)', 'Replace'))) return;
      setStatus(`Frame ${f}: guessing with ${model}…`);
      const r = await guard(() => api.post('/api/labeler/guess', { video_path: S.video.path, frame: f, task: S.mode, model }));
      if (!r || id !== S.reqId || f !== stage.frame) return;
      setAnns(f, r.annotations, 'guess', force);
      setStatus(`Frame ${f}: auto-guessed (${S.mode}) 🤖  ${r.annotations.length} item(s)`);
    }

    /**
     * Compare-model overlay for frame f.
     * @param {number} f - Frame index.
     */
    async function runCompare(f) {
      if (!S.compareModel || !S.video || S.mode === 'review') { S.compare = []; S.compareFrame = null; stage.redraw(); return; }
      const model = S.compareModel;
      const r = await guard(() => api.post('/api/labeler/guess', { video_path: S.video.path, frame: f, task: S.mode, model }));
      if (!r || model !== S.compareModel || f !== stage.frame) return;
      S.compare = r.annotations; S.compareFrame = f; stage.redraw();
    }

    /**
     * Replace the displayed annotations.
     * @param {number} f - Frame/position they belong to.
     * @param {Object[]} anns - Annotations.
     * @param {string} source - saved | guess | draft | new | review.
     * @param {boolean} dirty - Whether they differ from what is on disk.
     */
    function setAnns(f, anns, source, dirty) {
      S.anns = clone(anns); S.annsFrame = f; S.source = source; S.dirty = dirty;
      if (S.sel >= S.anns.length) { S.sel = -1; S.selKp = -1; }
      renderSel(); stage.redraw();
    }

    /** Mark the current annotations as edited. */
    function touch() {
      S.dirty = true;
      if (S.mode !== 'review' && S.annsFrame !== null) S.drafts.set(`${S.mode}:${S.annsFrame}`, clone(S.anns));
      renderSel(); renderStatusSuffix();
    }

    // ------------------------------------------------------------------
    // Review mode
    // ------------------------------------------------------------------

    /** Reload the list of labelled folders. */
    async function refreshReviewFolders() {
      const r = await guard(() => api.get('/api/labeler/review/folders'));
      if (!r) return;
      reviewSelect.replaceChildren(h('option', { value: '', text: r.folders.length ? '— choose —' : '(nothing saved yet)' }),
        ...r.folders.map((f) => h('option', { value: f.path, text: `${f.video} / ${f.task}  ·  ${f.pairs}` })));
      reviewSelect.value = S.review?.folder || '';
    }

    /**
     * Open a folder with images/ and labels/ for review.
     * @param {string} folder - Folder path.
     */
    async function openReview(folder) {
      if (S.dirty && S.review && !(await confirmDialog('Unsaved changes', 'This image has unsaved label edits. Open another folder and discard them?', 'Discard', true))) {
        reviewSelect.value = [...reviewSelect.options].some((o) => o.value === S.review.folder) ? S.review.folder : '';
        return;
      }
      const r = await guard(() => api.post('/api/labeler/review/list', { folder }));
      if (!r) return;
      if (!r.pairs.length) { toast('No matching image/label pairs found.', 'warn'); return; }
      S.review = r; S.dirty = false;
      reviewSelect.value = [...reviewSelect.options].some((o) => o.value === folder) ? folder : '';
      reviewInfo.replaceChildren(h('span.path', { text: folder }), h('br'),
        `${r.pairs.length} pairs${r.missing_labels ? ` · ${r.missing_labels} image(s) without labels skipped` : ''}`,
        r.writable ? '' : h('div.note.warn', { text: 'Outside the suite data folder: read-only. Use "Import CustomLabeler dataset…" to copy it in and edit.' }));
      stage.setSource(new ImageListSource(folder, r.pairs, r.width, r.height, () => stage.layout()), 0);
    }

    /** Transport label for review: position and file name. */
    function reviewLabel() {
      if (!S.review) return;
      const i = stage.frame;
      transport.label.textContent = `${i + 1} / ${S.review.pairs.length}  ${S.review.pairs[i] || ''}`;
    }

    /**
     * Load the labels of review position i.
     * @param {number} i - Position in the pair list.
     */
    async function loadReview(i) {
      if (!S.review) return;
      const id = ++S.reqId;
      const name = S.review.pairs[i];
      const r = await guard(() => api.post('/api/labeler/review/load', { folder: S.review.folder, name }));
      if (!r || id !== S.reqId || i !== stage.frame) return;
      setAnns(i, r.annotations, 'review', false);
      setStatus(`Reviewing ${i + 1} / ${S.review.pairs.length}  |  ${name}.jpg`);
    }

    /**
     * Go to another review position.
     * @param {number} d - +1 / -1.
     */
    function reviewStep(d) {
      if (!S.review) return;
      const n = stage.frame + d;
      if (n < 0 || n >= S.review.pairs.length) { toast(d > 0 ? 'Last image' : 'First image'); return; }
      S.dirty = false; stage.seekFrame(n);
    }

    /** Backspace in review: move the current pair to data/labeler/trash after confirming. */
    async function reviewDelete() {
      if (!S.review) return;
      if (!S.review.writable) { toast('This folder is read-only (outside the suite data folder).', 'warn'); return; }
      const i = stage.frame, name = S.review.pairs[i];
      if (!(await confirmDialog('Remove this pair?', `${name}.jpg and its label file will be moved to data/labeler/trash/ (not permanently deleted).`, 'Remove', true))) return;
      const r = await guard(() => api.post('/api/labeler/review/delete', { folder: S.review.folder, name }));
      if (!r) return;
      S.review.pairs.splice(i, 1);
      toast(`Moved ${name} to trash`, 'ok');
      if (!S.review.pairs.length) { stage.setSource(null); transport.update(); S.anns = []; setStatus('All images removed.'); refreshReviewFolders(); return; }
      stage.source.count = S.review.pairs.length;
      S.dirty = false; stage.seekFrame(Math.min(i, S.review.pairs.length - 1));
      refreshReviewFolders();
    }

    // ------------------------------------------------------------------
    // Saving
    // ------------------------------------------------------------------

    /**
     * Save the current frame (annotate) or label file (review).
     * @param {boolean} [thenNext=false] - Review: go to the next image after saving.
     * @returns {Promise<boolean>} True if saved.
     */
    async function save(thenNext = false) {
      if (S.annsFrame === null || S.annsFrame !== stage.frame) { toast('Nothing loaded for this frame yet.', 'warn'); return false; }
      if (S.mode === 'review') {
        if (!S.review) return false;
        if (!S.review.writable) { toast('Read-only folder: import it into the suite to edit.', 'warn'); return false; }
        const name = S.review.pairs[stage.frame];
        const r = await guard(() => api.post('/api/labeler/review/save', { folder: S.review.folder, name, annotations: S.anns }));
        if (!r) return false;
        S.dirty = false; setStatus(`Saved: ${name}.txt (${r.count} item(s))`);
        await refreshClasses();
        if (thenNext && stage.frame < S.review.pairs.length - 1) stage.seekFrame(stage.frame + 1);
        return true;
      }
      if (!S.video) return false;
      const f = stage.frame;
      const r = await guard(() => api.post('/api/labeler/save', { video_path: S.video.path, frame: f, task: S.mode, annotations: S.anns }));
      if (!r) return false;
      S.saved[S.mode] = r.saved; S.drafts.delete(`${S.mode}:${f}`); S.dirty = false; S.source = 'saved';
      setStatus(`Saved: ${r.label_path.split('/').pop()} (${r.count} item(s)) ✅`);
      renderSaved(); refreshClasses(); refreshVideoCounts();
      return true;
    }

    /** Re-read classes.txt (new object labels get appended on save). */
    async function refreshClasses() {
      const r = await guard(() => api.get('/api/labeler/videos'));
      if (r) S.classes = r.classes;
    }
    /** Update the counts shown in the imported-videos list. */
    function refreshVideoCounts() { refreshVideos(); }

    // ------------------------------------------------------------------
    // Item editing
    // ------------------------------------------------------------------

    /** + Add person (pose / review) or + Add object (detect, asks for a label). */
    async function addItem() {
      if (!stage.source || S.annsFrame === null) { toast('Load a frame first.', 'warn'); return; }
      let item;
      if (S.mode === 'detect') {
        const form = await formDialog('Add object', [{ key: 'label', label: `Label (known: ${S.classes.join(', ')})`, value: S.lastLabel || '' }], 'Add');
        if (!form || !form.label) return;
        S.lastLabel = form.label.toLowerCase().trim();
        const cid = S.classes.indexOf(S.lastLabel);
        item = { type: 'object', label: S.lastLabel, class_id: cid >= 0 ? cid : null, bbox: [0.5, 0.5, 0.2, 0.2], keypoints: null };
      } else {
        item = templatePerson();
        item.class_id = Math.max(0, S.classes.indexOf('person'));
      }
      S.anns.push(item); S.sel = S.anns.length - 1; S.selKp = -1;
      touch(); stage.redraw();
    }

    /** Delete the selected item (Del / Backspace / button). */
    function deleteSelected() {
      if (S.sel < 0 || S.sel >= S.anns.length) { toast('No item selected. Click a person/object first.', 'warn'); return; }
      S.anns.splice(S.sel, 1);
      setStatus(`Deleted item ${S.sel + 1}`);
      S.sel = -1; S.selKp = -1;
      touch(); stage.redraw();
    }

    /** Selection info line. */
    function renderSel() {
      if (S.sel < 0 || !S.anns[S.sel]) { selEl.textContent = `${S.anns.length} item(s) on this ${S.mode === 'review' ? 'image' : 'frame'}. Click one to select it.`; return; }
      const a = S.anns[S.sel];
      let t = `Selected: ${a.keypoints ? 'person' : a.label} #${S.sel + 1}`;
      if (S.selKp >= 0 && a.keypoints) t += `  ·  ${S.selKp} ${KEYPOINT_NAMES[S.selKp]} (${VIS_NAME[a.keypoints[S.selKp][2]]})`;
      selEl.textContent = t;
    }

    // ------------------------------------------------------------------
    // Mouse (port of annotator.py)
    // ------------------------------------------------------------------
    const W = () => stage.source.width, H = () => stage.source.height;
    const toPx = (nx, ny) => [nx * W(), ny * H()];
    const clamp01 = (v) => Math.max(0, Math.min(1, v));
    /** Distance in screen pixels (Manhattan) between two image points. */
    const scrDist = (ax, ay, bx, by) => (Math.abs(ax - bx) + Math.abs(ay - by)) * stage.rect.s;
    const ghost = (i) => S.focus && S.sel !== -1 && i !== S.sel;

    /** Corners of a normalised box in image pixels: TL, TR, BR, BL. */
    function corners(b) {
      const [cx, cy, w, hh] = b;
      return [[cx - w / 2, cy - hh / 2], [cx + w / 2, cy - hh / 2], [cx + w / 2, cy + hh / 2], [cx - w / 2, cy + hh / 2]].map(([x, y]) => toPx(x, y));
    }

    /**
     * Mouse down: handle -> keypoint -> box (priority as annotator.py).
     * @param {{x:number,y:number,button:number}} ev - Image-pixel position.
     */
    function pointerDown({ x, y, button }) {
      if (S.annsFrame !== stage.frame) return;
      if (button === 0 && S.sel !== -1 && S.anns[S.sel]) {
        const hs = corners(S.anns[S.sel].bbox);
        for (let i = 0; i < 4; i++) {
          if (scrDist(hs[i][0], hs[i][1], x, y) < HANDLE_HIT) { S.drag = { kind: 'handle', handle: i }; return; }
        }
      }
      let best = null, bestD = KP_HIT;
      S.anns.forEach((a, i) => {
        if (ghost(i) || !a.keypoints) return;
        a.keypoints.forEach((k, j) => {
          const [px, py] = toPx(k[0], k[1]);
          const d = scrDist(px, py, x, y);
          if (d < bestD) { bestD = d; best = [i, j]; }
        });
      });
      if (!best) {
        // smallest box containing the click (so nested boxes can be picked)
        let area = Infinity;
        S.anns.forEach((a, i) => {
          if (ghost(i)) return;
          const [[x1, y1], , [x2, y2]] = corners(a.bbox);
          if (x >= x1 && x <= x2 && y >= y1 && y <= y2 && (x2 - x1) * (y2 - y1) < area) { area = (x2 - x1) * (y2 - y1); best = [i, -1]; }
        });
      }
      if (!best) { S.sel = -1; S.selKp = -1; renderSel(); stage.redraw(); return; }
      [S.sel, S.selKp] = best;
      if (button === 2 && S.selKp >= 0) {
        const kp = S.anns[S.sel].keypoints[S.selKp];
        kp[2] = kp[2] === 2 ? 1 : (kp[2] === 1 ? 0 : 2);
        touch();
      } else if (button === 0) {
        S.drag = S.selKp >= 0 ? { kind: 'kp' } : { kind: 'move', start: [x, y], orig: clone([S.anns[S.sel]])[0] };
      }
      renderSel(); stage.redraw();
    }

    /**
     * Mouse move: drag a keypoint, a box handle or the whole item.
     * @param {{x:number,y:number}} ev - Image-pixel position.
     */
    function pointerMove({ x, y }) {
      if (!S.drag || S.sel < 0 || !S.anns[S.sel]) return;
      const a = S.anns[S.sel];
      const nx = clamp01(x / W()), ny = clamp01(y / H());
      if (S.drag.kind === 'handle') {
        const [cx, cy, w, hh] = a.bbox;
        let x1 = cx - w / 2, y1 = cy - hh / 2, x2 = cx + w / 2, y2 = cy + hh / 2;
        const hi = S.drag.handle;
        if (hi === 0) { x1 = nx; y1 = ny; } else if (hi === 1) { x2 = nx; y1 = ny; } else if (hi === 2) { x2 = nx; y2 = ny; } else { x1 = nx; y2 = ny; }
        const fx1 = Math.min(x1, x2), fx2 = Math.max(x1, x2), fy1 = Math.min(y1, y2), fy2 = Math.max(y1, y2);
        a.bbox = [fx1 + (fx2 - fx1) / 2, fy1 + (fy2 - fy1) / 2, fx2 - fx1, fy2 - fy1];
      } else if (S.drag.kind === 'kp') {
        const kp = a.keypoints[S.selKp]; kp[0] = nx; kp[1] = ny;
      } else if (S.drag.kind === 'move') {
        const o = S.drag.orig;
        let dx = (x - S.drag.start[0]) / W(), dy = (y - S.drag.start[1]) / H();
        // keep the box inside the image
        dx = Math.max(o.bbox[2] / 2 - o.bbox[0], Math.min(1 - o.bbox[2] / 2 - o.bbox[0], dx));
        dy = Math.max(o.bbox[3] / 2 - o.bbox[1], Math.min(1 - o.bbox[3] / 2 - o.bbox[1], dy));
        a.bbox = [o.bbox[0] + dx, o.bbox[1] + dy, o.bbox[2], o.bbox[3]];
        if (o.keypoints) a.keypoints = o.keypoints.map(([kx, ky, v]) => (v === 0 && kx === 0 && ky === 0 ? [kx, ky, v] : [clamp01(kx + dx), clamp01(ky + dy), v]));
      }
      S.drag.moved = true;
      stage.redraw();
    }

    /** Mouse up: finish dragging. */
    function pointerUp() {
      if (S.drag?.moved) touch();
      S.drag = null; renderSel(); stage.redraw();
    }

    // ------------------------------------------------------------------
    // Drawing (port of annotator.py paintEvent)
    // ------------------------------------------------------------------

    /**
     * @param {CanvasRenderingContext2D} c - Image-space context.
     * @param {{scale:number, frame:number}} view - View.
     */
    function draw(c, { scale, frame }) {
      const px = 1 / scale;   // one screen pixel in image units
      if (S.compareFrame === frame && S.compare.length) {
        c.save(); c.strokeStyle = COMPARE_COLOR; c.lineWidth = 1.5 * px; c.setLineDash([5 * px, 4 * px]);
        for (const a of S.compare) {
          const [[x1, y1], , [x2, y2]] = corners(a.bbox);
          c.strokeRect(x1, y1, x2 - x1, y2 - y1);
          if (a.keypoints) {
            c.beginPath();
            for (const [i, j] of COCO17_EDGES) {
              const A = a.keypoints[i], B = a.keypoints[j];
              if (A[2] > 0 && B[2] > 0) { c.moveTo(...toPx(A[0], A[1])); c.lineTo(...toPx(B[0], B[1])); }
            }
            c.stroke();
          } else {
            c.setLineDash([]); c.fillStyle = COMPARE_COLOR; c.font = `${11 * px}px sans-serif`;
            c.fillText(a.label, x1, y2 + 12 * px); c.setLineDash([5 * px, 4 * px]);
          }
        }
        c.restore();
        c.save(); c.fillStyle = COMPARE_COLOR; c.font = `bold ${12 * px}px sans-serif`;
        c.fillText(`compare: ${S.compareModel}`, 6 * px, 16 * px); c.restore();
      }
      if (S.annsFrame !== frame) return;
      S.anns.forEach((a, idx) => {
        const selected = idx === S.sel;
        const alpha = ghost(idx) ? 40 / 255 : 1;
        // box
        const [[x1, y1], , [x2, y2]] = corners(a.bbox);
        c.save(); c.globalAlpha = alpha;
        if (selected) { c.strokeStyle = 'rgba(255,255,0,0.8)'; c.lineWidth = 2 * px; c.setLineDash([]); } else { c.strokeStyle = 'rgba(200,200,200,0.6)'; c.lineWidth = 1 * px; c.setLineDash([4 * px, 3 * px]); }
        c.strokeRect(x1, y1, x2 - x1, y2 - y1); c.setLineDash([]);
        if (!a.keypoints && a.label) { c.fillStyle = '#fff'; c.font = `bold ${13 * px}px Arial`; c.fillText(a.label, x1, y1 - 5 * px); }
        if (selected && alpha === 1) {
          c.fillStyle = YELLOW;
          for (const [hx, hy] of corners(a.bbox)) c.fillRect(hx - HANDLE / 2 * px, hy - HANDLE / 2 * px, HANDLE * px, HANDLE * px);
        }
        // skeleton
        if (a.keypoints) {
          c.strokeStyle = 'rgba(0,255,255,0.4)'; c.lineWidth = 2 * px; c.beginPath();
          for (const [i, j] of COCO17_EDGES) { c.moveTo(...toPx(a.keypoints[i][0], a.keypoints[i][1])); c.lineTo(...toPx(a.keypoints[j][0], a.keypoints[j][1])); }
          c.stroke();
          a.keypoints.forEach((k, j) => {
            const [kx, ky] = toPx(k[0], k[1]);
            const hi = selected && j === S.selKp && alpha === 1;
            const r = (hi ? KP_RADIUS + 3 : KP_RADIUS) * px;
            c.fillStyle = hi ? YELLOW : VIS_COLOR[k[2]] || VIS_COLOR[0];
            c.beginPath(); c.arc(kx, ky, r, 0, Math.PI * 2); c.fill();
            if (S.nums && alpha === 1) {
              c.fillStyle = '#000'; c.font = `bold ${10 * px}px Arial`; c.textAlign = 'center'; c.textBaseline = 'middle';
              c.fillText(String(j), kx, ky); c.textAlign = 'start'; c.textBaseline = 'alphabetic';
            }
          });
        }
        c.restore();
      });
    }

    // ------------------------------------------------------------------
    // Status
    // ------------------------------------------------------------------
    let statusBase = '';
    /** @param {string} msg - Status text (an unsaved marker is added automatically). */
    function setStatus(msg) { statusBase = msg; renderStatusSuffix(); renderSel(); }
    /** Re-render the status line with the unsaved marker. */
    function renderStatusSuffix() {
      statusEl.textContent = statusBase + (S.dirty ? '   • unsaved' : '');
      statusEl.style.color = S.dirty ? '#ffb020' : '';
    }

    // ------------------------------------------------------------------
    // Dataset import, split, training
    // ------------------------------------------------------------------

    /** Copy a CustomLabeler dataset folder into the suite dataset (never modifies the source). */
    async function importDataset() {
      const p = await pickFile({ title: 'CustomLabeler dataset folder (e.g. judo_datasetDONTDELETE)', folder: true, memoryKey: 'labeler-ds' });
      if (!p) return;
      if (!(await confirmDialog('Import dataset?', `Copy the labelled images, labels and classes.txt${includeVideos.checked ? ' and videos' : ''} from\n${p}\ninto data/labeler/dataset? Files already there are kept; the source is not changed.`, 'Copy'))) return;
      const r = await runJob(api.post('/api/labeler/import_dataset', { path: p, include_videos: includeVideos.checked }), jobEl);
      if (!r) return;
      toast(`Copied ${r.copied} files (${r.skipped} already present)`, 'ok');
      S.classes = r.classes;
      refreshVideos(); refreshReviewFolders();
    }

    /** Build the train/val split for the chosen mode (asks before replacing an old split). */
    async function buildSplit() {
      const task = splitTask.value;
      const info = await guard(() => api.post('/api/labeler/split_info', { task }));
      if (!info) return;
      if (!info.pairs) { toast(`No labelled ${task} pairs yet.`, 'warn'); return; }
      const msg = `${info.pairs} ${task} pairs → ${Math.round(Number(ratioIn.value) * 100)}% train / rest val.\nDestination: ${info.dest}` +
        (info.dest_exists ? '\n\nA split already exists there and will be deleted and rebuilt.' : '');
      if (!(await confirmDialog('Build split?', msg, info.dest_exists ? 'Replace split' : 'Build', info.dest_exists))) return;
      const r = await runJob(api.post('/api/labeler/split', { task, train_ratio: Number(ratioIn.value), seed: seedIn.value, overwrite: info.dest_exists }), jobEl);
      if (r) toast(`Split ready: ${r.train} train / ${r.val} val. YAML: ${r.yaml.split('/').pop()}`, 'ok');
    }

    /** Train on the split with the top-bar model as base weights. */
    async function train() {
      const task = splitTask.value;
      const model = ctx.getModel();
      if (!model) { toast('Pick the base model in the top bar first.', 'warn'); return; }
      const m = ctx.models().find((x) => x.name === model);
      if (m?.task_known && m.task !== task) { toast(`${model} is a ${m.task} model; the split is ${task}.`, 'warn'); return; }
      const params = Object.fromEntries(Object.entries(trainFields).map(([k, el]) => [k, Number(el.value)]));
      if (!(await confirmDialog('Start training?', `Train ${model} on the ${task} split for up to ${params.epochs} epochs (batch ${params.batch}, imgsz ${params.imgsz}, device ${deviceSel.value || 'auto'}).\nThis can take hours; it runs in the background (Jobs → Cancel stops it).\nOutput: data/labeler/runs/${task}/`, 'Train'))) return;
      const r = await runJob(api.post('/api/labeler/train', { task, model, ...params, device: deviceSel.value }), jobEl);
      refreshRuns();
      if (r?.best) offerInstall(r.best, `${model.replace(/\.pt$/, '')}-judo-${task}`);
    }

    /**
     * Ask for a name and copy trained weights into the models folder.
     * @param {string} path - best.pt path.
     * @param {string} suggested - Suggested model name.
     */
    async function offerInstall(path, suggested) {
      const form = await formDialog('Add trained model to the models folder', [{ key: 'name', label: 'Model file name', value: `${suggested}.pt` }], 'Add');
      if (!form?.name) return;
      let r = await guard(() => api.post('/api/labeler/install_model', { path, name: form.name }));
      if (r?.exists) {
        if (!(await confirmDialog('Replace model?', `${r.name} already exists in the models folder. Replace it?`, 'Replace', true))) return;
        r = await guard(() => api.post('/api/labeler/install_model', { path, name: form.name, overwrite: true }));
      }
      if (r) { toast(`Added ${r.name}; press ⟳ next to the model picker to list it.`, 'ok'); document.getElementById('modelRefresh')?.click(); }
    }

    /** Training runs list. */
    async function refreshRuns() {
      const r = await guard(() => api.get('/api/labeler/runs'));
      if (!r) return;
      runsEl.replaceChildren(...(r.runs.length ? r.runs.slice(0, 12).map((run) => h('div.limb-saved-item', { title: run.run_dir, style: { gridTemplateColumns: '1fr auto auto', cursor: 'default' } },
        h('span', { text: `${run.task} · ${run.name}` }),
        run.results_png ? h('button.btn.small', { text: 'Results', onclick: () => window.open(api.fileUrl(run.results_png), '_blank') }) : h('span'),
        run.best ? h('button.btn.small', { text: 'Add to models', onclick: () => offerInstall(run.best, run.name) }) : h('span.muted', { text: 'no best.pt' })))
        : [h('div.note', { text: 'No training runs yet.' })]));
    }

    // ------------------------------------------------------------------
    // Init
    // ------------------------------------------------------------------
    refreshVideos(); refreshRuns();
    setMode(S.mode);

    // ------------------------------------------------------------------
    // Tool instance
    // ------------------------------------------------------------------
    return {
      onShow() { stage.layout(); renderCompareOptions(); },
      onHide() { stage.pause(); },
      /** New top-bar model: re-guess the frame if it only had guesses. */
      onModelChange() {
        renderCompareOptions();
        if (S.mode !== 'review' && S.video && (S.source === 'guess' || S.source === 'new') && !S.dirty) doGuess(stage.frame);
      },
      /** @param {KeyboardEvent} e */
      onKey(e) {
        const k = e.key.toLowerCase();
        if (e.metaKey || e.ctrlKey) return;
        if (k === 'f') { S.focus = !S.focus; focusChk.checked = S.focus; stage.redraw(); return; }
        if (k === 'r') { stage.resetView(); return; }
        if (k === 'delete') { e.preventDefault(); deleteSelected(); return; }
        if (S.mode === 'review') {
          if (k === 's') { e.preventDefault(); save(true); }
          else if (k === 'd' || k === 'arrowright') { e.preventDefault(); reviewStep(1); }
          else if (k === 'a' || k === 'arrowleft') { e.preventDefault(); reviewStep(-1); }
          else if (k === 'backspace') { e.preventDefault(); reviewDelete(); }
          else if (k === 'escape') { S.sel = -1; S.selKp = -1; renderSel(); stage.redraw(); }
          return;
        }
        if (!S.video) return;
        const n = e.shiftKey ? 10 : 1;
        if (k === 'a' || k === 'arrowleft') { stage.step(-n); e.preventDefault(); }
        else if (k === 'd' || k === 'arrowright') { stage.step(n); e.preventDefault(); }
        else if (k === 's') { e.preventDefault(); save(); }
        else if (k === 'backspace') { e.preventDefault(); deleteSelected(); }
        else if (k === 'escape') { S.sel = -1; S.selKp = -1; renderSel(); stage.redraw(); }
        else if (k === ' ') { stage.togglePlay(); transport.update(); e.preventDefault(); }
        else if (k === 'home') stage.source.seek(0);
        else if (k === 'end') stage.source.seek(stage.source.count - 1);
      },
    };
  },
};
