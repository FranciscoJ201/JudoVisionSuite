"""Behavior Scoring tool backend (BORIS-style event logging).

A *project* is one folder that holds an ethogram (subjects, behaviors,
categories, modifier sets, observation variables) and its observations:

    data/scoring/projects/<project>/project.json
    data/scoring/projects/<project>/observations/obs_<uid>.json
    data/scoring/projects/<project>/exports/

An *observation* is one coding session: a media file (video or audio) or a
live session timed by the clock, plus its list of events. Events refer to
subjects by name and behaviors by code (as BORIS does), so exports are
readable; renaming a subject or behavior in the ethogram renames it in every
observation of the project.

Event: ``{"t": seconds, "subject": name or "", "behavior": code,
"type": "POINT" | "START" | "STOP", "modifiers": [str], "comment": str}``.

Nothing is ever deleted: removed projects and observations go to
``data/scoring/trash/<date>/``. Files are written atomically (temp file +
rename) and the previous observation file is kept as ``.bak``.
"""

import csv
import json
import os
import re
import shutil
import time
import uuid

from ..config import ASSETS_DIR, data_path, output_path
from ..skeleton import sanitize_filename
from ..video import VIDEO_EXTS, probe

AUDIO_EXTS = (".mp3", ".wav", ".m4a", ".aac", ".ogg", ".oga", ".flac", ".opus")
MEDIA_EXTS = VIDEO_EXTS + AUDIO_EXTS
BEHAVIOR_TYPES = ("POINT", "STATE")
EVENT_TYPES = ("POINT", "START", "STOP")
# Keys the Code view uses itself; ethogram keys must be single printable characters other than these.
RESERVED_KEYS = {" ": "Space (play / pause)"}
PALETTE = ["#e8604f", "#4da3ff", "#3ccf8e", "#ffb547", "#b37feb", "#2ec4b0", "#ff7eb6", "#c9b458",
           "#8fd3ff", "#ff9f40", "#9be15d", "#f06595"]
ETHOGRAM_FORMAT = "jvs-ethogram"
PRESETS_DIR = os.path.join(ASSETS_DIR, "ethograms")   # preset ethograms shipped with the suite


# =========================================================================
# Small helpers
# =========================================================================

def _root():
    """
    Returns:
        str: ``data/scoring/projects`` (created).
    """
    return data_path("scoring", "projects")


def _now():
    """
    Returns:
        str: Local time as ``YYYY-MM-DD HH:MM:SS``.
    """
    return time.strftime("%Y-%m-%d %H:%M:%S")


def _uid():
    """
    Returns:
        str: Short random id (8 hex characters).
    """
    return uuid.uuid4().hex[:8]


def _write_json(path, obj, backup=False):
    """
    Write JSON atomically (temp file, then rename), optionally keeping the
    previous version as ``<path>.bak``.

    Args:
        path (str): Destination file.
        obj (Any): JSON-serialisable object.
        backup (bool): Copy the existing file to ``.bak`` first.
    """
    tmp = f"{path}.tmp"
    with open(tmp, "w") as f:
        json.dump(obj, f, indent=2)
    if backup and os.path.exists(path):
        shutil.copy2(path, path + ".bak")
    os.replace(tmp, path)


def _read_json(path):
    """
    Args:
        path (str): JSON file.

    Returns:
        Any: Parsed content.

    Raises:
        ValueError: If the file is not valid JSON.
    """
    try:
        with open(path) as f:
            return json.load(f)
    except (UnicodeDecodeError, json.JSONDecodeError):
        raise ValueError(f"{os.path.basename(path)} is not a valid JSON file.")


def _to_trash(path, label):
    """
    Move a file or folder to ``data/scoring/trash/<YYYYMMDD>/`` instead of deleting it.

    Args:
        path (str): File or folder to move.
        label (str): Name to use inside the trash folder.

    Returns:
        str: Where it was moved to.
    """
    trash = data_path("scoring", "trash", time.strftime("%Y%m%d"), make=False)
    os.makedirs(trash, exist_ok=True)
    dst = os.path.join(trash, label)
    if os.path.exists(dst):
        stem, ext = os.path.splitext(label)
        dst = os.path.join(trash, f"{stem}_{time.strftime('%H%M%S')}{ext}")
    shutil.move(path, dst)
    return dst


def _project_dir(slug):
    """
    Folder of a project, refusing anything that is not a plain folder name.

    Args:
        slug (str): Project folder name.

    Returns:
        str: Absolute folder path (must exist).

    Raises:
        ValueError: If the name is not a valid project folder.
        FileNotFoundError: If the project does not exist.
    """
    if not slug or slug != os.path.basename(slug) or slug.startswith("."):
        raise ValueError("Invalid project.")
    d = os.path.join(_root(), slug)
    if not os.path.isfile(os.path.join(d, "project.json")):
        raise FileNotFoundError(f"Project not found: {slug}")
    return d


def _obs_dir(slug):
    """
    Args:
        slug (str): Project folder name.

    Returns:
        str: The project's ``observations`` folder (created).
    """
    d = os.path.join(_project_dir(slug), "observations")
    os.makedirs(d, exist_ok=True)
    return d


def _obs_path(slug, uid):
    """
    Args:
        slug (str): Project folder name.
        uid (str): Observation uid.

    Returns:
        str: Path of ``obs_<uid>.json`` (must exist).
    """
    if not re.fullmatch(r"[0-9a-f]{8}", uid or ""):
        raise ValueError("Invalid observation id.")
    p = os.path.join(_obs_dir(slug), f"obs_{uid}.json")
    if not os.path.isfile(p):
        raise FileNotFoundError("Observation not found.")
    return p


def _unique_slug(name):
    """
    Folder name for a new project (sanitised, unique).

    Args:
        name (str): Project name typed by the user.

    Returns:
        str: Folder name that does not exist yet.
    """
    base = sanitize_filename(name.strip())[:60] or "project"
    slug, n = base, 2
    while os.path.exists(os.path.join(_root(), slug)):
        slug, n = f"{base}_{n}", n + 1
    return slug


