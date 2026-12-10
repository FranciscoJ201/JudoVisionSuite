# JudoVisionSuite Changelog

Each entry lists the files changed and what changed. Fixes to behaviour inherited from the
original projects are marked **[fix]**, with the original file named.

## 2026-12-10: Windows paths

- **Bug (Windows):** picking a video and then opening the file picker again failed with "not a
  directory". The picker remembered the last folder by cutting the file path at the last "/", but
  Windows paths use "\\", so it stored the file itself.
- **`web/js/ui.js` (`pickFile`):**
  - It remembers the folder it is showing.
  - Save as builds paths with the separator Python reports (new `sep` from `/api/fs/list`), and the
    "already exists" check ignores case on Windows.
  - New `pathTail()` / `basename()` split on "/" and "\\". They replace 11 `split('/')` uses in
    `models.js`, `limbs.js`, `viewer.js`, `labeler.js` and the scoring views.
  - Before this, on Windows a new scoring observation was named after the full path, and "Add model
    file…" suggested the full path as the model name.
- **`backend/fsbrowse.py`:**
  - A path that is a file lists its folder, so a bad remembered path from before heals itself.
  - On Windows every existing drive (C:\\, D:\\, …) is a sidebar shortcut.
  - Returns `sep`.
- **`backend/config.py` `same_path()`:** compares paths ignoring case and "/" vs "\\" on Windows
  (`os.path.normcase`). Used in:
  - `pose_viewer`: previous-tracking match and the render-over-source guard.
  - `model_store`: the "already in the models folder" check.
  - `labeler._inside_data`.
- **Verified on this Mac:**
  - Path helpers with Windows-style paths (file names, last two parts, mixed separators, joins at a
    folder and at a drive root).
  - A stale remembered *file* path now opens its folder without an error.
  - The picker remembers the folder.
  - Windows path comparison (ntpath) and drive listing, simulated.
  - Mac behavior unchanged: observation default name, Save as export.
  - Real Windows behavior is still to be confirmed on a Windows PC.

## 2026-12-10: Events timeline no longer draws over itself

- **Bug:** in Behavior Scoring → Events, panning, zooming or dragging the overview strip left the
  previous frame on screen. Time labels piled into a blur and the lanes filled with old ticks.
- **Cause:** `web/js/tools/scoring/timeline.js` `_ctx()` only cleared a canvas when its size changed,
  and moving the view keeps the size.
- **Fix:** `_ctx()` clears the canvas before every redraw.
- **Verified in the browser:** zooming 8 steps, dragging the overview and dragging the lanes on a
  5,000-event observation leave a clean axis and lanes.

## 2026-12-08: TopDown arena size is configurable

- **`backend/tools/topdown.py`:** the arena (the calibrated area) has a user-defined width, height,
  unit (m, cm, mm, in, ft) and 0–4 zone radii. They used to be fixed to judo's 10 m square with 2 m / 4 m circles,
  which stays the default.
  - New `validate_arena`, `_load_arena`, `set_arena` and `/api/topdown/arena`; saved in
    `data/topdown/<video>/arena.json` and, optionally, `data/topdown/arena_default.json`.
  - `_map_tracks` scales map units per axis (rectangles work) and adds the arena position.
  - Calibration is unchanged (corners -> 600 × 600 map units), so changing the size never needs a new
    calibration, and old homographies keep working. `calibration.json` records the arena used.
  - Distance CSV: `dist_from_center_<unit>`, plus `arena_x_<unit>`, `arena_y_<unit>` and `zone`. With the
    judo default the first nine columns are identical to before.
- **`web/js/tools/topdown.js`:**
  - **Change size…** dialog (with judo and mouse examples).
  - The map is drawn at the arena's real proportions, with any number of zone circles, and distances and
    zone labels use the arena's unit.
  - Fixed two leftover "mat" button labels ("Calibrate arena", "Re-calibrate arena").
- **Verified:**
  - Judo default CSV identical to the earlier one (180 rows).
  - 40 × 40 cm distances exactly 4× the 10 m ones.
  - A 20 × 10 m rectangle scales per axis.
  - Bad inputs refused (zero size, unknown unit, more than 4 zones, text, negative zone).
  - Browser: dialog, mouse-box and 60 × 30 cm rectangle maps, then back to judo.

## 2026-12-08: Behavior Scoring tool (BORIS-style) + general wording

A new **Behavior Scoring** tab for event logging during video / audio coding and live observations,
with user-defined ethograms, key bindings, project folders, an events view built for many events,
BORIS-layout exports and sequential analyses. It works for any species: terminology is general
(subjects, behaviors, observations) and presets cover judo, mice and primates.

### New files
- **Backend:**
  - `backend/tools/scoring.py`: projects, ethogram validation and rename cascade, presets, observations, events, state pairing, exports.
  - `backend/tools/scoring_analysis.py`: summary, transitions, lag sequential, clustering, saving CSV / PNG.
  - `backend/assets/ethograms/{judo,mice,primates}.json`: preset ethograms.
- **Frontend:** `web/js/tools/scoring/`:
  - `index.js`: tab shell and shared state.
  - `projects.js`, `ethogram.js`, `observations.js`.
  - `coder.js` and `player.js`: video with sound and zoom, audio, live clock.
  - `store.js`: one shared observation with undo / redo and autosave for Code + Events.
  - `events.js` and `timeline.js`.
  - `exporter.js`, `analysis.js`, `charts.js`, `common.js`.

