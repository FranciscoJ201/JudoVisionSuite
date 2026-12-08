"""Pose Viewer tool backend.

Replaces 2dTrack, Scan2d and the Qc_MartialArts_NN readers / 3D player.

Origins of the ported logic:
* ``run_pose_tracking``   <- 2dTrack/poseestimation.py ``poseestimate``
* ``load_pose_file``      <- 2dTrack/plot.py ``load_pose_data`` + AlphaPose
                             parsing from Qc_MartialArts_NN (reader*.py,
                             3dSinglePersonPlot.py, JSON_FILES/JSONREAD.py)
* ``save_measurement``    <- RevampedLimbCollection method, shared with Limb
                             Measurement (``backend/measure.py``)
* ``run_repair``          <- Qc_MartialArts_NN/AlphaPose_Code/repair2.py
* ``export_range``        <- frameGUIandSelect.py + JSONREAD.filecleanup (fixed)
* ``render_overlay``      <- 2dTrack ``run(save_video=True)`` + AlphaPose reader video output

Output files go to ``data/pose/...`` inside the suite.
"""

import colorsys
import json
import os
import threading
import time
from collections import defaultdict, deque

import cv2
import numpy as np

from .. import measure
from ..config import data_path, output_path
from ..models import fresh_model, require_task
from ..skeleton import COCO17_EDGES, SMPL24_EDGES, sanitize_filename
from ..video import probe

META_SUFFIX = ".meta.json"


# =========================================================================
# 1. POSE TRACKING (YOLO pose + BoT-SORT)
# =========================================================================

def run_pose_tracking(job, video_path, model_name, conf=0.3, tracker="botsort.yaml"):
    """
    Run YOLO pose tracking over a video and write the 2dTrack JSON format.

    Output record per detection (same fields as 2dTrack, so old scripts still
    read it): ``frame_index``, ``track_id_native``, ``bbox_xywh`` (pixel
    centre-x, centre-y, w, h), ``conf`` and ``keypoints_xyz`` (17 x [x, y,
    keypoint_conf]; the name is kept for compatibility, the 3rd value is a
    confidence, not z).

    Fix vs original: ``conf`` is now the real box confidence (``boxes.conf``);
    the original read ``boxes.data[:, 4]`` which is the *track id* when
    tracking is on. Results are streamed instead of held in memory, and no
    OpenCV preview window is opened.

    Args:
        job (Job): Job handle for progress / log / cancel.
        video_path (str): Absolute path of the input video or image.
        model_name (str): Pose model filename in the models folder.
        conf (float): Detection confidence threshold (2dTrack used 0.3).
        tracker (str): Ultralytics tracker config ("botsort.yaml" as in 2dTrack).

    Returns:
        dict: ``json_path``, ``meta_path``, ``video_path``, ``detections`` count.
    """
    info = probe(video_path)
    job.log(f"Video: {info['name']}  {info['width']}x{info['height']}  "
            f"{info['fps']:.2f} fps  {info['frame_count']} frames")
    job.log(f"Loading model {model_name} ...")
    require_task(model_name, ("pose",))
    model = fresh_model(model_name)

    total = max(1, info["frame_count"])
    records = []
    results = model.track(source=video_path, tracker=tracker, conf=float(conf),
                          stream=True, persist=True, verbose=False)
    t0 = time.time()
    for i, result in enumerate(results):
        job.check_cancel()
        if i % 10 == 0:
            job.set_progress(100.0 * i / total)
        if i % 200 == 0 and i:
            rate = i / max(1e-6, time.time() - t0)
            job.log(f"frame {i}/{total}  ({rate:.1f} fps)")
        kps = result.keypoints
        boxes = result.boxes
        if kps is None or boxes is None or kps.data.numel() == 0 or boxes.data.numel() == 0:
            continue
        kp_data = kps.data.cpu().numpy()
        xywh = boxes.xywh.cpu().numpy()
        confs = boxes.conf.cpu().numpy() if boxes.conf is not None else np.ones(len(kp_data))
        ids = (boxes.id.cpu().numpy().astype(int).tolist() if boxes.id is not None
               else [-1] * len(kp_data))
        for j in range(len(kp_data)):
            records.append({
                "frame_index": i,
                "track_id_native": int(ids[j]) if j < len(ids) else -1,
                "bbox_xywh": np.round(xywh[j], 1).tolist(),
                "conf": round(float(confs[j]), 4),
                "keypoints_xyz": kp_data[j].tolist(),
            })

    stem = sanitize_filename(info["stem"])
    json_path = data_path("pose", "detections", f"{stem}_pose_detection.json")
    with open(json_path, "w") as f:
        json.dump(records, f, indent=4)
    meta = {"video_path": video_path, "model": model_name, "conf": conf, "tracker": tracker,
            "fps": info["fps"], "frame_count": info["frame_count"],
            "width": info["width"], "height": info["height"], "detections": len(records),
            "created": time.strftime("%Y-%m-%d %H:%M:%S")}
    meta_path = json_path[:-5] + META_SUFFIX
    with open(meta_path, "w") as f:
        json.dump(meta, f, indent=4)
    _invalidate(json_path)
    job.log(f"Saved {len(records)} detections to {json_path}")
    return {"json_path": json_path, "meta_path": meta_path, "video_path": video_path,
            "detections": len(records)}