# =========================================================================
# 1. ETHOGRAM (validation + rename cascade)
# =========================================================================

def empty_ethogram():
    """
    Returns:
        dict: An ethogram with no entries (subjects, behaviors, categories,
        modifier_sets, variables).
    """
    return {"subjects": [], "behaviors": [], "categories": [], "modifier_sets": [], "variables": []}


def _clean_text(v, field, required=False, max_len=200):
    """
    Trim a text field and check it.

    Args:
        v (Any): Value from the GUI.
        field (str): Field name for the error message.
        required (bool): Refuse empty values.
        max_len (int): Maximum length.

    Returns:
        str: Cleaned text.

    Raises:
        ValueError: If required and empty, too long, or containing tabs / new lines.
    """
    s = str(v if v is not None else "").strip()
    if required and not s:
        raise ValueError(f"{field} is empty.")
    if len(s) > max_len:
        raise ValueError(f"{field} is longer than {max_len} characters.")
    if any(c in s for c in "\t\r\n"):
        raise ValueError(f"{field} contains a tab or line break.")
    return s


def _clean_key(v, where):
    """
    Check a key binding: empty, or one printable character other than the reserved ones.

    Args:
        v (Any): Key from the GUI.
        where (str): Owner for the error message.

    Returns:
        str: The key ('' for none).
    """
    k = str(v or "")
    if k == "":
        return ""
    if len(k) != 1 or not k.isprintable():
        raise ValueError(f"{where}: the key must be one character.")
    if k in RESERVED_KEYS:
        raise ValueError(f"{where}: '{k}' is reserved for {RESERVED_KEYS[k]}.")
    return k


def validate_ethogram(eth):
    """
    Check and normalise an ethogram coming from the GUI.

    Rules: names / codes are unique and non-empty; keys are single characters,
    unique across subjects and behaviors and not reserved; behavior type is
    POINT or STATE; only STATE behaviors can have an exclusion group; category
    and modifier-set references exist; modifier values are unique within a set
    and their keys are unique within the set.

    Args:
        eth (dict): Ethogram with ``subjects``, ``behaviors``, ``categories``,
            ``modifier_sets`` and ``variables`` lists.

    Returns:
        dict: Normalised ethogram (every item has an ``id``).

    Raises:
        ValueError: Listing every problem found, one per line.
    """
    errors = []
    out = empty_ethogram()

    def run(fn):
        try:
            return fn()
        except ValueError as e:
            errors.append(str(e))
            return None

    # Categories
    seen = set()
    for i, c in enumerate(eth.get("categories") or []):
        name = run(lambda: _clean_text(c.get("name"), f"Category {i + 1} name", True))
        if name is None:
            continue
        if name.lower() in seen:
            errors.append(f"Category '{name}' is listed twice.")
        seen.add(name.lower())
        out["categories"].append({"id": c.get("id") or _uid(), "name": name,
                                  "color": c.get("color") or PALETTE[i % len(PALETTE)]})
    cat_ids = {c["id"] for c in out["categories"]}

    # Modifier sets
    seen = set()
    for i, m in enumerate(eth.get("modifier_sets") or []):
        name = run(lambda: _clean_text(m.get("name"), f"Modifier set {i + 1} name", True))
        if name is None:
            continue
        if name.lower() in seen:
            errors.append(f"Modifier set '{name}' is listed twice.")
        seen.add(name.lower())
        values, vnames, vkeys = [], set(), set()
        for j, v in enumerate(m.get("values") or []):
            vn = run(lambda: _clean_text(v.get("name"), f"Modifier set '{name}' value {j + 1}", True))
            vk = run(lambda: _clean_key(v.get("key"), f"Modifier '{name}' value '{v.get('name')}'"))
            if vn is None or vk is None:
                continue
            if vn.lower() in vnames:
                errors.append(f"Modifier set '{name}': value '{vn}' is listed twice.")
            if vk and vk in vkeys:
                errors.append(f"Modifier set '{name}': key '{vk}' is used twice.")
            vnames.add(vn.lower())
            if vk:
                vkeys.add(vk)
            values.append({"id": v.get("id") or _uid(), "name": vn, "key": vk})
        if not values:
            errors.append(f"Modifier set '{name}' has no values.")
        out["modifier_sets"].append({"id": m.get("id") or _uid(), "name": name,
                                     "multiple": bool(m.get("multiple")), "values": values})
    mod_ids = {m["id"] for m in out["modifier_sets"]}

    keys = {}   # key -> owner description

    def claim(k, owner):
        if not k:
            return
        if k in keys:
            errors.append(f"Key '{k}' is used by both {keys[k]} and {owner}.")
        else:
            keys[k] = owner

    # Subjects
    seen = set()
    for i, s in enumerate(eth.get("subjects") or []):
        name = run(lambda: _clean_text(s.get("name"), f"Subject {i + 1} name", True, 80))
        key = run(lambda: _clean_key(s.get("key"), f"Subject '{s.get('name')}'"))
        if name is None or key is None:
            continue
        if name.lower() in seen:
            errors.append(f"Subject '{name}' is listed twice.")
        seen.add(name.lower())
        claim(key, f"subject '{name}'")
        out["subjects"].append({"id": s.get("id") or _uid(), "name": name, "key": key,
                                "color": s.get("color") or PALETTE[i % len(PALETTE)],
                                "description": run(lambda: _clean_text(s.get("description"), f"Subject '{name}' description", False, 500)) or ""})

    # Behaviors
    seen = set()
    for i, b in enumerate(eth.get("behaviors") or []):
        code = run(lambda: _clean_text(b.get("code"), f"Behavior {i + 1} code", True, 80))
        key = run(lambda: _clean_key(b.get("key"), f"Behavior '{b.get('code')}'"))
        if code is None or key is None:
            continue
        if code.lower() in seen:
            errors.append(f"Behavior '{code}' is listed twice.")
        seen.add(code.lower())
        claim(key, f"behavior '{code}'")
        btype = str(b.get("type") or "POINT").upper()
        if btype not in BEHAVIOR_TYPES:
            errors.append(f"Behavior '{code}': type must be POINT or STATE.")
            btype = "POINT"
        cat = b.get("category") or None
        if cat and cat not in cat_ids:
            errors.append(f"Behavior '{code}': its category no longer exists.")
            cat = None
        mods = [m for m in (b.get("modifier_sets") or []) if m]
        for m in mods:
            if m not in mod_ids:
                errors.append(f"Behavior '{code}': a modifier set it uses no longer exists.")
        group = run(lambda: _clean_text(b.get("exclusion_group"), f"Behavior '{code}' exclusion group", False, 80)) or ""
        if group and btype != "STATE":
            errors.append(f"Behavior '{code}': only STATE behaviors can be in an exclusion group.")
        out["behaviors"].append({
            "id": b.get("id") or _uid(), "code": code, "type": btype, "key": key, "category": cat,
            "modifier_sets": [m for m in mods if m in mod_ids], "exclusion_group": group,
            "color": b.get("color") or PALETTE[i % len(PALETTE)],
            "description": run(lambda: _clean_text(b.get("description"), f"Behavior '{code}' description", False, 500)) or ""})

    # Observation variables
    seen = set()
    for i, v in enumerate(eth.get("variables") or []):
        name = run(lambda: _clean_text(v.get("name"), f"Variable {i + 1} name", True, 80))
        if name is None:
            continue
        if name.lower() in seen:
            errors.append(f"Variable '{name}' is listed twice.")
        seen.add(name.lower())
        out["variables"].append({"id": v.get("id") or _uid(), "name": name,
                                 "description": run(lambda: _clean_text(v.get("description"), f"Variable '{name}' description", False, 500)) or ""})

    if errors:
        raise ValueError("\n".join(dict.fromkeys(errors)))
    return out


