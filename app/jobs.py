from __future__ import annotations

import json
import threading
import time
import uuid
from concurrent.futures import ThreadPoolExecutor
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Any

from .config import MAX_CONCURRENT_JOBS, OUTPUT_DIR
from .providers import GenerationRequest, ProviderError, generate


@dataclass
class Job:
    id: str
    prompt: str
    negative_prompt: str
    image_url: str
    duration: float
    steps: int
    guidance: float
    seed: int
    provider_requested: str
    status: str = "queued"
    stage: str = "queued"
    progress: float = 0.0
    detail: str = "Menunggu slot worker"
    error: str | None = None
    video_url: str | None = None
    provider_used: str | None = None
    provider_label: str | None = None
    model: str | None = None
    credential: str | None = None
    seed_used: int | None = None
    elapsed: float | None = None
    created_at: float = field(default_factory=time.time)
    started_at: float | None = None
    finished_at: float | None = None

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


class JobManager:
    def __init__(self, max_workers: int = MAX_CONCURRENT_JOBS) -> None:
        self._jobs: dict[str, Job] = {}
        self._lock = threading.Lock()
        self._pool = ThreadPoolExecutor(max_workers=max_workers, thread_name_prefix="video-job")

    def create(self, job: Job) -> Job:
        with self._lock:
            self._jobs[job.id] = job
        return job

    def get(self, job_id: str) -> Job | None:
        with self._lock:
            return self._jobs.get(job_id)

    def list(self, limit: int = 25) -> list[Job]:
        with self._lock:
            jobs = sorted(self._jobs.values(), key=lambda j: j.created_at, reverse=True)
        return jobs[:limit]

    def delete(self, job_id: str) -> bool:
        with self._lock:
            return self._jobs.pop(job_id, None) is not None

    def submit(self, job: Job, req: GenerationRequest) -> None:
        self._pool.submit(self._run, job, req)

    def _update(self, job: Job, **changes: Any) -> None:
        with self._lock:
            for key, value in changes.items():
                setattr(job, key, value)

    def _run(self, job: Job, req: GenerationRequest) -> None:
        self._update(
            job,
            status="running",
            stage="starting",
            started_at=time.time(),
            detail="Menyiapkan permintaan",
        )

        def on_progress(stage: str, pct: float | None, detail: str) -> None:
            changes: dict[str, Any] = {"stage": stage, "detail": detail}
            if pct is not None:
                changes["progress"] = round(min(max(pct, 0.0), 1.0), 4)
            self._update(job, **changes)

        try:
            result = generate(req, provider_key=job.provider_requested, on_progress=on_progress)
        except ProviderError as exc:
            self._update(
                job,
                status="failed",
                stage="failed",
                error=str(exc),
                detail=str(exc)[:300],
                finished_at=time.time(),
            )
            return
        except Exception as exc:  # noqa: BLE001 - laporkan apa pun ke klien
            self._update(
                job,
                status="failed",
                stage="failed",
                error=f"{type(exc).__name__}: {exc}",
                detail="Terjadi kesalahan tak terduga",
                finished_at=time.time(),
            )
            return

        meta = {
            "id": result.video_path.stem,
            "prompt": job.prompt,
            "negative_prompt": job.negative_prompt,
            "image_url": job.image_url,
            "duration": job.duration,
            "steps": job.steps,
            "guidance": job.guidance,
            "seed": result.seed,
            "model": result.provider_label,
            "provider": result.provider,
            "credential": result.credential,
            "elapsed": round(result.elapsed, 1),
            "created_at": job.created_at,
            "video_url": f"/media/videos/{result.video_path.name}",
        }
        (OUTPUT_DIR / f"{result.video_path.stem}.json").write_text(
            json.dumps(meta, ensure_ascii=False, indent=2)
        )

        self._update(
            job,
            status="succeeded",
            stage="done",
            progress=1.0,
            detail="Video siap diputar",
            video_url=meta["video_url"],
            provider_used=result.provider,
            provider_label=result.provider_label,
            model=result.provider_label,
            credential=result.credential,
            seed_used=result.seed,
            elapsed=round(result.elapsed, 1),
            finished_at=time.time(),
        )


def new_job_id() -> str:
    return uuid.uuid4().hex[:12]


def load_gallery(limit: int = 30) -> list[dict[str, Any]]:
    items: list[dict[str, Any]] = []
    for meta_path in OUTPUT_DIR.glob("*.json"):
        try:
            meta = json.loads(meta_path.read_text())
        except (json.JSONDecodeError, OSError):
            continue
        video = OUTPUT_DIR / f"{meta_path.stem}.mp4"
        if not video.exists():
            continue
        meta.setdefault("video_url", f"/media/videos/{video.name}")
        meta["size_mb"] = round(video.stat().st_size / (1024 * 1024), 2)
        items.append(meta)
    items.sort(key=lambda m: m.get("created_at", 0), reverse=True)
    return items[:limit]


def remove_gallery_item(item_id: str) -> bool:
    meta_path = OUTPUT_DIR / f"{item_id}.json"
    if not meta_path.exists():
        return False
    meta_path.unlink(missing_ok=True)
    (OUTPUT_DIR / f"{item_id}.mp4").unlink(missing_ok=True)
    return True


def gallery_thumb_path(item_id: str) -> Path | None:
    candidate = OUTPUT_DIR / f"{item_id}.mp4"
    return candidate if candidate.exists() else None