# =========================================================================
# 2. LOADING (YOLO 2dTrack JSON or AlphaPose 2D/3D JSON)
# =========================================================================

def _alphapose_frame_number(image_id):
    """
    Frame number from an AlphaPose ``image_id`` ("000123.jpg", "123.png",
    "img_123.jpg" -> 123). Ported from repair2.py / JSONREAD.py.

    Args:
        image_id (str): AlphaPose image id.

    Returns:
        int: Frame number (0 if none can be parsed).
    """
    base = os.path.splitext(os.path.basename(str(image_id)))[0]
    try:
        return int(base)
    except ValueError:
        for part in base.split("_")[::-1]:
            if part.isdigit():
                return int(part)
        return 0


def _alphapose_id(entry, fallback):
    """
    Args:
        entry (dict): AlphaPose record.
        fallback (int): ID to use when ``idx`` is missing.

    Returns:
        int: Track id (AlphaPose sometimes stores ``idx`` as a list).
    """
    idx = entry.get("idx", fallback)
    if isinstance(idx, (list, tuple)):
        idx = idx[0] if idx else fallback
    try:
        return int(idx)
    except (TypeError, ValueError):
        return fallback


def _parse_3d(entry):
    """
    Read 3D joints from an AlphaPose-3D record (ported from reader_3d.parse_3d).

    Args:
        entry (dict): Record with ``pred_xyz_jts`` ((J,3) or flat) or
            ``keypoints_3d`` (flat with 4 values per joint, or (J, >=3)).

    Returns:
        numpy.ndarray | None: (J, 3) array, or None if absent.
    """
    if "pred_xyz_jts" in entry:
        a = np.asarray(entry["pred_xyz_jts"], dtype=float)
        return a.reshape(-1, 3) if a.ndim == 1 else a[:, :3]
    if "keypoints_3d" in entry:
        a = np.asarray(entry["keypoints_3d"], dtype=float)
        if a.ndim == 1:
            a = a.reshape(-1, 4) if a.size % 4 == 0 else a.reshape(-1, 3)
        return a[:, :3]
    return None


