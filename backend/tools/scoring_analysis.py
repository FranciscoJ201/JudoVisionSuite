"""Behavior Scoring analyses (the Analysis view).

All analyses take the same *selection*:

* ``uids``          observations to include (empty = all in the project)
* ``subjects``      subject names to include (empty = all, "" = events without a subject)
* ``behaviors``     behavior codes to include (empty = all)
* ``subject_mode``  "separate" (one sequence / row per subject) or "combined"
* ``include_points`` / ``include_states``  which events make up sequences
                    (a STATE counts once, at its START)
* ``collapse``      merge immediate repeats in sequences (A A B -> A B)

Analyses
--------
* ``summary``       count, total / mean / SD / min / max duration, rate per
                    minute, % of observed time and latency, per subject x
                    behavior (states still running at the end are cut at the
                    end of the observation).
* ``transitions``   lag-1 transition counts, conditional probabilities,
                    expected counts, adjusted residuals with p-values, and
                    Yule's Q. With ``collapse`` the diagonal is a structural
                    zero, so expected counts come from iterative proportional
                    fitting (Bakeman & Quera, 2011).
* ``lag_sequential`` for a criterion behavior: how often each target follows
                    (positive lags) or precedes (negative lags) it, as
                    conditional probabilities and Allison & Liker (1982)
                    adjusted residuals; optionally within a time window (s).
* ``clustering``    average-linkage hierarchical clustering of behaviors,
                    from the similarity of their transition profiles
                    (Pearson correlation) or their co-occurrence within a
                    time window (Jaccard or Dice index); returns the
                    dendrogram and the cophenetic correlation.

No sequence ever crosses from one observation (or subject) to another.
"""

import base64
import math
import os

import numpy as np

from ..config import output_path
from . import scoring


# =========================================================================
# Selection
# =========================================================================

def _load(slug, sel):
    """
    Load the selected observations and filter their events.

    Args:
        slug (str): Project folder name.
        sel (dict): Selection (see module docstring).

    Returns:
        dict: ``obs`` (list of {name, uid, duration, events}), ``behaviors``
        (codes in ethogram order that occur), ``categories`` (code -> name),
        ``subjects`` (names in use).
    """
    proj = scoring.load_project(slug)
    eth = proj["ethogram"]
    all_uids = [o["uid"] for o in proj["observations"]]
    uids = [u for u in (sel.get("uids") or all_uids) if u in all_uids]
    if not uids:
        raise ValueError("Choose at least one observation.")
    want_s = set(sel.get("subjects") or [])
    want_b = set(sel.get("behaviors") or [])
    cat = {c["id"]: c["name"] for c in eth["categories"]}
    order = {b["code"]: i for i, b in enumerate(eth["behaviors"])}
    obs, seen_b, seen_s = [], set(), set()
    for u in uids:
        o = scoring.load_observation(slug, u)
        evs = [e for e in o.get("events", [])
               if (not want_s or e.get("subject", "") in want_s) and (not want_b or e["behavior"] in want_b)]
        ts = [e["t"] for e in o.get("events", [])]
        dur = max(float((o.get("media") or {}).get("duration") or 0), float(o.get("duration") or 0), max(ts) if ts else 0.0)
        obs.append({"name": o["name"], "uid": u, "duration": dur, "events": evs})
        seen_b.update(e["behavior"] for e in evs)
        seen_s.update(e.get("subject", "") for e in evs)
    behaviors = sorted(seen_b, key=lambda c: (order.get(c, 1e9), c))
    return {"obs": obs, "behaviors": behaviors,
            "categories": {b["code"]: cat.get(b.get("category"), "") for b in eth["behaviors"]},
            "subjects": sorted(seen_s)}


def _sequences(data, sel):
    """
    Behavior sequences, one per observation (and subject when separate).

    Args:
        data (dict): Result of ``_load``.
        sel (dict): Selection.

    Returns:
        list[dict]: ``{"label", "codes": [str], "times": [float]}`` each.
    """
    pts, sts = sel.get("include_points", True), sel.get("include_states", True)
    separate = sel.get("subject_mode", "separate") == "separate"
    out = []
    for o in data["obs"]:
        groups = {}
        for e in o["events"]:
            if (e["type"] == "POINT" and pts) or (e["type"] == "START" and sts):
                groups.setdefault(e.get("subject", "") if separate else "*", []).append(e)
        for subj, evs in groups.items():
            codes, times = [], []
            for e in evs:
                if sel.get("collapse") and codes and codes[-1] == e["behavior"]:
                    continue
                codes.append(e["behavior"]); times.append(e["t"])
            out.append({"label": o["name"] if subj == "*" else f"{o['name']} / {subj or '(no subject)'}", "codes": codes, "times": times})
    return out