### Details
- **Projects:** `data/scoring/projects/<project>/` (`project.json`, `observations/obs_<id>.json`, `exports/`).
  Removed projects and observations go to `data/scoring/trash/<date>/`. Files are written atomically, and
  the previous observation is kept as `.bak`. A save is refused if the file changed elsewhere.
- **Ethogram:** subjects, behaviors (POINT / STATE, key, category, modifier sets, exclusion group),
  categories, modifier sets (values with keys, single / multiple), observation variables.
  - Validation reports every problem at once: duplicate or reserved keys, duplicate names, missing references.
  - Renames (matched by item id) are applied to every observation.
  - Removing items that have events asks first; the events are kept.
  - Presets, import / export and copy-from-project load into the editor with fresh ids.
- **Code:** subject and behavior keys, STATE start / stop paired by subject + behavior + modifiers,
  exclusion groups, a modifier picker with keys, comments, delete-last, undo / redo, speed / frame / second
  stepping, a live clock, and "Finish observation".
  - Paused video times are the start of the shown frame.
  - `VideoSource` takes `{muted}`; Behavior Scoring plays sound.
  - `/api/video/stream` also streams audio files.
- **Events:** canvas timeline (lanes per subject × behavior × state modifiers, zoom / pan, overview strip,
  playhead) and a virtual table (only visible rows drawn), filters, an issue check, add / edit / delete / undo,
  and Show in Code.
- **Exports:** events table in BORIS's tabular column order (+ Modifiers + variables) and an aggregated
  table, as TSV or CSV.
- **Analysis:**
  - Summary / time budget.
  - Lag-1 transitions: probabilities, expected counts (IPF with structural zeros when repeats are
    collapsed), adjusted residuals, p-values, Yule's Q.
  - Lag sequential: event lags or a time window, with Allison & Liker residuals.
  - Hierarchical clustering: transition-profile correlation or Jaccard / Dice co-occurrence; scipy
    linkage, dendrogram, cophenetic r.
  - Charts are drawn in the browser and saved as 2x PNG; tables are saved as CSV.
  - numpy / scipy come with ultralytics, so there are no new packages.
- **General wording in the earlier tools:**
  - On-screen "fighter" became "subject" and "mat" became "arena", with judo / mouse examples in the
    help text (`topdown.js`, `limbs.js`, `viewer.js`, `measure.py`, `limbs.py`, `topdown.py`).
  - The Labeler's default trained-model name is `<base>-custom-<task>`.
  - Data formats are unchanged (`fighter_name`, `on_mat` columns kept for compatibility).
  - The TopDown map still uses judo dimensions (10 m square, 2 / 4 m circles).

### Verified
- **Step 1, API (34/34):** projects, validation messages, rename cascade (including reordered modifier
  values), removal confirmation, observations (video, audio, live, folder), relink warning, conflict
  refusal, trash.
- **Step 2, browser:**
  - Judo video coding: exclusion auto-stop, independent left / right grip states, modifier picker,
    comment, delete, undo / redo, finish. The saved file matched every event.
  - Live primate session and an audio session (picker pauses audio; length detected).
- **Step 3:**
  - Export checks (12/12): exact BORIS column order, offsets, modifiers, variables, pairing by
    modifiers, all-observation export.
  - 5,000-event observation: zoom about 0.7 ms per step, filter about 6 ms, table scroll about 1.3 ms per step.
  - Timeline / table selection sync, edit / delete / undo, Show in Code on the exact frame (fixed: seek
    after load; nearest-frame seeking).
- **Step 4:**
  - 21/21 checks against hand calculations: counts, probabilities, expected, residuals, p, Yule's Q,
    IPF margins, lags ±1 / ±2, time window, summary durations / rates / % time with an unstopped state,
    clustering.
  - All four analyses ran in the browser on 5,000 events; PNG / CSV saving checked. Fixed chart width
    and distinct lag-line colours.

## 2026-12-08: Works from a fresh download; no lab-specific names

Goal: anyone can download the suite, run `pip install -r requirements.txt` and use it, without lab files or folders.

### Changed
- **New `requirements.txt`:** flask, ultralytics ≥ 8.4 (needed for the YOLO26 models in the Models tab),
  opencv-python, numpy and requests.
- **[fix] `backend/server.py` (`create_app`):** creates `data/` and `models/` at start. On a fresh download
  (both are git-ignored), the file browser's data shortcut was missing, and the browser could fail to open,
  because it starts in the data folder.
- **Labels in the app:**
  - Pose Viewer: **Repair IDs** (was "Repair AlphaPose IDs"). It and **3D view** are now hidden unless the
    loaded file supports them; they were disabled for every YOLO file.
  - Labeler: **Import dataset…** (was "Import CustomLabeler dataset…").
  - The file browser's shortcut to the folder holding the suite shows that folder's real name (was "Alvarado Lab").
  - Messages, tooltips and dialog titles no longer name AlphaPose, 2dTrack, TopDownView, CustomLabeler or
    RevampedLimbCollection (`viewer.js`, `topdown.js`, `labeler.js`, `limbs.js`, `pose_viewer.py`, `topdown.py`).
