"""Skeleton / keypoint constants shared by every tool.

Ported from 2dTrack/plot.py, RevampedLimbCollection/engine.py,
CustomLabeler/annotator.py and Qc_MartialArts_NN/3dSinglePersonPlot.py so all
tools use one definition. The web frontend has a mirrored copy in
``web/js/skeleton.js``; keep the two in sync.
"""

import re

# COCO-17 keypoint names in YOLO/AlphaPose order.
KEYPOINT_NAMES = [
    "Nose", "L-Eye", "R-Eye", "L-Ear", "R-Ear",
    "L-Shoulder", "R-Shoulder", "L-Elbow", "R-Elbow", "L-Wrist", "R-Wrist",
    "L-Hip", "R-Hip", "L-Knee", "R-Knee", "L-Ankle", "R-Ankle",
]

# COCO-17 edges (2dTrack / RevampedLimbCollection set, includes face).
COCO17_EDGES = [
    (15, 13), (13, 11), (16, 14), (14, 12),
    (11, 12), (5, 11), (6, 12),
    (5, 6), (5, 7), (6, 8), (7, 9), (8, 10),
    (1, 2), (0, 1), (0, 2), (1, 3), (2, 4),
]

# SMPL-24 edges used by the AlphaPose-3D (HybrIK) viewer.
SMPL24_EDGES = [
    (0, 1), (1, 4), (4, 7), (7, 10),
    (0, 2), (2, 5), (5, 8), (8, 11),
    (0, 3), (3, 6), (6, 9), (9, 12), (12, 15),
    (12, 13), (13, 16), (16, 18), (18, 20), (20, 22),
    (12, 14), (14, 17), (17, 19), (19, 21), (21, 23),
]

# The 8 limb segments saved by the measurement tools: (kp_a, kp_b, name).
LIMB_SEGMENTS_TO_SAVE = [
    (14, 16, "Right_Knee_to_Ankle"), (14, 12, "Right_Knee_to_Hip"),
    (10, 8, "Right_Wrist_to_Elbow"), (8, 6, "Right_Elbow_to_Shoulder"),
    (13, 15, "Left_Knee_to_Ankle"), (13, 11, "Left_Knee_to_Hip"),
    (9, 7, "Left_Wrist_to_Elbow"), (7, 5, "Left_Elbow_to_Shoulder"),
]

REF_HEAD_IDX = 0        # nose
REF_LEFT_FOOT_IDX = 15  # left ankle
REF_RIGHT_FOOT_IDX = 16  # right ankle


def sanitize_filename(name):
    """
    Make a string safe for use in a filename (ported from 2dTrack).

    Args:
        name (str): Any string, e.g. a video stem or fighter name.

    Returns:
        str: Spaces replaced with ``_``; everything except letters, digits,
        ``_``, ``-`` and ``.`` removed. Leading dots are also removed so the
        result can never be ``.``/``..`` (a parent folder) or a hidden file;
        "unnamed" if nothing is left.
    """
    name = name.replace(" ", "_")
    name = re.sub(r"[^\w\-.]", "", name).lstrip(".")
    return name or "unnamed"
