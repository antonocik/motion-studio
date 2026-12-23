"""Adapter generasi image-to-video lewat fal.ai (dan endpoint Gradio milik sendiri).

Tidak ada panggilan ke Hugging Face di sini. fal.ai memakai satu protokol queue
untuk semua model: POST ke queue.fal.run, lalu polling status sampai selesai.
"""
from __future__ import annotations

import base64
import json
import random
import time
import urllib.error
import urllib.request
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable

from .config import CUSTOM_SPACE_API, CUSTOM_SPACE_URL, FAL_KEY, JOB_TIMEOUT, OUTPUT_DIR

FAL_QUEUE = "https://queue.fal.run"
POLL_INTERVAL = 3.0

ProgressFn = Callable[[str, float | None, str], None]


class ProviderError(RuntimeError):
    def __init__(self, message: str, *, kind: str = "error", retry_at: float | None = None):
        super().__init__(message)
        self.kind = kind
        self.retry_at = retry_at


@dataclass(slots=True)
class GenerationRequest:
    image_path: str
    prompt: str
    negative_prompt: str = ""
    duration: float = 3.5
    steps: int = 6
    seed: int = -1
    guidance: float = 1.0
    end_image_path: str | None = None


@dataclass(slots=True)
class GenerationResult:
    video_path: Path
    seed: int
    provider: str
    provider_label: str
    credential: str
    elapsed: float


FAL_MODELS: list[dict[str, Any]] = [
    {
        "key": "happy-wan",
        "label": "HappyWan",
        "model": "alibaba/happy-wan/image-to-video",
        "image_field": "start_image_url",
        "negative": False,
    },
    {
        "key": "kling-v3-standard",
        "label": "Kling v3 Standard",
        "model": "fal-ai/kling-video/v3/standard/image-to-video",
        "image_field": "start_image_url",
        "negative": True,
    },
    {
        "key": "seedance-2.6-flash",
        "label": "Seedance 2.6 Flash",
        "model": "bytedance/seedance-2.6/flash/image-to-video",
        "image_field": "image_url",
        "negative": False,
    },
    {
        "key": "veo31-fast",
        "label": "Veo 3.1 Fast",
        "model": "fal-ai/veo3.1/fast/image-to-video",
        "image_field": "image_url",
        "negative": True,
    },
    {
        "key": "h3-max-turbo",
        "label": "MiniMax H3 Max Turbo",
        "model": "minimax/h3-max-turbo/image-to-video",
        "image_field": "image_url",
        "negative": False,
    },
]

MODEL_MAP = {item["key"]: item for item in FAL_MODELS}

_quota_until: float = 0.0
_quota_note: str = ""


def _request(url: str, *, method: str = "GET", body: dict[str, Any] | None = None, key: str = "") -> Any:
    data = json.dumps(body).encode() if body is not None else None
    headers = {"Content-Type": "application/json", "User-Agent": "motion-studio/2.0"}
    if key:
        headers["Authorization"] = f"Key {key}"
    request = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(request, timeout=120) as response:
            payload = response.read()
    except urllib.error.HTTPError as exc:
        detail = exc.read().decode("utf-8", "replace")[:300]
        if exc.code in (401, 403):
            raise ProviderError(f"API key fal.ai ditolak (HTTP {exc.code}).", kind="auth") from exc
        if exc.code == 402:
            raise ProviderError("Saldo fal.ai habis (HTTP 402).", kind="quota") from exc
        raise ProviderError(f"fal.ai HTTP {exc.code}: {detail}", kind="error") from exc
    except Exception as exc:  # noqa: BLE001
        raise ProviderError(f"Gagal menghubungi fal.ai: {exc}", kind="network") from exc
    try:
        return json.loads(payload or b"{}")
    except json.JSONDecodeError:
        return payload


def _data_uri(path: str) -> str:
    suffix = Path(path).suffix.lower().lstrip(".") or "jpeg"
    mime = "image/jpeg" if suffix in {"jpg", "jpeg"} else f"image/{suffix}"
    encoded = base64.b64encode(Path(path).read_bytes()).decode()
    return f"data:{mime};base64,{encoded}"


def _walk_videos(node: Any, found: list[str]) -> None:
    if isinstance(node, str):
        if node.lower().endswith((".mp4", ".webm", ".mov")) and node not in found:
            found.append(node)
    elif isinstance(node, dict):
        for value in node.values():
            _walk_videos(value, found)
    elif isinstance(node, list):
        for item in node:
            _walk_videos(item, found)


def _download(url: str) -> Path:
    target = OUTPUT_DIR / f"{int(time.time() * 1000)}-fal.mp4"
    with urllib.request.urlopen(url, timeout=180) as response, target.open("wb") as handle:
        handle.write(response.read())
    return target