def _usage(slug):
    """
    How many events of each subject and behavior exist in a project.

    Args:
        slug (str): Project folder name.

    Returns:
        tuple[dict, dict]: ({subject name: count}, {behavior code: count}).
    """
    subj, beh = {}, {}
    for p in _obs_files(slug):
        for e in _read_json(p).get("events", []):
            if e.get("subject"):
                subj[e["subject"]] = subj.get(e["subject"], 0) + 1
            beh[e["behavior"]] = beh.get(e["behavior"], 0) + 1
    return subj, beh


def save_ethogram(slug, ethogram, confirm_removals=False):
    """
    Validate and save a project's ethogram.

    Renames (same item id, new name / code / variable name) are applied to every
    observation of the project. Removing a subject or behavior that has events
    needs ``confirm_removals``; the events themselves are kept (they show as
    "not in ethogram" until the item is added back or the events are edited).

    Args:
        slug (str): Project folder name.
        ethogram (dict): Ethogram from the GUI.
        confirm_removals (bool): Allow removing items that have events.

    Returns:
        dict: ``project`` (saved), ``renamed`` (count of events updated), or
        ``needs_confirm`` with ``removed`` {"subjects": {name: events},
        "behaviors": {code: events}} when confirmation is needed (nothing saved).
    """
    d = _project_dir(slug)
    proj = _read_json(os.path.join(d, "project.json"))
    new = validate_ethogram(ethogram)
    old = proj.get("ethogram") or empty_ethogram()

    def mapping(items, field):
        return {x["id"]: x[field] for x in items}

    subj_ren = {o: n for i, o in mapping(old["subjects"], "name").items()
                for j, n in mapping(new["subjects"], "name").items() if i == j and o != n}
    beh_ren = {o: n for i, o in mapping(old["behaviors"], "code").items()
               for j, n in mapping(new["behaviors"], "code").items() if i == j and o != n}
    var_ren = {o: n for i, o in mapping(old.get("variables", []), "name").items()
               for j, n in mapping(new["variables"], "name").items() if i == j and o != n}
    # Modifier values are matched by their own id, so reordering is never taken for a rename.
    old_vals = {v.get("id"): v["name"] for m in old.get("modifier_sets", []) for v in m["values"] if v.get("id")}
    mod_ren = {old_vals[v["id"]]: v["name"] for m in new["modifier_sets"] for v in m["values"]
               if v["id"] in old_vals and old_vals[v["id"]] != v["name"]}

    new_ids_s = {x["id"] for x in new["subjects"]}
    new_ids_b = {x["id"] for x in new["behaviors"]}
    removed_s = [x["name"] for x in old["subjects"] if x["id"] not in new_ids_s]
    removed_b = [x["code"] for x in old["behaviors"] if x["id"] not in new_ids_b]
    if (removed_s or removed_b) and not confirm_removals:
        used_s, used_b = _usage(slug)
        rs = {n: used_s[n] for n in removed_s if used_s.get(n)}
        rb = {c: used_b[c] for c in removed_b if used_b.get(c)}
        if rs or rb:
            return {"needs_confirm": True, "removed": {"subjects": rs, "behaviors": rb}}

    renamed = 0
    if subj_ren or beh_ren or var_ren or mod_ren:
        for p in _obs_files(slug):
            o = _read_json(p)
            changed = False
            for e in o.get("events", []):
                if e.get("subject") in subj_ren:
                    e["subject"] = subj_ren[e["subject"]]; changed = True; renamed += 1
                if e.get("behavior") in beh_ren:
                    e["behavior"] = beh_ren[e["behavior"]]; changed = True; renamed += 1
                if mod_ren and any(m in mod_ren for m in e.get("modifiers", [])):
                    e["modifiers"] = [mod_ren.get(m, m) for m in e["modifiers"]]; changed = True; renamed += 1
            if var_ren and any(k in var_ren for k in o.get("variables", {})):
                o["variables"] = {var_ren.get(k, k): v for k, v in o["variables"].items()}
                changed = True
            if changed:
                o["modified"] = _now()
                _write_json(p, o, backup=True)

    proj["ethogram"] = new
    proj["modified"] = _now()
    _write_json(os.path.join(d, "project.json"), proj)
    return {"project": _project_summary(slug, proj), "ethogram": new, "renamed": renamed}