- **README:** written for any user, covering install, start, the Models tab and each tool by what it does.
  It now includes a "Limb measurement method" section; the history moved to a short "Background" section.
  `backend/__init__.py` and a `labeler.py` docstring no longer name lab folders.

### Verified
- **Clean copy test:** only the files git keeps (no `data/`, `models/` or lab files), started with no test
  overrides. 10/10 OK: data and models folders created inside the copy, empty model list, catalogue,
  download of two models, file-browser shortcuts, pose tracking, Limb Measurement reusing that tracking,
  TopDown tracking, empty Labeler. In the browser, the first file dialog opens in the new data folder
  with no console errors.
- **Browser on existing data:** no old project names appear in any tab, and Repair IDs / 3D view are hidden
  for a YOLO tracking file.
- **Git:** only code and docs are tracked (35 files); no data or models were pushed.

## 2026-12-08: One limb measurement method (RevampedLimbCollection) in both tabs

Pose Viewer and Limb Measurement used to measure differently: 2dTrack's nose → **left ankle** in inches,
with the scale from a separate calibration frame, against RevampedLimbCollection's nose → **ankle midpoint**
in cm, from the measured frame. Pose Viewer files were never read by `CombineData.py`. Now there is one
method, so the numbers from both tabs feed the stats pipeline the same way.

### Changed
- **New `backend/measure.py`:** the RevampedLimbCollection method moved out of `limbs.py`, unchanged.
  It covers `get_base_foot_point`, `reference`, `save_measurement` (same keys plus `model`, `saved_at`, and
  the new `detection_source` / `id_type`), `list_saved`, `output_root`, `video_name_of` and
  `fighter_folder_name`. `check_layout` refuses keypoints that are not the 17-point YOLO layout.
  `list_saved` now escapes the folder path for glob, so folders with `[`, `]` work.
- **Pose Viewer** (`backend/tools/pose_viewer.py`, `web/js/tools/viewer.js`):
  - Removed the inch-based **Calibrate** step, `calibrate()` and `/api/pose/calibrate`. Height is now in cm.
    The scale is computed on the frame you're on, from the target's nose → ankle midpoint.
  - The magenta reference line and live lengths in cm match Limb Measurement. The custom A–B line is now
    yellow, so it isn't confused with the reference.
  - **Save measurement (S)** writes the same file as Limb Measurement into the shared **Save to** folder
    and asks before replacing. Files are named after the attached video, or the tracking file's video.
  - Older inch files in `data/pose/measurements/` are left as they are.
- **Limb Measurement** (`backend/tools/limbs.py`, `web/js/tools/limbs.js`):
  - New `tracked_source()` and `/api/limbs/source`. If the suite has complete pose tracking of the video
    (same video, every frame), its keypoints are used and no model runs. A new **Detections** box says
    which source is used; **Detect live instead** switches to the model. With tracking, IDs are tracker IDs.
  - `detect_frame` / `save_measurement` take `source` ("auto" / "live"), and a model is only needed for live.
  - New `pose_viewer.detection_json_path()` and `people_on_frame()` helpers.
- **Shared Save to folder** (`web/js/ui.js` `measureOutRoot` / `setMeasureOutRoot`, migrated from the old
  Limbs-only setting), plus `measureReference()`, a display copy of the backend reference.

### Verified
- **API test on scratch data:** 19/19 OK.
  - Both tabs save byte-for-byte the same JSON (apart from `saved_at`) for the same frame, fighter, ID
    and height. The numbers match an independent re-implementation of `engine.py save_data` on the raw
    keypoints.
  - Tracked source used only for complete tracking; with no tracking and no model it asks for a model;
    live still works.
  - Range, missing-ID and replace checks.
  - `CombineData.aggregate_and_merge_measurements` read the files from a scratch folder with a scratch
    master CSV. Nothing was written in RevampedLimbCollection.
- **Browser:**
  - Pose Viewer shows the cm scale and reference line, and **S** saves.
  - Limb Measurement says "Using pose tracking … no model runs", and its saved list shows the Pose Viewer save.

### Noted, not changed
- **Low-confidence keypoints:** the installed ultralytics (8.4.2) keeps coordinates for keypoints with
  near-zero confidence, such as hidden ankles. Older versions set them to (0, 0). The method treats any
  non-zero point as visible, as RevampedLimbCollection does, so a hidden ankle can enter the reference.
  This affects the original tool and the suite equally. **Decision (2026-12-08): kept as the original**,
  so measurements stay comparable with the existing RevampedLimbCollection data. `keypoints_confidence`
  is still saved with every measurement, so a threshold can be applied later in the stats if needed.

## 2026-12-08: Limb Measurement shows detections while playing

- **Bug:** pressing Play in Limb Measurement showed no skeletons. Detection was skipped during playback
  (so it would not queue a model run per frame), and pausing did not ask for the frame it stopped on,
  so nothing appeared until you stepped with A/D.
- **`web/js/stage.js` (`FrameSource`):** new optional `gate(frame) => Promise`. While playing, the next
  frame is requested only after the gate settles; timing still follows the video's fps. Tools that don't
  set it (Labeler) are unchanged.
