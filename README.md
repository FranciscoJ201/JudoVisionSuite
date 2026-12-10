# JudoVisionSuite

A local desktop tool for analysing behavior from video: pose tracking, a top-down arena tracker,
limb measurement, a YOLO labelling / training tool and BORIS-style behavioral scoring, all in one
browser window. It was built for judo, but nothing is tied to people: with animal models (pose or
detection weights trained on, say, mice) and your own ethogram, the same tools work for animal studies.
Throughout this README, "subject" means whoever is observed (judo: an athlete; mice: one mouse).

Everything runs on your own computer. A small Python server does the work (YOLO inference,
tracking, file handling, training) and the browser is only the interface. No account, cloud
service or internet connection is needed, except to download models in the **Models** tab.

## Install

You need **Python 3.10 or newer** (tested with 3.11 on macOS and on Windows; Linux should work).

```bash
git clone https://github.com/FranciscoJ201/JudoVisionSuite.git
cd JudoVisionSuite
pip install -r requirements.txt
```

That's all: no other files or folders are needed. The `data/` and `models/` folders are created the
first time you start the suite, and models are downloaded from the **Models** tab.

`ultralytics` installs PyTorch for you. If you want GPU acceleration, install the PyTorch build
for your machine first (see pytorch.org); the suite uses CUDA or Apple Silicon (MPS) when available.

## Start

From the `JudoVisionSuite` folder:

```bash
python3 launch.py
```

The GUI opens in your browser at `http://127.0.0.1:8765/` (Chrome is preferred, other modern
browsers work). Press **Ctrl+C** in the terminal to stop the suite.

| Option | Effect |
|---|---|
| `--no-browser` | Don't open a browser; open the printed address yourself |
| `--port 9000` | Use another port. If it's busy, the next free one is used. |

On first start, open the **Models** tab and download a model, or add your own weights.
Settings such as the default port and the data and models folders are in `config.json`.

**Privacy and security:** the server only accepts connections from your own computer
(`127.0.0.1`), and every request needs a random key created at each start, so other websites
open in your browser can't use it. Your videos and results stay in the folders you choose.

## Using it

1. Pick a tool tab: **Pose Viewer**, **TopDown Tracker**, **Limb Measurement**, **Labeler**, **Behavior Scoring** or **Models**.
   No models yet? Open the **Models** tab and download one (see below).
2. Pick a model in the top bar. The list shows only models the current tool can use (pose or detect).
   - **`?`** means the task isn't known yet (custom weights such as `best.pt`). Selecting the model loads it once to find out.
   - **`☁`** means the file is in cloud storage (e.g. iCloud) and downloads the first time it's used.
3. Long tasks (tracking, rendering, training) run in the background. **Jobs** (top right) shows progress and logs, and can cancel them.
4. Files are opened with the suite's own file browser, because browsers don't give programs the real path of a file.
   Its sidebar has shortcuts to the suite's data folder, the folder the suite is in (shown by its name), your home folder
   and, on Windows, every drive (C:, D:, …);
   add more under `browse_roots` in `config.json`.
5. **Exports ask where to save.** Frame-range JSON, overlay MP4 and the distances CSV open a
   **Save as** dialog. It starts in the suite's usual folder (or the last folder you used for that kind of file)
   with the name filled in. Replacing an existing file needs a second click.
   Limb measurements (both tabs) use one shared **Save to** folder instead, because they save one file per key press.
6. **Already-tracked videos.** When you pick a video that the suite has tracked before (Pose Viewer:
   *Run pose tracking*, TopDown: *Open video*), it says when and with which model, and offers
   **Load previous** or **Re-track**.

## Models tab

- **Installed:** every file in `models/` with its task and size. **Check task** loads custom weights once to
  learn whether they are pose or detect. **Remove** moves a model to `data/trash/models/<date>/`
  (not deleted; move it back by hand to restore it).
- **Add model file…:** copies your own `.pt` / `.onnx` / `.engine` (e.g. a `best.pt` from training) into `models/`.
- **Download official YOLO models:** tick YOLO26 / YOLO11 / YOLOv8 pose or detect models in any size
  (n = fastest … x = most accurate) and click **Download selected**. Files come from the Ultralytics GitHub
  release, download in the background (Jobs shows progress, Cancel works) and appear in the top-bar list
  when done. This is the only part of the suite that uses the internet.

## Folders

