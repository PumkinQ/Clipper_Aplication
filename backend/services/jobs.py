"""In-process background job manager with progress polling and SSE streaming."""
from __future__ import annotations

import threading
import time
import traceback
import uuid
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from typing import Any, Callable, Literal

JobStatus = Literal["queued", "running", "completed", "failed"]


@dataclass
class Job:
    id: str
    type: str
    project_id: str | None = None
    status: JobStatus = "queued"
    progress: float = 0.0
    message: str = "Queued"
    result: Any = None
    error: str | None = None
    created_at: float = field(default_factory=time.time)
    started_at: float | None = None
    finished_at: float | None = None

    def to_dict(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "type": self.type,
            "project_id": self.project_id,
            "status": self.status,
            "progress": round(float(self.progress), 2),
            "message": self.message,
            "result": self.result,
            "error": self.error,
            "created_at": self.created_at,
            "started_at": self.started_at,
            "finished_at": self.finished_at,
        }

    def update(self, *, progress: float | None = None, message: str | None = None) -> None:
        """Update progress/message through the owning job manager (thread-safe)."""
        from services.jobs import jobs as _jobs

        _jobs.update(self.id, progress=progress, message=message)

    def check_cancelled(self) -> None:
        from services.jobs import jobs as _jobs

        _jobs.check_cancelled(self.id)


class JobCancelled(RuntimeError):
    """Raised inside a worker when its job was cancelled."""


class JobManager:
    def __init__(self, max_workers: int = 2, max_history: int = 100) -> None:
        self._jobs: dict[str, Job] = {}
        self._order: list[str] = []
        self._cancelled: set[str] = set()
        self._lock = threading.RLock()
        self._executor = ThreadPoolExecutor(max_workers=max_workers, thread_name_prefix="clipper-job")
        self._max_history = max_history

    # ------------------------------------------------------------------ create
    def create(self, type_: str, project_id: str | None = None, message: str = "Queued") -> Job:
        job = Job(id=uuid.uuid4().hex[:12], type=type_, project_id=project_id, message=message)
        with self._lock:
            self._jobs[job.id] = job
            self._order.append(job.id)
            # Trim old finished jobs.
            while len(self._order) > self._max_history:
                old_id = self._order[0]
                old = self._jobs.get(old_id)
                if old and old.status in {"completed", "failed"}:
                    self._order.pop(0)
                    self._jobs.pop(old_id, None)
                    self._cancelled.discard(old_id)
                else:
                    break
        return job

    def submit(self, type_: str, project_id: str | None, fn: Callable[[Job], Any], message: str = "Queued") -> Job:
        job = self.create(type_, project_id, message)
        self._executor.submit(self._run, job.id, fn)
        return job

    def _run(self, job_id: str, fn: Callable[[Job], Any]) -> None:
        with self._lock:
            job = self._jobs.get(job_id)
            if not job:
                return
            if job_id in self._cancelled:
                job.status = "failed"
                job.error = "Cancelled"
                job.finished_at = time.time()
                return
            job.status = "running"
            job.started_at = time.time()
            job.progress = max(job.progress, 0.0)
        try:
            result = fn(job)
            with self._lock:
                job.result = result
                job.status = "completed"
                job.progress = 100.0
                job.message = job.message or "Completed"
                job.finished_at = time.time()
        except Exception as exc:  # noqa: BLE001 - surface any worker error to the client
            with self._lock:
                job.status = "failed"
                job.error = str(exc) or exc.__class__.__name__
                job.message = "Failed"
                job.finished_at = time.time()
            traceback.print_exc()

    # ------------------------------------------------------------------ updates
    def update(self, job_id: str, *, progress: float | None = None, message: str | None = None) -> None:
        with self._lock:
            job = self._jobs.get(job_id)
            if not job:
                return
            if progress is not None:
                job.progress = min(100.0, max(0.0, float(progress)))
            if message is not None:
                job.message = message
            if job_id in self._cancelled and job.status in {"queued", "running"}:
                raise JobCancelled("Job was cancelled")

    def check_cancelled(self, job_id: str) -> None:
        with self._lock:
            if job_id in self._cancelled:
                raise JobCancelled("Job was cancelled")

    def progress_callback(self, job_id: str, start: float, end: float, message: str | None = None) -> Callable[[float, str], None]:
        """Create an FFmpeg-style callback mapping 0..1 progress into [start, end] percent."""

        def _cb(fraction: float, _text: str = "") -> None:
            pct = start + (end - start) * min(1.0, max(0.0, fraction))
            self.update(job_id, progress=pct, message=message)

        return _cb

    def cancel(self, job_id: str) -> bool:
        with self._lock:
            job = self._jobs.get(job_id)
            if not job or job.status not in {"queued", "running"}:
                return False
            self._cancelled.add(job_id)
            return True

    # ------------------------------------------------------------------ queries
    def get(self, job_id: str) -> Job | None:
        with self._lock:
            return self._jobs.get(job_id)

    def list(self, project_id: str | None = None) -> list[Job]:
        with self._lock:
            jobs = [self._jobs[i] for i in self._order if i in self._jobs]
        if project_id is not None:
            jobs = [j for j in jobs if j.project_id == project_id]
        return sorted(jobs, key=lambda j: j.created_at, reverse=True)

    def public(self, job_id: str) -> dict[str, Any] | None:
        job = self.get(job_id)
        return job.to_dict() if job else None


jobs = JobManager()
