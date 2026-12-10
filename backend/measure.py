"""Limb measurement method shared by every tool (RevampedLimbCollection).

The suite measures limbs one way only, so numbers from the Limb Measurement
tab and the Pose Viewer tab are the same and both feed the stats pipeline
(``RevampedLimbCollection/CombineData.py`` reads ``measurements_cm`` from
``<root>/<Fighter_Name>/*.json``).

Method (unchanged from RevampedLimbCollection/engine.py):
* foot base   = midpoint of both ankles, or the one valid ankle
* reference   = |foot base y - nose y| in pixels, on the measured frame
* scale       = fighter height (cm) / reference px
* segments    = the 8 ``LIMB_SEGMENTS_TO_SAVE`` lengths x scale, in cm

Origins:
* ``get_base_foot_point``  <- engine.py ``get_base_foot_point`` (unchanged)
* ``save_measurement``     <- engine.py ``PoseEngine.save_data`` (same JSON keys,
                              plus ``model``, ``saved_at``, ``detection_source``
                              and ``id_type``)

Output layout:
    <root>/<Fighter_Name>/<video_name>_frame_<frame>.json
where <root> is ``data/limbs`` unless the user picked another folder.
"""

import glob
import json
import os
import time

import numpy as np

from .config import data_path
from .skeleton import LIMB_SEGMENTS_TO_SAVE, REF_HEAD_IDX, REF_LEFT_FOOT_IDX, REF_RIGHT_FOOT_IDX

NUM_KPTS = 17   # the method needs the 17-point YOLO pose layout


def video_name_of(video_path):
    """
    Video name used in filenames, exactly as the original: stem with spaces
    replaced by underscores.

    Args:
        video_path (str): Video path.

    Returns:
        str: e.g. "All_japan_2024".
    """
    return os.path.splitext(os.path.basename(video_path))[0].replace(" ", "_")


def fighter_folder_name(fighter_name):
    """
    Folder name for a fighter, as the original (spaces -> underscores), with
    path separators removed so a name can never escape the output folder.

    Args:
        fighter_name (str): Name typed by the user.

    Returns:
        str: e.g. "Atsuya_Yoshino".

    Raises:
        ValueError: If nothing usable is left (e.g. the name was "..").
    """
    name = fighter_name.strip().replace(" ", "_").replace("/", "-").replace("\\", "-")
    name = name.lstrip(".")   # never "." / ".." (parent folder) or a hidden folder
    if not name:
        raise ValueError("Enter a valid subject name.")
    return name


def get_base_foot_point(kp):
    """
    Midpoint between both ankles (or the one valid ankle) as the vertical base.
    Unchanged from RevampedLimbCollection/engine.py.

    Args:
        kp (numpy.ndarray): (17, 3) keypoints of one person.

    Returns:
        tuple[float | None, float | None]: (x, y), or (None, None) if neither
        ankle is valid (x > 0 and y > 0).
    """
    la, ra = kp[REF_LEFT_FOOT_IDX], kp[REF_RIGHT_FOOT_IDX]
    lv, rv = la[0] > 0 and la[1] > 0, ra[0] > 0 and ra[1] > 0
    if lv and rv:
        return (float(la[0]) + float(ra[0])) / 2.0, (float(la[1]) + float(ra[1])) / 2.0
    if lv:
        return float(la[0]), float(la[1])
    if rv:
        return float(ra[0]), float(ra[1])
    return None, None


def reference(kp):
    """
    Reference height in pixels: |mid-ankle y - nose y| (vertical only, as the original).

    Args:
        kp (numpy.ndarray): (17, 3) keypoints.

    Returns:
        dict | None: ``{"px", "head": [x, y], "base": [x, y]}`` or None when the
        nose or both ankles are missing.
    """
    head = kp[REF_HEAD_IDX]
    bx, by = get_base_foot_point(kp)
    if head[1] == 0 or by is None:
        return None
    return {"px": float(abs(by - head[1])), "head": [float(head[0]), float(head[1])], "base": [bx, by]}


def check_layout(kp):
    """
    Make sure a person's keypoints use the 17-point YOLO pose layout.

    Args:
        kp (array-like): Keypoints of one person.

    Returns:
        numpy.ndarray: (17, 3) float array.

    Raises:
        ValueError: If the layout is different.
    """
    kp = np.asarray(kp, dtype=float)
    if kp.ndim != 2 or kp.shape[0] != NUM_KPTS or kp.shape[1] < 3:
        raise ValueError("Limb measurement needs the 17-keypoint YOLO pose layout.")
    return kp[:, :3]


def output_root(out_root=None):
    """
    Folder that holds the per-fighter measurement folders.

    Args:
        out_root (str | None): Folder chosen in the GUI, or None for ``data/limbs``.

    Returns:
        str: Absolute folder path.

    Raises:
        ValueError: If the chosen folder does not exist.
    """
    if not out_root:
        return data_path("limbs")
    root = os.path.abspath(os.path.expanduser(out_root))
    if not os.path.isdir(root):
        raise ValueError(f"Folder does not exist: {root}")
    return root


