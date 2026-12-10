"""Labeler tool backend.

Port of CustomLabeler (PyQt6 ``main.py`` + ``annotator.py`` + ``video_engine.py``,
``datasplitter.py`` and ``train_test.py``). The browser draws and edits the
annotations; Python reads frames, runs the auto-guess models, writes the YOLO
label/image pairs, builds the train/val split and runs training.

Dataset layout (same as CustomLabeler's RAW_DATA_DIR, rooted in the suite's data folder):
    data/labeler/dataset/
        classes.txt                          one class name per line ("person" is 0)
        videos/<video file>                  imported videos
        <video>/pose/images/<video>_000123.jpg
        <video>/pose/labels/<video>_000123.txt
        <video>/detect/images|labels/...
    data/labeler/splits/<task>/train|val/images|labels  + <task>.yaml   (datasplitter output)
    data/labeler/runs/<task>/<name>/                                     (training output)
    data/labeler/trash/                                                  (pairs deleted in review)

Label lines are YOLO format, written exactly as the original:
    pose:   class cx cy w h  x1 y1 v1 ... x17 y17 v17   (normalised, v = 0 hidden / 1 occluded / 2 visible)
    detect: class cx cy w h

Origins of the ported logic:
* ``classes`` / ``class_id`` / ``class_name``  <- main.py ``get_class_id`` / ``get_class_name``
* ``load_frame`` / ``_parse_label_file``       <- main.py ``try_load_existing_labels`` / ``load_review_image``
* ``guess``                                    <- main.py ``run_inference``
* ``save_pair``                                <- main.py ``save_pair``
* ``review_*``                                 <- main.py review mode
* ``run_split``                                <- datasplitter.py
* ``run_training``                             <- train_test.py (runs ``train_worker.py`` in a subprocess)
"""

import glob
import json
import os
import queue
import random
import re
import shutil
import subprocess
import sys
import threading
import time

import cv2

from ..config import CONFIG, data_path
from ..jobs import JobCancelled
from ..models import get_model, model_path, require_task, _models_dir
from ..video import get_frame, probe

TASKS = ("pose", "detect")
NUM_KPTS = 17
# Horizontal-flip keypoint order for COCO-17 (datasplitter.create_yaml).
FLIP_IDX = [0, 2, 1, 4, 3, 6, 5, 8, 7, 10, 9, 12, 11, 14, 13, 16, 15]
TRAIN_WORKER = os.path.join(os.path.dirname(os.path.abspath(__file__)), "train_worker.py")

_classes_lock = threading.Lock()
_infer_lock = threading.Lock()   # one inference at a time (models are not thread-safe)


# ---------------------------------------------------------------------------
# Paths
# ---------------------------------------------------------------------------
def dataset_root():
    """
    Returns:
        str: ``data/labeler/dataset`` (created if missing, with ``videos/``).
    """
    root = data_path("labeler", "dataset")
    os.makedirs(os.path.join(root, "videos"), exist_ok=True)
    return root


def _check_task(task):
    """
    Args:
        task (str): "pose" or "detect".

    Returns:
        str: The task.

    Raises:
        ValueError: For any other value.
    """
    if task not in TASKS:
        raise ValueError(f"Unknown mode '{task}' (expected pose or detect).")
    return task


def video_name_of(video_path):
    """
    Video name used for folders and filenames, exactly as the original
    (file name without extension; spaces are kept).

    Args:
        video_path (str): Video path.

    Returns:
        str: e.g. "All japan 2024".
    """
    return os.path.splitext(os.path.basename(video_path))[0]


def _task_dirs(video_name, task, make=True):
    """
    Image and label folders for one video and task.

    Args:
        video_name (str): See ``video_name_of``.
        task (str): "pose" or "detect".
        make (bool): Create the folders.

    Returns:
        tuple[str, str]: (images_dir, labels_dir).
    """
    if video_name in ("", ".", "..") or os.sep in video_name:
        raise ValueError(f"Unusable video name '{video_name}'; rename the video file.")
    base = os.path.join(dataset_root(), video_name, _check_task(task))
    imgs, lbls = os.path.join(base, "images"), os.path.join(base, "labels")
    if make:
        os.makedirs(imgs, exist_ok=True)
        os.makedirs(lbls, exist_ok=True)
    return imgs, lbls


def _pair_name(video_name, frame):
    """
    Args:
        video_name (str): Video name.
        frame (int): Frame index.

    Returns:
        str: ``<video>_<frame:06d>`` (the original naming).
    """
    return f"{video_name}_{int(frame):06d}"


