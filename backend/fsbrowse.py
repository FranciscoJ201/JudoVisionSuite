"""Server-side file browser.

Chrome cannot give a web page the full path of a file the user picks, but
Python needs real paths to open videos and JSON in place. The web GUI therefore
uses its own file picker, backed by these functions.
"""

import os
import string
import time

from .config import CONFIG, SUITE_ROOT


def roots():
    """
    Shortcut locations shown in the picker sidebar.

    Returns:
        list[dict]: ``{"label", "path"}`` entries (suite, its data folder,
        the folder the suite is in (labelled with its own name), home,
        ``browse_roots`` from config.json, and on Windows every drive letter
        that exists, so other drives can be reached).
    """
    items = [
        ("JudoVisionSuite data", CONFIG["data_dir"]),
        (os.path.basename(os.path.dirname(SUITE_ROOT)) or "Parent folder", os.path.dirname(SUITE_ROOT)),
        ("Home", os.path.expanduser("~")),
    ]
    for p in CONFIG["browse_roots"]:
        if all(os.path.normcase(os.path.normpath(p)) != os.path.normcase(os.path.normpath(q)) for _, q in items):
            items.append((os.path.basename(p) or p, p))
    if os.name == "nt":
        for letter in string.ascii_uppercase:
            drive = f"{letter}:\\"
            if os.path.exists(drive):
                items.append((f"Drive {letter}:", drive))
    return [{"label": label, "path": p} for label, p in items if os.path.isdir(p)]


def list_dir(path, exts=None, show_hidden=False, nearest=False):
    """
    List one directory.

    Args:
        path (str): Directory to list (``~`` expanded). Defaults to the data dir
            when empty.
        exts (list[str] | None): If given, only files with these lower-case
            extensions (e.g. [".mp4", ".json"]) are returned; folders always are.
        show_hidden (bool): Include dot-files.
        nearest (bool): If ``path`` does not exist (e.g. an output folder that
            has not been created yet), list its nearest existing parent instead.
        A path that is a file lists the folder it is in (the GUI may have
        remembered a file path, e.g. from older versions on Windows).

    Returns:
        dict: ``path`` (absolute), ``parent`` (or None at filesystem root),
        ``sep`` (the system's path separator, "/" or "\\"), and
        ``entries``: list of ``{"name", "path", "is_dir", "size", "mtime"}``,
        folders first then files, each alphabetical.
    """
    path = os.path.abspath(os.path.expanduser(path or CONFIG["data_dir"]))
    if os.path.isfile(path):
        path = os.path.dirname(path)
    while nearest and not os.path.isdir(path) and os.path.dirname(path) != path:
        path = os.path.dirname(path)
    if not os.path.isdir(path):
        raise NotADirectoryError(path)
    exts = tuple(e.lower() for e in exts) if exts else None
    dirs, files = [], []
    for name in os.listdir(path):
        if not show_hidden and name.startswith("."):
            continue
        full = os.path.join(path, name)
        try:
            st = os.stat(full)
        except OSError:
            continue
        is_dir = os.path.isdir(full)
        if not is_dir and exts and not name.lower().endswith(exts):
            continue
        item = {"name": name, "path": full, "is_dir": is_dir,
                "size": None if is_dir else st.st_size,
                "mtime": time.strftime("%Y-%m-%d %H:%M", time.localtime(st.st_mtime))}
        (dirs if is_dir else files).append(item)
    key = lambda e: e["name"].lower()
    parent = os.path.dirname(path)
    return {"path": path, "parent": parent if parent != path else None, "sep": os.sep,
            "entries": sorted(dirs, key=key) + sorted(files, key=key)}