def _normalize_yolo(raw):
    """
    Convert 2dTrack records into the viewer's internal per-frame structure.

    Args:
        raw (list[dict]): Records from ``*_pose_detection.json``.

    Returns:
        dict: frame -> list of persons ``{id, k, b, s, raw_index}``.
    """
    frames = defaultdict(list)
    for n, r in enumerate(raw):
        cx, cy, w, h = r.get("bbox_xywh", [0, 0, 0, 0])
        frames[int(r["frame_index"])].append({
            "id": int(r.get("track_id_native", -1)),
            "k": np.asarray(r["keypoints_xyz"], dtype=float).reshape(-1, 3),
            "b": [cx - w / 2, cy - h / 2, cx + w / 2, cy + h / 2],
            "s": float(r.get("conf", 0.0)),
            "raw_index": n,
        })
    return frames


def _normalize_alphapose(raw):
    """
    Convert AlphaPose records (2D, optionally with 3D joints) into the
    viewer's internal per-frame structure.

    Args:
        raw (list[dict]): AlphaPose records (``image_id``, ``keypoints`` flat
            51, ``box`` top-left xywh, ``score``, ``idx``, optional 3D).

    Returns:
        dict: frame -> list of persons ``{id, k, b, s, k3, raw_index}``.
    """
    frames = defaultdict(list)
    for n, r in enumerate(raw):
        f = _alphapose_frame_number(r["image_id"])
        box = r.get("box")
        b = [box[0], box[1], box[0] + box[2], box[1] + box[3]] if box and len(box) == 4 else None
        person = {
            "id": _alphapose_id(r, len(frames[f])),
            "k": np.asarray(r["keypoints"], dtype=float).reshape(-1, 3),
            "b": b, "s": float(r.get("score", 0.0)), "raw_index": n,
        }
        k3 = _parse_3d(r)
        if k3 is not None:
            person["k3"] = k3
        frames[f].append(person)
    return frames


_cache = {}            # path -> (mtime, loaded)
_cache_lock = threading.Lock()


def _invalidate(path):
    """
    Drop a file from the load cache.

    Args:
        path (str): JSON path that was (re)written.
    """
    with _cache_lock:
        _cache.pop(path, None)


def _load(path):
    """
    Load and normalise a pose JSON, cached by modification time.

    Args:
        path (str): Absolute JSON path.

    Returns:
        dict: ``format`` ("yolo" or "alphapose"), ``raw`` (original records),
        ``frames`` (frame -> persons), ``meta`` (sidecar dict or {}).

    Raises:
        ValueError: If the file is not a recognised pose JSON.
    """
    mtime = os.path.getmtime(path)
    with _cache_lock:
        hit = _cache.get(path)
        if hit and hit[0] == mtime:
            return hit[1]
    try:
        with open(path, encoding="utf-8") as f:
            raw = json.load(f)
    except (UnicodeDecodeError, json.JSONDecodeError):
        raise ValueError(f"{os.path.basename(path)} is not a JSON file (or it is damaged).")
    if not isinstance(raw, list):
        raise ValueError("Expected a JSON list of detections.")
    first = raw[0] if raw else {"frame_index": 0, "keypoints_xyz": []}  # empty = no people found
    if "frame_index" in first and "keypoints_xyz" in first:
        fmt, frames = "yolo", _normalize_yolo(raw)
    elif "image_id" in first and "keypoints" in first:
        fmt, frames = "alphapose", _normalize_alphapose(raw)
    else:
        raise ValueError("Unrecognised JSON: expected 2dTrack YOLO records "
                         "(frame_index/keypoints_xyz) or AlphaPose records (image_id/keypoints).")
    meta = {}
    meta_path = path[:-5] + META_SUFFIX if path.endswith(".json") else None
    if meta_path and os.path.exists(meta_path):
        with open(meta_path) as f:
            meta = json.load(f)
    loaded = {"format": fmt, "raw": raw, "frames": dict(frames), "meta": meta}
    with _cache_lock:
        _cache[path] = (mtime, loaded)
    return loaded


def detection_json_path(video_path):
    """
    Where ``run_pose_tracking`` saves the tracking file for a video.

    Args:
        video_path (str): Video path.

    Returns:
        str: ``data/pose/detections/<sanitized stem>_pose_detection.json`` (may not exist).
    """
    stem = sanitize_filename(os.path.splitext(os.path.basename(video_path))[0])
    return data_path("pose", "detections", f"{stem}_pose_detection.json", make=False)