def _inside_data(path):
    """
    Args:
        path (str): Any path.

    Returns:
        bool: True if the path is inside the suite's data folder (the only place
        the Labeler writes to or deletes from).
    """
    # normcase: Windows paths ignore upper / lower case
    root = os.path.normcase(os.path.realpath(CONFIG["data_dir"]))
    p = os.path.normcase(os.path.realpath(path))
    return p == root or p.startswith(root.rstrip(os.sep) + os.sep)


# ---------------------------------------------------------------------------
# Classes (classes.txt)
# ---------------------------------------------------------------------------
def classes():
    """
    Class names from ``classes.txt``, creating it with "person" if missing
    (as the original did on start-up).

    Returns:
        list[str]: Names; the index is the class id.
    """
    path = os.path.join(dataset_root(), "classes.txt")
    with _classes_lock:
        if not os.path.exists(path):
            with open(path, "w") as f:
                f.write("person\n")
        with open(path) as f:
            return [ln.strip() for ln in f if ln.strip()]


def class_id(label_name, add=True):
    """
    Class id for a name, appending the name to ``classes.txt`` if new
    (main.py ``get_class_id``).

    Args:
        label_name (str): Class name (lower-cased and stripped).
        add (bool): Append unknown names. If False, unknown names return None.

    Returns:
        int | None: Class id.
    """
    name = label_name.strip().lower()
    names = classes()
    if name in names:
        return names.index(name)
    if not add:
        return None
    with _classes_lock:
        with open(os.path.join(dataset_root(), "classes.txt"), "a") as f:
            f.write(f"{name}\n")
    return len(names)


def class_name(cid, names=None):
    """
    Args:
        cid (int): Class id.
        names (list[str] | None): Pre-read ``classes()`` (optional).

    Returns:
        str: Class name, or "Obj <id>" if unknown (main.py ``get_class_name``).
    """
    names = classes() if names is None else names
    return names[cid] if 0 <= cid < len(names) else f"Obj {cid}"


# ---------------------------------------------------------------------------
# Label files
# ---------------------------------------------------------------------------
def _parse_label_file(path, task=None):
    """
    Read a YOLO label file into annotation dicts.

    Args:
        path (str): ``.txt`` label path.
        task (str | None): "pose" keeps only lines with keypoints, "detect" only
            box lines (as the original per-mode filter); None keeps both (review).

    Returns:
        list[dict]: ``{"type": "person"|"object", "class_id", "label", "bbox": [cx,cy,w,h],
        "keypoints": [[x,y,v]*17] | None}``.
    """
    names = classes()
    out = []
    with open(path) as f:
        for line in f:
            parts = line.split()
            if len(parts) < 5:
                continue
            vals = list(map(float, parts))
            cid = int(vals[0])
            bbox = vals[1:5]
            if len(vals) > 5:
                if task == "detect":
                    continue
                raw = vals[5:]
                kpts = [[raw[i], raw[i + 1], int(raw[i + 2])] for i in range(0, len(raw) - 2, 3)]
                out.append({"type": "person", "class_id": cid, "label": class_name(cid, names),
                            "bbox": bbox, "keypoints": kpts})
            else:
                if task == "pose":
                    continue
                out.append({"type": "object", "class_id": cid, "label": class_name(cid, names),
                            "bbox": bbox, "keypoints": None})
    return out


def _format_lines(annotations):
    """
    Validate annotations from the GUI and format them as YOLO lines, in the
    original's number format (``str(float)``). Class ids for objects are looked
    up by label (new labels are appended to ``classes.txt``).

    Args:
        annotations (list[dict]): See ``_parse_label_file``.

    Returns:
        list[str]: One line per annotation.

    Raises:
        ValueError: On a malformed annotation.
    """
    lines = []
    for i, a in enumerate(annotations):
        bbox = [float(v) for v in a.get("bbox", [])]
        if len(bbox) != 4:
            raise ValueError(f"Item {i + 1}: bounding box must have 4 values.")
        kpts = a.get("keypoints")
        if kpts:
            if len(kpts) != NUM_KPTS:
                raise ValueError(f"Item {i + 1}: a person needs {NUM_KPTS} keypoints (got {len(kpts)}).")
            cid = int(a["class_id"]) if a.get("class_id") is not None else class_id("person")
            row = [cid] + bbox
            for x, y, v in kpts:
                v = int(v)
                if v not in (0, 1, 2):
                    raise ValueError(f"Item {i + 1}: visibility must be 0, 1 or 2.")
                row += [float(x), float(y), v]
        else:
            label = (a.get("label") or "").strip()
            cid = class_id(label) if label else int(a["class_id"])
            row = [cid] + bbox
        lines.append(" ".join(map(str, row)))
    return lines


