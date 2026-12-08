# JudoVisionSuite

A local desktop tool for judo video analysis: pose tracking, a top-down mat tracker, limb
measurement and a YOLO labelling / training tool, all in one browser window.

Everything runs on your own computer. A small Python server does the work (YOLO inference,
tracking, file handling, training) and the browser is only the interface. No account, cloud
service or internet connection is needed, except to download models in the **Models** tab.

## Install

You need **Python 3.10 or newer** (tested with 3.11 on macOS; Linux should work, Windows is untested).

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

1. Pick a tool tab: **Pose Viewer**, **TopDown Tracker**, **Limb Measurement**, **Labeler** or **Models**.
   No models yet? Open the **Models** tab and download one (see below).
2. Pick a model in the top bar. The list shows only models the current tool can use (pose or detect).
   - **`?`** means the task isn't known yet (custom weights such as `best.pt`). Selecting the model loads it once to find out.
   - **`☁`** means the file is in cloud storage (e.g. iCloud) and downloads the first time it's used.
3. Long tasks (tracking, rendering, training) run in the background. **Jobs** (top right) shows progress and logs, and can cancel them.
4. Files are opened with the suite's own file browser, because browsers don't give programs the real path of a file.
   Its sidebar has shortcuts to the suite's data folder, the folder the suite is in (shown by its name) and your home folder;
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
    limbs/<Fighter_Name>/<video>_frame_<n>.json   limb measurements (default Save to folder)
    labeler/dataset/    classes.txt, videos/, <video>/<pose|detect>/images|labels
    labeler/splits/<mode>/   train/val split + <mode>.yaml
    labeler/runs/<mode>/     training runs (weights/best.pt, results.png)
    labeler/trash/           pairs removed in Review (not permanently deleted)
    trash/models/<date>/     models removed in the Models tab
  backend/            Python: server, jobs, models, video, file browser
    measure.py          the limb measurement method, used by both measurement tabs
    tools/              one module per tool (pose_viewer, topdown, limbs, labeler, model_store)
    tools/train_worker.py      runs one training in its own Python process
    assets/judo_tracker.yaml   ByteTrack settings for the TopDown Tracker
  web/                the GUI (HTML / CSS / JS modules, no external libraries)
    js/stage.js         shared video + overlay canvas (zoom, pan, frame sources)
    js/tools/           one module per tab (viewer, topdown, limbs, labeler, models)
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
| Measurement scale | Enter the fighter's height in **cm**. The scale comes from the target on the frame you're on (see [Limb measurement method](#limb-measurement-method)). The magenta line shows the reference, and lengths show in cm. |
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

Track everyone in a match video and show their positions on a top-down map of the mat.
Pick a **detect** model in the top bar (larger models such as `yolo26x.pt` track more reliably).

| Feature | How |
|---|---|
| Open a match | **Open video…** If the suite already has tracks and a calibration for this video, they load instantly. |
| Track people | **Run tracking**: YOLO + ByteTrack (`backend/assets/judo_tracker.yaml`), person class, `conf` 0.5. Every decoded frame gets an entry. Writes `data/topdown/<video>/tracks.json`. |
| Reuse earlier work | **Import existing tracks JSON…** (frame → list of `{id, box, foot}`) and **Import homography .npy…** (a 3×3 matrix). Both are *copied* into the suite. |
| Calibrate | **Calibrate mat**, then click the 4 corners of the 10 m × 10 m contest area. The panel tells you which corner is next: **top-left → top-right → bottom-right → bottom-left**. Backspace undoes a point, Esc cancels. Saved per video, and also as the default for videos that have none. |
| Map | 600×600 map with the 2 m (green) and 4 m (red) circles. On-mat fighters are drawn in their ID colour, off-mat detections as grey dots. Optional trails show the last 45 frames. |
| Distances | Live distance from the mat centre for each on-mat ID, with its zone (centre / 2–4 m / outside 4 m) |
| Video overlay | Coloured boxes and IDs for on-mat fighters, grey dashed boxes for off-mat detections (toggle), and the calibrated mat outline |
| Filter IDs | Click the ID chips to hide or show IDs on both views |
| Export | **Export distances CSV**: frame, time, ID, foot position, map position, distance in metres and on-mat flag for every tracked point |

"On the mat" means the foot point (bottom-centre of the box) lands inside the 600×600 map.

**Shortcuts:**
- **←/→** step; **Shift+←/→** step 10 frames
- **Space** play/pause
- **Home/End** jump to the first/last frame
- **R** reset zoom
- While calibrating: **Backspace** undo a point, **Esc** cancel

## Limb Measurement

Quick data collection: step to a frame, click a fighter, press **S**. The pose model runs live on
whichever frame is on screen, so nothing has to be tracked in advance. If the suite already pose-tracked
the **whole** video (Pose Viewer), those keypoints are used instead and no model runs. Otherwise pick a
**pose** model in the top bar.

| Feature | How |
|---|---|
| Open | **Open video…** Frames are served by Python, so the image you see is exactly the frame the model ran on. |
| Detections | The **Detections** box says where they come from: earlier pose tracking (date and model, no model runs) or the live model. **Detect live instead** switches to the model when tracking exists. Live results are cached, so returning to a frame is instant. |
| Select | Click a fighter: the one whose keypoints are centred nearest the click is selected. The target turns green, with the magenta reference line and "Ref H" in pixels. Everyone else is red. |
| IDs | Live: the detection order on each frame. From tracking: the tracker's IDs, which stay the same across frames. Tick **Follow selected fighter between frames** to re-select the nearest fighter automatically after moving. |
| Save | **S** (or the button) opens a form for the fighter name and height in cm (50–300). It remembers the last values and asks before replacing an existing file. |
| Output | `<Save to>/<Fighter_Name>/<video_name>_frame_<n>.json` (default `data/limbs`, shared with Pose Viewer). See below for the keys. |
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
- **scale** = fighter height in cm ÷ reference
- **segments** = 2D pixel length × scale for 8 segments: left and right wrist–elbow, elbow–shoulder,
  hip–knee and knee–ankle

Each file is JSON with `fighter_name`, `video_source`, `frame`, `target_id`, `height_cm`,
`reference_height_px`, `scale_factor_cm_per_px`, `mean_keypoint_confidence`, `measurements_cm` (the 8
segments), `keypoints_confidence` (17), `keypoints_xy` (17 × [x, y]), `model`, `saved_at`,
`detection_source` (`live` / `tracked`) and `id_type` (`detection` / `track`).
The one-folder-per-fighter layout makes it easy to collect many frames per fighter and summarise them later.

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

## Background

JudoVisionSuite brings together several separate research scripts into one tool, each rebuilt with
the same interface: 2dTrack and Scan2d (pose tracking and viewing), TopDownView (mat tracking),
RevampedLimbCollection (limb measurement, whose method and file format the suite keeps so existing
analysis scripts such as `CombineData.py` read its output unchanged) and CustomLabeler (labelling and
training). The Labeler reads and writes the CustomLabeler dataset layout.

`CHANGELOG.md` lists every change, including bugs fixed relative to those scripts.