def people_on_frame(json_path, frame):
    """
    The people a pose tracking file has on one frame.

    Args:
        json_path (str): Pose tracking JSON.
        frame (int): Frame index.

    Returns:
        list[tuple[int, numpy.ndarray]]: (track id, (K, 3) keypoints) per person.
    """
    return [(p["id"], p["k"]) for p in _load(json_path)["frames"].get(int(frame), [])]


def find_previous_tracking(video_path):
    """
    Look for pose tracking the suite already saved for this video, so the GUI
    can offer "Load previous" instead of tracking again.

    Args:
        video_path (str): Video the user picked.

    Returns:
        dict: ``exists`` (bool), ``json_path``, ``meta`` (the sidecar: model,
        conf, created, frame_count, video_path; empty if missing),
        ``detections`` (number of records, or None if unknown) and
        ``same_video`` (False when the saved file came from another video
        with the same file name).
    """
    json_path = detection_json_path(video_path)
    if not os.path.isfile(json_path):
        return {"exists": False, "json_path": None, "meta": {}, "detections": None, "same_video": True}
    meta = {}
    meta_path = json_path[:-5] + META_SUFFIX
    if os.path.isfile(meta_path):
        try:
            with open(meta_path) as f:
                meta = json.load(f)
        except (OSError, ValueError):
            meta = {}
    saved_video = meta.get("video_path")
    same = not saved_video or os.path.abspath(saved_video) == os.path.abspath(video_path)
    return {"exists": True, "json_path": json_path, "meta": meta,
            "detections": meta.get("detections"), "same_video": same}


def load_pose_file(path):
    """
    Load a pose JSON for the browser.

    Args:
        path (str): Absolute path of a 2dTrack YOLO JSON or AlphaPose JSON.

    Returns:
        dict: Compact JSON for the frontend: ``path``, ``format``, ``frames``
        (sorted list of ``{f, p: [{id, k, b, s, k3?}]}`` with rounded values),
        ``ids`` (all track ids), ``has_3d``, ``joints3d`` (joint count),
        ``extent`` ({w, h} max keypoint x/y * 1.1, the old plot limits),
        ``meta`` (sidecar written by ``run_pose_tracking``; has video_path).
    """
    d = _load(path)
    out_frames, ids = [], set()
    max_x = max_y = 1.0
    joints3d = 0
    for f in sorted(d["frames"]):
        persons = []
        for p in d["frames"][f]:
            k = p["k"]
            ids.add(p["id"])
            max_x = max(max_x, float(k[:, 0].max()))
            max_y = max(max_y, float(k[:, 1].max()))
            item = {"id": p["id"],
                    "k": [[round(x, 1), round(y, 1), round(c, 3)] for x, y, c in k.tolist()],
                    "b": [round(v, 1) for v in p["b"]] if p["b"] else None,
                    "s": round(p["s"], 3)}
            if "k3" in p:
                joints3d = max(joints3d, len(p["k3"]))
                item["k3"] = np.round(p["k3"], 4).tolist()
            persons.append(item)
        out_frames.append({"f": int(f), "p": persons})
    return {"path": path, "format": d["format"], "frames": out_frames,
            "ids": sorted(ids), "has_3d": joints3d > 0, "joints3d": joints3d,
            "extent": {"w": max_x * 1.1, "h": max_y * 1.1}, "meta": d["meta"]}


def _find_person(d, frame, target_id):
    """
    Args:
        d (dict): Loaded data from ``_load``.
        frame (int): Frame number.
        target_id (int): Track id.

    Returns:
        numpy.ndarray: (17, 3) keypoints of that person.

    Raises:
        ValueError: If the person is not in that frame.
    """
    for p in d["frames"].get(int(frame), []):
        if p["id"] == int(target_id):
            return p["k"]
    raise ValueError(f"ID {target_id} is not present in frame {frame}.")