# ---------------------------------------------------------------------------
# Videos
# ---------------------------------------------------------------------------
def run_import_video(job, src_path):
    """
    Copy a video into ``dataset/videos/`` (the original's "1. Import Video").
    A file with the same name and size already there is reused.

    Args:
        job (Job): Background job (progress / cancel).
        src_path (str): Video to import.

    Returns:
        dict: ``open_video`` result for the imported copy.
    """
    if not os.path.isfile(src_path):
        raise FileNotFoundError(src_path)
    dst = os.path.join(dataset_root(), "videos", os.path.basename(src_path))
    if os.path.realpath(src_path) == os.path.realpath(dst):
        job.log("Video is already in the dataset.")
    elif os.path.exists(dst) and os.path.getsize(dst) == os.path.getsize(src_path):
        job.log(f"Already imported: {dst}")
    else:
        if os.path.exists(dst):
            raise ValueError(f"A different video named '{os.path.basename(dst)}' is already imported. "
                             "Rename the file first.")
        total = os.path.getsize(src_path)
        done = 0
        tmp = dst + ".part"
        job.log(f"Copying to {dst}")
        try:
            with open(src_path, "rb") as fi, open(tmp, "wb") as fo:
                while True:
                    job.check_cancel()
                    chunk = fi.read(8 << 20)
                    if not chunk:
                        break
                    fo.write(chunk)
                    done += len(chunk)
                    job.set_progress(100.0 * done / max(1, total))
            os.replace(tmp, dst)
        finally:
            if os.path.exists(tmp):
                os.remove(tmp)
        shutil.copystat(src_path, dst)
    return open_video(dst)


def list_videos():
    """
    Videos in ``dataset/videos/`` with their saved-pair counts.

    Returns:
        dict: ``root`` and ``videos``: list of ``{name, path, size, pose, detect}``.
    """
    root = dataset_root()
    out = []
    for p in sorted(glob.glob(os.path.join(root, "videos", "*"))):
        if not os.path.isfile(p) or p.endswith(".part"):
            continue
        vn = video_name_of(p)
        counts = {t: len(glob.glob(os.path.join(glob.escape(os.path.join(root, vn, t, "labels")), "*.txt")))
                  for t in TASKS}
        out.append({"name": os.path.basename(p), "path": p, "size": os.path.getsize(p), **counts})
    return {"root": root, "videos": out}


def open_video(video_path):
    """
    Video info plus the frames already labelled, for each mode.

    Args:
        video_path (str): Video path (normally inside ``dataset/videos``).

    Returns:
        dict: ``/api/video/info`` fields, ``video_name``, ``in_dataset`` and
        ``saved``: {"pose": [frames], "detect": [frames]}.
    """
    info = probe(video_path)
    vn = video_name_of(video_path)
    info["video_name"] = vn
    info["in_dataset"] = _inside_data(video_path)
    info["saved"] = {t: saved_frames(vn, t) for t in TASKS}
    return info


def saved_frames(video_name, task):
    """
    Frame indices that have a saved label file.

    Args:
        video_name (str): Video name.
        task (str): "pose" or "detect".

    Returns:
        list[int]: Sorted frame indices.
    """
    _, lbls = _task_dirs(video_name, task, make=False)
    pat = re.compile(re.escape(video_name) + r"_(\d+)\.txt$")
    frames = []
    for p in glob.glob(os.path.join(glob.escape(lbls), "*.txt")):
        m = pat.search(os.path.basename(p))
        if m:
            frames.append(int(m.group(1)))
    return sorted(frames)


# ---------------------------------------------------------------------------
# Annotate mode
# ---------------------------------------------------------------------------
def load_frame(video_path, frame, task):
    """
    Saved labels for one frame, if any (main.py ``try_load_existing_labels``).

    Fix vs original: a saved file with no lines (a frame saved with every
    person deleted, i.e. a negative example) counts as saved. The original
    treated it as unlabelled and auto-guessed over it.

    Args:
        video_path (str): Video path.
        frame (int): Frame index.
        task (str): "pose" or "detect".

    Returns:
        dict: ``frame``, ``saved`` (bool), ``annotations`` (list), ``label_path``.
    """
    vn = video_name_of(video_path)
    _, lbls = _task_dirs(vn, task, make=False)
    path = os.path.join(lbls, _pair_name(vn, frame) + ".txt")
    if not os.path.exists(path):
        return {"frame": int(frame), "saved": False, "annotations": [], "label_path": path}
    return {"frame": int(frame), "saved": True, "annotations": _parse_label_file(path, task), "label_path": path}


