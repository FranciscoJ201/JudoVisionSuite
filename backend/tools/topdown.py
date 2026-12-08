"""TopDown Tracker tool backend.

Port of TopDownView (PyQt6). Python does all the compute: ByteTrack person
tracking, the mat homography, mapping every foot point onto the top-down map
and the radial distance from the mat centre. The browser only draws.

Origins of the ported logic:
* ``run_tracking``      <- TopDownView/analyzer.py ``MatchAnalyzer.analyze_video`` / ``save_tracks``
* ``calibrate``         <- TopDownView/transformer.py ``PerspectiveManager.compute_and_save_matrix``
* ``_map_tracks``       <- TopDownView/main.py ``draw_tracks_from_memory`` (transform + distance)
* constants             <- TopDownView/config.py

Files (all inside the suite, per video):
    data/topdown/<video_stem>/tracks.json       same schema as <video>_tracks.json
    data/topdown/<video_stem>/meta.json         video path, model, conf, tracker
    data/topdown/<video_stem>/homography.npy    3x3 matrix (same as homography_matrix.npy)
    data/topdown/<video_stem>/calibration.json  the 4 clicked points + mat settings
    data/topdown/homography_default.npy         last calibration, used for videos without their own
"""

import csv
import json
import os
import shutil
import time

import cv2
import numpy as np

from ..config import ASSETS_DIR, data_path, output_path
from ..models import fresh_model, require_task
from ..skeleton import sanitize_filename
from ..video import probe

# --- constants from TopDownView/config.py ---
MAP_SIZE = 600                  # top-down map is MAP_SIZE x MAP_SIZE pixels
MAT_REAL_DIM_METERS = 10.0      # the clicked square is 10 m x 10 m (incl. danger zone)
METERS_PER_PIXEL = MAT_REAL_DIM_METERS / MAP_SIZE
CONF_THRESHOLD = 0.5
DANGER_RADIUS_M = 4.0           # red circle on the map
SAFE_RADIUS_M = 2.0             # green circle on the map
TRACKER_YAML = os.path.join(ASSETS_DIR, "judo_tracker.yaml")
CORNER_NAMES = ["top-left", "top-right", "bottom-right", "bottom-left"]


def _video_dir(video_path):
    """
    Args:
        video_path (str): Absolute video path.

    Returns:
        str: ``data/topdown/<sanitized video stem>`` (created).
    """
    stem = sanitize_filename(os.path.splitext(os.path.basename(video_path))[0])
    # Create the folder here: data_path() would read a dot in the name
    # (e.g. "KATO_VS._SASAKI") as a file extension and skip creating it.
    d = data_path("topdown", stem, make=False)
    os.makedirs(d, exist_ok=True)
    return d


def _default_matrix_path():
    """
    Returns:
        str: Path of the suite-wide fallback homography.
    """
    return data_path("topdown", "homography_default.npy")


# =========================================================================
# 1. TRACKING (YOLO + ByteTrack, judo_tracker.yaml)
# =========================================================================