# =========================================================================
# 3. MEASUREMENTS (shared RevampedLimbCollection method, backend/measure.py)
# =========================================================================

def save_measurement(json_path, frame, target_id, height_cm, fighter_name, video_path=None,
                     out_root=None, overwrite=False):
    """
    Save the target's limb lengths in cm with the suite's single measurement
    method (RevampedLimbCollection, see ``backend/measure.py``), so the
    numbers match the Limb Measurement tab and feed the stats pipeline.

    Args:
        json_path (str): Pose tracking JSON (YOLO, 17 keypoints).
        frame (int): Frame whose keypoints are measured (scale comes from the same frame).
        target_id (int): Track id of the fighter.
        height_cm (float): Fighter height in cm.
        fighter_name (str): Fighter name (output folder name).
        video_path (str | None): Video shown under the skeletons; names the file
            ``<video>_frame_<n>.json``. Defaults to the video recorded in the
            tracking file, then to the JSON's own name.
        out_root (str | None): "Save to" folder shared with Limb Measurement
            (None = data/limbs).
        overwrite (bool): Replace an existing file for the same fighter/video/frame.

    Returns:
        dict: see ``measure.save_measurement``.
    """
    d = _load(json_path)
    if d["format"] != "yolo":
        raise ValueError("Limb measurement needs a YOLO pose tracking file.")
    kp = _find_person(d, frame, target_id)
    meta = d["meta"] or {}
    vp = video_path or meta.get("video_path")
    if vp:
        vname = measure.video_name_of(vp)
    else:
        vname = os.path.splitext(os.path.basename(json_path))[0].replace("_pose_detection", "").replace(" ", "_")
    return measure.save_measurement(
        kp, video_name=vname, frame=frame, target_id=target_id, fighter_name=fighter_name,
        height_cm=height_cm, model=meta.get("model"), detection_source="tracked", id_type="track",
        out_root=out_root, overwrite=overwrite)


# =========================================================================
# 4. FRAME-RANGE EXPORT
# =========================================================================

def export_range(json_path, start_frame, end_frame, ids=None, out_path=None):
    """
    Write the records for an inclusive frame range (and optionally only some
    ids) in the file's *original* format, 3D joints included.

    Fixes vs originals: frameGUIandSelect compared real frame numbers with
    PNG list positions, and 3dSinglePersonPlot's "Save Range" ignored the
    loaded file and dropped the 3D joints. Here the real frame numbers are
    used and records are copied unchanged.

    Args:
        json_path (str): Pose JSON path.
        start_frame (int): First frame (inclusive).
        end_frame (int): Last frame (inclusive).
        ids (list[int] | None): Track ids to keep; None keeps everyone.
        out_path (str | None): File chosen in the "Save as" dialog; None uses
            ``data/pose/exports/<stem>_frames_<s>-<e>[_ids_..].json``.

    Returns:
        dict: ``path`` of the export and ``records`` count.
    """
    d = _load(json_path)
    s, e = sorted((int(start_frame), int(end_frame)))
    keep_ids = set(int(i) for i in ids) if ids else None
    idxs = []
    for f, persons in d["frames"].items():
        if s <= f <= e:
            idxs += [p["raw_index"] for p in persons if keep_ids is None or p["id"] in keep_ids]
    records = [d["raw"][i] for i in sorted(idxs)]
    stem = os.path.splitext(os.path.basename(json_path))[0]
    suffix = f"_ids_{'-'.join(str(i) for i in sorted(keep_ids))}" if keep_ids else ""
    out = output_path(None, out_path, ".json") if out_path else \
        data_path("pose", "exports", f"{stem}_frames_{s}-{e}{suffix}.json")
    with open(out, "w") as f:
        json.dump(records, f, indent=4 if d["format"] == "yolo" else None)
    return {"path": out, "records": len(records)}