def guess(video_path, frame, task, model_name):
    """
    Auto-guess annotations for one frame with a YOLO model (main.py ``run_inference``).

    Fixes vs original:
    * the original passed the RGB frame to YOLO, which expects OpenCV BGR, so
      guesses were made on colour-swapped images. The BGR frame is used now.
    * in detect mode the original saved the *model's* class ids, which do not
      match ``classes.txt`` (e.g. COCO "chair" = 56). Guesses now carry the
      class name and get their ``classes.txt`` id when saved.

    Args:
        video_path (str): Video path.
        frame (int): Frame index.
        task (str): "pose" or "detect".
        model_name (str): Model filename in the models folder.

    Returns:
        dict: ``frame``, ``model`` and ``annotations`` (same shape as ``load_frame``).
    """
    _check_task(task)
    require_task(model_name, (task,))
    img = get_frame(video_path, frame)
    if img is None:
        raise ValueError(f"Frame {frame} could not be read.")
    with _infer_lock:
        r = get_model(model_name)(img, verbose=False)[0]   # default settings, as the original
    names = classes()
    out = []
    if task == "pose" and r.keypoints is not None:
        kxy = r.keypoints.xyn.cpu().numpy()
        boxes = r.boxes.xywhn.cpu().numpy() if r.boxes is not None else []
        pid = class_id("person")
        for i, kp in enumerate(kxy):
            kpts = [[float(x), float(y), 0 if (x == 0 and y == 0) else 2] for x, y in kp]
            bbox = boxes[i].tolist() if i < len(boxes) else [0, 0, 0, 0]
            out.append({"type": "person", "class_id": pid, "label": "person", "bbox": bbox, "keypoints": kpts})
    elif task == "detect" and r.boxes is not None:
        boxes = r.boxes.xywhn.cpu().numpy()
        cls = r.boxes.cls.cpu().numpy()
        for b, c in zip(boxes, cls):
            label = str(r.names[int(c)]).lower()
            cid = names.index(label) if label in names else None
            out.append({"type": "object", "class_id": cid, "label": label, "bbox": b.tolist(), "keypoints": None})
    return {"frame": int(frame), "model": model_name, "annotations": out}


def save_pair(video_path, frame, task, annotations):
    """
    Save the image + label pair for one frame (main.py ``save_pair``).

    The image is the exact video frame read by Python and written with OpenCV
    (no colour conversion round trip). An empty annotation list writes an empty
    label file (a negative example).

    Args:
        video_path (str): Video path.
        frame (int): Frame index.
        task (str): "pose" or "detect".
        annotations (list[dict]): Annotations from the GUI.

    Returns:
        dict: ``image_path``, ``label_path``, ``count`` and the updated ``saved`` frame list.
    """
    lines = _format_lines(annotations)
    vn = video_name_of(video_path)
    imgs, lbls = _task_dirs(vn, task)
    base = _pair_name(vn, frame)
    img = get_frame(video_path, frame)
    if img is None:
        raise ValueError(f"Frame {frame} could not be read.")
    txt_path = os.path.join(lbls, base + ".txt")
    img_path = os.path.join(imgs, base + ".jpg")
    with open(txt_path, "w") as f:
        f.write("".join(ln + "\n" for ln in lines))
    if not cv2.imwrite(img_path, img):
        raise IOError(f"Could not write {img_path}")
    return {"image_path": img_path, "label_path": txt_path, "count": len(lines), "saved": saved_frames(vn, task)}


# ---------------------------------------------------------------------------
# Review mode
# ---------------------------------------------------------------------------
def review_folders():
    """
    Labelled folders in the suite dataset, for the review picker.

    Returns:
        dict: ``folders``: list of ``{path, video, task, pairs}``.
    """
    root = dataset_root()
    out = []
    for d in sorted(glob.glob(os.path.join(glob.escape(root), "*", "*"))):
        if os.path.basename(d) not in TASKS or not os.path.isdir(os.path.join(d, "labels")):
            continue
        n = len(glob.glob(os.path.join(glob.escape(os.path.join(d, "labels")), "*.txt")))
        if n:
            out.append({"path": d, "video": os.path.basename(os.path.dirname(d)), "task": os.path.basename(d), "pairs": n})
    return {"folders": out}


def _review_paths(folder, name):
    """
    Image and label paths of one review pair.

    Args:
        folder (str): Folder holding ``images/`` and ``labels/``.
        name (str): Pair name without extension (no path separators).

    Returns:
        tuple[str, str]: (image_path, label_path).
    """
    if not name or os.sep in name or name.startswith("."):
        raise ValueError("Invalid pair name.")
    return os.path.join(folder, "images", name + ".jpg"), os.path.join(folder, "labels", name + ".txt")