- **`web/js/tools/limbs.js`:** the gate runs `detect()` on each frame, so every frame shown during
  playback has its skeletons. When paused, the debounced `scheduleDetect` is used as before. This matches the
  original tool, which ran the model on every frame it displayed. Playback speed is capped by the model
  (about 13–16 fps with `yolo26n-pose` on new frames; cached frames play at full speed).
- **Verified in the browser:**
  - People were detected on every sampled frame during playback, on both an uncached and a cached video.
  - After pausing, the frame shown keeps its detections.
  - D/A stepping after a pause still works.
  - Skeletons are visible mid-playback.

## 2026-12-08: "Dojo red" colour scheme

- **`web/css/style.css`:** new palette: warm charcoal backgrounds, a judo-red accent (`--accent #e8604f`,
  `--accent-2 #c0392b`) and warm grey text. The colours that were hard-coded in rules are now variables:
  `--line-hover`, `--hover` (button hover), `--selected` (file-picker selection) and `--stage` (video area).
- **`web/js/tools/viewer3d.js`:** the 3D view's background, grid and text read the theme variables
  (new `themeColor()` helper) instead of fixed blues and greys.
- **Unchanged on purpose:** skeleton and ID colours, the mat map's danger/safe circles, and the pose/detect
  badges carry meaning, so they keep their colours. Layout, buttons and text are unchanged.
- **Verified in the browser:** TopDown, Models, Labeler and the dialogs.

## 2026-12-08: Models tab, Save-as exports, already-tracked prompt, .gitignore

### New
- **Models tab** (`backend/tools/model_store.py`, `web/js/tools/models.js`, routes in `backend/server.py`,
  tab in `web/js/app.js`, styles in `web/css/style.css`):
  - Lists installed models with task and size; **Check task** probes custom weights.
  - **Download** official YOLO26 / YOLO11 / YOLOv8 pose and detect models (n–x) from the ultralytics
    GitHub release, as a background job with progress and cancel. Uses the installed `ultralytics`
    asset list and `requests`; no new packages. Files download to `<name>.part` and are renamed only
    when complete.
  - **Add model file…** copies your own `.pt` / `.onnx` / `.engine` into `models/` (asks before replacing).
  - **Remove** moves a model to `data/trash/models/<date>/` (not deleted).
  - `backend/models.py`: new `forget(name)` clears the load cache and task index after add/remove.
    Official detect names (`yolo26n.pt`, `yolo11x.pt`, …) are now recognised as detect without probing.
  - The top-bar picker is hidden on this tab; with no matching models it points to the Models tab.
- **Save as for exports** (`web/js/ui.js` `pickFile` save mode + `saveAs`, `backend/config.py`
  `output_path`):
  - Pose Viewer: frame-range JSON, overlay MP4, repaired JSON, measurement JSON. TopDown: distances CSV.
  - Each backend export takes an optional `out_path`; without it the old default location is used.
    The chosen folder must exist; the extension is added if missing; a name of `.`/`..` is refused;
    an overlay render can't be written over its own source video.
  - The dialog remembers the last folder per kind of output, asks once more before replacing a file,
    and opens at the nearest existing folder (`fsbrowse.list_dir(nearest=True)`).
  - Limb Measurement: **Save to** folder setting (`limbs.save_measurement` / `list_saved` take
    `out_root`). The `<Fighter_Name>/<video>_frame_<n>.json` layout is kept inside the chosen folder,
    and the "Saved for this video" list reads from it.
- **Already-tracked prompt** (`web/js/ui.js` `choiceDialog` + `trackingSummary`):
  - Pose Viewer *Run pose tracking*: new `pose_viewer.find_previous_tracking` and `/api/pose/previous`.
    Shows date, model, conf and frame count, notes a different video with the same name, and offers
    **Load previous** / **Re-track**. A model only has to be chosen for Re-track. The sidecar
    now also records `detections`.
  - TopDown *Open video*: same prompt; *Run tracking*'s confirmation now names the old model and the new one.
- **`.gitignore`:** keeps `data/`, `models/`, `runs/`, `*.part`, Python caches, virtual envs,
  editor/OS files, logs, `.env` and the editor extension's `.github/modernize/` out of git.

### Verified
- **API test** (scratch data and models folders, dotted-name videos): 37/37 OK.
  - Catalogue, download, skip on re-download, cancel mid-download with no file left, bad names refused.
  - Add, exists check, overwrite, refuse non-model files, strip folders from names, probe, remove to trash.
  - Previous-tracking lookup.
  - Every export to a chosen folder whose name has spaces and dots; default locations unchanged.
  - Missing folder and `..` refused; render onto the source video refused.
  - Limbs `out_root` save, list and exists check.
- **Browser:**
  - Models tab: download from the UI, then Remove.
  - TopDown and Pose Viewer prompts → Load previous.
  - CSV Save as: replace needs a second click, and saving into another folder works.
  - Limbs Save to shows the suite folder by default.
- Found and fixed during testing: a save name of `..` was resolved to the parent folder before being checked.

## 2026-12-08: TopDown could not save tracks for videos with a dot in the name