def export_ethogram(slug, out_path):
    """
    Write a project's ethogram to a JSON file (to share it or start another project).

    Args:
        slug (str): Project folder name.
        out_path (str): File chosen in the Save as dialog.

    Returns:
        dict: ``path`` written.
    """
    from ..config import output_path
    path = output_path(None, out_path, ".json")
    proj = _read_json(os.path.join(_project_dir(slug), "project.json"))
    _write_json(path, {"format": ETHOGRAM_FORMAT, "version": 1, "project": proj.get("name"),
                       "exported": _now(), "ethogram": proj.get("ethogram") or empty_ethogram()})
    return {"path": path}


def read_ethogram_file(path):
    """
    Read an ethogram JSON exported by the suite (for "Import ethogram…").
    Nothing is saved: the GUI puts it in the editor for review.

    Args:
        path (str): JSON file.

    Returns:
        dict: ``ethogram`` (validated, with fresh ids).
    """
    d = _read_json(path)
    if not isinstance(d, dict) or d.get("format") != ETHOGRAM_FORMAT:
        raise ValueError("This is not an ethogram file exported by the suite.")
    eth = d.get("ethogram") or {}
    return {"ethogram": validate_ethogram(_fresh_ids(eth))}


def _fresh_ids(eth):
    """
    Give every item of an ethogram new ids (so an imported or copied ethogram
    never matches ids of the one it replaces, which would look like renames),
    keeping references between them.

    Args:
        eth (dict): Ethogram.

    Returns:
        dict: Copy with new ids.
    """
    eth = json.loads(json.dumps(eth))
    cat_map = {c.get("id"): _uid() for c in eth.get("categories", [])}
    mod_map = {m.get("id"): _uid() for m in eth.get("modifier_sets", [])}
    for c in eth.get("categories", []):
        c["id"] = cat_map[c.get("id")]
    for m in eth.get("modifier_sets", []):
        m["id"] = mod_map[m.get("id")]
        for v in m.get("values", []):
            v["id"] = _uid()
    for k in ("subjects", "variables"):
        for x in eth.get(k, []):
            x["id"] = _uid()
    for b in eth.get("behaviors", []):
        b["id"] = _uid()
        b["category"] = cat_map.get(b.get("category")) if b.get("category") else None
        b["modifier_sets"] = [mod_map[m] for m in b.get("modifier_sets", []) if m in mod_map]
    return eth


def list_presets():
    """
    Preset ethograms shipped with the suite (``backend/assets/ethograms``).

    Returns:
        dict: ``presets``: ``{id, name, description, subjects, behaviors}`` each.
    """
    out = []
    if os.path.isdir(PRESETS_DIR):
        for f in sorted(os.listdir(PRESETS_DIR)):
            if f.endswith(".json"):
                try:
                    d = _read_json(os.path.join(PRESETS_DIR, f))
                except ValueError:
                    continue
                eth = d.get("ethogram") or {}
                out.append({"id": os.path.splitext(f)[0], "name": d.get("name", f), "description": d.get("description", ""),
                            "subjects": len(eth.get("subjects", [])), "behaviors": len(eth.get("behaviors", []))})
    return {"presets": out}


def load_preset(preset_id):
    """
    A preset ethogram, ready to edit. It gets fresh ids, so once it is in a
    project and edited it is simply that project's own ethogram.

    Args:
        preset_id (str): File name without ``.json`` (e.g. "judo").

    Returns:
        dict: ``name`` and ``ethogram``.
    """
    if not re.fullmatch(r"[\w-]+", preset_id or ""):
        raise ValueError("Invalid preset.")
    p = os.path.join(PRESETS_DIR, f"{preset_id}.json")
    if not os.path.isfile(p):
        raise FileNotFoundError(f"Preset not found: {preset_id}")
    d = _read_json(p)
    return {"name": d.get("name", preset_id), "ethogram": validate_ethogram(_fresh_ids(d.get("ethogram") or {}))}


# =========================================================================
# 2. PROJECTS
# =========================================================================

def _obs_files(slug):
    """
    Args:
        slug (str): Project folder name.

    Returns:
        list[str]: Paths of the project's observation files.
    """
    d = _obs_dir(slug)
    return sorted(os.path.join(d, f) for f in os.listdir(d) if re.fullmatch(r"obs_[0-9a-f]{8}\.json", f))


def _project_summary(slug, proj=None):
    """
    Args:
        slug (str): Project folder name.
        proj (dict | None): Already-loaded project.json.

    Returns:
        dict: ``slug``, ``name``, ``description``, ``created``, ``modified``,
        ``path``, ``observations`` (count), ``subjects`` / ``behaviors`` (counts).
    """
    d = _project_dir(slug)
    proj = proj or _read_json(os.path.join(d, "project.json"))
    eth = proj.get("ethogram") or empty_ethogram()
    return {"slug": slug, "name": proj.get("name", slug), "description": proj.get("description", ""),
            "created": proj.get("created"), "modified": proj.get("modified"), "path": d,
            "observations": len(_obs_files(slug)), "subjects": len(eth["subjects"]),
            "behaviors": len(eth["behaviors"])}


def list_projects():
    """
    Returns:
        dict: ``root`` (projects folder) and ``projects``: summaries, newest first.
    """
    out = []
    for slug in os.listdir(_root()):
        if os.path.isfile(os.path.join(_root(), slug, "project.json")):
            try:
                out.append(_project_summary(slug))
            except (ValueError, OSError):
                continue
    out.sort(key=lambda p: p.get("modified") or "", reverse=True)
    return {"root": _root(), "projects": out}