def review_list(folder):
    """
    Image/label pairs in a dataset folder (main.py ``load_review_folder``):
    every ``images/*.jpg`` with a matching ``labels/*.txt``.

    Args:
        folder (str): Folder holding ``images/`` and ``labels/``.

    Returns:
        dict: ``folder``, ``writable`` (inside the suite data folder), ``pairs``
        (sorted names), ``missing_labels`` (count of images without labels), and
        ``width``/``height`` of the first image.
    """
    imgs, lbls = os.path.join(folder, "images"), os.path.join(folder, "labels")
    if not os.path.isdir(imgs) or not os.path.isdir(lbls):
        raise ValueError("Folder must contain 'images' and 'labels' subfolders.")
    pairs, missing = [], 0
    for p in sorted(glob.glob(os.path.join(glob.escape(imgs), "*.jpg"))):
        name = os.path.splitext(os.path.basename(p))[0]
        if os.path.exists(os.path.join(lbls, name + ".txt")):
            pairs.append(name)
        else:
            missing += 1
    w = hgt = 0
    if pairs:
        im = cv2.imread(os.path.join(imgs, pairs[0] + ".jpg"))
        if im is not None:
            hgt, w = im.shape[:2]
    return {"folder": folder, "writable": _inside_data(folder), "pairs": pairs,
            "missing_labels": missing, "width": w, "height": hgt}


def review_load(folder, name):
    """
    One review pair (main.py ``load_review_image``; pose and box lines both kept).

    Args:
        folder (str): Review folder.
        name (str): Pair name.

    Returns:
        dict: ``name``, ``image_path``, ``width``, ``height``, ``annotations``.
    """
    img_path, txt_path = _review_paths(folder, name)
    im = cv2.imread(img_path)
    if im is None:
        raise FileNotFoundError(img_path)
    hgt, w = im.shape[:2]
    return {"name": name, "image_path": img_path, "width": w, "height": hgt,
            "annotations": _parse_label_file(txt_path, None)}


def review_save(folder, name, annotations):
    """
    Save edited labels for a review pair.

    Fix vs original: only the label file is written. The original re-encoded
    and overwrote the JPEG on every save, losing quality each time.

    Args:
        folder (str): Review folder (must be inside the suite data folder).
        name (str): Pair name.
        annotations (list[dict]): Annotations from the GUI.

    Returns:
        dict: ``label_path`` and ``count``.
    """
    if not _inside_data(folder):
        raise ValueError("This folder is outside the suite's data folder, so it is read-only. "
                         "Use 'Import CustomLabeler dataset…' to copy it in first.")
    _, txt_path = _review_paths(folder, name)
    lines = _format_lines(annotations)
    with open(txt_path, "w") as f:
        f.write("".join(ln + "\n" for ln in lines))
    return {"label_path": txt_path, "count": len(lines)}


def review_delete(folder, name):
    """
    Remove a pair from the dataset (review Backspace).

    Change vs original: the files are moved to ``data/labeler/trash/`` instead
    of being permanently deleted, so a mistaken Backspace can be undone by hand.

    Args:
        folder (str): Review folder (must be inside the suite data folder).
        name (str): Pair name.

    Returns:
        dict: ``trash`` (folder the files were moved to).
    """
    if not _inside_data(folder):
        raise ValueError("This folder is outside the suite's data folder, so it is read-only.")
    img_path, txt_path = _review_paths(folder, name)
    rel = os.path.relpath(folder, dataset_root()) if _inside_data(folder) else os.path.basename(folder)
    trash = data_path("labeler", "trash", time.strftime("%Y%m%d"), rel.replace(os.sep, "__"))
    os.makedirs(trash, exist_ok=True)
    stamp = time.strftime("%H%M%S")
    for p in (img_path, txt_path):
        if os.path.exists(p):
            dst = os.path.join(trash, os.path.basename(p))
            if os.path.exists(dst):   # same pair removed twice today: keep both copies
                stem, ext = os.path.splitext(dst)
                dst = f"{stem}_{stamp}{ext}"
            shutil.move(p, dst)
    return {"trash": trash}