def _norm_sf(z):
    """
    Two-sided p-value of a standard normal z.

    Args:
        z (numpy.ndarray | float): z scores.

    Returns:
        numpy.ndarray | float: p-values.
    """
    from scipy.stats import norm
    return 2 * norm.sf(np.abs(z))


def _clean(a, digits=4):
    """
    Round a numpy array for JSON (NaN / inf -> None).

    Args:
        a (array-like): Values.
        digits (int): Decimals.

    Returns:
        list: Nested lists of floats / None.
    """
    a = np.asarray(a, dtype=float)
    out = np.round(a, digits).astype(object)
    out[~np.isfinite(a)] = None
    return out.tolist()


# =========================================================================
# 1. Summary / time budget
# =========================================================================

def summary(slug, sel):
    """
    Descriptive statistics per subject x behavior (or per behavior when combined).

    Args:
        slug (str): Project folder name.
        sel (dict): Selection.

    Returns:
        dict: ``columns``, ``rows`` (list of lists), ``observed_s`` (total
        observed time), ``observations``, ``warnings``.
    """
    data = _load(slug, sel)
    separate = sel.get("subject_mode", "separate") == "separate"
    total_time = sum(o["duration"] for o in data["obs"]) or 1.0
    acc, warnings = {}, []
    cut = 0
    for o in data["obs"]:
        p = scoring.pair_states(o["events"])
        first = {}
        def add(e, dur):
            key = (e.get("subject", "") if separate else "*", e["behavior"])
            a = acc.setdefault(key, {"n": 0, "durs": [], "lat": [], "state": dur is not None})
            a["n"] += 1
            if dur is not None:
                a["durs"].append(dur)
            if key not in first:
                first[key] = e["t"]
        for e in p["points"]:
            add(e, None)
        for s, stop in p["pairs"]:
            if stop is None:
                cut += 1
            add(s, (stop["t"] if stop else o["duration"]) - s["t"])
        for key, t in first.items():
            acc[key]["lat"].append(t)
    if cut:
        warnings.append(f"{cut} state(s) were never stopped; they were counted until the end of their observation.")
    if data["obs"] and not acc:
        warnings.append("No events match the selection.")
    order = {c: i for i, c in enumerate(data["behaviors"])}
    rows = []
    for (subj, beh), a in sorted(acc.items(), key=lambda kv: (kv[0][0], order.get(kv[0][1], 1e9))):
        d = np.array(a["durs"]) if a["state"] else None
        rows.append([("(all)" if subj == "*" else (subj or "(no subject)")), beh, data["categories"].get(beh, ""),
                     "STATE" if a["state"] else "POINT", a["n"],
                     round(float(d.sum()), 3) if d is not None else None,
                     round(float(d.mean()), 3) if d is not None and len(d) else None,
                     round(float(d.std(ddof=1)), 3) if d is not None and len(d) > 1 else None,
                     round(float(d.min()), 3) if d is not None and len(d) else None,
                     round(float(d.max()), 3) if d is not None and len(d) else None,
                     round(a["n"] / (total_time / 60.0), 3),
                     round(100.0 * float(d.sum()) / total_time, 2) if d is not None else None,
                     round(float(np.mean(a["lat"])), 3) if a["lat"] else None])
    return {"columns": ["Subject", "Behavior", "Category", "Type", "Count", "Total duration (s)", "Mean duration (s)",
                        "SD duration (s)", "Min duration (s)", "Max duration (s)", "Rate (per min)", "% of observed time",
                        "Mean latency (s)"],
            "rows": rows, "observed_s": round(total_time, 3), "observations": len(data["obs"]), "warnings": warnings}


# =========================================================================
# 2. Transitions
# =========================================================================

def _ipf_expected(K, structural_zero_diag):
    """
    Expected transition counts given the row and column totals.

    Without structural zeros this is ``row_total * col_total / N``. With the
    diagonal as a structural zero (repeats collapsed), iterative proportional
    fitting finds expected counts that match the margins with a zero diagonal.

    Args:
        K (numpy.ndarray): Observed counts (n x n).
        structural_zero_diag (bool): The diagonal cannot occur.

    Returns:
        numpy.ndarray: Expected counts.
    """
    r, c, N = K.sum(1), K.sum(0), K.sum()
    if N == 0:
        return np.zeros_like(K, dtype=float)
    if not structural_zero_diag:
        return np.outer(r, c) / N
    E = np.ones_like(K, dtype=float)
    np.fill_diagonal(E, 0.0)
    for _ in range(500):
        rs = E.sum(1); E *= np.divide(r, rs, out=np.zeros_like(rs), where=rs > 0)[:, None]
        cs = E.sum(0); E *= np.divide(c, cs, out=np.zeros_like(cs), where=cs > 0)[None, :]
        if np.allclose(E.sum(1), r, atol=1e-9) and np.allclose(E.sum(0), c, atol=1e-9):
            break
    return E


