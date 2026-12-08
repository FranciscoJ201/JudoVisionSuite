# JudoVisionSuite

One local app for the lab's judo computer-vision tools: a Chrome GUI on top of a Python
backend. Python does all of the compute (YOLO inference, tracking, file I/O, training).
The browser only displays results and collects your input.

It is self-contained: nothing here imports from the other Alvarado Lab projects. The original
GUIs (2dTrack, Scan2d, Qc_MartialArts_NN, TopDownView, RevampedLimbCollection, CustomLabeler)
are left untouched.

## Start

```bash
cd "Alvarado Lab/JudoVisionSuite"
python3 launch.py
```

Chrome opens at `http://127.0.0.1:8765/`. Press **Ctrl+C** in the terminal to stop.

| Option | Effect |
|---|---|
| `--no-browser` | Don't open Chrome (open the printed URL yourself) |
| `--port 9000` | Use another port. If the port is busy, the next free one is used. |

Requirements: Python 3 with `flask`, `ultralytics`, `opencv-python`, `torch` and `numpy`.
All of these are already installed on the lab Mac. No other installs are needed.

**Security:** the server listens on `127.0.0.1` only, so other computers cannot reach it.
Every API call must carry a random token created at each launch, so other web pages open in
Chrome cannot use it either.

## Using it

1. Pick a tool tab: **Pose Viewer**, **TopDown Tracker**, **Limb Measurement**, **Labeler** or **Models**.
   No models yet? Open the **Models** tab and download one (see below).
2. Pick a model in the top bar. The list shows only models the tool can use (pose or detect).
   - **`?`** means the task is not known yet (custom weights such as `best.pt`). Selecting the model loads it once to find out.
   - **`☁`** means the file is stored in iCloud. It downloads the first time it is used.
3. Long tasks (tracking, rendering, training) run in the background. Use **Jobs** (top right) for progress, logs and Cancel.
4. Files are opened through the suite's own file picker, because Chrome cannot give Python real file paths.
   The sidebar has shortcuts to the data folder, Alvarado Lab and your home folder.
5. **Exports ask where to save.** Frame-range JSON, overlay MP4, repaired JSON, pose measurements and
   the distances CSV open a **Save as** dialog. It starts in the suite's usual folder (or the last folder
   you used for that kind of file) with the name filled in. Replacing an existing file needs a second click.
   Limb Measurement has a **Save to** folder setting instead, because it saves one file per key press.
6. **Already-tracked videos.** When you pick a video that the suite has tracked before (Pose Viewer:
   *Run pose tracking*, TopDown: *Open video*), it says when and with which model, and offers
   **Load previous** or **Re-track**.

## Models tab

- **Installed:** every file in `models/` with its task and size. **Check task** loads custom weights once to
  learn whether they are pose or detect. **Remove** moves a model to `data/trash/models/<date>/`
  (not deleted; move it back by hand to restore it).
- **Add model file…:** copies your own `.pt` / `.onnx` / `.engine` (e.g. a `best.pt`) into `models/`.
- **Download official YOLO models:** tick YOLO26 / YOLO11 / YOLOv8 pose or detect models in any size
  (n = fastest … x = most accurate) and click **Download selected**. Files come from the ultralytics GitHub
  release, download in the background (Jobs shows progress, Cancel works) and appear in the top-bar list
  when done. This is the only part of the suite that uses the internet.

## Folders

```
JudoVisionSuite/
  launch.py           start the suite
  config.json         port, models folder, data folder, file-picker shortcuts
  models/             YOLO weights (.pt / .engine). Managed in the Models tab.
  data/               everything the suite writes
    pose/detections/    pose tracking JSON (+ .meta.json recording video, model, fps)
    pose/measurements/  limb measurement JSON, one folder per video
    pose/exports/       frame-range exports
    pose/repaired/      AlphaPose ID-repair output
    pose/renders/       overlay MP4s
    topdown/<video>/    tracks.json, meta.json, homography.npy, calibration.json, radial_distances.csv
    topdown/homography_default.npy   last calibration (fallback for videos without their own)
    limbs/<Fighter_Name>/<video>_frame_<n>.json   limb measurements (the layout CombineData.py reads)
    labeler/dataset/    classes.txt, videos/, <video>/<pose|detect>/images|labels  (CustomLabeler layout)
    labeler/splits/<mode>/   train/val split + <mode>.yaml
    labeler/runs/<mode>/     training runs (weights/best.pt, results.png)
    labeler/trash/           pairs removed in Review (not permanently deleted)
    trash/models/<date>/     models removed in the Models tab
  backend/            Python: server, jobs, models, video, file browser, one module per tool
    tools/pose_viewer.py  tools/topdown.py  tools/limbs.py  tools/labeler.py
    tools/train_worker.py      runs one training in its own Python process
    tools/model_store.py       Models tab: official model list, download, add, remove
    assets/judo_tracker.yaml   ByteTrack settings (copy of TopDownView's)
  web/                the GUI (HTML / CSS / JS modules, no external libraries)
    js/stage.js         shared video + overlay canvas (zoom, pan, frame sources)
    js/tools/viewer.js  Pose Viewer
    js/tools/topdown.js TopDown Tracker
    js/tools/limbs.js   Limb Measurement
    js/tools/labeler.js Labeler
    js/tools/models.js  Models tab
  .gitignore          keeps data/, models/, runs/, caches and OS files out of git
```

