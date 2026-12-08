"""Video helpers shared by every tool.

* ``probe`` reads fps / frame count / size with OpenCV.
* ``get_frame_jpeg`` returns one exact frame (by index) as JPEG. Tools that
  must show *exactly* the frame Python analysed (Limbs, Labeler, and the
  Viewer's fallback when Chrome cannot decode a codec) use this instead of the
  browser's own video decoder.

Readers are cached per file and guarded by a lock, and sequential reads skip
the expensive seek.
"""

import os
import threading
from collections import OrderedDict

import cv2

VIDEO_EXTS = (".mp4", ".mov", ".avi", ".mkv", ".m4v", ".webm")
IMAGE_EXTS = (".jpg", ".jpeg", ".png", ".bmp")


class _Reader:
    """
    A cached ``cv2.VideoCapture`` that remembers its position.

    Args:
        path (str): Absolute video path.
    """

    def __init__(self, path):
        self.path = path
        self.cap = cv2.VideoCapture(path)
        if not self.cap.isOpened():
            raise IOError(f"Cannot open video: {path}")
        self.next_idx = 0   # index the next cap.read() will return
        self.lock = threading.Lock()

    def read(self, idx):
        """
        Read frame ``idx`` (0-based decode order, as used by every tool's JSON).

        Args:
            idx (int): Frame index.

        Returns:
            numpy.ndarray | None: BGR frame, or None if out of range.
        """
        with self.lock:
            if idx != self.next_idx:
                # Short forward jumps are faster to decode than to seek.
                if 0 < idx - self.next_idx <= 15:
                    while self.next_idx < idx:
                        self.cap.grab()
                        self.next_idx += 1
                else:
                    self.cap.set(cv2.CAP_PROP_POS_FRAMES, idx)
                    self.next_idx = idx
            ok, frame = self.cap.read()
            self.next_idx = idx + 1 if ok else self.next_idx
            return frame if ok else None

    def close(self):
        """Release the capture."""
        self.cap.release()


_readers = OrderedDict()
_readers_lock = threading.Lock()
_MAX_READERS = 6


def _reader(path):
    """
    Get (or open) the cached reader for a video, evicting the least recently
    used when too many are open.

    Args:
        path (str): Absolute video path.

    Returns:
        _Reader: Cached reader.
    """
    with _readers_lock:
        r = _readers.pop(path, None) or _Reader(path)
        _readers[path] = r
        while len(_readers) > _MAX_READERS:
            _, old = _readers.popitem(last=False)
            old.close()
        return r


def probe(path):
    """
    Read basic video properties.

    Args:
        path (str): Absolute path to a video or image.

    Returns:
        dict: ``path``, ``name``, ``stem``, ``fps``, ``frame_count``, ``width``,
        ``height``, ``is_image``.
    """
    if not os.path.isfile(path):
        raise FileNotFoundError(path)
    name = os.path.basename(path)
    stem = os.path.splitext(name)[0]
    if path.lower().endswith(IMAGE_EXTS):
        img = cv2.imread(path)
        if img is None:
            raise IOError(f"Cannot read image: {path}")
        h, w = img.shape[:2]
        return {"path": path, "name": name, "stem": stem, "fps": 1.0, "frame_count": 1,
                "width": w, "height": h, "is_image": True}
    cap = cv2.VideoCapture(path)
    if not cap.isOpened():
        raise IOError(f"Cannot open video: {path}")
    fps = cap.get(cv2.CAP_PROP_FPS) or 0.0
    info = {
        "path": path, "name": name, "stem": stem,
        "fps": fps if fps > 0 else 30.0,
        "frame_count": int(cap.get(cv2.CAP_PROP_FRAME_COUNT)),
        "width": int(cap.get(cv2.CAP_PROP_FRAME_WIDTH)),
        "height": int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT)),
        "is_image": False,
    }
    cap.release()
    return info


def get_frame(path, idx):
    """
    Return one frame as a BGR array.

    Args:
        path (str): Absolute video (or image) path.
        idx (int): 0-based frame index.

    Returns:
        numpy.ndarray | None: The frame, or None if out of range.
    """
    if path.lower().endswith(IMAGE_EXTS):
        return cv2.imread(path)
    if int(idx) < 0:   # OpenCV would quietly return frame 0
        return None
    return _reader(path).read(int(idx))


def encode_jpeg(frame, quality=90):
    """
    Args:
        frame (numpy.ndarray): BGR image.
        quality (int): JPEG quality 1-100.

    Returns:
        bytes: JPEG data.
    """
    ok, buf = cv2.imencode(".jpg", frame, [cv2.IMWRITE_JPEG_QUALITY, int(quality)])
    if not ok:
        raise IOError("JPEG encoding failed")
    return buf.tobytes()


def get_frame_jpeg(path, idx, quality=90):
    """
    Args:
        path (str): Absolute video path.
        idx (int): 0-based frame index.
        quality (int): JPEG quality.

    Returns:
        bytes | None: JPEG bytes, or None if the frame does not exist.
    """
    frame = get_frame(path, idx)
    return None if frame is None else encode_jpeg(frame, quality)