def create_project(name, description="", copy_from=None):
    """
    Create a project folder.

    Args:
        name (str): Project name.
        description (str): Optional description.
        copy_from (str | None): Slug of a project whose ethogram is copied, or
            ``preset:<id>`` for a preset ethogram (see ``list_presets``).

    Returns:
        dict: Summary of the new project.
    """
    name = _clean_text(name, "Project name", True, 120)
    eth = empty_ethogram()
    if copy_from and copy_from.startswith("preset:"):
        eth = load_preset(copy_from[len("preset:"):])["ethogram"]
    elif copy_from:
        src = _read_json(os.path.join(_project_dir(copy_from), "project.json"))
        eth = validate_ethogram(_fresh_ids(src.get("ethogram") or empty_ethogram()))
    slug = _unique_slug(name)
    d = os.path.join(_root(), slug)
    os.makedirs(os.path.join(d, "observations"))
    os.makedirs(os.path.join(d, "exports"))
    _write_json(os.path.join(d, "project.json"), {
        "format": "jvs-scoring-project", "version": 1, "name": name,
        "description": _clean_text(description, "Description", False, 2000),
        "created": _now(), "modified": _now(), "ethogram": eth,
        "settings": {"pause_for_modifiers": True}})
    return _project_summary(slug)


def load_project(slug):
    """
    Everything the GUI needs for a project.

    Args:
        slug (str): Project folder name.

    Returns:
        dict: ``project`` (summary), ``ethogram``, ``settings`` and
        ``observations`` (summaries, see ``_obs_summary``).
    """
    proj = _read_json(os.path.join(_project_dir(slug), "project.json"))
    return {"project": _project_summary(slug, proj), "ethogram": proj.get("ethogram") or empty_ethogram(),
            "settings": proj.get("settings") or {}, "observations": list_observations(slug)["observations"]}


def update_project(slug, name=None, description=None, settings=None):
    """
    Change a project's name, description or settings (the folder name stays).

    Args:
        slug (str): Project folder name.
        name (str | None): New name.
        description (str | None): New description.
        settings (dict | None): Settings to merge (e.g. ``pause_for_modifiers``).

    Returns:
        dict: Updated summary.
    """
    p = os.path.join(_project_dir(slug), "project.json")
    proj = _read_json(p)
    if name is not None:
        proj["name"] = _clean_text(name, "Project name", True, 120)
    if description is not None:
        proj["description"] = _clean_text(description, "Description", False, 2000)
    if settings:
        proj["settings"] = {**(proj.get("settings") or {}), **settings}
    proj["modified"] = _now()
    _write_json(p, proj)
    return _project_summary(slug, proj)


def duplicate_project(slug, name, with_observations=False):
    """
    Copy a project: its ethogram, and optionally its observations and events.

    Args:
        slug (str): Project to copy.
        name (str): Name of the copy.
        with_observations (bool): Also copy the observations.

    Returns:
        dict: Summary of the copy.
    """
    src_dir = _project_dir(slug)
    name = _clean_text(name, "Project name", True, 120)
    new_slug = _unique_slug(name)
    dst = os.path.join(_root(), new_slug)
    os.makedirs(os.path.join(dst, "observations"))
    os.makedirs(os.path.join(dst, "exports"))
    proj = _read_json(os.path.join(src_dir, "project.json"))
    proj.update({"name": name, "created": _now(), "modified": _now()})
    _write_json(os.path.join(dst, "project.json"), proj)
    if with_observations:
        for p in _obs_files(slug):
            shutil.copy2(p, os.path.join(dst, "observations", os.path.basename(p)))
    return _project_summary(new_slug)


def remove_project(slug):
    """
    Move a project folder to the trash (not deleted).

    Args:
        slug (str): Project folder name.

    Returns:
        dict: ``trash_path``.
    """
    return {"trash_path": _to_trash(_project_dir(slug), f"project_{slug}")}


# =========================================================================
# 3. OBSERVATIONS
# =========================================================================

def _media_info(path):
    """
    Read what the suite needs to know about a media file.

    Args:
        path (str): Video or audio file.

    Returns:
        dict: ``path``, ``name``, ``kind`` ("video" / "audio"), ``fps``,
        ``duration`` (s, None for audio until the player reports it),
        ``width``, ``height``.
    """
    if not os.path.isfile(path):
        raise FileNotFoundError(path)
    low = path.lower()
    if low.endswith(AUDIO_EXTS):
        return {"path": path, "name": os.path.basename(path), "kind": "audio", "fps": None,
                "duration": None, "width": None, "height": None}
    if not low.endswith(VIDEO_EXTS):
        raise ValueError(f"Not a supported video or audio file: {os.path.basename(path)}")
    info = probe(path)
    dur = info["frame_count"] / info["fps"] if info["fps"] else None
    return {"path": path, "name": info["name"], "kind": "video", "fps": round(info["fps"], 3),
            "duration": round(dur, 3) if dur else None, "width": info["width"], "height": info["height"]}


def _obs_summary(o):
    """
    Args:
        o (dict): Observation.

    Returns:
        dict: ``uid``, ``name``, ``date``, ``description``, ``type``, ``media``
        (with ``missing`` True when the file is gone), ``duration``, ``events``
        (count), ``variables``, ``closed``, ``modified``.
    """
    media = o.get("media")
    if media:
        media = {**media, "missing": not os.path.isfile(media.get("path", ""))}
    return {"uid": o["uid"], "name": o["name"], "date": o.get("date"), "description": o.get("description", ""),
            "type": o.get("type"), "media": media, "duration": o.get("duration"),
            "events": len(o.get("events", [])), "variables": o.get("variables", {}),
            "closed": bool(o.get("closed")), "modified": o.get("modified")}


def list_observations(slug):
    """
    Args:
        slug (str): Project folder name.

    Returns:
        dict: ``observations``: summaries sorted by name.
    """
    out = []
    for p in _obs_files(slug):
        try:
            out.append(_obs_summary(_read_json(p)))
        except (ValueError, OSError, KeyError):
            continue
    out.sort(key=lambda o: o["name"].lower())
    return {"observations": out}


