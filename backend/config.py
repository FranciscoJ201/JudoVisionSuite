"""Suite-wide configuration.

Reads ``config.json`` at the suite root and resolves every path in it to an
absolute path, so the rest of the backend never depends on the current
working directory (a recurring problem in the original projects).
"""

import json
import os

# Absolute path of the JudoVisionSuite folder (parent of this backend package).
SUITE_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
WEB_DIR = os.path.join(SUITE_ROOT, "web")
ASSETS_DIR = os.path.join(SUITE_ROOT, "backend", "assets")

_DEFAULTS = {
    "host": "127.0.0.1",
    "port": 8765,
    "open_browser": True,
    "models_dir": "models",
    "data_dir": "data",
    "browse_roots": ["..", "~"],
}


def _resolve(path):
    """
    Turn a config path into an absolute path.

    Args:
        path (str): Absolute path, ``~``-prefixed path, or a path relative to
            the suite root.

    Returns:
        str: Normalised absolute path.
    """
    path = os.path.expanduser(path)
    if not os.path.isabs(path):
        path = os.path.join(SUITE_ROOT, path)
    return os.path.normpath(path)


def load_config():
    """
    Load ``config.json`` (falling back to defaults for missing keys) and
    resolve all directory entries to absolute paths.

    Returns:
        dict: Keys ``host``, ``port``, ``open_browser``, ``models_dir``,
        ``data_dir`` and ``browse_roots`` (list of absolute paths).
    """
    cfg = dict(_DEFAULTS)
    cfg_path = os.path.join(SUITE_ROOT, "config.json")
    if os.path.exists(cfg_path):
        with open(cfg_path, "r") as f:
            cfg.update(json.load(f))
    # Environment overrides (used for testing without touching the real data folder).
    cfg["data_dir"] = os.environ.get("JVS_DATA_DIR", cfg["data_dir"])
    cfg["models_dir"] = os.environ.get("JVS_MODELS_DIR", cfg["models_dir"])
    cfg["models_dir"] = _resolve(cfg["models_dir"])
    cfg["data_dir"] = _resolve(cfg["data_dir"])
    cfg["browse_roots"] = [_resolve(p) for p in cfg["browse_roots"]]
    return cfg


CONFIG = load_config()


def data_path(*parts, make=True):
    """
    Build a path inside the suite's data folder.

    Args:
        *parts (str): Path components below ``data_dir`` (e.g. "pose", "exports").
        make (bool): If True, create the directory (or, when the last part has a
            file extension, its parent directory).

    Returns:
        str: Absolute path.
    """
    p = os.path.join(CONFIG["data_dir"], *parts)
    if make:
        d = p if not os.path.splitext(p)[1] else os.path.dirname(p)
        os.makedirs(d, exist_ok=True)
    return p


def output_path(default_path, out_path=None, ext=None):
    """
    Where an export is written: the suite's default location, or a path the
    user chose in the "Save as" dialog.

    Args:
        default_path (str): Path inside the data folder used when nothing was chosen.
        out_path (str | None): Absolute path chosen by the user (any folder).
        ext (str | None): Required extension (e.g. ".csv"); added if missing.

    Returns:
        str: Absolute path to write.

    Raises:
        ValueError: If the chosen folder does not exist or the name is empty.
    """
    if not out_path:
        return default_path
    raw = os.path.expanduser(str(out_path).strip())
    name = os.path.basename(raw)          # checked before abspath() folds away ".."
    if not name or name.strip(".") == "":
        raise ValueError("Enter a file name.")
    p = os.path.abspath(raw)
    if ext and not name.lower().endswith(ext.lower()):
        p += ext
    if not os.path.isdir(os.path.dirname(p)):
        raise ValueError(f"Folder does not exist: {os.path.dirname(p)}")
    return p


def same_path(a, b):
    """
    True when two paths point at the same file or folder, ignoring the
    differences Windows ignores (upper / lower case, "/" vs "\\").

    Args:
        a (str): A path.
        b (str): Another path.

    Returns:
        bool: Whether they are the same location.
    """
    return os.path.normcase(os.path.abspath(a)) == os.path.normcase(os.path.abspath(b))