def transitions(slug, sel):
    """
    Lag-1 transition analysis.

    Adjusted residual (Allison & Liker / Bakeman & Quera):
    ``z = (O - E) / sqrt(E * (1 - row_i / N) * (1 - col_j / N))``.

    Args:
        slug (str): Project folder name.
        sel (dict): Selection.

    Returns:
        dict: ``behaviors`` (labels), ``counts``, ``probabilities`` (row-wise),
        ``expected``, ``residuals``, ``p_values``, ``yules_q``, ``n``
        (transitions), ``sequences``, ``warnings``.
    """
    data = _load(slug, sel)
    seqs = _sequences(data, sel)
    labels = sorted({c for s in seqs for c in s["codes"]}, key=lambda c: (data["behaviors"].index(c) if c in data["behaviors"] else 1e9, c))
    idx = {c: i for i, c in enumerate(labels)}
    n = len(labels)
    K = np.zeros((n, n))
    for s in seqs:
        for a, b in zip(s["codes"], s["codes"][1:]):
            K[idx[a], idx[b]] += 1
    N = K.sum()
    warnings = []
    if N == 0:
        warnings.append("No transitions: each sequence needs at least two events.")
    r, c = K.sum(1), K.sum(0)
    P = np.divide(K, r[:, None], out=np.full_like(K, np.nan), where=r[:, None] > 0)
    E = _ipf_expected(K, bool(sel.get("collapse")))
    with np.errstate(divide="ignore", invalid="ignore"):
        denom = np.sqrt(E * (1 - r[:, None] / N) * (1 - c[None, :] / N)) if N else np.zeros_like(K)
        Z = np.where(denom > 0, (K - E) / denom, np.nan)
        a = K; b = r[:, None] - K; cc = c[None, :] - K; d = N - a - b - cc
        Q = np.where((a * d + b * cc) > 0, (a * d - b * cc) / (a * d + b * cc), np.nan)
    if sel.get("collapse"):
        np.fill_diagonal(Z, np.nan); np.fill_diagonal(Q, np.nan)
    small = int(((E > 0) & (E < 5)).sum())
    if small:
        warnings.append(f"{small} cell(s) have an expected count below 5; their residuals and p-values are unreliable.")
    return {"behaviors": labels, "counts": _clean(K, 0), "probabilities": _clean(P), "expected": _clean(E, 3),
            "residuals": _clean(Z, 3), "p_values": _clean(_norm_sf(Z), 5), "yules_q": _clean(Q, 3),
            "n": int(N), "sequences": len(seqs), "warnings": warnings}


# =========================================================================
# 3. Lag sequential analysis
# =========================================================================

