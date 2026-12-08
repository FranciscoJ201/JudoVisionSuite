"""Background job runner.

Long Python tasks (pose tracking, match tracking, training, video rendering)
run in worker threads so the web GUI never freezes. The browser polls
``/api/jobs`` for progress, log lines and the final result.

A task function has the signature ``fn(job, **kwargs)`` and may call
``job.log()``, ``job.set_progress()`` and ``job.check_cancel()``. Whatever it
returns becomes ``job.result``.
"""

import threading
import time
import traceback
import uuid


class JobCancelled(Exception):
    """Raised inside a task by ``Job.check_cancel()`` when the user cancels."""


class Job:
    """
    One background task and its observable state.

    Args:
        kind (str): Short task type shown in the UI (e.g. "pose_track").
        title (str): Human-readable description shown in the jobs panel.
    """

    MAX_LOG_LINES = 500

    def __init__(self, kind, title):
        self.id = uuid.uuid4().hex[:10]
        self.kind = kind
        self.title = title
        self.status = "queued"      # queued | running | done | error | cancelled
        self.progress = 0.0         # 0-100
        self.logs = []
        self.result = None
        self.error = None
        self.created = time.time()
        self.finished = None
        self._cancel = threading.Event()
        self._lock = threading.Lock()

    def log(self, msg):
        """
        Append a line to the job log (also printed to the terminal).

        Args:
            msg (str): Text to append.
        """
        line = f"[{time.strftime('%H:%M:%S')}] {msg}"
        print(f"[job {self.id}] {msg}", flush=True)
        with self._lock:
            self.logs.append(line)
            if len(self.logs) > self.MAX_LOG_LINES:
                self.logs = self.logs[-self.MAX_LOG_LINES:]

    def set_progress(self, pct):
        """
        Update progress.

        Args:
            pct (float): Percentage complete, clamped to 0-100.
        """
        self.progress = max(0.0, min(100.0, float(pct)))

    def cancel(self):
        """Request cancellation; the task stops at its next ``check_cancel()``."""
        self._cancel.set()

    def check_cancel(self):
        """
        Raise ``JobCancelled`` if the user asked to cancel. Tasks call this in
        their main loop.
        """
        if self._cancel.is_set():
            raise JobCancelled()

    def to_dict(self, log_tail=50):
        """
        Serialise for the API.

        Args:
            log_tail (int): How many trailing log lines to include.

        Returns:
            dict: JSON-safe job state.
        """
        with self._lock:
            logs = self.logs[-log_tail:]
        return {
            "id": self.id, "kind": self.kind, "title": self.title,
            "status": self.status, "progress": round(self.progress, 1),
            "logs": logs, "result": self.result, "error": self.error,
            "created": self.created, "finished": self.finished,
        }


class JobManager:
    """Creates jobs, runs them in daemon threads and keeps them for lookup."""

    def __init__(self):
        self._jobs = {}
        self._lock = threading.Lock()

    def submit(self, kind, title, fn, **kwargs):
        """
        Start a task in a new thread.

        Args:
            kind (str): Task type (see ``Job``).
            title (str): Description for the UI.
            fn (callable): Task function ``fn(job, **kwargs)``.
            **kwargs: Passed through to ``fn``.

        Returns:
            Job: The created job (already running).
        """
        job = Job(kind, title)
        with self._lock:
            self._jobs[job.id] = job

        def runner():
            job.status = "running"
            job.log(f"Started: {title}")
            try:
                job.result = fn(job, **kwargs)
                job.status = "done"
                job.progress = 100.0
                job.log("Finished.")
            except JobCancelled:
                job.status = "cancelled"
                job.log("Cancelled by user.")
            except Exception as e:  # report every failure to the UI
                job.status = "error"
                job.error = f"{type(e).__name__}: {e}"
                job.log(job.error)
                job.log(traceback.format_exc())
            finally:
                job.finished = time.time()

        threading.Thread(target=runner, daemon=True, name=f"job-{job.id}").start()
        return job

    def get(self, job_id):
        """
        Args:
            job_id (str): Job id.

        Returns:
            Job | None: The job, or None if unknown.
        """
        with self._lock:
            return self._jobs.get(job_id)

    def list(self):
        """
        Returns:
            list[Job]: All jobs, newest first.
        """
        with self._lock:
            return sorted(self._jobs.values(), key=lambda j: j.created, reverse=True)


JOBS = JobManager()
