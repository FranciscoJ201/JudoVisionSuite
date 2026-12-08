"""HTTP layer: serves the web GUI and the JSON API.

Bound to 127.0.0.1 only. Two guards keep other web pages (open in the same
Chrome) from driving the API:
* the ``Host`` header must be the local address (blocks DNS rebinding), and
* every ``/api`` call must carry the random per-launch token that is injected
  into ``index.html`` (header ``X-Suite-Token``, or ``?t=`` for <video>/<img> URLs).

Routes are grouped by tool. All heavy work is delegated to ``backend.tools``
and long tasks are started as background jobs (``backend.jobs``).
"""

import os
import secrets
from functools import wraps

from flask import Flask, abort, jsonify, request, send_file
from werkzeug.exceptions import HTTPException

from . import fsbrowse, measure, models, video
from .config import CONFIG, WEB_DIR
from .jobs import JOBS
from .tools import labeler, limbs, model_store, pose_viewer, topdown

TOKEN = secrets.token_urlsafe(24)


def create_app(port):
    """
    Build the Flask app.

    Args:
        port (int): Port the server will listen on (used for the Host check).

    Returns:
        flask.Flask: Configured application.
    """
    # A fresh download has no data/ or models/ folder yet (both are git-ignored):
    # create them so the file browser and the Models tab work on first start.
    for folder in (CONFIG["data_dir"], CONFIG["models_dir"]):
        os.makedirs(folder, exist_ok=True)
    app = Flask(__name__, static_folder=WEB_DIR, static_url_path="/static")
    allowed_hosts = {f"127.0.0.1:{port}", f"localhost:{port}"}

    # ------------------------------------------------------------------
    # Guards and helpers
    # ------------------------------------------------------------------
    @app.before_request
    def check_host():
        """Reject requests whose Host header is not this local server."""
        if request.host not in allowed_hosts:
            abort(403)

    def api(fn):
        """
        Decorator for API routes: checks the token, and turns exceptions into
        ``{"error": "..."}`` responses with HTTP 400 so the UI can show them.

        Args:
            fn (callable): View function returning a JSON-able object.
        """
        @wraps(fn)
        def wrapper(*args, **kwargs):
            token = request.headers.get("X-Suite-Token") or request.args.get("t")
            if not token or not secrets.compare_digest(token, TOKEN):
                return jsonify({"error": "Invalid session token. Reload the page."}), 403
            try:
                result = fn(*args, **kwargs)
            except HTTPException:
                raise   # abort(404) etc. keep their status code
            except FileNotFoundError as e:
                return jsonify({"error": f"File not found: {e}"}), 400
            except Exception as e:
                return jsonify({"error": f"{type(e).__name__}: {e}"}), 400
            if isinstance(result, (dict, list)):
                return jsonify(result)
            return result
        return wrapper

    def body():
        """
        Returns:
            dict: Parsed JSON request body (empty dict if none).
        """
        return request.get_json(silent=True) or {}

    def need(d, key):
        """
        Args:
            d (dict): Request body.
            key (str): Required key.

        Returns:
            Any: ``d[key]``.

        Raises:
            ValueError: If the key is missing or empty.
        """
        v = d.get(key)
        if v is None or v == "":
            raise ValueError(f"Missing '{key}'")
        return v

    def job_response(job):
        """
        Args:
            job (Job): Started job.

        Returns:
            dict: ``{"job": <job state>}``.
        """
        return {"job": job.to_dict()}

    # ------------------------------------------------------------------
    # Page
    # ------------------------------------------------------------------
    @app.route("/")
    def index():
        """Serve the single-page app with the session token injected."""
        with open(os.path.join(WEB_DIR, "index.html"), encoding="utf-8") as f:
            html = f.read().replace("{{SUITE_TOKEN}}", TOKEN)
        return html, 200, {"Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store"}

    # ------------------------------------------------------------------
    # Core: models, files, video, jobs
    # ------------------------------------------------------------------
    @app.route("/api/health")
    @api
    def health():
        """Liveness check plus the folders the suite uses."""
        return {"ok": True, "models_dir": CONFIG["models_dir"], "data_dir": CONFIG["data_dir"]}

    @app.route("/api/models")
    @api
    def list_models():
        """List model files with their task."""
        return {"models": models.list_models(), "models_dir": CONFIG["models_dir"]}

    @app.route("/api/models/probe", methods=["POST"])
    @api
    def probe_model():
        """Load a model once to learn its real task (body: ``name``)."""
        return {"task": models.probe_task(need(body(), "name"))}

    @app.route("/api/models/catalogue")
    @api
    def models_catalogue():
        """Official YOLO pose / detect models, marked installed or not."""
        return model_store.catalogue()

    @app.route("/api/models/download", methods=["POST"])
    @api
    def models_download():
        """Download official models (body: ``names`` list) as a background job."""
        names = need(body(), "names")
        if not isinstance(names, list):
            raise ValueError("'names' must be a list of model filenames")
        return job_response(JOBS.submit("models_download", f"Download {', '.join(names)}",
                                        model_store.run_download, names=names))

    @app.route("/api/models/add", methods=["POST"])
    @api
    def models_add():
        """Copy your own weights into the models folder (body: path, name, overwrite)."""
        b = body()
        return model_store.add_model(need(b, "path"), b.get("name", ""), bool(b.get("overwrite")))

    @app.route("/api/models/remove", methods=["POST"])
    @api
    def models_remove():
        """Move a model out of the models folder into data/trash/models (body: name)."""
        return model_store.remove_model(need(body(), "name"))

    @app.route("/api/fs/roots")
    @api
    def fs_roots():
        """Shortcut folders for the file picker."""
        return {"roots": fsbrowse.roots()}

    @app.route("/api/fs/list")
    @api
    def fs_list():
        """List a folder (query: ``path``, optional ``exts`` comma list)."""
        exts = [e for e in request.args.get("exts", "").split(",") if e]
        return fsbrowse.list_dir(request.args.get("path", ""), exts or None,
                                 nearest=request.args.get("nearest") == "1")

    @app.route("/api/video/info")
    @api
    def video_info():
        """fps / frame count / size of a video (query: ``path``)."""
        return video.probe(request.args["path"])

    @app.route("/api/video/stream")
    @api
    def video_stream():
        """Stream a video file with HTTP range support so Chrome can seek."""
        path = request.args["path"]
        if not os.path.isfile(path) or not path.lower().endswith(video.VIDEO_EXTS):
            abort(404)
        return send_file(path, conditional=True)

    @app.route("/api/video/frame")
    @api
    def video_frame():
        """One exact frame as JPEG (query: ``path``, ``idx``, optional ``q``)."""
        data = video.get_frame_jpeg(request.args["path"], int(request.args.get("idx", 0)),
                                    int(request.args.get("q", 90)))
        if data is None:
            abort(404)
        return data, 200, {"Content-Type": "image/jpeg", "Cache-Control": "max-age=3600"}

    @app.route("/api/file")
    @api
    def get_file():
        """Download / open a file the suite produced (query: ``path``)."""
        path = request.args["path"]
        if not os.path.isfile(path):
            abort(404)
        return send_file(path, conditional=True,
                         as_attachment=request.args.get("download") == "1")

    @app.route("/api/jobs")
    @api
    def list_jobs():
        """All jobs, newest first (short log tails)."""
        return {"jobs": [j.to_dict(log_tail=3) for j in JOBS.list()]}

    @app.route("/api/jobs/<job_id>")
    @api
    def get_job(job_id):
        """One job with a longer log tail (query: ``tail``)."""
        job = JOBS.get(job_id)
        if not job:
            abort(404)
        return job.to_dict(log_tail=int(request.args.get("tail", 200)))

    @app.route("/api/jobs/<job_id>/cancel", methods=["POST"])
    @api
    def cancel_job(job_id):
        """Ask a running job to stop."""
        job = JOBS.get(job_id)
        if not job:
            abort(404)
        job.cancel()
        return {"ok": True}

    # ------------------------------------------------------------------
    # Tool 1: Pose Viewer
    # ------------------------------------------------------------------
    @app.route("/api/pose/track", methods=["POST"])
    @api
    def pose_track():
        """Start pose tracking (body: ``video_path``, ``model``, ``conf``)."""
        b = body()
        vp, model = need(b, "video_path"), need(b, "model")
        return job_response(JOBS.submit(
            "pose_track", f"Pose tracking: {os.path.basename(vp)} ({model})",
            pose_viewer.run_pose_tracking, video_path=vp, model_name=model,
            conf=float(b.get("conf", 0.3))))

    @app.route("/api/pose/previous", methods=["POST"])
    @api
    def pose_previous():
        """Pose tracking already saved for a video, if any (body: ``video_path``)."""
        return pose_viewer.find_previous_tracking(need(body(), "video_path"))

    @app.route("/api/pose/load", methods=["POST"])
    @api
    def pose_load():
        """Load a YOLO or AlphaPose pose JSON (body: ``path``)."""
        return pose_viewer.load_pose_file(need(body(), "path"))

    @app.route("/api/pose/save_measurement", methods=["POST"])
    @api
    def pose_save_measurement():
        """Save limb lengths in cm, shared method (body: path, frame, target_id, height_cm,
        fighter_name, video_path, out_root, overwrite)."""
        b = body()
        return pose_viewer.save_measurement(
            need(b, "path"), int(need(b, "frame")), int(need(b, "target_id")),
            float(need(b, "height_cm")), need(b, "fighter_name"), b.get("video_path") or None,
            b.get("out_root") or None, bool(b.get("overwrite", False)))

    @app.route("/api/pose/saved_measurements", methods=["POST"])
    @api
    def pose_saved_measurements():
        """Measurements saved for a video name (body: video_path, out_root)."""
        b = body()
        return measure.list_saved(measure.video_name_of(need(b, "video_path")), b.get("out_root") or None)

    @app.route("/api/pose/export_range", methods=["POST"])
    @api
    def pose_export_range():
        """Export a frame range (body: ``path``, ``start``, ``end``, optional ``ids``)."""
        b = body()
        return pose_viewer.export_range(need(b, "path"), int(need(b, "start")),
                                        int(need(b, "end")), b.get("ids") or None,
                                        b.get("out_path") or None)

    @app.route("/api/pose/repair", methods=["POST"])
    @api
    def pose_repair():
        """Start AlphaPose id repair (body: ``path``)."""
        b = body()
        p = need(b, "path")
        return job_response(JOBS.submit("pose_repair", f"ID repair: {os.path.basename(p)}",
                                        pose_viewer.run_repair, json_path=p,
                                        out_path=b.get("out_path") or None))

    @app.route("/api/pose/render", methods=["POST"])
    @api
    def pose_render():
        """Start overlay MP4 render (body: path, video_path, min_conf, target_id, show_ids, blank)."""
        b = body()
        p = need(b, "path")
        tid = b.get("target_id")
        return job_response(JOBS.submit(
            "pose_render", f"Render overlay: {os.path.basename(p)}", pose_viewer.render_overlay,
            json_path=p, video_path=b.get("video_path") or None,
            min_conf=float(b.get("min_conf", 0.3)),
            target_id=None if tid in (None, "") else int(tid),
            show_ids=bool(b.get("show_ids", True)), blank=bool(b.get("blank", False)),
            out_path=b.get("out_path") or None))

    # ------------------------------------------------------------------
    # Tool 2: TopDown Tracker
    # ------------------------------------------------------------------
    @app.route("/api/topdown/open", methods=["POST"])
    @api
    def topdown_open():
        """Video info, tracks mapped onto the mat, calibration (body: ``video_path``)."""
        return topdown.open_video(need(body(), "video_path"))

    @app.route("/api/topdown/track", methods=["POST"])
    @api
    def topdown_track():
        """Start match tracking (body: ``video_path``, ``model``, ``conf``)."""
        b = body()
        vp, model = need(b, "video_path"), need(b, "model")
        return job_response(JOBS.submit(
            "topdown_track", f"Match tracking: {os.path.basename(vp)} ({model})",
            topdown.run_tracking, video_path=vp, model_name=model,
            conf=float(b.get("conf", topdown.CONF_THRESHOLD))))

    @app.route("/api/topdown/import_tracks", methods=["POST"])
    @api
    def topdown_import_tracks():
        """Copy an existing <video>_tracks.json in (body: ``video_path``, ``tracks_path``)."""
        b = body()
        return topdown.import_tracks(need(b, "video_path"), need(b, "tracks_path"))

    @app.route("/api/topdown/calibrate", methods=["POST"])
    @api
    def topdown_calibrate():
        """Save the homography from 4 corners (body: ``video_path``, ``points``)."""
        b = body()
        return topdown.calibrate(need(b, "video_path"), need(b, "points"))

    @app.route("/api/topdown/import_matrix", methods=["POST"])
    @api
    def topdown_import_matrix():
        """Use an existing homography .npy (body: ``video_path``, ``npy_path``)."""
        b = body()
        return topdown.import_matrix(need(b, "video_path"), need(b, "npy_path"))

    @app.route("/api/topdown/export_csv", methods=["POST"])
    @api
    def topdown_export_csv():
        """Write radial distances for every tracked point (body: ``video_path``)."""
        b = body()
        return topdown.export_csv(need(b, "video_path"), b.get("out_path") or None)

    # ------------------------------------------------------------------
    # Tool 3: Limb Measurement
    # ------------------------------------------------------------------
    @app.route("/api/limbs/detect", methods=["POST"])
    @api
    def limbs_detect():
        """Detections on one frame (body: video_path, frame, model, source "auto"|"live"); uses earlier tracking when complete."""
        b = body()
        return limbs.detect_frame(need(b, "video_path"), int(need(b, "frame")), b.get("model") or None,
                                  b.get("source", "auto"))

    @app.route("/api/limbs/source", methods=["POST"])
    @api
    def limbs_source():
        """Complete pose tracking already saved for this video, or null (body: ``video_path``)."""
        return {"tracked": limbs.tracked_source(need(body(), "video_path"))}

    @app.route("/api/limbs/save", methods=["POST"])
    @api
    def limbs_save():
        """Save a measurement (body: video_path, frame, model, target_id, fighter_name, height_cm, overwrite, out_root, source)."""
        b = body()
        return limbs.save_measurement(
            need(b, "video_path"), int(need(b, "frame")), b.get("model") or None, int(need(b, "target_id")),
            need(b, "fighter_name"), float(need(b, "height_cm")), bool(b.get("overwrite", False)),
            b.get("out_root") or None, b.get("source", "auto"))

    @app.route("/api/limbs/saved", methods=["POST"])
    @api
    def limbs_saved():
        """Measurements already saved for a video (body: ``video_path``, ``out_root``)."""
        b = body()
        return limbs.list_saved(need(b, "video_path"), b.get("out_root") or None)

    # ------------------------------------------------------------------
    # Tool 4: Labeler
    # ------------------------------------------------------------------
    @app.route("/api/labeler/videos")
    @api
    def labeler_videos():
        """Imported videos with saved-pair counts, plus ``classes``."""
        return {**labeler.list_videos(), "classes": labeler.classes()}

    @app.route("/api/labeler/import_video", methods=["POST"])
    @api
    def labeler_import_video():
        """Copy a video into the dataset (body: ``path``); a background job."""
        path = need(body(), "path")
        return job_response(JOBS.submit("labeler_import", f"Import {os.path.basename(path)}",
                                        labeler.run_import_video, src_path=path))

    @app.route("/api/labeler/open", methods=["POST"])
    @api
    def labeler_open():
        """Video info + saved frames per mode (body: ``video_path``)."""
        return labeler.open_video(need(body(), "video_path"))

    @app.route("/api/labeler/frame", methods=["POST"])
    @api
    def labeler_frame():
        """Saved labels for a frame (body: video_path, frame, task)."""
        b = body()
        return labeler.load_frame(need(b, "video_path"), int(need(b, "frame")), need(b, "task"))

    @app.route("/api/labeler/guess", methods=["POST"])
    @api
    def labeler_guess():
        """Model guesses for a frame (body: video_path, frame, task, model)."""
        b = body()
        return labeler.guess(need(b, "video_path"), int(need(b, "frame")), need(b, "task"), need(b, "model"))

    @app.route("/api/labeler/save", methods=["POST"])
    @api
    def labeler_save():
        """Save an image + label pair (body: video_path, frame, task, annotations)."""
        b = body()
        return labeler.save_pair(need(b, "video_path"), int(need(b, "frame")), need(b, "task"),
                                 b.get("annotations") or [])

    @app.route("/api/labeler/review/folders")
    @api
    def labeler_review_folders():
        """Labelled folders in the suite dataset."""
        return labeler.review_folders()

    @app.route("/api/labeler/review/list", methods=["POST"])
    @api
    def labeler_review_list():
        """Pairs in a review folder (body: ``folder``)."""
        return labeler.review_list(need(body(), "folder"))

    @app.route("/api/labeler/review/load", methods=["POST"])
    @api
    def labeler_review_load():
        """One review pair (body: folder, name)."""
        b = body()
        return labeler.review_load(need(b, "folder"), need(b, "name"))

    @app.route("/api/labeler/review/save", methods=["POST"])
    @api
    def labeler_review_save():
        """Save edited labels of a review pair (body: folder, name, annotations)."""
        b = body()
        return labeler.review_save(need(b, "folder"), need(b, "name"), b.get("annotations") or [])

    @app.route("/api/labeler/review/delete", methods=["POST"])
    @api
    def labeler_review_delete():
        """Move a review pair to the trash folder (body: folder, name)."""
        b = body()
        return labeler.review_delete(need(b, "folder"), need(b, "name"))

    @app.route("/api/labeler/import_dataset", methods=["POST"])
    @api
    def labeler_import_dataset():
        """Copy a CustomLabeler dataset in (body: ``path``, ``include_videos``); a job."""
        b = body()
        return job_response(JOBS.submit("labeler_import_ds", f"Import dataset {os.path.basename(need(b, 'path'))}",
                                        labeler.run_import_dataset, src_root=b["path"],
                                        include_videos=bool(b.get("include_videos"))))

    @app.route("/api/labeler/split_info", methods=["POST"])
    @api
    def labeler_split_info():
        """What a split of a mode would contain (body: ``task``)."""
        return labeler.split_info(need(body(), "task"))

    @app.route("/api/labeler/split", methods=["POST"])
    @api
    def labeler_split():
        """Build the train/val split (body: task, train_ratio, seed, overwrite); a job."""
        b = body()
        seed = b.get("seed")
        return job_response(JOBS.submit("labeler_split", f"Split {need(b, 'task')} dataset", labeler.run_split,
                                        task=b["task"], train_ratio=float(b.get("train_ratio", 0.8)),
                                        seed=None if seed in (None, "") else int(seed),
                                        overwrite=bool(b.get("overwrite"))))

    @app.route("/api/labeler/train", methods=["POST"])
    @api
    def labeler_train():
        """Train on a split (body: task, model, epochs, patience, batch, imgsz, workers, dropout, device, name); a job."""
        b = body()
        keys = ("epochs", "patience", "batch", "imgsz", "workers", "dropout", "device", "name")
        return job_response(JOBS.submit("labeler_train", f"Train {need(b, 'model')} ({need(b, 'task')})",
                                        labeler.run_training, task=b["task"], model_name=b["model"],
                                        **{k: b[k] for k in keys if b.get(k) not in (None, "")}))

    @app.route("/api/labeler/runs")
    @api
    def labeler_runs():
        """Training runs, newest first."""
        return {"runs": labeler.list_runs()}

    @app.route("/api/labeler/install_model", methods=["POST"])
    @api
    def labeler_install_model():
        """Copy trained weights into the models folder (body: path, name, overwrite)."""
        b = body()
        return labeler.install_model(need(b, "path"), need(b, "name"), bool(b.get("overwrite")))

    return app