# ---------------------------------------------------------------------------
# Import an existing CustomLabeler dataset (copy, never modify the source)
# ---------------------------------------------------------------------------
def run_import_dataset(job, src_root, include_videos=False):
    """
    Copy a CustomLabeler RAW_DATA_DIR (``<video>/<pose|detect>/images|labels``
    and ``classes.txt``) into the suite dataset. Existing files are never
    overwritten (they are counted as skipped).

    Class ids in label files refer to the source ``classes.txt``, so the copy
    is refused if the two class lists disagree (one must be a prefix of the
    other; the longer list is kept).

    Args:
        job (Job): Background job.
        src_root (str): Source dataset folder (classes.txt + <video>/<pose|detect>/images|labels).
        include_videos (bool): Also copy ``videos/``.

    Returns:
        dict: ``copied``, ``skipped``, ``classes``.
    """
    if not os.path.isdir(src_root):
        raise FileNotFoundError(src_root)
    if _inside_data(src_root):
        raise ValueError("That folder is already inside the suite's data folder.")
    dst_root = dataset_root()
    src_cls_path = os.path.join(src_root, "classes.txt")
    src_cls = []
    if os.path.exists(src_cls_path):
        with open(src_cls_path) as f:
            src_cls = [ln.strip() for ln in f if ln.strip()]
    ours = classes()
    if src_cls:
        short, long_ = (ours, src_cls) if len(ours) <= len(src_cls) else (src_cls, ours)
        if long_[:len(short)] != short:
            raise ValueError(f"classes.txt differs (suite: {ours}, source: {src_cls}); "
                             "class ids would not match, so nothing was copied.")
        if long_ is src_cls and src_cls != ours:
            with _classes_lock:
                with open(os.path.join(dst_root, "classes.txt"), "w") as f:
                    f.write("".join(c + "\n" for c in src_cls))
            job.log(f"classes.txt updated to {src_cls}")

    files = []
    for task in TASKS:
        for sub in ("images", "labels"):
            files += glob.glob(os.path.join(glob.escape(src_root), "*", task, sub, "*"))
    if include_videos:
        files += [p for p in glob.glob(os.path.join(glob.escape(src_root), "videos", "*")) if os.path.isfile(p)]
    files = [p for p in files if os.path.isfile(p) and not os.path.basename(p).startswith(".")]
    copied = skipped = 0
    for i, p in enumerate(files):
        job.check_cancel()
        dst = os.path.join(dst_root, os.path.relpath(p, src_root))
        if os.path.exists(dst):
            skipped += 1
        else:
            os.makedirs(os.path.dirname(dst), exist_ok=True)
            shutil.copy2(p, dst)
            copied += 1
        job.set_progress(100.0 * (i + 1) / max(1, len(files)))
    job.log(f"Copied {copied} files, skipped {skipped} already present.")
    return {"copied": copied, "skipped": skipped, "classes": classes()}


# ---------------------------------------------------------------------------
# Train / val split (datasplitter.py)
# ---------------------------------------------------------------------------
def _clamp(v):
    """Restrict a normalised coordinate to 0.0-1.0 (datasplitter ``clamp``)."""
    return max(0.0, min(1.0, v))


def _clean_and_copy(src_txt, dst_txt):
    """
    Copy a label file, clamping box and keypoint coordinates to 0-1 while
    keeping visibility flags unchanged (datasplitter ``clean_and_copy``).

    Args:
        src_txt (str): Source label file.
        dst_txt (str): Destination label file.
    """
    out = []
    with open(src_txt) as f:
        for line in f:
            parts = line.split()
            if len(parts) < 5:
                continue
            vals = list(map(float, parts))
            row = [int(vals[0])] + [_clamp(x) for x in vals[1:5]]
            raw = vals[5:]
            for i in range(0, len(raw) - 2, 3):
                row += [_clamp(raw[i]), _clamp(raw[i + 1]), int(raw[i + 2])]
            out.append(" ".join(map(str, row)))
    with open(dst_txt, "w") as f:
        f.write("\n".join(out))


def split_info(task):
    """
    What a split would contain, for the GUI before running it.

    Args:
        task (str): "pose" or "detect".

    Returns:
        dict: ``pairs`` (labelled images found), ``dest``, ``dest_exists``, ``yaml``.
    """
    _check_task(task)
    imgs = glob.glob(os.path.join(glob.escape(dataset_root()), "*", task, "images", "*.jpg"))
    n = sum(1 for p in imgs if os.path.exists(_label_for(p)))
    dest = data_path("labeler", "splits", task, make=False)
    return {"pairs": n, "dest": dest, "dest_exists": os.path.isdir(dest),
            "yaml": os.path.join(dest, f"{task}.yaml")}


def _label_for(img_path):
    """
    Args:
        img_path (str): ``.../images/<name>.jpg``.

    Returns:
        str: ``.../labels/<name>.txt``.
    """
    d, fn = os.path.split(img_path)
    return os.path.join(os.path.dirname(d), "labels", os.path.splitext(fn)[0] + ".txt")