def run_tracking(job, video_path, model_name, conf=CONF_THRESHOLD, classes=(0,)):
    """
    Track people through a video and save their boxes and foot points.

    Same behaviour as TopDownView: every decoded frame gets an entry (empty
    list when nobody is tracked), only boxes with a track id are kept, and the
    foot point is the bottom-centre of the box. The tracker config is the
    suite's copy of ``judo_tracker.yaml`` (absolute path, so it no longer
    silently falls back to ``bytetrack.yaml`` when run from another folder).

    Args:
        job (Job): Job handle (progress, log, cancel).
        video_path (str): Absolute video path.
        model_name (str): Detect model in the models folder (TopDownView used yolo26x.pt).
        conf (float): Detection confidence threshold (TopDownView: 0.5).
        classes (tuple[int]): Class ids to track (0 = person for COCO models).

    Returns:
        dict: ``tracks_path`` and ``frames`` processed.
    """
    info = probe(video_path)
    job.log(f"Video: {info['name']}  {info['width']}x{info['height']}  "
            f"{info['fps']:.2f} fps  {info['frame_count']} frames")
    job.log(f"Loading model {model_name} ...")
    require_task(model_name, ("detect",))
    model = fresh_model(model_name)
    job.log(f"Tracker: {TRACKER_YAML}")

    cap = cv2.VideoCapture(video_path)
    total = max(1, info["frame_count"])
    tracks, idx, t0 = {}, 0, time.time()
    try:
        while cap.isOpened():
            job.check_cancel()
            ok, frame = cap.read()
            if not ok:
                break
            results = model.track(frame, classes=list(classes), persist=True, verbose=False,
                                  tracker=TRACKER_YAML, conf=float(conf))
            frame_tracks = []
            for r in results:
                if r.boxes.id is None:
                    continue
                boxes = r.boxes.xyxy.cpu().numpy()
                ids = r.boxes.id.cpu().numpy().astype(int)
                for (x1, y1, x2, y2), tid in zip(boxes.tolist(), ids.tolist()):
                    frame_tracks.append({"id": int(tid), "box": [x1, y1, x2, y2],
                                         "foot": [(x1 + x2) / 2, y2]})
            tracks[idx] = frame_tracks
            idx += 1
            if idx % 10 == 0:
                job.set_progress(100.0 * idx / total)
            if idx % 300 == 0:
                job.log(f"frame {idx}/{total}  ({idx / max(1e-6, time.time() - t0):.1f} fps)")
    finally:
        cap.release()

    d = _video_dir(video_path)
    tracks_path = os.path.join(d, "tracks.json")
    with open(tracks_path, "w") as f:
        json.dump(tracks, f)
    with open(os.path.join(d, "meta.json"), "w") as f:
        json.dump({"video_path": video_path, "model": model_name, "conf": conf,
                   "tracker": "judo_tracker.yaml", "frames": idx,
                   "created": time.strftime("%Y-%m-%d %H:%M:%S")}, f, indent=4)
    job.log(f"Saved tracks for {idx} frames to {tracks_path}")
    return {"tracks_path": tracks_path, "frames": idx}


def import_tracks(video_path, tracks_json_path):
    """
    Copy an existing TopDownView ``<video>_tracks.json`` into the suite so it
    can be used without re-running tracking. The original file is not changed.

    Args:
        video_path (str): Video the tracks belong to.
        tracks_json_path (str): Existing tracks JSON (frame -> list of {id, box, foot}).

    Returns:
        dict: Same as ``open_video``.
    """
    with open(tracks_json_path) as f:
        data = json.load(f)
    if not isinstance(data, dict) or not all(isinstance(v, list) for v in list(data.values())[:5]):
        raise ValueError("Not a TopDownView tracks file (expected {frame: [{id, box, foot}, ...]}).")
    d = _video_dir(video_path)
    shutil.copyfile(tracks_json_path, os.path.join(d, "tracks.json"))
    with open(os.path.join(d, "meta.json"), "w") as f:
        json.dump({"video_path": video_path, "imported_from": tracks_json_path,
                   "created": time.strftime("%Y-%m-%d %H:%M:%S")}, f, indent=4)
    return open_video(video_path)


# =========================================================================
# 2. CALIBRATION (homography)
# =========================================================================

MIN_CORNER_GAP_PX = 10   # corners closer than this are treated as a double click


def _check_corners(src):
    """
    Reject corner sets that cannot describe the mat: two corners on the same
    spot, three in a line, or a crossed / folded outline (wrong click order).
    Nothing is saved when this raises, so a good calibration is never replaced
    by a bad one.

    Args:
        src (numpy.ndarray): (4, 2) clicked points, in click order
            (top-left, top-right, bottom-right, bottom-left).

    Raises:
        ValueError: With a message the GUI shows.
    """
    for i in range(4):
        for j in range(i + 1, 4):
            if np.hypot(*(src[i] - src[j])) < MIN_CORNER_GAP_PX:
                raise ValueError(f"The {CORNER_NAMES[i]} and {CORNER_NAMES[j]} corners are on the same spot. "
                                 "Click the 4 mat corners again.")
    # z of the cross product at each corner: all the same sign for a convex outline
    cross = []
    for i in range(4):
        a, b, c = src[i], src[(i + 1) % 4], src[(i + 2) % 4]
        cross.append(float((b[0] - a[0]) * (c[1] - b[1]) - (b[1] - a[1]) * (c[0] - b[0])))
    area = 0.5 * abs(sum(float(src[i][0] * src[(i + 1) % 4][1] - src[(i + 1) % 4][0] * src[i][1]) for i in range(4)))
    side = max(np.hypot(*(src[i] - src[(i + 1) % 4])) for i in range(4))
    tiny = 0.02 * side * side   # cross products / area below this count as "in a line"
    if any(abs(c) < tiny for c in cross):
        raise ValueError("Three or more corners are in a line. Click the 4 mat corners again.")
    if not (all(c > 0 for c in cross) or all(c < 0 for c in cross)):
        raise ValueError("The corners make a crossed outline. Click them in order: "
                         "top-left, top-right, bottom-right, bottom-left.")
    if area < tiny:
        raise ValueError("The corners are almost in a line. Click the 4 mat corners again.")