- **`backend/tools/topdown.py` (`_video_dir`):** tracking a video such as
  `OKOTANI VS. NAKANO SEMI FINAL.mp4` ran to the end and then failed with
  `FileNotFoundError: .../data/topdown/OKOTANI_VS._NAKANO_SEMI_FINAL/tracks.json`.
  - Cause: `data_path()` decides folder vs. file by looking for an extension, so it read
    `._NAKANO_SEMI_FINAL` as one and created only `data/topdown/`.
  - Fix: `_video_dir` now creates the per-video folder itself. This also covers calibration,
    importing tracks and CSV export for these videos.
  - Every other `data_path()` call ends in a real file name, so no other tool is affected.
- **Verified:** in a scratch data folder, `OKOTANI VS. NAKANO SEMI FINAL`,
  `KATO VS. SASAKI 3RD ROUND` and `aiki` all get their folder, and `tracks.json` writes.
- **Verified across all tools:** the full API test ran on copies of the test videos renamed to
  `KATO VS. SASAKI 3RD ROUND.mp4`, `OKOTANI VS. NAKANO SEMI FINAL.mp4` and `Nage.no.kata v2.avi`,
  in a scratch data folder: 120 OK. The 1 FAIL is a test-script check that looks for an old
  folder name; the file it checks is inside the data folder. Every tool wrote its files for the
  dotted names:
  - Pose Viewer: tracking, measurements, range export, overlay render.
  - TopDown: tracking, calibration, CSV.
  - Limbs: save.
  - Labeler: import, save, dataset split.

## 2026-12-08: Error-check pass (all four tools in one session)

All four tools were used in one session, switching between seven test videos (H.264, mp4v/AVI,
portrait, 3-frame, 900-frame, a damaged file, and a name with spaces and brackets). The pass found
four bugs and six smaller issues. All ten are fixed.

### Bugs fixed
1. **`backend/tools/topdown.py`, `web/js/tools/topdown.js`:** TopDown accepted bad mat corners
   (the same spot twice, three in a line, or a crossed outline) and saved a broken homography over
   the good one.
   - New `_check_corners()` (with `MIN_CORNER_GAP_PX = 10`) rejects these with a clear message.
     `calibrate()` also rejects a non-finite matrix or one with a near-zero determinant.
   - Nothing is saved on rejection, so the earlier calibration is kept.
   - The page ignores a click within 10 px of an existing corner, and it stays in calibration
     mode after a rejection.
2. **`backend/skeleton.py` (`sanitize_filename`), `backend/tools/limbs.py` (`fighter_folder_name`):**
   names such as `..` or `.hidden` could point outside their data folder. Leading dots are now
   stripped. An empty result becomes `unnamed` (pose) or is refused with "Enter a valid fighter
   name." (limbs).
3. **`web/js/stage.js`:** pressing D/A quickly on exact-frame (JPEG) sources could get stuck,
   because each step started from the frame on screen, not the one already requested.
   `FrameSource` now keeps `target`, and `Stage.step` steps from it.
4. **`web/js/tools/labeler.js` (`openReview`):** choosing another review folder dropped unsaved
   edits without asking. It now asks first, and Cancel puts the folder select back.

### Smaller issues fixed
5. **`web/js/tools/viewer.js`:** loading a new pose JSON kept the old frame position. It now opens
   on the first frame that has people, with the first person on that frame as the default target.
6. **`web/js/tools/viewer.js`:** a video that does not match the JSON (different size, or fewer
   frames) loaded silently. New `checkVideoMatch()` shows a warning.
7. **`web/js/tools/labeler.js` (`setMode`):** switching from Pose/Detect asked "discard?" even
   though the edits are kept as a draft. It now shows a toast saying so. Only Review, which has no
   drafts, still asks.
8. **`backend/video.py`, `backend/server.py`:** frame −1 returned frame 0, and `abort(404)` came
   back as 400. `get_frame` returns None for negative indexes, and the `api` decorator now
   re-raises `HTTPException`.
9. **`web/js/tools/labeler.js`:** the transport label showed the old video's frame count after
   switching to Review. `transport.update()` is now called whenever the source is cleared.
10. **`backend/tools/pose_viewer.py` (`_load`):** opening a file that is not JSON showed a Python
    decode error. It now says "`<name>` is not a JSON file (or it is damaged)."

Also:
- **`backend/tools/labeler.py` (`_task_dirs`):** video names `.`, `..` and names with path
  separators are refused.
- **`web/js/ui.js`:** confirm dialogs keep line breaks.

### Verified
- **API test script:** 119 checks pass. The 2 failures are flaws in the test, not the code:
  a path check looked for the wrong scratch-folder name, and a test clip finished before cancel
  was sent. Cancel was checked separately in the browser on the 900-frame video.
- **Browser:**
  - Limbs: 25 quick D presses land on frame 25.
  - Viewer: a new JSON starts on frame 0, and the mismatch warning shows.
  - TopDown: the duplicate-click guard works. Collinear corners are rejected, and the old
    calibration is kept.
  - Labeler:
    - The transport shows "–" in Review before a folder is chosen.
    - Switching folders with an unsaved edit asks; Cancel keeps the folder and the edit.
    - Review → Pose with an edit asks to discard.
    - Pose → Detect shows the draft toast, and the draft is back on returning to Pose.

## 2026-12-08: Build step 4 (Labeler)

