"""Model manager backend (the Models tab).

Lets people get model files without knowing where they come from:

* ``catalogue``     the official YOLO pose / detect models, marked as installed or not
* ``run_download``  background job that downloads the chosen official models
                    from the ultralytics GitHub release into the models folder
* ``add_model``     copy your own weights (e.g. a ``best.pt`` from training) into the models folder
* ``remove_model``  take a model out of the models folder (moved to
                    ``data/trash/models/<date>/``, so it can be restored by hand)

Download URLs come from the installed ``ultralytics`` package (its asset list
and release tag), so no extra package is needed. A download is written to
``<name>.part`` and only renamed when complete, so a cancelled or failed
download never leaves a broken model in the models folder.
"""

import inspect
import os
import shutil
import time

from ..config import data_path
from ..models import MODEL_EXTS, _models_dir, forget, list_models

ASSET_REPO = "ultralytics/assets"
FAMILIES = [            # (file prefix, label shown in the GUI), newest first
    ("yolo26", "YOLO26"),
    ("yolo11", "YOLO11"),
    ("yolov8", "YOLOv8"),
]
SIZES = ["n", "s", "m", "l", "x"]          # n = fastest ... x = most accurate
TASK_SUFFIX = {"detect": "", "pose": "-pose"}
_CHUNK = 1 << 20                            # 1 MB per read while downloading


def _assets():
    """
    Official asset names and the release tag, read from the installed ultralytics.

    Returns:
        tuple[set[str], str]: (asset filenames, release tag such as "v8.4.0").
    """
    from ultralytics.utils import downloads  # lazy: keeps server start fast
    release = inspect.signature(downloads.attempt_download_asset).parameters["release"].default
    return set(downloads.GITHUB_ASSETS_NAMES), release


def catalogue():
    """
    The official models the Models tab offers.

    Returns:
        dict: ``families`` (list of ``{id, label}``), ``sizes``, ``tasks`` and
        ``models``: one entry per available file with ``name``, ``family``,
        ``size``, ``task`` and ``installed`` (True if already in the models folder).
    """
    assets, _ = _assets()
    installed = {m["name"] for m in list_models()}
    models = []
    for fam, _label in FAMILIES:
        for task, suffix in TASK_SUFFIX.items():
            for size in SIZES:
                name = f"{fam}{size}{suffix}.pt"
                if name in assets:
                    models.append({"name": name, "family": fam, "size": size, "task": task,
                                   "installed": name in installed})
    return {"families": [{"id": f, "label": l} for f, l in FAMILIES], "sizes": SIZES,
            "tasks": list(TASK_SUFFIX), "models": models}


def run_download(job, names):
    """
    Download official models into the models folder (background job).

    Models already present are skipped. Progress covers all files together.

    Args:
        job (Job): Job handle (progress, log, cancel).
        names (list[str]): Filenames from ``catalogue()``.

    Returns:
        dict: ``downloaded`` and ``skipped`` filename lists.
    """
    import requests  # ships with ultralytics; uses certifi, so HTTPS works on macOS

    assets, release = _assets()
    names = list(dict.fromkeys(os.path.basename(n) for n in names))  # dedupe, keep order
    bad = [n for n in names if n not in assets]
    if bad:
        raise ValueError(f"Not an official ultralytics model: {', '.join(bad)}")
    if not names:
        raise ValueError("Choose at least one model to download.")
    d = _models_dir()
    done, skipped = [], []
    for i, name in enumerate(names):
        dst = os.path.join(d, name)
        if os.path.exists(dst):
            job.log(f"{name}: already installed, skipped")
            skipped.append(name)
            continue
        url = f"https://github.com/{ASSET_REPO}/releases/download/{release}/{name}"
        part = dst + ".part"
        job.log(f"Downloading {name} ...")
        try:
            with requests.get(url, stream=True, timeout=30) as r:
                if r.status_code != 200:
                    raise IOError(f"{name}: download failed (HTTP {r.status_code})")
                total = int(r.headers.get("Content-Length") or 0)
                got = 0
                with open(part, "wb") as f:
                    for chunk in r.iter_content(_CHUNK):
                        job.check_cancel()
                        f.write(chunk)
                        got += len(chunk)
                        frac = got / total if total else 0
                        job.set_progress(100.0 * (i + frac) / len(names))
            if total and got != total:
                raise IOError(f"{name}: download incomplete ({got} of {total} bytes)")
            os.replace(part, dst)
        finally:
            if os.path.exists(part):
                os.remove(part)   # our own partial file; never a finished model
        job.log(f"{name}: {got / 1e6:.1f} MB saved")
        done.append(name)
    job.set_progress(100.0)
    return {"downloaded": done, "skipped": skipped}


def add_model(src_path, new_name="", overwrite=False):
    """
    Copy your own weights into the models folder so every tool can pick them.

    Args:
        src_path (str): A ``.pt`` / ``.onnx`` / ``.engine`` file anywhere on disk.
        new_name (str): Filename to use in the models folder; empty keeps the
            original name. The source file's extension is added if missing.
        overwrite (bool): Replace an existing model with the same name.

    Returns:
        dict: ``name``, ``path`` and ``exists`` (True and nothing copied when
        the name is taken and ``overwrite`` is False).
    """
    if not os.path.isfile(src_path):
        raise FileNotFoundError(src_path)
    ext = os.path.splitext(src_path)[1].lower()
    if ext not in MODEL_EXTS:
        raise ValueError(f"Model files must be {' / '.join(MODEL_EXTS)}.")
    name = os.path.basename((new_name or "").strip()) or os.path.basename(src_path)
    if name.startswith("."):
        raise ValueError("Enter a valid model name.")
    if not name.lower().endswith(MODEL_EXTS):
        name += ext
    dst = os.path.join(_models_dir(), name)
    if os.path.abspath(src_path) == os.path.abspath(dst):
        return {"name": name, "path": dst, "exists": False}   # already in the models folder
    if os.path.exists(dst) and not overwrite:
        return {"name": name, "path": dst, "exists": True}
    shutil.copy2(src_path, dst)
    forget(name)
    return {"name": name, "path": dst, "exists": False}


def remove_model(name):
    """
    Take a model out of the models folder.

    The file is moved (not deleted) to ``data/trash/models/<YYYYMMDD>/`` so it
    can be put back by hand; a time suffix avoids overwriting an earlier one.

    Args:
        name (str): Model filename as listed by ``list_models``.

    Returns:
        dict: ``name`` and ``trash_path``.
    """
    name = os.path.basename(name)
    src = os.path.join(_models_dir(), name)
    if not name.lower().endswith(MODEL_EXTS) or not os.path.isfile(src):
        raise FileNotFoundError(f"Model not found in models folder: {name}")
    trash = data_path("trash", "models", time.strftime("%Y%m%d"), make=False)
    os.makedirs(trash, exist_ok=True)
    dst = os.path.join(trash, name)
    if os.path.exists(dst):
        stem, ext = os.path.splitext(name)
        dst = os.path.join(trash, f"{stem}_{time.strftime('%H%M%S')}{ext}")
    shutil.move(src, dst)
    forget(name)
    return {"name": name, "trash_path": dst}