def calibrate(video_path, points):
    """
    Compute the homography from 4 clicked mat corners to the square map and
    save it for this video (and as the suite default).

    Click order must be top-left, top-right, bottom-right, bottom-left
    (the order TopDownView assumed; the GUI now tells the user).

    Args:
        video_path (str): Video being calibrated.
        points (list[list[float]]): Four [x, y] points in original video pixels.

    Returns:
        dict: Same as ``open_video`` (with freshly mapped tracks).
    """
    if len(points) != 4:
        raise ValueError("Need exactly 4 points to calibrate.")
    src = np.float32(points)
    _check_corners(src)
    dst = np.float32([[0, 0], [MAP_SIZE, 0], [MAP_SIZE, MAP_SIZE], [0, MAP_SIZE]])
    matrix = cv2.getPerspectiveTransform(src, dst)
    if not np.all(np.isfinite(matrix)) or abs(np.linalg.det(matrix)) < 1e-12:
        raise ValueError("These corners do not give a usable calibration. Click the 4 mat corners again.")
    d = _video_dir(video_path)
    np.save(os.path.join(d, "homography.npy"), matrix)
    np.save(_default_matrix_path(), matrix)
    with open(os.path.join(d, "calibration.json"), "w") as f:
        json.dump({"points": [[float(x), float(y)] for x, y in points],
                   "order": CORNER_NAMES, "map_size": MAP_SIZE,
                   "mat_meters": MAT_REAL_DIM_METERS,
                   "created": time.strftime("%Y-%m-%d %H:%M:%S")}, f, indent=4)
    return open_video(video_path)


def import_matrix(video_path, npy_path):
    """
    Use an existing ``homography_matrix.npy`` (e.g. TopDownView's) for this
    video. It is copied; the original is not changed.

    Args:
        video_path (str): Video to attach the matrix to.
        npy_path (str): Path of a saved 3x3 numpy matrix.

    Returns:
        dict: Same as ``open_video``.
    """
    m = np.load(npy_path)
    if m.shape != (3, 3):
        raise ValueError(f"Expected a 3x3 matrix, got shape {m.shape}.")
    d = _video_dir(video_path)
    np.save(os.path.join(d, "homography.npy"), m)
    cal_path = os.path.join(d, "calibration.json")
    if os.path.exists(cal_path):
        os.replace(cal_path, cal_path + ".bak")   # old clicked points no longer match
    return open_video(video_path)


def _load_matrix(video_path):
    """
    Args:
        video_path (str): Video path.

    Returns:
        tuple[numpy.ndarray | None, str | None]: (matrix, source) where source
        is "video" (its own calibration), "default" (suite fallback) or None.
    """
    p = os.path.join(_video_dir(video_path), "homography.npy")
    if os.path.exists(p):
        return np.load(p), "video"
    if os.path.exists(_default_matrix_path()):
        return np.load(_default_matrix_path()), "default"
    return None, None


# =========================================================================
# 3. OPEN / MAP
# =========================================================================

def _load_tracks(video_path):
    """
    Args:
        video_path (str): Video path.

    Returns:
        tuple[dict | None, str | None]: (frame -> tracks, path) or (None, None).
    """
    p = os.path.join(_video_dir(video_path), "tracks.json")
    if not os.path.exists(p):
        return None, None
    with open(p) as f:
        return {int(k): v for k, v in json.load(f).items()}, p