### New
| File | What it does |
|---|---|
| `backend/tools/labeler.py` | Ported from CustomLabeler `main.py`, `video_engine.py`, `datasplitter.py` and `train_test.py`. Covers classes.txt, video import, saved-label loading, auto-guess, pair saving, review (list, load, save, trash), dataset import, train/val split, training and model install. |
| `backend/tools/train_worker.py` | Runs `model.train` in a separate Python process (same interpreter), so Cancel can stop it and its data-loader workers stay out of the server |
| `backend/server.py` | `/api/labeler/*` routes |
| `web/js/tools/labeler.js` | Tool UI: Pose/Detect/Review modes, the annotator ported from `annotator.py` (drag points and handles, right-click visibility, focus, numbers), compare overlay, saved-frame chips, unsaved drafts, dataset and training panel |
| `web/js/app.js` | Labeler tab enabled (placeholder no longer used). Shortcuts now also work right after clicking a checkbox. |
| `web/js/ui.js` | Confirmation dialogs keep line breaks |

Kept the same as CustomLabeler:
- the dataset layout `<video>/<pose|detect>/images|labels`
- the `<video>_000123` names
- the YOLO lines and their `str(float)` number format
- the "person is class 0" `classes.txt`
- the template skeleton for **+ Add person**
- the mouse rules: 15 px handle and 20 px keypoint hit radius, and the 2→1→0 visibility cycle
- datasplitter's 80/20 shuffle, coordinate clamping and YAML contents
- train_test.py's training settings

Fixes and changes:
- **[fix] `main.py` `run_inference`:** frames were converted to RGB before being passed to YOLO, which expects BGR, so auto-guesses ran on colour-swapped images. The BGR frame is used now.
- **[fix] `main.py` `run_inference`, detect mode:** the model's own class ids were saved (e.g. COCO "tie" = 27) instead of the `classes.txt` id. Guesses now keep the class name and get the right id when saved.
- **[fix] `main.py` `try_load_existing_labels`:** a frame saved with nobody in it (an empty label file) was treated as unlabelled and auto-guessed again. It now loads as saved and empty.
- **[fix] `main.py` review mode:** saving re-encoded and overwrote the JPEG every time, losing quality. Review saves now rewrite only the label file.
- **[fix] `main.py` review mode:** opening a review folder replaced the current video name, so going back to Pose/Detect saved under the wrong name. The modes no longer share that state.
- **[fix] `main.py`:** edits were silently lost when changing frames. They are now kept as per-frame drafts, and you are asked before they are discarded (mode or video change).
- **[fix] `main.py`:** keypoints and boxes could be dragged outside the image (negative coordinates). Dragging is now limited to the image.
- **[fix] `datasplitter.py`:** `*/*/images` mixed detect pairs into the pose dataset. Each mode is now split on its own.
- **[fix] `datasplitter.py`:** the old split was deleted without asking. You are now asked first.
- **[fix] `datasplitter.py`:** the YAML was written into the current working directory. It now goes next to the split. Detect YAMLs use the `classes.txt` names instead of only "person".
- **[fix] `main.py` / `train_test.py`:** models came from `.env` paths and hard-coded `Models/...` relative paths. They now come from the model picker.
- **[change]** Backspace in Review moves the pair to `data/labeler/trash/` (after asking) instead of deleting it permanently.
- **[change]** The compare model is drawn as an overlay next to the editable guesses, instead of replacing the main model.
- **[change]** Data goes to `data/labeler/`. `judo_datasetDONTDELETE` and other folders outside the suite can be reviewed but not edited; **Import CustomLabeler dataset…** copies them in.
- **[new]** Drag inside a selected box to move the whole item; the smallest box under the cursor is picked.
- **[new]** Optional split seed, training device choice, a training job with Cancel, and adding `best.pt` to the models folder.

### Verified
On a synthetic clip, in a scratch data folder:
- Pose: auto-guess, keypoint drag, right-click occluded, draft kept across frames, S save (56 values per line, `v=1` stored)
- Detect: guesses with the `classes.txt` ids, a new label "referee" appended, move, resize, delete, save
- Compare overlay with yolov8n
- Review: focus, numbers, delete item, S save & next, Backspace → trash
- Read-only guard for folders outside the suite
- Split (pose, and detect with class names) and the replace confirmation
- A 1-epoch training job: log, best.pt, install into a scratch models folder, name-clash prompt. Cancel stopped a second run in 0.5 s with no leftover process.
- Importing `judo_datasetDONTDELETE` into a scratch folder: 234 files copied, re-import skipped all 234, 116 pose pairs found for splitting, source unchanged

## 2026-12-08: Build step 3 (Limb Measurement)

### New
| File | What it does |
|---|---|
| `backend/tools/limbs.py` | Ported from RevampedLimbCollection `engine.py` and `gui.py`. Contains: `detect_frame` (pose inference on the exact frame, cached per video/frame/model, one inference at a time), `get_base_foot_point` (unchanged), `save_measurement` (same JSON as `save_data`), and `list_saved`. |
| `backend/server.py` | Routes `/api/limbs/detect`, `/api/limbs/save`, `/api/limbs/saved` |
| `web/js/tools/limbs.js` | Tool UI: exact frames from Python, green target / red others, magenta reference line, the original Controls / Current state / Status panel, click-select, S-to-save form, saved list, optional follow mode |
| `web/css/style.css` | Limbs status and saved-list styles |
| `web/js/app.js` | Limb Measurement tab enabled (placeholder removed) |