def _check_obs_name(slug, name, uid=None):
    """
    Make sure an observation name is valid and unused in the project.

    Args:
        slug (str): Project folder name.
        name (str): Proposed name.
        uid (str | None): Observation being renamed (its own name is allowed).

    Returns:
        str: Cleaned name.
    """
    name = _clean_text(name, "Observation name", True, 200)
    for o in list_observations(slug)["observations"]:
        if o["name"].lower() == name.lower() and o["uid"] != uid:
            raise ValueError(f"An observation named '{name}' already exists in this project.")
    return name


def _clean_variables(slug, variables):
    """
    Keep only the project's variables, as trimmed text.

    Args:
        slug (str): Project folder name.
        variables (dict | None): {variable name: value}.

    Returns:
        dict: Cleaned values.
    """
    proj = _read_json(os.path.join(_project_dir(slug), "project.json"))
    names = {v["name"] for v in (proj.get("ethogram") or {}).get("variables", [])}
    out = {}
    for k, v in (variables or {}).items():
        if k in names:
            out[k] = _clean_text(v, f"Variable '{k}'", False, 500)
    return out


def create_observation(slug, name, obs_type="media", media_path=None, date=None, description="",
                       variables=None, time_offset=0.0):
    """
    Create an observation.

    Args:
        slug (str): Project folder name.
        name (str): Observation name (unique in the project).
        obs_type (str): "media" (video or audio file) or "live" (timed by the clock).
        media_path (str | None): Media file for "media" observations.
        date (str | None): Observation date ("YYYY-MM-DD HH:MM:SS"); default now.
        description (str): Free text.
        variables (dict | None): Values of the project's observation variables.
        time_offset (float): Seconds added to media time in exports (BORIS "Time offset").

    Returns:
        dict: Summary of the new observation.
    """
    name = _check_obs_name(slug, name)
    if obs_type not in ("media", "live"):
        raise ValueError("Observation type must be media or live.")
    media = _media_info(media_path) if obs_type == "media" else None
    if obs_type == "media" and not media_path:
        raise ValueError("Choose a video or audio file.")
    uid = _uid()
    while os.path.exists(os.path.join(_obs_dir(slug), f"obs_{uid}.json")):
        uid = _uid()
    o = {"format": "jvs-observation", "version": 1, "uid": uid, "name": name,
         "date": _clean_text(date, "Date", False, 40) or _now(),
         "description": _clean_text(description, "Description", False, 2000),
         "type": obs_type, "media": media, "time_offset": float(time_offset or 0.0),
         "duration": media["duration"] if media else 0.0,
         "variables": _clean_variables(slug, variables), "events": [], "closed": False,
         "created": _now(), "modified": _now()}
    _write_json(os.path.join(_obs_dir(slug), f"obs_{uid}.json"), o)
    return _obs_summary(o)


def create_from_folder(slug, folder):
    """
    Create one observation per video or audio file in a folder (not recursive).
    Files that already have an observation with the same name are skipped.

    Args:
        slug (str): Project folder name.
        folder (str): Folder with media files.

    Returns:
        dict: ``created`` (names) and ``skipped`` (names).
    """
    if not os.path.isdir(folder):
        raise NotADirectoryError(folder)
    existing = {o["name"].lower() for o in list_observations(slug)["observations"]}
    created, skipped = [], []
    for f in sorted(os.listdir(folder)):
        p = os.path.join(folder, f)
        if f.startswith(".") or not os.path.isfile(p) or not f.lower().endswith(MEDIA_EXTS):
            continue
        name = os.path.splitext(f)[0]
        if name.lower() in existing:
            skipped.append(name)
            continue
        try:
            create_observation(slug, name, "media", p)
            created.append(name)
            existing.add(name.lower())
        except (ValueError, OSError) as e:
            skipped.append(f"{name} ({e})")
    return {"created": created, "skipped": skipped}


def load_observation(slug, uid):
    """
    Args:
        slug (str): Project folder name.
        uid (str): Observation uid.

    Returns:
        dict: The full observation (events included), plus ``media.missing``.
    """
    o = _read_json(_obs_path(slug, uid))
    if o.get("media"):
        o["media"]["missing"] = not os.path.isfile(o["media"].get("path", ""))
    return o


def update_observation(slug, uid, name=None, date=None, description=None, variables=None,
                       time_offset=None, media_duration=None):
    """
    Edit an observation's details (not its events).

    Args:
        slug (str): Project folder name.
        uid (str): Observation uid.
        name (str | None): New name.
        date (str | None): New date.
        description (str | None): New description.
        variables (dict | None): New variable values (replaces all).
        time_offset (float | None): New time offset (s).
        media_duration (float | None): Duration reported by the player (audio
            files, whose length Python does not read).

    Returns:
        dict: Updated summary.
    """
    p = _obs_path(slug, uid)
    o = _read_json(p)
    if name is not None:
        o["name"] = _check_obs_name(slug, name, uid)
    if date is not None:
        o["date"] = _clean_text(date, "Date", False, 40)
    if description is not None:
        o["description"] = _clean_text(description, "Description", False, 2000)
    if variables is not None:
        o["variables"] = _clean_variables(slug, variables)
    if time_offset is not None:
        o["time_offset"] = float(time_offset)
    if media_duration is not None and o.get("media"):
        o["media"]["duration"] = round(float(media_duration), 3)
        o["duration"] = max(o.get("duration") or 0, o["media"]["duration"])
    o["modified"] = _now()
    _write_json(p, o, backup=True)
    return _obs_summary(o)