def lag_sequential(slug, sel, criterion, max_lag=3, window_s=None):
    """
    How often each target behavior occurs at lags -max_lag..+max_lag around a
    criterion behavior.

    Event lags: P(target at lag L | criterion) over all criterion events
    that have an event at that lag; adjusted residual (Allison & Liker,
    1982) ``z = (x - n*p_t) / sqrt(n*p_t*(1-p_t)*(1-p_c))`` with p_t / p_c
    the overall proportions of target and criterion.

    Time window (``window_s``): instead of lags, "after" = the target occurs
    within ``window_s`` seconds after the criterion, "before" = within
    ``window_s`` seconds before it; the baseline is the same probability for
    every event in the sequences, tested with a binomial z.

    Args:
        slug (str): Project folder name.
        sel (dict): Selection.
        criterion (str): Behavior code.
        max_lag (int): Largest lag (1-10).
        window_s (float | None): Use a time window (s) instead of event lags.

    Returns:
        dict: ``targets``, ``lags`` (labels), ``counts``, ``n`` (per lag),
        ``probabilities``, ``residuals``, ``p_values`` (lags x targets),
        ``criterion_count``, ``base_rates``, ``warnings``.
    """
    data = _load(slug, sel)
    seqs = _sequences(data, sel)
    targets = sorted({c for s in seqs for c in s["codes"]}, key=lambda c: (data["behaviors"].index(c) if c in data["behaviors"] else 1e9, c))
    if criterion not in targets:
        raise ValueError(f"'{criterion}' does not occur in the selected sequences.")
    ti = {c: i for i, c in enumerate(targets)}
    total = sum(len(s["codes"]) for s in seqs)
    freq = np.zeros(len(targets))
    for s in seqs:
        for c in s["codes"]:
            freq[ti[c]] += 1
    p_t = freq / total
    p_c = freq[ti[criterion]] / total
    crit_n = int(freq[ti[criterion]])
    warnings = []

    if window_s:
        w = float(window_s)
        lags = [f"within {w:g} s before", f"within {w:g} s after"]
        X = np.zeros((2, len(targets))); n = np.zeros(2)
        base = np.zeros((2, len(targets))); base_n = 0
        for s in seqs:
            t = np.array(s["times"]); codes = s["codes"]
            for i, c in enumerate(codes):
                before = {codes[j] for j in range(len(codes)) if j != i and t[i] - w <= t[j] < t[i]}
                after = {codes[j] for j in range(len(codes)) if j != i and t[i] < t[j] <= t[i] + w}
                base_n += 1
                for x in before: base[0, ti[x]] += 1
                for x in after: base[1, ti[x]] += 1
                if c == criterion:
                    n += 1
                    for x in before: X[0, ti[x]] += 1
                    for x in after: X[1, ti[x]] += 1
        p0 = base / max(1, base_n)
        with np.errstate(divide="ignore", invalid="ignore"):
            Z = np.where(p0 * (1 - p0) > 0, (X - n[:, None] * p0) / np.sqrt(n[:, None] * p0 * (1 - p0)), np.nan)
            P = np.divide(X, n[:, None], out=np.full_like(X, np.nan), where=n[:, None] > 0)
        base_rates = p0
    else:
        max_lag = int(max(1, min(10, max_lag)))
        lag_vals = [L for L in range(-max_lag, max_lag + 1) if L != 0]
        lags = [f"{L:+d}" for L in lag_vals]
        X = np.zeros((len(lag_vals), len(targets))); n = np.zeros(len(lag_vals))
        for s in seqs:
            codes = s["codes"]
            for i, c in enumerate(codes):
                if c != criterion:
                    continue
                for li, L in enumerate(lag_vals):
                    j = i + L
                    if 0 <= j < len(codes):
                        n[li] += 1
                        X[li, ti[codes[j]]] += 1
        with np.errstate(divide="ignore", invalid="ignore"):
            exp = n[:, None] * p_t[None, :]
            den = np.sqrt(exp * (1 - p_t[None, :]) * (1 - p_c))
            Z = np.where(den > 0, (X - exp) / den, np.nan)
            P = np.divide(X, n[:, None], out=np.full_like(X, np.nan), where=n[:, None] > 0)
        base_rates = np.tile(p_t, (len(lag_vals), 1))
        if sel.get("collapse"):
            warnings.append("Repeats are collapsed, so the criterion can never follow itself at lag ±1.")
    if crit_n < 10:
        warnings.append(f"The criterion occurs only {crit_n} time(s); results are very uncertain.")
    return {"criterion": criterion, "targets": targets, "lags": lags, "counts": _clean(X, 0), "n": _clean(n, 0),
            "probabilities": _clean(P), "residuals": _clean(Z, 3), "p_values": _clean(_norm_sf(Z), 5),
            "base_rates": _clean(base_rates), "criterion_count": crit_n, "warnings": warnings}


# =========================================================================
# 4. Hierarchical clustering
# =========================================================================

