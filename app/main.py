from __future__ import annotations

import io
import uuid
from pathlib import Path
from typing import Any

from fastapi import FastAPI, File, Form, HTTPException, UploadFile
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from PIL import Image, UnidentifiedImageError

from .config import (
    ALLOW_ANONYMOUS,
    DEFAULT_PROVIDER,
    HF_TOKEN,
    MAX_UPLOAD_MB,
    OUTPUT_DIR,
    STATIC_DIR,
    UPLOAD_DIR,
)
from .jobs import Job, JobManager, load_gallery, new_job_id, remove_gallery_item
from .providers import GenerationRequest, available_providers, quota_status

app = FastAPI(title="Motion Studio", docs_url="/api/docs", openapi_url="/api/openapi.json")
manager = JobManager()

app.mount("/static", StaticFiles(directory=STATIC_DIR), name="static")
app.mount("/media/videos", StaticFiles(directory=OUTPUT_DIR), name="videos")
app.mount("/media/uploads", StaticFiles(directory=UPLOAD_DIR), name="uploads")

MAX_EDGE = 1280


@app.get("/")
async def index() -> FileResponse:
    return FileResponse(STATIC_DIR / "index.html")


@app.get("/api/config")
async def get_config() -> dict[str, Any]:
    return {
        "providers": available_providers(),
        "default_provider": DEFAULT_PROVIDER,
        "token_configured": bool(HF_TOKEN),
        "anonymous_allowed": ALLOW_ANONYMOUS,
        "max_upload_mb": MAX_UPLOAD_MB,
        "max_duration": 5.0,
        "quota": quota_status(),
    }


@app.get("/api/health")
async def health() -> dict[str, Any]:
    return {"status": "ok", "token_configured": bool(HF_TOKEN), "quota": quota_status()}


def _normalize_image(raw: bytes) -> tuple[bytes, int, int]:
    try:
        with Image.open(io.BytesIO(raw)) as img:
            img.load()
            image = img.convert("RGB")
    except (UnidentifiedImageError, OSError) as exc:
        raise HTTPException(status_code=400, detail="File bukan gambar yang valid.") from exc

    if max(image.size) > MAX_EDGE:
        image.thumbnail((MAX_EDGE, MAX_EDGE), Image.LANCZOS)

    buffer = io.BytesIO()
    image.save(buffer, format="PNG", optimize=True)
    return buffer.getvalue(), image.width, image.height


@app.post("/api/generate")
async def create_generation(
    image: UploadFile = File(...),
    prompt: str = Form(...),
    negative_prompt: str = Form(""),
    duration: float = Form(3.5),
    steps: int = Form(6),
    seed: int = Form(-1),
    guidance: float = Form(1.0),
    provider: str = Form("auto"),
) -> dict[str, Any]:
    prompt = prompt.strip()
    if not prompt:
        raise HTTPException(status_code=400, detail="Prompt tidak boleh kosong.")
    if len(prompt) > 1500:
        raise HTTPException(status_code=400, detail="Prompt maksimal 1500 karakter.")

    raw = await image.read()
    if not raw:
        raise HTTPException(status_code=400, detail="Gambar tidak terkirim.")
    if len(raw) > MAX_UPLOAD_MB * 1024 * 1024:
        raise HTTPException(status_code=413, detail=f"Ukuran gambar maksimal {MAX_UPLOAD_MB} MB.")

    payload, width, height = _normalize_image(raw)
    image_name = f"{uuid.uuid4().hex}.png"
    (UPLOAD_DIR / image_name).write_bytes(payload)

    duration = min(max(duration, 1.0), 5.0)
    steps = min(max(steps, 1), 20)
    guidance = min(max(guidance, 0.0), 10.0)
    seed = seed if -1 <= seed < 2**31 else -1

    job = manager.create(
        Job(
            id=new_job_id(),
            prompt=prompt,
            negative_prompt=negative_prompt.strip(),
            image_url=f"/media/uploads/{image_name}",
            duration=round(duration, 2),
            steps=steps,
            guidance=round(guidance, 2),
            seed=seed,
            provider_requested=provider,
        )
    )
    request = GenerationRequest(
        image_path=str(UPLOAD_DIR / image_name),
        prompt=prompt,
        negative_prompt=negative_prompt.strip(),
        duration=duration,
        steps=steps,
        seed=seed,
        guidance=guidance,
    )
    manager.submit(job, request)

    return {"job": job.to_dict(), "image_size": {"width": width, "height": height}}


@app.get("/api/jobs")
async def list_jobs(limit: int = 20) -> dict[str, Any]:
    return {"jobs": [job.to_dict() for job in manager.list(limit=min(max(limit, 1), 100))]}


@app.get("/api/jobs/{job_id}")
async def get_job(job_id: str) -> dict[str, Any]:
    job = manager.get(job_id)
    if not job:
        raise HTTPException(status_code=404, detail="Job tidak ditemukan.")
    return {"job": job.to_dict()}


@app.delete("/api/jobs/{job_id}")
async def delete_job(job_id: str) -> dict[str, bool]:
    return {"deleted": manager.delete(job_id)}


@app.get("/api/gallery")
async def gallery(limit: int = 30) -> dict[str, Any]:
    return {"items": load_gallery(limit=min(max(limit, 1), 100))}


@app.delete("/api/gallery/{item_id}")
async def delete_gallery_item(item_id: str) -> dict[str, bool]:
    if not item_id.isalnum():
        raise HTTPException(status_code=400, detail="ID tidak valid.")
    if not remove_gallery_item(item_id):
        raise HTTPException(status_code=404, detail="Item tidak ditemukan.")
    return {"deleted": True}


def run() -> None:
    import uvicorn

    from .config import HOST, PORT

    uvicorn.run(app, host=HOST, port=PORT, log_level="info")


if __name__ == "__main__":
    run()