```
JudoVisionSuite/
  launch.py           start the suite
  config.json         port, models folder, data folder, file-browser shortcuts
  requirements.txt    Python packages (pip install -r requirements.txt)
  models/             YOLO weights (.pt / .onnx / .engine), managed in the Models tab
  data/               everything the suite writes (created at first start)
    pose/detections/    pose tracking JSON (+ .meta.json recording video, model, fps)
    pose/exports/       frame-range exports
    pose/renders/       overlay MP4s
    topdown/<video>/    tracks.json, meta.json, homography.npy, calibration.json, radial_distances.csv
    topdown/homography_default.npy   last calibration (fallback for videos without their own)
    topdown/arena_default.json       arena size used for videos without their own (topdown/<video>/arena.json)
    limbs/<Subject_Name>/<video>_frame_<n>.json   limb measurements (default Save to folder)
    scoring/projects/<project>/   project.json (ethogram), observations/obs_<id>.json, exports/
    scoring/trash/<date>/    removed scoring projects and observations
    labeler/dataset/    classes.txt, videos/, <video>/<pose|detect>/images|labels
    labeler/splits/<mode>/   train/val split + <mode>.yaml
    labeler/runs/<mode>/     training runs (weights/best.pt, results.png)
    labeler/trash/           pairs removed in Review (not permanently deleted)
    trash/models/<date>/     models removed in the Models tab
  backend/            Python: server, jobs, models, video, file browser
    measure.py          the limb measurement method, used by both measurement tabs
    tools/              one module per tool (pose_viewer, topdown, limbs, labeler, model_store,
                        scoring, scoring_analysis)
    tools/train_worker.py      runs one training in its own Python process
    assets/judo_tracker.yaml   ByteTrack settings for the TopDown Tracker
    assets/ethograms/          preset ethograms (judo, mice, primates)
  web/                the GUI (HTML / CSS / JS modules, no external libraries)
    js/stage.js         shared video + overlay canvas (zoom, pan, frame sources)
    js/tools/           one module per tab (viewer, topdown, limbs, labeler, models)
    js/tools/scoring/   Behavior Scoring (projects, ethogram, observations, coder, events, analysis)
  .gitignore          keeps data/, models/, runs/, caches and OS files out of git
```

`config.json` paths are relative to the suite folder (`~` and absolute paths also work).

## Pose Viewer

Run YOLO pose tracking on a video, then browse, measure and export the result.

