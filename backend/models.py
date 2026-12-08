"""Model registry and loader.

Lists the YOLO weights in the suite's ``models/`` folder, works out each
model's task (pose / detect / segment ...) and loads models on demand with a
cache, so switching tools does not reload weights.

The CUDA -> TensorRT ``.engine`` fast path with CPU fallback is ported from
TopDownView/analyzer.py (``_load_model_smart``) and CustomLabeler/main.py
(``_load_model_generic``).
"""

import json
import re
import os
import threading

from .config import CONFIG

MODEL_EXTS = (".pt", ".engine", ".onnx")
_INDEX_FILE = "models_index.json"   # caches each file's task so we only probe once

_cache = {}                 # name -> YOLO instance
_cache_lock = threading.Lock()
_index_lock = threading.Lock()


def _models_dir():
    """
    Returns:
        str: Absolute path of the models folder (created if missing).
    """
    d = CONFIG["models_dir"]
    os.makedirs(d, exist_ok=True)
    return d


def _guess_task_from_name(name):
    """
    Cheap guess of the task from the filename, used before a model has been
    probed.

    Args:
        name (str): Model filename.

    Returns:
        str | None: "pose", "segment", "obb", "classify" or None if unknown.
    """
    n = name.lower()
    for key, task in (("-pose", "pose"), ("-seg", "segment"), ("-obb", "obb"), ("-cls", "classify")):
        if key in n:
            return task
    # Official ultralytics detect weights have no suffix (yolo26n.pt, yolo11x.pt, yolov8m.pt).
    if re.fullmatch(r"yolo(v8|11|26)[nsmlx]\.(pt|onnx|engine)", n):
        return "detect"
    return None


def _read_index():
    """
    Returns:
        dict: Cached ``{filename: {"task", "size", "mtime"}}`` entries.
    """
    p = os.path.join(_models_dir(), _INDEX_FILE)
    if os.path.exists(p):
        try:
            with open(p) as f:
                return json.load(f)
        except (OSError, ValueError):
            return {}
    return {}


def _write_index(index):
    """
    Args:
        index (dict): Index to persist next to the model files.
    """
    with open(os.path.join(_models_dir(), _INDEX_FILE), "w") as f:
        json.dump(index, f, indent=2)


def probe_task(name):
    """
    Load a model once to read its real task (``YOLO(path).task``) and store it
    in the index. Needed for custom weights such as ``best.pt`` whose name does
    not reveal the task.

    Args:
        name (str): Model filename inside the models folder.

    Returns:
        str: The model's task.
    """
    model = get_model(name)
    task = getattr(model, "task", None) or "detect"
    path = os.path.join(_models_dir(), name)
    st = os.stat(path)
    with _index_lock:
        index = _read_index()
        index[name] = {"task": task, "size": st.st_size, "mtime": st.st_mtime}
        _write_index(index)
    return task


def list_models():
    """
    List model files with their task.

    Returns:
        list[dict]: One entry per file: ``name``, ``size_mb``, ``task`` (may be
        a name-based guess), ``task_known`` (True once probed) and ``offline``
        (True if the file is an iCloud placeholder that must download first).
    """
    d = _models_dir()
    index = _read_index()
    out = []
    for name in sorted(os.listdir(d)):
        if not name.lower().endswith(MODEL_EXTS):
            continue
        path = os.path.join(d, name)
        st = os.stat(path)
        entry = index.get(name)
        known = bool(entry and entry.get("size") == st.st_size and entry.get("mtime") == st.st_mtime)
        task = entry["task"] if known else (_guess_task_from_name(name) or "detect")
        offline = bool(getattr(st, "st_flags", 0) & 0x40000000)  # SF_DATALESS on macOS
        out.append({
            "name": name, "size_mb": round(st.st_size / 1e6, 1), "task": task,
            "task_known": known or _guess_task_from_name(name) is not None,
            "offline": offline,
        })
    return out


def model_path(name):
    """
    Resolve a model filename to an absolute path, refusing anything outside the
    models folder.

    Args:
        name (str): Model filename as listed by ``list_models``.

    Returns:
        str: Absolute path.

    Raises:
        FileNotFoundError: If the file does not exist in the models folder.
    """
    d = _models_dir()
    path = os.path.normpath(os.path.join(d, os.path.basename(name)))
    if not os.path.exists(path):
        raise FileNotFoundError(f"Model not found in models folder: {name}")
    return path


def _load_smart(pt_path):
    """
    Load a YOLO model, preferring a TensorRT engine on CUDA machines.

    Order: existing ``<stem>.engine`` -> export to engine -> plain weights. Any
    GPU/TensorRT failure falls back to the plain ``.pt`` (CPU or standard GPU).

    Args:
        pt_path (str): Absolute path to the weights file.

    Returns:
        ultralytics.YOLO: Loaded model.
    """
    from ultralytics import YOLO  # imported lazily so the server starts fast
    import torch

    if pt_path.endswith(".pt") and torch.cuda.is_available():
        engine_path = os.path.splitext(pt_path)[0] + ".engine"
        try:
            if os.path.exists(engine_path):
                print(f"[models] Loading TensorRT engine: {engine_path}")
                return YOLO(engine_path)
            print(f"[models] GPU detected, exporting TensorRT engine for {pt_path} ...")
            YOLO(pt_path).export(format="engine", half=True)
            return YOLO(engine_path)
        except Exception as e:
            print(f"[models] GPU optimisation failed ({e}); using standard weights.")
    print(f"[models] Loading model: {pt_path}")
    return YOLO(pt_path)


def get_model(name):
    """
    Return a cached model instance, loading it on first use.

    Note: ultralytics trackers keep per-model state, so tools that run
    ``model.track`` should call ``fresh_model`` instead.

    Args:
        name (str): Model filename in the models folder.

    Returns:
        ultralytics.YOLO: Loaded model.
    """
    with _cache_lock:
        if name not in _cache:
            _cache[name] = _load_smart(model_path(name))
        return _cache[name]


def fresh_model(name):
    """
    Load a new, uncached model instance (clean tracker state for a new video).

    Args:
        name (str): Model filename in the models folder.

    Returns:
        ultralytics.YOLO: Loaded model.
    """
    return _load_smart(model_path(name))


def forget(name):
    """
    Drop a model from the load cache and the task index (after it was
    removed or replaced in the models folder).

    Args:
        name (str): Model filename.
    """
    with _cache_lock:
        _cache.pop(name, None)
    with _index_lock:
        index = _read_index()
        if index.pop(name, None) is not None:
            _write_index(index)


def require_task(name, allowed):
    """
    Check a model's task before running a tool with it.

    Args:
        name (str): Model filename.
        allowed (tuple[str]): Acceptable tasks, e.g. ("pose",).

    Raises:
        ValueError: If the model's task is not in ``allowed``.
    """
    task = getattr(get_model(name), "task", None)
    if task not in allowed:
        raise ValueError(f"Model '{name}' is a {task} model; this tool needs: {', '.join(allowed)}")
