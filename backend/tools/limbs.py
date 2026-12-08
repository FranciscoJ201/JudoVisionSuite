"""Limb Measurement tool backend.

Port of RevampedLimbCollection (OpenCV window + Tk dialogs). Python runs the
YOLO pose model on the exact frame the GUI shows, keeps the detections in a
cache so the frame you clicked is exactly the frame that gets measured, and
writes the measurement JSON in the original format.

If the suite already pose-tracked the whole video (Pose Viewer), the tracked
keypoints are used instead and no model runs ("tracked" source). IDs are then
the tracker's IDs, which stay the same across frames.

The measurement itself (reference, scale, segments, JSON format) lives in
``backend/measure.py`` so the Pose Viewer measures exactly the same way.

Origins of the ported logic:
* ``detect_frame``   <- engine.py ``PoseEngine.process_frame`` (inference part)
* measurement        <- engine.py, see ``backend/measure.py``

Output layout (the per-fighter folder layout ``CombineData.py`` reads):
    <Save to folder, default data/limbs>/<Fighter_Name>/<video_name>_frame_<frame>.json
"""

import os
import threading
from collections import OrderedDict

import numpy as np

from .. import measure
from ..models import get_model, require_task
from ..video import get_frame, probe
from . import pose_viewer

_cache = OrderedDict()      # (video, frame, model) -> list of (17, 3) arrays
_cache_lock = threading.Lock()
_infer_lock = threading.Lock()  # one inference at a time (models are not thread-safe)
_CACHE_MAX = 2000
_tracked_cache = {}          # video path -> ((video mtime, json mtime), source or None)


def _detections(video_path, frame, model_name):
    """
    Pose detections for one frame, cached.

    Args:
        video_path (str): Video path.
        frame (int): Frame index.
        model_name (str): Pose model filename.

    Returns:
        list[numpy.ndarray]: One (17, 3) array per detected person, in YOLO's
        result order (that order is the detection ID, as in the original).
    """
    key = (video_path, int(frame), model_name)
    with _cache_lock:
        if key in _cache:
            _cache.move_to_end(key)
            return _cache[key]
    img = get_frame(video_path, frame)
    if img is None:
        raise ValueError(f"Frame {frame} could not be read.")
    with _infer_lock:
        model = get_model(model_name)
        result = model(img, verbose=False)[0]   # default settings, as the original (conf 0.25)
    dets = []
    if result.keypoints is not None:
        for kp in result.keypoints.data.cpu().numpy():
            if kp.size:
                dets.append(kp)
    with _cache_lock:
        _cache[key] = dets
        while len(_cache) > _CACHE_MAX:
            _cache.popitem(last=False)
    return dets


def tracked_source(video_path):
    """
    Pose tracking of the whole video that the suite already saved, if any.

    A tracking file counts only when it was made from this exact video and
    covers all of its frames (``run_pose_tracking`` writes its file only
    after a complete run).

    Args:
        video_path (str): Video path.

    Returns:
        dict | None: ``{"type": "tracked", "json_path", "model", "conf",
        "created"}`` or None when there is no complete tracking.
    """
    json_path = pose_viewer.detection_json_path(video_path)
    try:
        key = (os.path.getmtime(video_path), os.path.getmtime(json_path))
    except OSError:
        return None
    hit = _tracked_cache.get(video_path)
    if hit and hit[0] == key:
        return hit[1]
    src = None
    prev = pose_viewer.find_previous_tracking(video_path)
    meta = prev.get("meta") or {}
    if (prev["exists"] and meta.get("video_path") and prev["same_video"]
            and meta.get("frame_count") == probe(video_path)["frame_count"]):
        src = {"type": "tracked", "json_path": prev["json_path"], "model": meta.get("model"),
               "conf": meta.get("conf"), "created": meta.get("created")}
    _tracked_cache[video_path] = (key, src)
    return src


def _people(video_path, frame, model_name, source):
    """
    Everyone on one frame, from the tracking file or from the live model.

    Args:
        video_path (str): Video path.
        frame (int): Frame index.
        model_name (str | None): Pose model for live detection.
        source (str): "auto" (tracking file if complete, else live) or "live".

    Returns:
        tuple[list[tuple[int, numpy.ndarray]], dict]: ``[(id, (17, 3) keypoints)]``
        and the source info (``type`` "tracked" or "live", ``model``).
    """
    if source != "live":
        src = tracked_source(video_path)
        if src:
            return pose_viewer.people_on_frame(src["json_path"], frame), src
    if not model_name:
        raise ValueError("Pick a pose model in the top bar.")
    require_task(model_name, ("pose",))
    dets = _detections(video_path, frame, model_name)
    return list(enumerate(dets)), {"type": "live", "model": model_name}


def detect_frame(video_path, frame, model_name=None, source="auto"):
    """
    Detections for the GUI on one frame (tracking file, or cached live inference).

    Args:
        video_path (str): Video path.
        frame (int): Frame index.
        model_name (str | None): Pose model filename (needed for live detection).
        source (str): "auto" or "live" (see ``_people``).

    Returns:
        dict: ``frame``, ``source`` (see ``tracked_source``; ``type`` "live" otherwise)
        and ``detections``: list of ``{id, k, ref}`` where ``k`` is 17 x [x, y, conf]
        in original pixels and ``ref`` is the reference line (``measure.reference``) or None.
    """
    people, src = _people(video_path, frame, model_name, source)
    return {"frame": int(frame), "source": src, "detections": [
        {"id": int(i), "k": np.round(kp, 2).tolist(),
         "ref": measure.reference(kp) if len(kp) == measure.NUM_KPTS else None}
        for i, kp in people]}


def save_measurement(video_path, frame, model_name, target_id, fighter_name, height_cm,
                     overwrite=False, out_root=None, source="auto"):
    """
    Save the selected fighter's limb lengths in cm (shared method, see
    ``backend/measure.py``).

    Args:
        video_path (str): Video path.
        frame (int): Frame index (the same frame the GUI displayed).
        model_name (str | None): Pose model used for live detections.
        target_id (int): ID of the fighter on that frame (detection index for
            live detection, tracker ID for a tracking file).
        fighter_name (str): Fighter name (folder name, spaces -> "_").
        height_cm (float): Real height in cm (50-300, as the original dialog).
        overwrite (bool): Replace an existing file for the same fighter/video/frame.
        out_root (str | None): Output folder chosen in the GUI (None = data/limbs).
        source (str): "auto" or "live" (must match what the GUI showed).

    Returns:
        dict: see ``measure.save_measurement``.
    """
    people, src = _people(video_path, frame, model_name, source)
    kp = next((k for i, k in people if int(i) == int(target_id)), None)
    if kp is None:
        raise ValueError(f"Fighter ID {target_id} is not on frame {frame}; select the fighter again.")
    tracked = src["type"] == "tracked"
    return measure.save_measurement(
        kp, video_name=measure.video_name_of(video_path), frame=frame, target_id=target_id,
        fighter_name=fighter_name, height_cm=height_cm, model=src.get("model"),
        detection_source=src["type"], id_type="track" if tracked else "detection",
        out_root=out_root, overwrite=overwrite)


def list_saved(video_path, out_root=None):
    """
    Measurements already saved for this video (any fighter).

    Args:
        video_path (str): Video path.
        out_root (str | None): Output folder chosen in the GUI (None = data/limbs).

    Returns:
        dict: see ``measure.list_saved``.
    """
    return measure.list_saved(measure.video_name_of(video_path), out_root)