def run_split(job, task, train_ratio=0.8, seed=None, overwrite=False):
    """
    Shuffle the labelled pairs of one mode into train/val folders and write the
    dataset YAML (datasplitter.py ``main`` + ``create_yaml``).

    Fixes vs original:
    * the original globbed ``*/*/images`` and so mixed detect pairs into the
      pose dataset. Only the chosen mode's pairs are used now.
    * the original deleted the destination without asking. The GUI now asks
      first (``overwrite`` must be True to replace an existing split).
    * the YAML was written to the current working directory. It is written next
      to the split (``splits/<task>/<task>.yaml``) with its absolute path.
    * detect splits get their class names from ``classes.txt``.

    Args:
        job (Job): Background job.
        task (str): "pose" or "detect".
        train_ratio (float): Fraction of pairs used for training (0.8 as the original).
        seed (int | None): Random seed for a repeatable split (None = random, as the original).
        overwrite (bool): Replace an existing split folder.

    Returns:
        dict: ``yaml``, ``dest``, ``train``, ``val``, ``missing_labels``.
    """
    info = split_info(task)
    if not 0.05 <= float(train_ratio) <= 0.95:
        raise ValueError("Train fraction must be between 0.05 and 0.95.")
    dest = info["dest"]
    if os.path.isdir(dest):
        if not overwrite:
            raise ValueError("A split already exists; confirm to replace it.")
        shutil.rmtree(dest)
    for s in ("train", "val"):
        for sub in ("images", "labels"):
            os.makedirs(os.path.join(dest, s, sub), exist_ok=True)

    imgs = sorted(glob.glob(os.path.join(glob.escape(dataset_root()), "*", task, "images", "*.jpg")))
    pairs, missing = [], 0
    for p in imgs:
        lbl = _label_for(p)
        if os.path.exists(lbl):
            pairs.append((p, lbl))
        else:
            missing += 1
            job.log(f"Missing label for {os.path.basename(p)}")
    if not pairs:
        raise ValueError(f"No labelled {task} images found in {dataset_root()}.")
    job.log(f"Found {len(pairs)} pairs.")
    rng = random.Random(seed)
    rng.shuffle(pairs)
    k = int(len(pairs) * float(train_ratio))
    sets = [("train", pairs[:k]), ("val", pairs[k:])]
    done = 0
    for name, subset in sets:
        job.log(f"Processing {name} ({len(subset)} images)...")
        for img, lbl in subset:
            job.check_cancel()
            fn = os.path.basename(img)
            shutil.copy(img, os.path.join(dest, name, "images", fn))
            _clean_and_copy(lbl, os.path.join(dest, name, "labels", os.path.splitext(fn)[0] + ".txt"))
            done += 1
            job.set_progress(100.0 * done / len(pairs))

    abs_path = os.path.abspath(dest).replace("\\", "/")
    if task == "pose":
        names_block = "names:\n  0: person\n"
        kpt_block = f"\n# Keypoints (COCO format)\nkpt_shape: [{NUM_KPTS}, 3]\nflip_idx: {FLIP_IDX}\n"
    else:
        names_block = "names:\n" + "".join(f"  {i}: {json.dumps(n)}\n" for i, n in enumerate(classes()))
        kpt_block = ""
    yaml = (f"path: {json.dumps(abs_path)}  # Absolute path to dataset (Auto-Generated)\n"
            f"train: train/images\nval: val/images\n{kpt_block}\n# Classes\n{names_block}")
    with open(info["yaml"], "w") as f:
        f.write(yaml)
    job.log(f"Wrote {info['yaml']}")
    return {"yaml": info["yaml"], "dest": dest, "train": k, "val": len(pairs) - k, "missing_labels": missing}


# ---------------------------------------------------------------------------
# Training (train_test.py), run in a separate Python process
# ---------------------------------------------------------------------------
_EPOCH_RE = re.compile(r"^\s*(\d+)/(\d+)\s")
_ANSI_RE = re.compile(r"\x1b\[[0-9;]*[A-Za-z]")   # terminal colour / erase codes in ultralytics output