def clustering(slug, sel, method="transition", index="jaccard", window_s=2.0, linkage="average"):
    """
    Cluster behaviors by how similar they are.

    * ``transition``: each behavior's profile is its outgoing and incoming
      transition probabilities; similarity = Pearson correlation of profiles.
    * ``cooccurrence``: two behaviors co-occur when one happens within
      ``window_s`` seconds of the other in the same sequence; similarity =
      Jaccard (c / (n_a + n_b - c)) or Dice (2c / (n_a + n_b)) index, where c
      is the number of occurrences of either that have the other nearby.

    Distance = 1 - similarity; the tree uses ``linkage`` (scipy).

    Args:
        slug (str): Project folder name.
        sel (dict): Selection.
        method (str): "transition" or "cooccurrence".
        index (str): "jaccard" or "dice" (co-occurrence only).
        window_s (float): Co-occurrence window (s).
        linkage (str): "average", "complete", "single" or "ward".

    Returns:
        dict: ``behaviors``, ``similarity`` (matrix), ``dendrogram``
        ({icoord, dcoord, leaves}), ``linkage`` (scipy matrix), ``cophenetic``,
        ``index_name``, ``warnings``.
    """
    from scipy.cluster import hierarchy
    from scipy.spatial.distance import squareform
    data = _load(slug, sel)
    seqs = _sequences(data, sel)
    labels = sorted({c for s in seqs for c in s["codes"]}, key=lambda c: (data["behaviors"].index(c) if c in data["behaviors"] else 1e9, c))
    n = len(labels)
    if n < 3:
        raise ValueError("Clustering needs at least three behaviors in the selection.")
    idx = {c: i for i, c in enumerate(labels)}
    warnings = []
    if method == "transition":
        K = np.zeros((n, n))
        for s in seqs:
            for a, b in zip(s["codes"], s["codes"][1:]):
                K[idx[a], idx[b]] += 1
        r, c = K.sum(1, keepdims=True), K.sum(0, keepdims=True)
        out_p = np.divide(K, r, out=np.zeros_like(K), where=r > 0)
        in_p = np.divide(K, c, out=np.zeros_like(K), where=c > 0).T
        prof = np.hstack([out_p, in_p])
        with np.errstate(invalid="ignore"):
            S = np.corrcoef(prof)
        flat = np.isnan(np.diag(S))
        if flat.any():
            warnings.append(f"{int(flat.sum())} behavior(s) have no transitions and were set to similarity 0.")
        S = np.nan_to_num(S, nan=0.0)
        np.fill_diagonal(S, 1.0)
        index_name = "Pearson r of transition profiles"
        D = np.clip(1.0 - S, 0.0, 2.0)
    elif method == "cooccurrence":
        w = float(window_s or 2.0)
        cnt = np.zeros(n); co = np.zeros((n, n))
        for s in seqs:
            t = np.array(s["times"]); codes = [idx[c] for c in s["codes"]]
            for i, a in enumerate(codes):
                cnt[a] += 1
                near = {codes[j] for j in range(len(codes)) if j != i and abs(t[j] - t[i]) <= w}
                for b in near:
                    co[a, b] += 1
        C = (co + co.T) / 2.0
        tot = cnt[:, None] + cnt[None, :]
        if index == "dice":
            S = np.divide(2 * C, tot, out=np.zeros_like(C), where=tot > 0); index_name = f"Dice index (±{w:g} s)"
        else:
            den = tot - C
            S = np.divide(C, den, out=np.zeros_like(C), where=den > 0); index_name = f"Jaccard index (±{w:g} s)"
        S = np.clip(S, 0.0, 1.0); np.fill_diagonal(S, 1.0)
        D = 1.0 - S
    else:
        raise ValueError("Method must be transition or cooccurrence.")
    if linkage not in ("average", "complete", "single", "ward"):
        raise ValueError("Linkage must be average, complete, single or ward.")
    D = (D + D.T) / 2.0
    np.fill_diagonal(D, 0.0)
    condensed = squareform(D, checks=False)
    Lk = hierarchy.linkage(condensed, method=linkage)
    coph, _ = hierarchy.cophenet(Lk, condensed)
    dg = hierarchy.dendrogram(Lk, labels=labels, no_plot=True)
    return {"behaviors": labels, "similarity": _clean(S, 4), "index_name": index_name,
            "dendrogram": {"icoord": dg["icoord"], "dcoord": dg["dcoord"], "leaves": dg["ivl"]},
            "linkage": _clean(Lk, 5), "cophenetic": round(float(coph), 4) if math.isfinite(coph) else None,
            "warnings": warnings}


# =========================================================================
# 5. Saving tables and figures
# =========================================================================

def save_text(out_path, text, ext):
    """
    Write a table (CSV / TSV text made by the GUI) to a chosen file.

    Args:
        out_path (str): File chosen in the Save as dialog.
        text (str): File content.
        ext (str): ".csv" or ".tsv".

    Returns:
        dict: ``path`` written.
    """
    if ext not in (".csv", ".tsv"):
        raise ValueError("Tables are saved as .csv or .tsv.")
    path = output_path(None, out_path, ext)
    with open(path, "w", encoding="utf-8", newline="") as f:
        f.write(text)
    return {"path": path}


def save_png(out_path, data_url):
    """
    Write a chart image (PNG data URL from the browser canvas) to a chosen file.

    Args:
        out_path (str): File chosen in the Save as dialog.
        data_url (str): ``data:image/png;base64,...``.

    Returns:
        dict: ``path`` written.
    """
    prefix = "data:image/png;base64,"
    if not str(data_url).startswith(prefix):
        raise ValueError("Not a PNG image.")
    path = output_path(None, out_path, ".png")
    with open(path, "wb") as f:
        f.write(base64.b64decode(data_url[len(prefix):]))
    return {"path": path}