| Feature | How |
|---|---|
| Run pose tracking | **Run pose tracking on video…** uses the pose model in the top bar, BoT-SORT and the `conf` field (default 0.3). Writes `data/pose/detections/<video>_pose_detection.json`, then loads it. |
| Open existing data | **Open pose JSON…** opens a tracking file made by the suite; its video is attached automatically. |
| Video under skeletons | **Attach / change video…** The browser plays the video. If it can't decode the file (e.g. mp4v), the suite switches to exact frames from Python. |
| Blank background | **Background → Blank canvas**: skeletons on a white canvas with a 100 px grid, stepping only through frames that have detections. |
| Hide weak joints | The **Min joint conf** slider |
| Target ID | Click a skeleton, or use the **Target ID** list. The target is drawn thicker and marked ★. |
| Measurement scale | Enter the subject's height in **cm**. The scale comes from the target on the frame you're on (see [Limb measurement method](#limb-measurement-method)). The magenta line shows the reference, and lengths show in cm. |
| Limbs / custom line | **Toggle limbs** shows the 8 measured segments with their lengths. **Line A,B** draws a yellow dashed line between any two keypoints. |
| Save measurement | **S** (or **Save measurement**) asks for name and height (cm) and saves exactly what Limb Measurement saves, into the shared **Save to** folder (default `data/limbs`). |
| Two-person distance | Distance between two chosen IDs, from hip midpoint to hip midpoint (nose if the hips are missing) |
| Frame-range export | Set Start/End (**= current** buttons), optionally only the target ID. Writes the records unchanged. |
| Overlay video | **Render overlay MP4**: skeletons drawn onto the video in Python (H.264, plays in the browser) |

**Shortcuts:**
- **←/→** step one frame; **Shift+←/→** step 10 frames
- **Space** play/pause
- **Home/End** jump to the first/last frame
- **S** save measurement
- **R** reset zoom
- **Mouse wheel** zoom
- **Alt+drag** or **middle-drag** pan

## TopDown Tracker

Track everyone in a video and show their positions on a top-down map of the **arena**: the rectangle
you calibrate, with your own size and zone circles (judo: the 10 m × 10 m contest area with 2 m and
4 m zones, the default; mice: e.g. a 40 cm × 40 cm open-field floor).
Pick a **detect** model in the top bar (larger models such as `yolo26x.pt` track more reliably).

| Feature | How |
|---|---|
| Open a video | **Open video…** If the suite already has tracks and a calibration for this video, they load instantly. |
| Track people | **Run tracking**: YOLO + ByteTrack (`backend/assets/judo_tracker.yaml`), person class, `conf` 0.5. Every decoded frame gets an entry. Writes `data/topdown/<video>/tracks.json`. |
| Reuse earlier work | **Import existing tracks JSON…** (frame → list of `{id, box, foot}`) and **Import homography .npy…** (a 3×3 matrix). Both are *copied* into the suite. |
| Arena size | **Change size…**: width, height, unit (m, cm, mm, in, ft) and up to 4 zone radii, with judo and mouse examples. Saved per video and (optionally) as the default for other videos. Changing it rescales positions and distances; no new calibration is needed. |
| Calibrate | **Calibrate arena**, then click the 4 corners of the arena (top-left → top-right is its width). The panel tells you which corner is next: **top-left → top-right → bottom-right → bottom-left**. Backspace undoes a point, Esc cancels. Saved per video, and also as the default for videos that have none. |
| Map | The arena drawn at its real proportions with its zone circles. Subjects inside the arena are drawn in their ID colour, detections outside it as grey dots. Optional trails show the last 45 frames. |
| Distances | Live distance from the arena centre for each ID inside the arena, in the arena's unit, with its zone (e.g. within 2 m / 2–4 m / outside 4 m) |
| Video overlay | Coloured boxes and IDs for subjects inside the arena, grey dashed boxes for detections outside it (toggle), and the calibrated arena outline |
| Filter IDs | Click the ID chips to hide or show IDs on both views |
| Export | **Export distances CSV**: frame, time, ID, foot position, map position, `dist_from_center_<unit>`, inside-arena flag (`on_mat`), `arena_x_<unit>` / `arena_y_<unit>` (position from the top-left corner) and `zone` (0 = inside the first circle) for every tracked point. With the judo default the first nine columns are exactly as before |

"Inside the arena" means the foot point (bottom-centre of the box) lands inside the 600×600 map.

**Shortcuts:**
- **←/→** step; **Shift+←/→** step 10 frames
- **Space** play/pause
- **Home/End** jump to the first/last frame
- **R** reset zoom
- While calibrating: **Backspace** undo a point, **Esc** cancel

## Limb Measurement

Quick data collection: step to a frame, click a subject, press **S**. The pose model runs live on
whichever frame is on screen, so nothing has to be tracked in advance. If the suite already pose-tracked
the **whole** video (Pose Viewer), those keypoints are used instead and no model runs. Otherwise pick a
**pose** model in the top bar.

| Feature | How |
|---|---|
| Open | **Open video…** Frames are served by Python, so the image you see is exactly the frame the model ran on. |
| Detections | The **Detections** box says where they come from: earlier pose tracking (date and model, no model runs) or the live model. **Detect live instead** switches to the model when tracking exists. Live results are cached, so returning to a frame is instant. |
| Select | Click a subject: the one whose keypoints are centred nearest the click is selected. The target turns green, with the magenta reference line and "Ref H" in pixels. Everyone else is red. |
| IDs | Live: the detection order on each frame. From tracking: the tracker's IDs, which stay the same across frames. Tick **Follow selected subject between frames** to re-select the nearest subject automatically after moving. |
| Save | **S** (or the button) opens a form for the subject name and height in cm (50–300). It remembers the last values and asks before replacing an existing file. |
| Output | `<Save to>/<Subject_Name>/<video_name>_frame_<n>.json` (default `data/limbs`, shared with Pose Viewer). See below for the keys. |
| Saved list | All saves for the current video. Click one to jump to its frame. |

**Shortcuts:**
- **A/←** and **D/→** step one frame; with **Shift**, 10 frames
- **S** save
- **Esc** clear the selection
- **Space** play/pause
- **Home/End** jump to the first/last frame
- **R** reset zoom

### Limb measurement method

Both measurement tabs use the same code (`backend/measure.py`), so their numbers are identical:

- **reference** = \|ankle midpoint y − nose y\| in pixels, on the measured frame (one ankle if only one is visible)
- **scale** = subject height in cm ÷ reference
- **segments** = 2D pixel length × scale for 8 segments: left and right wrist–elbow, elbow–shoulder,
  hip–knee and knee–ankle

Each file is JSON with `fighter_name`, `video_source`, `frame`, `target_id`, `height_cm`,
`reference_height_px`, `scale_factor_cm_per_px`, `mean_keypoint_confidence`, `measurements_cm` (the 8
segments), `keypoints_confidence` (17), `keypoints_xy` (17 × [x, y]), `model`, `saved_at`,
`detection_source` (`live` / `tracked`) and `id_type` (`detection` / `track`).
(The field is called `fighter_name` for compatibility with existing data.) The one-folder-per-subject layout makes it easy to collect many frames per subject and summarise them later.

## Labeler

Build and train your own YOLO pose or detect models. Pick a **pose** or **detect** model in the top bar to match the mode.

| Feature | How |
|---|---|
| Modes | **Pose** (17 keypoints + box), **Detect** (labelled boxes), **Review** (fix saved pairs) |
| Import video | **Import video…** copies it into `data/labeler/dataset/videos/`. Already-imported videos are in the list. |
| Auto-guess | Frames with no saved labels are guessed with the top-bar model. **Guess this frame again** replaces what is shown. |
| Compare model | Optional second model, drawn as a dashed pink overlay (not editable, not saved) |
| Edit | Drag keypoints or the yellow corner handles. Click inside a box to select it, and drag inside a selected box to move the whole item. **Right-click** a keypoint to cycle visible (green) → occluded (red) → hidden (grey). |
| Add / delete | **+ Add person** (template skeleton) or **+ Add object** (asks for a label; new labels are added to `classes.txt`). **Del** or **Backspace** deletes the selected item. |
| Focus / numbers | **F** dims everyone except the selected item. **Show keypoint #** labels the joints. |
| Save | **S** or **Save pair** writes `<video>/<mode>/labels/<video>_000123.txt` (YOLO format) and the exact frame as `images/<video>_000123.jpg`. |
| Unsaved edits | Kept per frame while you move around (shown as `123*` in Saved frames). You are asked before they are discarded. |
| Review | Pick a labelled folder (or **Other folder…**). **S** saves and goes to the next image, **D** skips, **A** goes back, **Backspace** moves the pair to `data/labeler/trash/` after asking. Only the label file is rewritten. Folders outside the suite are read-only. |
| Import a dataset | **Import dataset…** copies an existing dataset in the same layout (images, labels, `classes.txt`, optionally videos) into the suite. Files already there are kept, and the source is not changed. |
| Split | **Build train/val split** for pose or detect: shuffles 80/20 (or your fraction, optional seed), clamps coordinates to 0–1 and writes `splits/<mode>/<mode>.yaml` with absolute paths. Asks before replacing an old split. |
| Train | Uses the top-bar model as base weights (defaults: 150 epochs, patience 20, batch 16, imgsz 640, dropout 0.1, augmentation on). Device: auto / cpu / mps / cuda. It runs in the background with the log in **Jobs**, and **Cancel** stops it. When it finishes, you can add `best.pt` to the models folder under a name you choose. |
| Runs | Past runs, with **Results** (results.png) and **Add to models**. |

**Shortcuts:**
- **A/←** and **D/→** step; with **Shift**, 10 frames
- **S** save
- **Del** or **Backspace** delete the selected item
- **F** focus
- **Space** play/pause
- **Esc** deselect
- **R** reset zoom
- Review mode: **S**, **D**, **A** and **Backspace** as above

## Behavior Scoring

Event logging for video / audio coding and live observations, in the style of BORIS. Define who you
observe (subjects) and what they do (behaviors), bind them to keys, and log events while a video or
audio file plays, or while a clock runs during a live session. The tab has six sub-tabs:

| Sub-tab | What it does |
|---|---|
| **Projects** | A project is one folder with an ethogram and its observations. Create (empty, from a preset, or copying another project's ethogram), open, edit, duplicate (with or without observations), remove (to `data/scoring/trash`). |
| **Ethogram** | **Subjects** (name, key, colour), **behaviors** (code, POINT or STATE, key, category, modifier sets, exclusion group), **categories**, **modifier sets** (values with their own keys; one or several values), **observation variables** (e.g. judo: year, round, winner; mice: genotype, treatment). Keys are single case-sensitive characters; clashes turn red and Save lists every problem. Renaming a subject, behavior, modifier value or variable renames it in every observation. **Load preset…**, **Import… / Export…** (JSON) and **Copy from project…** fill the editor; nothing changes until you save. |
| **Observations** | One coding session each: a video or audio file, or a **live** observation (a clock, no media). Add one file, every media file in a folder, or a live session; edit name, date, description, time offset and variables; **Locate…** a moved media file; **Export tables…**. |
| **Code** | Log events (keys below). Side panel: current subject, running states with elapsed time, last events (click to jump), and the key list (click works like the key). **Finish observation** offers to stop running states. Saved automatically. |
| **Events** | Zoomable timeline (one lane per subject × behavior, states as bars, points as ticks, overview strip; drag to pan, Ctrl/⌘ + wheel to zoom) and a table that stays fast with tens of thousands of events. Filter by subject, behavior, category, type or text; **Issues** lists unstopped states, STOPs without a START and events no longer in the ethogram. Add, edit (double-click / Enter), delete, undo, **Show in Code**, **Export…**. |
| **Analysis** | Summaries / time budget, transitions, lag sequential analysis and hierarchical clustering (see below). Every table saves as CSV, every chart as PNG. |

**Preset ethograms** (starting points; once edited they are simply the project's own ethogram):
- **Judo match (two athletes)**: footwork, limb used, grips with a hand modifier, stance (exclusive), attacks with a technique-group modifier, ground work, scores, penalties, referee calls.
- **Mouse open field / social interaction**: activity states (walking, immobile, freezing, rearing, digging, grooming; exclusive), center entries, social behaviors with a body-region modifier, aggression, elimination.
- **Primate focal follow (live)**: activity budget (exclusive), affiliative and agonistic events with a given / received modifier, vocalizations with a call-type modifier, self-directed behaviors.

**Coding keys:**
- **Subject key**: make that subject current (press again to clear). Events are logged for the current subject.
- **Behavior key**: POINT → logged now. STATE → START, or STOP if it is already running for that subject (and modifiers). Starting a state stops the other running states of its exclusion group for that subject.
- **Modifiers**: a picker opens (value keys, or click); video / audio pause meanwhile.
- **Space** play / pause (live: start / pause the clock) · **← / →** one frame (audio 0.1 s), **Shift** 1 s · **↑ / ↓** speed
- **Enter** comment on the last event · **Delete** remove the last event · **Ctrl/⌘+Z** undo, **Ctrl/⌘+Shift+Z** redo

While paused, an event's time is the start of the frame on screen, so times are exact and repeatable.

**Exports** (Observations → Export tables…, or Events → Export…; TSV or CSV):
- **Events**: one row per event in BORIS's tabular column order (Observation id, date, description, duration, type, Source, Time offset, Media duration, FPS, Subject, Behavior, Behavioral category, Behavior type, Time, Media file name, Image index, Image file path, Comment), plus `Modifiers` (`|`-separated) and one column per observation variable. Times include the time offset. "Observation duration" is the span from the first to the last event (live observations: the clock time).
- **Aggregated**: one row per POINT event and per state (START paired with its STOP by subject, behavior and modifiers) with start, stop, duration and frame numbers; `NA` where a state was never stopped.

**Analyses** (choose observations, e.g. by a variable value, subjects separately or combined,
behaviors, and how sequences are built: point events, states at their start, collapse repeats;
sequences never cross observations or subjects):
- **Summary**: count, total / mean / SD / min / max duration, rate per minute, % of observed time, mean latency, per subject × behavior. Unstopped states count until the end of the observation (with a warning).
- **Transitions**: lag-1 counts, conditional probabilities, expected counts, adjusted residuals z = (O − E) / √(E·(1 − row/N)·(1 − col/N)), p-values and Yule's Q; heatmap (significant cells starred) and a transition diagram. With collapsed repeats the diagonal is a structural zero and expected counts come from iterative proportional fitting.
- **Lag sequential**: for a criterion behavior, how often each target occurs at lags −n…+n (or within a time window before / after), as conditional probabilities and Allison & Liker adjusted residuals; line chart (z = ±1.96 marked) and heatmap.
- **Hierarchical clustering**: similarity from transition profiles (Pearson r) or co-occurrence within a time window (Jaccard or Dice), average / complete / single / Ward linkage; dendrogram, similarity heatmap and cophenetic correlation.

## Background

JudoVisionSuite brings together several separate research scripts into one tool, each rebuilt with
the same interface: 2dTrack and Scan2d (pose tracking and viewing), TopDownView (arena tracking),
RevampedLimbCollection (limb measurement, whose method and file format the suite keeps so existing
analysis scripts such as `CombineData.py` read its output unchanged) and CustomLabeler (labelling and
training). The Labeler reads and writes the CustomLabeler dataset layout. Behavior Scoring follows
the workflow of BORIS (Friard & Gamba, 2016) and exports its tabular event format.

`CHANGELOG.md` lists every change, including bugs fixed relative to those scripts.