def _map_tracks(tracks, matrix):
    """
    Project every foot point onto the map and compute the radial distance
    from the mat centre, vectorised over the whole video in one call.

    Args:
        tracks (dict): frame -> list of {id, box, foot}.
        matrix (numpy.ndarray | None): Homography (None = not calibrated).

    Returns:
        dict: frame (str) -> list of rows
        ``[id, x1, y1, x2, y2, map_x, map_y, dist_m, inside]`` where map values
        are None without a matrix and ``inside`` is 1 when the point lands on
        the 600x600 map (TopDownView's "player" test) else 0.
    """
    flat = [(f, t) for f in sorted(tracks) for t in tracks[f]]
    mapped = None
    if matrix is not None and flat:
        feet = np.float32([t["foot"] for _, t in flat]).reshape(-1, 1, 2)
        mapped = cv2.perspectiveTransform(feet, matrix).reshape(-1, 2)
    out = {str(f): [] for f in tracks}
    c = MAP_SIZE / 2
    for n, (f, t) in enumerate(flat):
        x1, y1, x2, y2 = (round(v, 1) for v in t["box"])
        if mapped is None:
            out[str(f)].append([t["id"], x1, y1, x2, y2, None, None, None, 0])
            continue
        mx, my = float(mapped[n, 0]), float(mapped[n, 1])
        inside = int(0 <= mx <= MAP_SIZE and 0 <= my <= MAP_SIZE)
        dist_m = float(np.hypot(mx - c, my - c)) * METERS_PER_PIXEL
        out[str(f)].append([t["id"], x1, y1, x2, y2, round(mx, 1), round(my, 1), round(dist_m, 3), inside])
    return out


def open_video(video_path):
    """
    Everything the GUI needs for one video.

    Args:
        video_path (str): Absolute video path.

    Returns:
        dict: ``video`` (probe info), ``tracks_path`` (or None), ``meta``,
        ``frames`` (see ``_map_tracks``; None without tracks), ``ids``,
        ``calibration`` ({source, points, matrix}) and map constants
        ``map_size``, ``mat_meters``, ``danger_m``, ``safe_m``.
    """
    info = probe(video_path)
    tracks, tracks_path = _load_tracks(video_path)
    matrix, source = _load_matrix(video_path)
    d = _video_dir(video_path)
    points = None
    cal_path = os.path.join(d, "calibration.json")
    if source == "video" and os.path.exists(cal_path):
        with open(cal_path) as f:
            points = json.load(f).get("points")
    meta = {}
    if os.path.exists(os.path.join(d, "meta.json")):
        with open(os.path.join(d, "meta.json")) as f:
            meta = json.load(f)
    ids = sorted({t["id"] for v in (tracks or {}).values() for t in v})
    return {
        "video": info, "tracks_path": tracks_path, "meta": meta,
        "frames": _map_tracks(tracks, matrix) if tracks is not None else None,
        "ids": ids,
        "calibration": {"source": source, "points": points,
                        "matrix": matrix.tolist() if matrix is not None else None},
        "map_size": MAP_SIZE, "mat_meters": MAT_REAL_DIM_METERS,
        "danger_m": DANGER_RADIUS_M, "safe_m": SAFE_RADIUS_M, "corners": CORNER_NAMES,
    }


def export_csv(video_path, out_path=None):
    """
    Write every tracked point with its map position and radial distance to CSV
    (new; TopDownView only showed distances live).

    Args:
        video_path (str): Video with tracks and a calibration.
        out_path (str | None): File chosen in the "Save as" dialog; None uses
            ``data/topdown/<video>/radial_distances.csv``.

    Returns:
        dict: ``path`` of the CSV and ``rows`` written.
    """
    tracks, _ = _load_tracks(video_path)
    if tracks is None:
        raise ValueError("No tracks for this video yet.")
    matrix, _ = _load_matrix(video_path)
    if matrix is None:
        raise ValueError("Calibrate the mat first.")
    info = probe(video_path)
    mapped = _map_tracks(tracks, matrix)
    path = output_path(os.path.join(_video_dir(video_path), "radial_distances.csv"), out_path, ".csv")
    rows = 0
    with open(path, "w", newline="") as f:
        w = csv.writer(f)
        w.writerow(["frame", "time_s", "id", "foot_x", "foot_y", "map_x", "map_y",
                    "dist_from_center_m", "on_mat"])
        for fr in sorted(tracks):
            for t, row in zip(tracks[fr], mapped[str(fr)]):
                w.writerow([fr, round(fr / info["fps"], 3), t["id"], round(t["foot"][0], 1),
                            round(t["foot"][1], 1), row[5], row[6], row[7], row[8]])
                rows += 1
    return {"path": path, "rows": rows}