def _run_fal(model: dict[str, Any], req: GenerationRequest, notify: ProgressFn) -> Path:
    if not FAL_KEY:
        raise ProviderError("FAL_KEY belum diisi.", kind="auth")
    payload: dict[str, Any] = {
        "prompt": req.prompt,
        model["image_field"]: _data_uri(req.image_path),
    }
    if model["negative"] and req.negative_prompt:
        payload["negative_prompt"] = req.negative_prompt

    notify("connecting", None, f"Mengirim ke {model['label']}")
    job = _request(f"{FAL_QUEUE}/{model['model']}", method="POST", body=payload, key=FAL_KEY)
    status_url = job.get("status_url")
    response_url = job.get("response_url")
    if not status_url or not response_url:
        raise ProviderError("fal.ai tidak mengembalikan URL status.", kind="error")

    deadline = time.time() + JOB_TIMEOUT
    while time.time() < deadline:
        time.sleep(POLL_INTERVAL)
        status = _request(status_url, key=FAL_KEY)
        state = status.get("status")
        if state == "COMPLETED":
            result = _request(response_url, key=FAL_KEY)
            videos: list[str] = []
            _walk_videos(result, videos)
            if not videos:
                raise ProviderError("Respons fal.ai tidak berisi video.", kind="error")
            notify("rendering", 90.0, "Mengunduh video")
            return _download(videos[0])
        if state == "FAILED":
            raise ProviderError(str(status.get("error") or "Job fal.ai gagal."), kind="error")
        position = status.get("queue_position")
        detail = f"Antrean fal.ai · posisi {position}" if position else "Merender di fal.ai"
        notify("generating", None, detail)
    raise ProviderError("Waktu tunggu fal.ai habis.", kind="timeout")


def _run_custom(req: GenerationRequest, notify: ProgressFn) -> Path:
    """Endpoint Gradio milik sendiri (server lokal atau notebook)."""
    from gradio_client import Client, handle_file

    notify("connecting", None, "Menghubungkan ke endpoint sendiri")
    client = Client(CUSTOM_SPACE_URL, verbose=False)
    payload = {
        "input_image": handle_file(req.image_path),
        "prompt": req.prompt,
        "negative_prompt": req.negative_prompt,
        "duration_seconds": round(req.duration, 2),
        "steps": int(req.steps),
        "seed": req.seed if req.seed >= 0 else random.randint(0, 2**31 - 1),
    }
    path = client.predict(**payload, api_name=CUSTOM_SPACE_API)
    candidate = Path(str(path))
    if not candidate.exists():
        raise ProviderError("Endpoint sendiri tidak mengembalikan berkas video.", kind="error")
    return candidate


def _human_wait(seconds: float) -> str:
    seconds = max(0, int(seconds))
    hours, rest = divmod(seconds, 3600)
    minutes = rest // 60
    if hours and minutes:
        return f"{hours} jam {minutes} menit"
    if hours:
        return f"{hours} jam"
    return f"{minutes} menit" if minutes else f"{seconds} detik"


def generate(
    req: GenerationRequest,
    provider_key: str = "auto",
    on_progress: ProgressFn | None = None,
) -> GenerationResult:
    notify = on_progress or (lambda *_: None)
    seed = req.seed if req.seed >= 0 else random.randint(0, 2**31 - 1)
    started = time.time()

    if _quota_until > time.time():
        raise ProviderError(
            f"Saldo fal.ai sedang habis. Coba lagi dalam {_human_wait(_quota_until - time.time())}.",
            kind="quota",
            retry_at=_quota_until,
        )

    order: list[tuple[str, dict[str, Any] | None]] = []
    if CUSTOM_SPACE_URL:
        order.append(("custom", None))
    chosen = MODEL_MAP.get(provider_key) or MODEL_MAP["happy-wan"]
    order.append(("fal", chosen))
    if provider_key == "auto":
        order.extend(("fal", model) for model in FAL_MODELS if model is not chosen)

    failures: list[str] = []
    for kind, model in order:
        label = "Endpoint sendiri" if kind == "custom" else f"fal.ai · {model['label']}"  # type: ignore[index]
        try:
            notify("submitting", 5.0, label)
            video = _run_custom(req, notify) if kind == "custom" else _run_fal(model, req, notify)  # type: ignore[arg-type]
            return GenerationResult(
                video_path=video,
                seed=seed,
                provider=kind,
                provider_label=label,
                credential="fal" if kind == "fal" else "kustom",
                elapsed=time.time() - started,
            )
        except ProviderError as error:
            failures.append(f"{label}: {error}")
            if error.kind == "quota":
                globals()["_quota_until"] = time.time() + 3600
                globals()["_quota_note"] = str(error)
                break

    detail = " | ".join(failures[-3:]) if failures else "Tidak ada provider yang tersedia."
    raise ProviderError(f"Semua provider gagal. {detail}", kind="exhausted")


def available_providers() -> list[dict[str, Any]]:
    return [
        {"key": model["key"], "label": model["label"], "model": model["model"], "max_duration": 10}
        for model in FAL_MODELS
    ]


def quota_status() -> dict[str, Any]:
    remaining = max(0, int(_quota_until - time.time()))
    return {"blocked": remaining > 0, "retry_in_seconds": remaining, "note": _quota_note}