Kept the same as RevampedLimbCollection:
- the default inference settings
- per-frame detection-index IDs
- nearest-centroid selection with no distance limit
- the nose → mid-ankle vertical reference
- the cm scale and the 8 segments
- the JSON keys, the folder/file naming (`<Fighter_Name>/<video_name>_frame_<n>.json`) and the 50–300 cm height range

Recomputing with the original formula on a saved file agrees to within 0.007 cm (rounding of the stored keypoints).

Fixes and changes:
- **[fix] `engine.py`/`gui.py`:** when the nose or both ankles were missing, nothing was saved but the GUI still said "Saved". It now shows an error and writes nothing.
- **[fix] `gui.py`:** after changing frames the selection index could silently point at a different person. The panel now shows "(not on this frame)", and saving needs the selected ID to be present on the displayed frame.
- **[fix] `engine.py`:** inference re-ran every time a frame was revisited. Detections are now cached.
- **[fix] `engine.py`:** the model path was relative (`yolo26n-pose.pt` in the working directory). The model now comes from the picker.
- **[fix]** Saving the same fighter/video/frame overwrote silently. The GUI now asks before replacing.
- **[change]** One form for name and height instead of two Tk pop-ups per save. It remembers the last values.
- **[change]** Output goes to `data/limbs/` instead of `PosterFigs/`.
- **[new]** Optional "Follow selected fighter between frames" (off by default), the saved list with click-to-jump, and the `model` and `saved_at` fields.

### Verified
- Synthetic H.264 clip:
  - model load status
  - A/D and Shift stepping with per-frame detections
  - click-select (target green, Ref H line)
  - S → form → save
  - replace prompt on re-save
  - saved list and jump
  - follow mode across 30 frames
- Saved JSON keys match a `PRELIMDATA/Data2020` file exactly (plus `model` and `saved_at`).

## 2026-12-07: Build step 2 (TopDown Tracker)

### New
| File | What it does |
|---|---|
| `backend/tools/topdown.py` | Ported from TopDownView `analyzer.py`, `transformer.py`, `config.py` and `main.py`. Contains: tracking job (`run_tracking`), `import_tracks`, `calibrate`, `import_matrix`, `open_video` (maps every foot point onto the map in one vectorised `cv2.perspectiveTransform` call and computes the radial distance), and `export_csv`. |
| `backend/assets/judo_tracker.yaml` | Copy of TopDownView's ByteTrack settings |
| `backend/server.py` | Routes `/api/topdown/open`, `/track`, `/import_tracks`, `/calibrate`, `/import_matrix`, `/export_csv` |
| `web/js/tools/topdown.js` | Tool UI: video with boxes, guided 4-corner calibration, top-down map, distance list, ID filter, trails, CSV export |
| `web/css/style.css` | TopDown layout styles (map column, prompt, stats) |
| `web/js/app.js` | TopDown tab enabled (placeholder removed) |

Kept the same as TopDownView:
- tracker settings, conf 0.5, person class
- one entry per decoded frame, foot = bottom-centre of the box
- the 600 px = 10 m map, the 2 m / 4 m circles
- the 0–600 "on mat" test and the distance formula

These were checked against the original maths on the imported `standardizedjudo_tracks.json` with `homography_matrix.npy` (0 mismatches).

Fixes and changes:
- **[fix] `analyzer.py`:** `judo_tracker.yaml` was looked up in the current working directory and silently fell back to `bytetrack.yaml` when run from elsewhere. The suite now uses an absolute path.
- **[fix] `transformer.py`:** one global `homography_matrix.npy` was shared by every video. Calibration is now stored per video, with the last calibration as the fallback.
- **[fix] `main.py`:** the required click order (TL, TR, BR, BL) was never shown. The panel now prompts for each corner, and points can be undone.
- **[fix] `main.py`:** playback ran at a fixed 33 fps whatever the video's rate. It now plays at the real fps.
- **[fix] `main.py`:** the progress dialog's Cancel did nothing. Jobs can now be cancelled.
- **[fix] `main.py`:** without a calibration nothing was drawn on the video. Boxes now always show.
- **[change]** Tracks are written inside the suite (`data/topdown/<video>/tracks.json`), not next to the video.
- **[change]** On-mat dots use per-ID colours instead of all blue.
- **[new]** Grey dashed boxes for off-mat detections, the mat outline on the video, trails, the ID filter and the distances CSV.

Also fixed in the shell (`web/js/app.js`): after a custom model was probed, the picker visibly cleared the selection even though the choice was saved.

### Verified
- Synthetic H.264 clip:
  - tracking job with `yolo26n.pt`
  - 4-corner calibration with real mouse clicks and the guided prompt
  - on-mat / off-mat classification
  - map dots, distances and zones, trails, colour-matched boxes
  - the detect-only model filter
- Import of `TopDownView/standardizedjudo_tracks.json` (833 frames, 22 IDs) and `homography_matrix.npy`: read only, copied into the scratchpad test data folder. Mapping matches TopDownView exactly.
- CSV export: 3,026 rows.

## 2026-12-07: Build step 0 (skeleton) + step 1 (Pose Viewer)