def relink_media(slug, uid, media_path):
    """
    Point an observation at its media file again after it was moved.

    Args:
        slug (str): Project folder name.
        uid (str): Observation uid.
        media_path (str): New location of the file.

    Returns:
        dict: Updated summary (``warning`` set when the new file's length differs).
    """
    p = _obs_path(slug, uid)
    o = _read_json(p)
    if o.get("type") != "media":
        raise ValueError("Live observations have no media file.")
    info = _media_info(media_path)
    old = o.get("media") or {}
    warning = None
    if old.get("duration") and info.get("duration") and abs(old["duration"] - info["duration"]) > 0.5:
        warning = (f"The new file is {info['duration']:.1f} s long, the old one was "
                   f"{old['duration']:.1f} s. Check that it is the same video.")
    if info["duration"] is None and old.get("duration"):
        info["duration"] = old["duration"]
    o["media"] = info
    o["modified"] = _now()
    _write_json(p, o, backup=True)
    return {**_obs_summary(o), "warning": warning}


def remove_observation(slug, uid):
    """
    Move an observation file to the trash (not deleted).

    Args:
        slug (str): Project folder name.
        uid (str): Observation uid.

    Returns:
        dict: ``trash_path``.
    """
    p = _obs_path(slug, uid)
    return {"trash_path": _to_trash(p, f"{slug}__{os.path.basename(p)}")}


def _clean_events(events):
    """
    Check and sort events coming from the GUI.

    Args:
        events (list[dict]): Events.

    Returns:
        list[dict]: Events with only the known fields, sorted by time.
    """
    out = []
    for i, e in enumerate(events or []):
        t = float(e.get("t"))
        if not t == t or t < 0:   # NaN or negative
            raise ValueError(f"Event {i + 1} has an invalid time.")
        etype = str(e.get("type") or "POINT").upper()
        if etype not in EVENT_TYPES:
            raise ValueError(f"Event {i + 1}: type must be POINT, START or STOP.")
        out.append({"t": round(t, 4), "subject": _clean_text(e.get("subject"), "Event subject", False, 80),
                    "behavior": _clean_text(e.get("behavior"), "Event behavior", True, 80), "type": etype,
                    "modifiers": [_clean_text(m, "Modifier", False, 80) for m in (e.get("modifiers") or []) if m],
                    "comment": _clean_text(e.get("comment"), "Comment", False, 2000)})
    # Stable sort by time; at the same time a STOP comes before a START (state hand-over).
    order = {"STOP": 0, "POINT": 1, "START": 2}
    out.sort(key=lambda e: (e["t"], order[e["type"]]))
    return out


def save_events(slug, uid, events, duration=None, closed=None, base_modified=None):
    """
    Save an observation's events (the Code view autosaves through this).

    Args:
        slug (str): Project folder name.
        uid (str): Observation uid.
        events (list[dict]): All events of the observation.
        duration (float | None): Observation length (live observations: elapsed time).
        closed (bool | None): Mark the observation as finished.
        base_modified (str | None): ``modified`` value the GUI loaded; if the file
            changed since (e.g. edited in another window) nothing is saved.

    Returns:
        dict: ``modified`` (new value) and ``events`` (count), or ``conflict``.
    """
    p = _obs_path(slug, uid)
    o = _read_json(p)
    if base_modified and o.get("modified") != base_modified:
        return {"conflict": True, "modified": o.get("modified")}
    o["events"] = _clean_events(events)
    if duration is not None:
        o["duration"] = round(max(0.0, float(duration)), 3)
    if closed is not None:
        o["closed"] = bool(closed)
    o["modified"] = _now() + f".{int(time.time() * 1000) % 1000:03d}"
    _write_json(p, o, backup=True)
    return {"modified": o["modified"], "events": len(o["events"])}


# =========================================================================
# 4. STATE PAIRING AND EXPORTS
# =========================================================================

BORIS_COLUMNS = ["Observation id", "Observation date", "Description", "Observation duration",
                 "Observation type", "Source", "Time offset (s)", "Media duration (s)", "FPS",
                 "Subject", "Behavior", "Behavioral category", "Behavior type", "Time",
                 "Media file name", "Image index", "Image file path", "Comment"]
AGGREGATED_COLUMNS = ["Observation id", "Observation date", "Description", "Observation type", "Source",
                      "Time offset (s)", "Media duration (s)", "FPS", "Subject", "Behavior",
                      "Behavioral category", "Behavior type", "Modifiers", "Start (s)", "Stop (s)",
                      "Duration (s)", "Media file name", "Image index start", "Image index stop",
                      "Comment start", "Comment stop"]


def state_key(e):
    """
    Identity of a state instance (START and STOP must match on all of it).

    Args:
        e (dict): Event.

    Returns:
        tuple: (subject, behavior, modifiers).
    """
    return (e.get("subject", ""), e["behavior"], tuple(e.get("modifiers") or []))


def pair_states(events):
    """
    Pair each START with the next STOP of the same subject, behavior and modifiers.

    Args:
        events (list[dict]): Events sorted by time.

    Returns:
        dict: ``pairs`` (list of (start, stop or None)), ``points`` (POINT events),
        ``orphan_stops`` (STOPs without a START), ``restarted`` (STARTs that were
        started again before being stopped; they are closed by the second START).
    """
    open_, pairs, points, orphans, restarted = {}, [], [], [], []
    for e in events:
        if e["type"] == "POINT":
            points.append(e)
            continue
        k = state_key(e)
        if e["type"] == "START":
            if k in open_:
                restarted.append(open_[k])
                pairs.append((open_[k], None))
            open_[k] = e
        elif k in open_:
            pairs.append((open_.pop(k), e))
        else:
            orphans.append(e)
    pairs.extend((s, None) for s in open_.values())
    pairs.sort(key=lambda p: p[0]["t"])
    return {"pairs": pairs, "points": points, "orphan_stops": orphans, "restarted": restarted}


def _num(v, digits=3):
    """
    Number formatted for the tables ("NA" when missing).

    Args:
        v (float | None): Value.
        digits (int): Decimals.

    Returns:
        str: Formatted value.
    """
    return "NA" if v is None else f"{float(v):.{digits}f}"