def save_measurement(kp, *, video_name, frame, target_id, fighter_name, height_cm, model,
                     detection_source, id_type, out_root=None, overwrite=False):
    """
    Measure one fighter on one frame and write the JSON (RevampedLimbCollection format).

    JSON keys (unchanged): ``fighter_name``, ``video_source``, ``frame``,
    ``target_id``, ``height_cm``, ``reference_height_px``,
    ``scale_factor_cm_per_px``, ``mean_keypoint_confidence``,
    ``measurements_cm`` (8 segments), ``keypoints_confidence`` (17),
    ``keypoints_xy`` (17 x [x, y]); plus ``model``, ``saved_at``,
    ``detection_source`` and ``id_type``.

    Fix vs original: when the nose or ankles were missing the original saved
    nothing but still showed "Saved". This raises an error the GUI shows.

    Args:
        kp (array-like): (17, 3) keypoints [x, y, conf] of the fighter.
        video_name (str): Video name for the filename (see ``video_name_of``).
        frame (int): Frame index.
        target_id (int): The fighter's ID on that frame.
        fighter_name (str): Fighter name (folder name, spaces -> "_").
        height_cm (float): Real height in cm (50-300, as the original dialog).
        model (str | None): Pose model that produced the keypoints.
        detection_source (str): "live" (model run on this frame) or "tracked"
            (keypoints from a pose tracking file).
        id_type (str): "detection" (per-frame index) or "track" (tracker ID).
        out_root (str | None): Output folder (None = data/limbs).
        overwrite (bool): Replace an existing file for the same fighter/video/frame.

    Returns:
        dict: ``path``, ``data`` (saved JSON), ``exists`` (True and nothing
        written when the file exists and ``overwrite`` is False).
    """
    fighter_name = (fighter_name or "").strip()
    if not fighter_name:
        raise ValueError("Enter the subject's name.")
    height_cm = float(height_cm)
    if not 50 <= height_cm <= 300:
        raise ValueError("Height must be between 50 and 300 cm.")
    kp = check_layout(kp)
    ref = reference(kp)
    if ref is None or ref["px"] < 1e-6:
        raise ValueError("Head or ankle keypoints not detected cleanly. Try another frame.")

    folder = os.path.join(output_root(out_root), fighter_folder_name(fighter_name))
    os.makedirs(folder, exist_ok=True)
    path = os.path.join(folder, f"{video_name}_frame_{int(frame)}.json")
    if os.path.exists(path) and not overwrite:
        return {"path": path, "exists": True, "data": None}

    scale = float(height_cm / ref["px"])
    conf = [round(float(p[2]), 3) for p in kp]
    out = {
        "fighter_name": fighter_name,
        "video_source": video_name,
        "frame": int(frame),
        "target_id": int(target_id),
        "height_cm": height_cm,
        "reference_height_px": round(ref["px"], 2),
        "scale_factor_cm_per_px": scale,
        "mean_keypoint_confidence": round(float(np.mean(conf)), 3),
        "measurements_cm": {},
        "keypoints_confidence": conf,
        "keypoints_xy": [[round(float(p[0]), 2), round(float(p[1]), 2)] for p in kp],
        "model": model,
        "saved_at": time.strftime("%Y-%m-%d %H:%M:%S"),
        "detection_source": detection_source,
        "id_type": id_type,
    }
    for a, b, name in LIMB_SEGMENTS_TO_SAVE:
        d = float(np.hypot(kp[b, 0] - kp[a, 0], kp[b, 1] - kp[a, 1])) * scale
        out["measurements_cm"][name] = round(d, 2)
    with open(path, "w") as f:
        json.dump(out, f, indent=4)
    return {"path": path, "exists": False, "data": out}


def list_saved(video_name, out_root=None):
    """
    Measurements already saved for a video (any fighter), for the GUI's
    "Saved" list.

    Args:
        video_name (str): Video name as used in filenames (see ``video_name_of``).
        out_root (str | None): Output folder (None = data/limbs).

    Returns:
        dict: ``root`` (the output folder) and ``items``: list of
        ``{fighter, frame, path, height_cm, target_id}`` sorted by frame, plus
        ``fighters``: {fighter: total files saved for that fighter (all videos)}.
    """
    root = output_root(out_root)
    items, fighters = [], {}
    for folder in sorted(glob.glob(os.path.join(glob.escape(root), "*"))):
        if not os.path.isdir(folder):
            continue
        files = glob.glob(os.path.join(glob.escape(folder), "*.json"))
        fighters[os.path.basename(folder)] = len(files)
        for p in glob.glob(os.path.join(glob.escape(folder), f"{glob.escape(video_name)}_frame_*.json")):
            try:
                with open(p) as f:
                    d = json.load(f)
            except (OSError, ValueError):
                continue
            items.append({"fighter": d.get("fighter_name", os.path.basename(folder)),
                          "frame": d.get("frame"), "path": p,
                          "height_cm": d.get("height_cm"), "target_id": d.get("target_id")})
    items.sort(key=lambda x: (x["frame"] is None, x["frame"]))
    return {"root": root, "items": items, "fighters": fighters}