### New: suite skeleton
| File | What it does |
|---|---|
| `launch.py` | Starts the local server (127.0.0.1 only, finds a free port) and opens Google Chrome. Options: `--port`, `--no-browser`. |
| `config.json` | Port, models folder, data folder and file-picker shortcuts. Paths are relative to the suite folder. |
| `backend/config.py` | Loads the config and resolves every path to an absolute path, so nothing depends on the current working directory. `JVS_DATA_DIR` / `JVS_MODELS_DIR` environment overrides exist for testing. |
| `backend/server.py` | Flask routes for the page, models, file browser, video streaming (range requests) and exact frames, jobs, and the Pose Viewer API. Checks the Host header and requires the per-launch token on every API call. |
| `backend/jobs.py` | Background job runner with progress, log, result and cancel. |
| `backend/models.py` | Lists `models/`, works out each model's task (cached in `models/models_index.json`), and loads models with a cache. Keeps the CUDA → TensorRT `.engine` fast path with CPU fallback (ported from TopDownView `analyzer._load_model_smart` / CustomLabeler `_load_model_generic`). |
| `backend/video.py` | Video probe (fps, frame count, size) and exact frame-by-index JPEG with cached readers. |
| `backend/fsbrowse.py` | Server-side file browser used by the GUI's file picker. |
| `backend/skeleton.py`, `web/js/skeleton.js` | One shared definition of the COCO-17 / SMPL-24 edges, limb segments and keypoint names. |
| `web/index.html`, `web/css/style.css`, `web/js/app.js` | App shell: tool tabs, the global model picker (filtered by task, probes unknown custom weights), keyboard routing. |
| `web/js/api.js`, `web/js/ui.js` | API client, toasts, dialogs, file picker, jobs drawer. |
| `web/js/stage.js` | Shared video + overlay canvas used by all tools. Three frame sources: Chrome video, exact frames from Python, and a blank grid. Also zoom and pan. |
| `models/` | Copies of the weights from CustomLabeler/Models, 2dTrack, JudoPose and TopDownView. The originals are untouched. |

### New: Tool 1, Pose Viewer
`backend/tools/pose_viewer.py`, `web/js/tools/viewer.js`, `web/js/tools/viewer3d.js`

Ported from:
- 2dTrack: `poseestimation.py`, `plot.py`
- Scan2d: the older copy of 2dTrack
- Qc_MartialArts_NN: `reader.py`, `singleReader.py`, `reader_3d.py`, `repair2.py`, `frameGUIandSelect.py`, `3dSinglePersonPlot.py`, `JSON_FILES/JSONREAD.py`

The output formats are unchanged:
- `*_pose_detection.json` (2dTrack schema)
- `measurements_*.json` (2dTrack schema)
- AlphaPose records for repair and export

Fixes:
- **[fix] `2dTrack/poseestimation.py`:** `conf` was read from `boxes.data[:, 4]`, which is the **track ID** while tracking. It now uses `boxes.conf`.
- **[fix] `2dTrack/poseestimation.py`:** inference results are streamed instead of held in memory, and no blocking OpenCV preview window opens.
- **[fix] `2dTrack/plot.py`:** joints at (0,0) and low-confidence joints were drawn. The viewer now has a confidence threshold.
- **[fix] `2dTrack/plot.py`:** height calibration gave a bad scale silently when the nose or left ankle was missing. It now reports an error.
- **[fix] `frameGUIandSelect.py`:** real frame numbers were compared with PNG list positions, so the wrong frames were exported when some frames had no detections. Range export now uses real frame numbers.
- **[fix] `3dSinglePersonPlot.py`:** "Save Range" read a hardcoded Windows path, dropped the 3D joints, and created a folder named `test.json`. Range export now writes the loaded file's records unchanged.
- **[fix] `folderclear.py` / reader scripts:** they wiped output folders on import, and IDs were hardcoded (`ID_A=2`, `ID_B=1`). Nothing is deleted now, and IDs are chosen in the GUI.
- **[fix] `Scan2d/main.py`:** passed `None` to the viewer when no file was picked. Superseded by the new viewer.

Behaviour kept on purpose:
- The nose → left-ankle height reference.
- The repair2 algorithm and its tunables.
- The tracker (`botsort.yaml`) and the default conf of 0.3.

### Verified
- **Synthetic H.264 test video** (generated from ultralytics' bundled `zidane.jpg`, no lab footage):
  - pose tracking job, video overlay alignment
  - frame-accurate seeking (checked against frame numbers burned into the frames)
  - stepping and play
  - click-select, calibrate, save measurement, limbs, distance, range export
  - H.264 overlay render
- **mp4v video:** automatic fallback to exact Python frames.
- **`Qc_MartialArts_NN/repaired.json`** (4,757 frames, 7 IDs; read-only): loads in about 2 s; repair reproduces all 24,545 records.
- **Synthetic AlphaPose-3D (SMPL24):** 3D view, rotate, and range export keeping the 3D joints.
- **Server guards:** requests without the token, or from a foreign Host, get 403.

### Note
An early backend smoke test wrote three small files into `data/pose/` (`exports/repaired_frames_0-10.json`,
`repaired/repaired_repaired.json`, `measurements/smoke/...`). They were moved to the Trash on 2026-12-08,
together with the now-unused `web/js/tools/placeholder.js`.