def _obs_columns(o):
    """
    The per-observation columns of both tables.

    Args:
        o (dict): Observation (with events).

    Returns:
        dict: Values for the observation-level columns.
    """
    media = o.get("media") or {}
    ts = [e["t"] for e in o.get("events", [])]
    if o.get("type") == "live":
        obs_dur = o.get("duration") or (max(ts) if ts else 0.0)
    else:
        obs_dur = (max(ts) - min(ts)) if ts else 0.0
    return {
        "Observation id": o["name"], "Observation date": o.get("date", ""), "Description": o.get("description", ""),
        "Observation duration": _num(obs_dur),
        "Observation type": "Live observation" if o.get("type") == "live" else "Media file(s)",
        "Source": f"player #1:{media['path']}" if media.get("path") else "",
        "Time offset (s)": str(float(o.get("time_offset") or 0.0)),
        "Media duration (s)": _num(media.get("duration")) if media else "NA",
        "FPS": _num(media.get("fps")) if media.get("fps") else "NA",
        "Media file name": media.get("path", "") if media else "",
    }


def export_tables(slug, uids, out_path, fmt="tsv", kind="events"):
    """
    Export observations as BORIS-style tables.

    * ``events``: one row per event, in BORIS's tabular column order, plus
      ``Modifiers`` and one column per observation variable.
    * ``aggregated``: one row per POINT event and per state (START paired with
      its STOP): start, stop, duration (NA when a state was never stopped).
    * ``both``: both files (the second gets ``_aggregated`` in its name).

    Times include the observation's time offset. "Observation duration" is the
    span from the first to the last event for media observations, and the
    clock time for live ones.

    Args:
        slug (str): Project folder name.
        uids (list[str]): Observations to include (empty = all).
        out_path (str): File chosen in the Save as dialog.
        fmt (str): "tsv" or "csv".
        kind (str): "events", "aggregated" or "both".

    Returns:
        dict: ``files`` (paths written) and ``rows`` (rows per file).
    """
    if fmt not in ("tsv", "csv"):
        raise ValueError("Format must be tsv or csv.")
    if kind not in ("events", "aggregated", "both"):
        raise ValueError("Table must be events, aggregated or both.")
    ext = f".{fmt}"
    path = output_path(None, out_path, ext)
    proj = _read_json(os.path.join(_project_dir(slug), "project.json"))
    eth = proj.get("ethogram") or empty_ethogram()
    cat_name = {c["id"]: c["name"] for c in eth["categories"]}
    beh_cat = {b["code"]: cat_name.get(b.get("category"), "") for b in eth["behaviors"]}
    variables = [v["name"] for v in eth["variables"]]
    all_uids = [os.path.basename(p)[4:12] for p in _obs_files(slug)]
    uids = [u for u in (uids or all_uids) if u in all_uids]
    if not uids:
        raise ValueError("No observations to export.")
    obs = sorted((_read_json(_obs_path(slug, u)) for u in uids), key=lambda o: o["name"].lower())
    delim = "\t" if fmt == "tsv" else ","
    files, rows = [], []

    def write(p, cols, data):
        with open(p, "w", newline="", encoding="utf-8") as f:
            w = csv.writer(f, delimiter=delim, lineterminator="\n")
            w.writerow(cols + variables)
            for r in data:
                w.writerow([r.get(c, "") for c in cols + variables])
        files.append(p); rows.append(len(data))

    if kind in ("events", "both"):
        data = []
        for o in obs:
            base = {**_obs_columns(o), **{v: o.get("variables", {}).get(v, "") for v in variables}}
            off = float(o.get("time_offset") or 0.0)
            for e in o.get("events", []):
                data.append({**base, "Subject": e.get("subject", ""), "Behavior": e["behavior"],
                             "Behavioral category": beh_cat.get(e["behavior"], ""), "Behavior type": e["type"],
                             "Time": _num(e["t"] + off), "Image index": "NA", "Image file path": "NA",
                             "Comment": e.get("comment", ""), "Modifiers": "|".join(e.get("modifiers") or [])})
        write(path, BORIS_COLUMNS + ["Modifiers"], data)

    if kind in ("aggregated", "both"):
        agg_path = path if kind == "aggregated" else path[: -len(ext)] + "_aggregated" + ext
        data = []
        for o in obs:
            base = {**_obs_columns(o), **{v: o.get("variables", {}).get(v, "") for v in variables}}
            off = float(o.get("time_offset") or 0.0)
            fps = (o.get("media") or {}).get("fps")
            idx = (lambda t: str(int(round(t * fps)))) if fps else (lambda t: "NA")
            p = pair_states(o.get("events", []))
            items = [(e["t"], "POINT", e, None) for e in p["points"]] + \
                    [(s["t"], "STATE", s, stop) for s, stop in p["pairs"]] + \
                    [(e["t"], "STATE", None, e) for e in p["orphan_stops"]]
            for _, btype, start, stop in sorted(items, key=lambda x: x[0]):
                ref = start or stop
                st = start["t"] if start else None
                sp = stop["t"] if stop else (start["t"] if btype == "POINT" else None)
                data.append({**base, "Subject": ref.get("subject", ""), "Behavior": ref["behavior"],
                             "Behavioral category": beh_cat.get(ref["behavior"], ""), "Behavior type": btype,
                             "Modifiers": "|".join(ref.get("modifiers") or []),
                             "Start (s)": _num(st + off) if st is not None else "NA",
                             "Stop (s)": _num(sp + off) if sp is not None else "NA",
                             "Duration (s)": _num(sp - st) if st is not None and sp is not None else "NA",
                             "Image index start": idx(st) if st is not None else "NA",
                             "Image index stop": idx(sp) if sp is not None else "NA",
                             "Comment start": (start or {}).get("comment", ""),
                             "Comment stop": (stop or {}).get("comment", "") if btype == "STATE" else ""})
        write(agg_path, AGGREGATED_COLUMNS, data)
    return {"files": files, "rows": rows}