# =========================================================================
# 5. ALPHAPOSE ID REPAIR (repair2.py)
# =========================================================================

POSE_HISTORY = 5            # how many past poses per ID to keep
MAX_CENTER_JUMP = 150.0     # max pixels a person can move between frames
POSE_SIM_THRESHOLD = 1.2    # lower = stricter (0 ~ identical after normalization)
CENTER_WEIGHT = 0.3         # blend center distance into the score
POSE_WEIGHT = 0.7           # blend pose distance into the score


def _visible_mask(kp, conf_thresh=0.05):
    """
    Args:
        kp (numpy.ndarray): (J, 3) keypoints.
        conf_thresh (float): Minimum score to count a joint as visible.

    Returns:
        numpy.ndarray: Boolean mask of visible joints.
    """
    return kp[:, 2] > conf_thresh


def _center_of(kp):
    """
    Args:
        kp (numpy.ndarray): (J, 3) keypoints.

    Returns:
        numpy.ndarray | None: Mean (x, y) of visible joints.
    """
    m = _visible_mask(kp)
    return kp[m, :2].mean(axis=0) if np.any(m) else None


def _normalize_pose(kp):
    """
    Centre on the visible-joint mean and scale by RMS distance (size and
    position invariant).

    Args:
        kp (numpy.ndarray): (J, 3) keypoints.

    Returns:
        numpy.ndarray | None: Normalised copy, or None if nothing is visible.
    """
    m = _visible_mask(kp)
    if not np.any(m):
        return None
    xy = kp[m, :2]
    xy0 = xy - xy.mean(axis=0, keepdims=True)
    scale = np.sqrt((xy0 ** 2).sum(axis=1).mean()) + 1e-6
    out = kp.copy()
    out[m, :2] = xy0 / scale
    return out


def _pose_distance(kp_a, kp_b):
    """
    Mean L2 distance over joints visible in both poses, after normalisation.

    Args:
        kp_a (numpy.ndarray): (J, 3) keypoints.
        kp_b (numpy.ndarray): (J, 3) keypoints.

    Returns:
        float: Distance (inf if no shared visible joints).
    """
    na, nb = _normalize_pose(kp_a), _normalize_pose(kp_b)
    if na is None or nb is None:
        return np.inf
    both = _visible_mask(na) & _visible_mask(nb)
    if not np.any(both):
        return np.inf
    return float(np.linalg.norm(na[both, :2] - nb[both, :2], axis=1).mean())


def _center_distance(kp_a, kp_b):
    """
    Args:
        kp_a (numpy.ndarray): (J, 3) keypoints.
        kp_b (numpy.ndarray): (J, 3) keypoints.

    Returns:
        float: Pixel distance between visible-joint centres (inf if missing).
    """
    ca, cb = _center_of(kp_a), _center_of(kp_b)
    return np.inf if ca is None or cb is None else float(np.linalg.norm(ca - cb))