`config.json` paths are relative to this folder (`~` and absolute paths also work).

## Tool 1: Pose Viewer

Replaces 2dTrack, Scan2d, the Qc_MartialArts_NN readers and its 3D player.

| Feature | How |
|---|---|
| Run pose tracking | **Run pose tracking on video…** uses the pose model in the top bar, BoT-SORT and the `conf` field (default 0.3). Writes `data/pose/detections/<video>_pose_detection.json` in the 2dTrack format, then loads it. |
| Open existing data | **Open pose JSON…** accepts 2dTrack YOLO JSON or AlphaPose JSON (2D, or 3D with `pred_xyz_jts` / `keypoints_3d`). The format is detected automatically. If the JSON was made by the suite, its video is attached automatically. |
| Video under skeletons | **Attach / change video…** Chrome plays the video. If Chrome can't decode it (e.g. mp4v files), the suite switches to exact frames from Python. |
| Old plot look | **Background → Blank canvas**: white canvas with a 100 px grid, stepping only through frames that have detections. |
| Hide weak joints | The **Min joint conf** slider |
| Target ID | Click a skeleton, or use the **Target ID** list. The target is drawn thicker and marked ★. |
| Height calibration | Enter the height in inches, then **Calibrate on this frame**. The scale is height ÷ \|nose.y − left-ankle.y\|, the same as 2dTrack. Lengths then show in inches. |
| Limbs / custom line | **Toggle limbs** shows the 8 saved segments with their lengths. **Line A,B** draws a line between any two keypoints (default 0,15 = nose to left ankle). |
| Save measurement | **Save measurement JSON** writes `data/pose/measurements/<video>/measurements_<fighter>_frame_<f>_id_<id>.json`, the same keys as 2dTrack. |
| Two-person distance | Hip midpoint to hip midpoint (or nose if the hips are missing) between two chosen IDs, as in the Qc reader |
| AlphaPose ID repair | **Repair AlphaPose IDs**: the repair2.py algorithm, writes `data/pose/repaired/<name>_repaired.json` and loads it |
| Frame-range export | Set Start/End (**= current** buttons), optionally only the target ID. Writes the records unchanged (3D joints included) to `data/pose/exports/`. |
| Overlay video | **Render overlay MP4**: rendered in Python to `data/pose/renders/` (H.264, plays in Chrome) |
| 3D view | **3D view** (AlphaPose-3D only). Drag to rotate, wheel to zoom, R to reset. |

**Shortcuts:**
- **←/→** step one frame; **Shift+←/→** step 10 frames
- **Space** play/pause
- **Home/End** jump to the first/last frame
- **R** reset zoom (or the 3D view)
- **Mouse wheel** zoom
- **Alt+drag** or **middle-drag** pan

## Tool 2: TopDown Tracker

Replaces TopDownView. Pick a **detect** model in the top bar (TopDownView used `yolo26x.pt`).

| Feature | How |
|---|---|
| Open a match | **Open video…** If the suite already has tracks and a calibration for this video, they load instantly. |
| Track people | **Run tracking**: YOLO + ByteTrack (`backend/assets/judo_tracker.yaml`), person class, `conf` 0.5. Every decoded frame gets an entry. Writes `data/topdown/<video>/tracks.json` (same schema as `<video>_tracks.json`). |
| Reuse old work | **Import existing tracks JSON…** (a TopDownView `<video>_tracks.json`) and **Import homography .npy…** (`homography_matrix.npy`). Both are *copied* into the suite. |
| Calibrate | **Calibrate mat**, then click the 4 corners of the 10 m × 10 m square. The panel tells you which corner is next: **top-left → top-right → bottom-right → bottom-left**. Backspace undoes a point, Esc cancels. Saved per video, and also as the default for videos that have none. |
| Map | 600×600 map with the 2 m (green) and 4 m (red) circles. On-mat fighters are drawn in their ID colour, off-mat detections as grey dots. Optional trails show the last 45 frames. |
| Distances | Live distance from the mat centre for each on-mat ID, with its zone (centre / 2–4 m / outside 4 m) |
| Video overlay | Coloured boxes and IDs for on-mat fighters, grey dashed boxes for off-mat detections (toggle), and the calibrated mat outline |
| Filter IDs | Click the ID chips to hide or show IDs on both views |
| Export | **Export distances CSV**: frame, time, ID, foot position, map position, distance in metres and on-mat flag for every tracked point |