def run_training(job, task, model_name, epochs=150, patience=20, batch=16, imgsz=640,
                 workers=4, dropout=0.1, device="", name=""):
    """
    Train a YOLO model on the split of one mode (train_test.py settings by
    default). Training runs in a child process (``train_worker.py``, same
    Python interpreter) so its data-loader workers and memory stay out of the
    server; its output streams into the job log and Cancel stops it.

    Args:
        job (Job): Background job.
        task (str): "pose" or "detect" (selects ``splits/<task>/<task>.yaml``).
        model_name (str): Base weights from the models folder (e.g. yolo26x-pose.pt).
        epochs (int): Epochs (150).
        patience (int): Early-stopping patience (20).
        batch (int): Batch size (16).
        imgsz (int): Image size (640).
        workers (int): Data-loader workers (4).
        dropout (float): Dropout (0.1).
        device (str): "" = ultralytics default, or "cpu", "mps", "0", ...
        name (str): Run name (default ``<model stem>-<task>-<timestamp>``).

    Returns:
        dict: ``run_dir``, ``best`` (best.pt path or None), ``last``.
    """
    _check_task(task)
    yaml_path = split_info(task)["yaml"]
    if not os.path.exists(yaml_path):
        raise ValueError(f"No {task} split yet. Run 'Build train/val split' first.")
    weights = model_path(model_name)
    require_task(model_name, (task,))
    project = data_path("labeler", "runs", task)
    name = (name or f"{os.path.splitext(model_name)[0]}-{task}-{time.strftime('%Y%m%d-%H%M%S')}").replace(os.sep, "-")
    params = {"weights": weights, "data": yaml_path, "epochs": int(epochs), "patience": int(patience),
              "batch": int(batch), "imgsz": int(imgsz), "workers": int(workers), "dropout": float(dropout),
              "project": project, "name": name, "device": str(device or "")}
    job.log(f"Training {model_name} on {yaml_path}")
    env = dict(os.environ, PYTHONUNBUFFERED="1")
    proc = subprocess.Popen([sys.executable, "-u", TRAIN_WORKER, json.dumps(params)], cwd=project,
                            stdout=subprocess.PIPE, stderr=subprocess.STDOUT, env=env)
    lines_q = queue.Queue()

    def pump():
        """Read the child's output; ultralytics redraws progress bars with CR, so split on CR and LF."""
        buf = b""
        while True:
            chunk = proc.stdout.read1(4096)
            if not chunk:
                break
            buf += chunk
            *parts, buf = re.split(rb"[\r\n]", buf)
            for raw in parts:
                lines_q.put(_ANSI_RE.sub("", raw.decode("utf-8", "replace")).rstrip())
        if buf:
            lines_q.put(buf.decode("utf-8", "replace").rstrip())
        lines_q.put(None)

    threading.Thread(target=pump, daemon=True).start()
    run_dir, epoch = None, 0
    try:
        while True:
            try:
                job.check_cancel()
            except JobCancelled:
                proc.terminate()
                try:
                    proc.wait(10)
                except subprocess.TimeoutExpired:
                    proc.kill()
                raise
            try:
                line = lines_q.get(timeout=0.5)
            except queue.Empty:
                continue
            if line is None:
                break
            if not line:
                continue
            m = _EPOCH_RE.match(line)
            if m:
                # progress-bar line: update progress, log once per epoch
                e, tot = int(m.group(1)), int(m.group(2))
                job.set_progress(100.0 * (e - 1) / max(1, tot))
                if e != epoch:
                    epoch = e
                    job.log(f"Epoch {e}/{tot}")
                continue
            if line.startswith("JVS_RUN_DIR="):
                run_dir = line.split("=", 1)[1]
                continue
            job.log(line)
        proc.wait()
    finally:
        if proc.poll() is None:
            proc.kill()
    if proc.returncode != 0:
        raise RuntimeError(f"Training process exited with code {proc.returncode}; see the log.")
    run_dir = run_dir or os.path.join(project, name)
    best = os.path.join(run_dir, "weights", "best.pt")
    last = os.path.join(run_dir, "weights", "last.pt")
    return {"run_dir": run_dir, "best": best if os.path.exists(best) else None,
            "last": last if os.path.exists(last) else None}


def install_model(weights_path, new_name, overwrite=False):
    """
    Copy trained weights into the suite's models folder so every tool can pick them.

    Args:
        weights_path (str): ``best.pt`` produced by training (inside the data folder).
        new_name (str): Filename in the models folder (``.pt`` is added if missing).
        overwrite (bool): Replace an existing model with the same name.

    Returns:
        dict: ``name``, ``path``, ``exists`` (True and nothing copied when the
        name is taken and ``overwrite`` is False).
    """
    if not _inside_data(weights_path) or not os.path.isfile(weights_path):
        raise ValueError("Pick weights produced by a suite training run.")
    new_name = os.path.basename(new_name.strip())
    if not new_name:
        raise ValueError("Enter a model name.")
    if not new_name.endswith(".pt"):
        new_name += ".pt"
    dst = os.path.join(_models_dir(), new_name)
    if os.path.exists(dst) and not overwrite:
        return {"name": new_name, "path": dst, "exists": True}
    shutil.copy2(weights_path, dst)
    return {"name": new_name, "path": dst, "exists": False}


def list_runs():
    """
    Finished or running training runs.

    Returns:
        list[dict]: ``{task, name, run_dir, best, results_png}`` newest first.
    """
    out = []
    for task in TASKS:
        for d in glob.glob(os.path.join(glob.escape(data_path("labeler", "runs", task, make=False)), "*")):
            if not os.path.isdir(d):
                continue
            best = os.path.join(d, "weights", "best.pt")
            png = os.path.join(d, "results.png")
            out.append({"task": task, "name": os.path.basename(d), "run_dir": d, "mtime": os.path.getmtime(d),
                        "best": best if os.path.exists(best) else None,
                        "results_png": png if os.path.exists(png) else None})
    out.sort(key=lambda r: r["mtime"], reverse=True)
    return out