def run_repair(job, json_path, out_path=None):
    """
    Repair inconsistent AlphaPose track ids (port of repair2.py, same
    algorithm and tunables): the id set is fixed from the first frame, each id
    keeps its last poses, and each frame's detections are greedily matched by
    a blend of pose similarity and centre distance. Teleports beyond
    ``MAX_CENTER_JUMP`` px and poses less similar than ``POSE_SIM_THRESHOLD``
    are rejected; unmatched detections are dropped.

    Args:
        job (Job): Job handle.
        json_path (str): AlphaPose JSON to repair.
        out_path (str | None): File chosen in the "Save as" dialog; None uses
            ``data/pose/repaired/<stem>_repaired.json``.

    Returns:
        dict: ``json_path`` of the repaired file and ``records`` count.
    """
    with open(json_path) as f:
        data = json.load(f)
    if not data or "image_id" not in data[0]:
        raise ValueError("ID repair needs an AlphaPose JSON (records with image_id).")

    frames_by_image = defaultdict(list)
    for entry in data:
        frames_by_image[entry["image_id"]].append(entry)
    keys = sorted(frames_by_image, key=_alphapose_frame_number)

    def kp_of(e):
        return np.asarray(e["keypoints"], dtype=float).reshape(-1, 3)

    first = frames_by_image[keys[0]]
    initial_ids = [p.get("idx") for p in first if "idx" in p]
    if len(initial_ids) != len(first) or any(i is None for i in initial_ids):
        initial_ids = list(range(len(first)))
    id_set = [_alphapose_id({"idx": i}, n) for n, i in enumerate(initial_ids)]
    history = {pid: deque(maxlen=POSE_HISTORY) for pid in id_set}
    last_center = {pid: None for pid in id_set}
    for pid, person in zip(id_set, first):
        kp0 = kp_of(person)
        history[pid].append(kp0)
        last_center[pid] = _center_of(kp0)
    job.log(f"{len(keys)} frames, locked ids from first frame: {id_set}")

    repaired = []
    for n, key in enumerate(keys):
        job.check_cancel()
        if n % 50 == 0:
            job.set_progress(100.0 * n / len(keys))
        dets = frames_by_image[key]
        det_kps = [kp_of(d) for d in dets]
        candidates = []
        for pid in id_set:
            ref = history[pid][-1] if history[pid] else None
            lc = last_center[pid]
            for j, kp in enumerate(det_kps):
                if lc is not None:
                    c = _center_of(kp)
                    if c is None or float(np.linalg.norm(c - lc)) > MAX_CENTER_JUMP:
                        continue
                if ref is None:
                    pdist = 0.5
                else:
                    pdist = _pose_distance(ref, kp)
                    if pdist > POSE_SIM_THRESHOLD:
                        continue
                if lc is None:
                    cdist = 0.0
                else:
                    cdist = _center_distance(ref if ref is not None else kp, kp)
                    if not np.isfinite(cdist):
                        cdist = MAX_CENTER_JUMP
                score = POSE_WEIGHT * pdist + CENTER_WEIGHT * (cdist / max(1.0, MAX_CENTER_JUMP))
                candidates.append((score, pid, j))
        candidates.sort(key=lambda x: x[0])
        used_pid, used_det = set(), set()
        for score, pid, j in candidates:
            if pid in used_pid or j in used_det:
                continue
            used_pid.add(pid)
            used_det.add(j)
            history[pid].append(det_kps[j])
            last_center[pid] = _center_of(det_kps[j])
            fixed = dict(dets[j])
            fixed["idx"] = pid
            repaired.append(fixed)

    stem = os.path.splitext(os.path.basename(json_path))[0]
    out = output_path(None, out_path, ".json") if out_path else \
        data_path("pose", "repaired", f"{stem}_repaired.json")
    with open(out, "w") as f:
        json.dump(repaired, f)
    job.log(f"Wrote {len(repaired)} repaired records (from {len(data)}) to {out}")
    return {"json_path": out, "records": len(repaired)}


# =========================================================================
# 6. OVERLAY VIDEO RENDER
# =========================================================================

def _id_color_bgr(track_id):
    """
    Colour per track id, matching the web viewer and 2dTrack's 10-step hsv map.

    Args:
        track_id (int): Track id.

    Returns:
        tuple[int, int, int]: BGR colour.
    """
    r, g, b = colorsys.hsv_to_rgb((int(track_id) % 10) / 10.0, 0.9, 1.0)
    return int(b * 255), int(g * 255), int(r * 255)


def _open_writer(path, fps, size):
    """
    Open an MP4 writer, preferring H.264 (plays in Chrome) and falling back to
    mp4v.

    Args:
        path (str): Output path.
        fps (float): Frame rate.
        size (tuple[int, int]): (width, height).

    Returns:
        cv2.VideoWriter: Opened writer.
    """
    for code in ("avc1", "mp4v"):
        w = cv2.VideoWriter(path, cv2.VideoWriter_fourcc(*code), fps, size)
        if w.isOpened():
            return w
    raise IOError("Could not open an MP4 video writer.")