"On the mat" means the foot point (bottom-centre of the box) lands inside the 600×600 map. This is the same test TopDownView used.

**Shortcuts:**
- **←/→** step; **Shift+←/→** step 10 frames
- **Space** play/pause
- **Home/End** jump to the first/last frame
- **R** reset zoom
- While calibrating: **Backspace** undo a point, **Esc** cancel

## Tool 3: Limb Measurement

Replaces RevampedLimbCollection. Pick a **pose** model in the top bar (the original used `yolo26n-pose.pt`).

| Feature | How |
|---|---|
| Open | **Open video…** Frames are served by Python, so the image you see is exactly the frame the model ran on. |
| Detect | The pose model runs on each frame you stop on, with default settings as before. Results are cached, so returning to a frame is instant. |
| Select | Click a fighter: the nearest keypoint centroid is selected, as before. The target turns green, with the magenta nose → mid-ankle reference line and "Ref H" in pixels. Everyone else is red. |
| IDs | IDs are the detection order on each frame, as in the original. Optionally tick **Follow selected fighter between frames** to re-select the nearest fighter automatically after moving. |
| Save | **S** (or the button) opens a form for the fighter name and height in cm (50–300). It remembers the last values and asks before replacing an existing file. |
| Output | `data/limbs/<Fighter_Name>/<video_name>_frame_<n>.json`, with exactly the original keys plus `model` and `saved_at`. Run `CombineData.py` on `data/limbs` the same way as on `PRELIMDATA/Data2020`. |
| Saved list | All saves for the current video. Click one to jump to its frame. |

Maths unchanged:
- reference = \|mid-ankle y − nose y\| px
- scale = height_cm ÷ reference
- each of the 8 segments = 2D pixel length × scale

**Shortcuts:**
- **A/←** and **D/→** step one frame; with **Shift**, 10 frames
- **S** save
- **Esc** clear the selection
- **Home/End** jump to the first/last frame
- **R** reset zoom

## Tool 4: Labeler

Replaces CustomLabeler (`main.py`, `datasplitter.py`, `train_test.py`). Pick a **pose** or **detect** model in the top bar to match the mode.

| Feature | How |
|---|---|
| Modes | **Pose** (17 keypoints + box), **Detect** (labelled boxes), **Review** (fix saved pairs) |
| Import video | **Import video…** copies it into `data/labeler/dataset/videos/`, as the original did. Already-imported videos are in the list. |
| Auto-guess | Frames with no saved labels are guessed with the top-bar model. **Guess this frame again** replaces what is shown. |
| Compare model | Optional second model, drawn as a dashed pink overlay (not editable, not saved). Replaces "2b. Load Base Model to Compare". |
| Edit | Drag keypoints or the yellow corner handles. Click inside a box to select it, and drag inside a selected box to move the whole item. **Right-click** a keypoint to cycle visible (green) → occluded (red) → hidden (grey). |
| Add / delete | **+ Add person** (template skeleton) or **+ Add object** (asks for a label; new labels are added to `classes.txt`). **Del** or **Backspace** deletes the selected item. |
| Focus / numbers | **F** dims everyone except the selected item. **Show keypoint #** labels the joints. |
| Save | **S** or **Save pair** writes `<video>/<mode>/labels/<video>_000123.txt` (YOLO format, same number format as before) and the exact frame as `images/<video>_000123.jpg`. |
| Unsaved edits | Kept per frame while you move around (shown as `123*` in Saved frames). You are asked before they are discarded. |
| Review | Pick a labelled folder (or **Other folder…**). **S** saves and goes to the next image, **D** skips, **A** goes back, **Backspace** moves the pair to `data/labeler/trash/` after asking. Only the label file is rewritten. Folders outside the suite are read-only. |
| Old dataset | **Import CustomLabeler dataset…** copies `judo_datasetDONTDELETE` (images, labels, classes.txt, optionally videos) into the suite. Files already there are kept, and the source is not changed. |
| Split | **Build train/val split** for pose or detect: shuffles 80/20 (or your fraction, optional seed), clamps coordinates to 0–1 and writes `splits/<mode>/<mode>.yaml` with absolute paths. Asks before replacing an old split. |
| Train | Uses the top-bar model as base weights, with train_test.py's defaults (150 epochs, patience 20, batch 16, imgsz 640, dropout 0.1, augment). Device: auto / cpu / mps / cuda. It runs in the background with the log in **Jobs**, and **Cancel** stops it. When it finishes, you can add `best.pt` to the models folder under a name you choose. |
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
## Changes

See `CHANGELOG.md` for the bugs fixed relative to the original projects.