def render_overlay(job, json_path, video_path=None, min_conf=0.3, target_id=None,
                   show_ids=True, blank=False, out_path=None):
    """
    Render skeletons onto the video (or onto a white canvas) and save an MP4.

    Args:
        job (Job): Job handle.
        json_path (str): Pose JSON path.
        video_path (str | None): Source video. Required unless ``blank``.
        min_conf (float): Joints below this keypoint confidence are not drawn.
        target_id (int | None): If given, this id is drawn thick, others thin.
        show_ids (bool): Draw "ID:n" labels.
        blank (bool): Draw on white (like the old matplotlib plot) instead of video.
        out_path (str | None): File chosen in the "Save as" dialog; None uses
            ``data/pose/renders/<stem>_overlay.mp4`` (or ``_blank.mp4``).

    Returns:
        dict: ``path`` of the MP4 and ``frames`` written.
    """
    d = _load(json_path)
    if video_path:
        info = probe(video_path)
        fps, w, h, total = info["fps"], info["width"], info["height"], info["frame_count"]
    elif blank:
        meta = d["meta"]
        fps = float(meta.get("fps", 15.0))
        all_k = np.concatenate([p["k"] for ps in d["frames"].values() for p in ps])
        w = int(meta.get("width") or all_k[:, 0].max() * 1.1)
        h = int(meta.get("height") or all_k[:, 1].max() * 1.1)
        total = max(d["frames"]) + 1
    else:
        raise ValueError("A video is needed unless rendering on a blank canvas.")
    edges_2d = COCO17_EDGES
    stem = os.path.splitext(os.path.basename(json_path))[0]
    out = output_path(None, out_path, ".mp4") if out_path else \
        data_path("pose", "renders", f"{stem}_{'blank' if blank else 'overlay'}.mp4")
    if video_path and os.path.abspath(out) == os.path.abspath(video_path):
        raise ValueError("Choose a different file name: this is the source video being read.")
    writer = _open_writer(out, fps, (w, h))
    cap = cv2.VideoCapture(video_path) if (video_path and not blank) else None
    try:
        for i in range(total):
            job.check_cancel()
            if i % 10 == 0:
                job.set_progress(100.0 * i / max(1, total))
            if cap is not None:
                ok, frame = cap.read()
                if not ok:
                    break
            else:
                frame = np.full((h, w, 3), 255, np.uint8)
            for p in d["frames"].get(i, []):
                k = p["k"]
                color = _id_color_bgr(p["id"])
                thick = 3 if target_id is None or p["id"] == int(target_id) else 1
                for a, b in edges_2d:
                    if a < len(k) and b < len(k) and k[a, 2] >= min_conf and k[b, 2] >= min_conf:
                        cv2.line(frame, (int(k[a, 0]), int(k[a, 1])), (int(k[b, 0]), int(k[b, 1])),
                                 color, thick, cv2.LINE_AA)
                for x, y, c in k:
                    if c >= min_conf:
                        cv2.circle(frame, (int(x), int(y)), 3 + thick // 2, color, -1, cv2.LINE_AA)
                if show_ids and k[0, 2] >= min_conf:
                    cv2.putText(frame, f"ID:{p['id']}", (int(k[0, 0]), int(k[0, 1]) - 12),
                                cv2.FONT_HERSHEY_SIMPLEX, 0.6, color, 2, cv2.LINE_AA)
            writer.write(frame)
    finally:
        writer.release()
        if cap is not None:
            cap.release()
    job.log(f"Saved {out}")
    return {"path": out, "frames": total}


__all__ = ["run_pose_tracking", "load_pose_file", "calibrate", "save_measurement",
           "export_range", "run_repair", "render_overlay", "SMPL24_EDGES"]
