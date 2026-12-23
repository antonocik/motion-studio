"""Adapter ke Hugging Face Spaces (Gradio API) untuk image-to-video.

Serverless router HF tidak menyediakan model video, jadi generasi dijalankan
lewat Gradio API milik Space publik. Setiap Space punya kuota ZeroGPU sendiri
per-kredensial (akun HF dan anonim per-IP), sehingga provider dicoba berurutan
dengan beberapa varian kredensial sebelum menyerah.
"""
from __future__ import annotations

import random
import re
import shutil
import threading
import time
import urllib.request
import uuid
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable

from gradio_client import Client, handle_file
from gradio_client.exceptions import AppError

from .config import (
    ALLOW_ANONYMOUS,
    CUSTOM_SPACE_API,
    CUSTOM_SPACE_URL,
    HF_TOKEN,
    JOB_TIMEOUT,
    OUTPUT_DIR,
)

VIDEO_SUFFIXES = (".mp4", ".webm", ".mov", ".gif", ".mkv")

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


@dataclass(slots=True)
class SpaceProvider:
    key: str
    label: str
    space: str
    api: str
    model: str
    max_duration: float
    max_steps: int = 12
    supports_end_image: bool = False
    extra: dict[str, Any] = field(default_factory=dict)
    generic: bool = False
    strict: bool = True

    def build(self, req: GenerationRequest, seed: int) -> dict[str, Any]:
        if self.generic:
            return _generic_payload(req, seed)
        payload: dict[str, Any] = {
            "input_image": handle_file(req.image_path),
            "prompt": req.prompt,
            "steps": max(1, min(int(req.steps), self.max_steps)),
            "negative_prompt": req.negative_prompt,
            "duration_seconds": round(min(req.duration, self.max_duration), 2),
            "guidance_scale": float(req.guidance),
            "guidance_scale_2": 1.0,
            "seed": int(seed),
            "randomize_seed": False,
        }
        if self.supports_end_image:
            payload["end_image"] = handle_file(req.end_image_path) if req.end_image_path else None
        payload.update(self.extra)
        return payload


def _generic_payload(req: GenerationRequest, seed: int) -> dict[str, Any]:
    """Superset parameter untuk endpoint milik sendiri; yang tidak dikenal disaring nanti."""
    frames = max(9, min(round(req.duration * 24 / 8) * 8 + 1, 121))
    image = handle_file(req.image_path)
    return {
        "input_image": image,
        "image": image,
        "init_image": image,
        "first_frame": image,
        "prompt": req.prompt,
        "negative_prompt": req.negative_prompt,
        "steps": max(1, int(req.steps)),
        "num_inference_steps": max(1, int(req.steps)),
        "duration_seconds": round(req.duration, 2),
        "num_frames": frames,
        "video_length": frames,
        "fps": 24,
        "width": 704,
        "height": 480,
        "seed": int(seed),
        "randomize_seed": False,
        "guidance_scale": float(req.guidance),
        "guidance": float(req.guidance),
        "video_component": True,
    }


PROVIDERS: list[SpaceProvider] = [
    SpaceProvider(
        key="wan-upsampler",
        label="Wan 2.2 I2V (Upsampler)",
        space="Upsampler/wan-2-2-14b-image-to-video",
        api="/generate_video",
        model="Wan 2.2 I2V A14B",
        max_duration=5.0,
        max_steps=12,
        supports_end_image=True,
    ),
    SpaceProvider(
        key="wan-lightning",
        label="Wan 2.2 Lightning",
        space="AST-1320/Wan-2.2-14B-Image-to-Video-Lightning",
        api="/generate_video",
        model="Wan 2.2 Lightning",
        max_duration=5.0,
        max_steps=30,
        extra={
            "last_image": None,
            "quality": 6,
            "scheduler": "UniPCMultistep",
            "flow_shift": 3.0,
            "frame_multiplier": 16,
            "safe_mode": True,
            "auto_lora_enabled": True,
            "video_component": True,
        },
    ),
    SpaceProvider(
        key="wan-a14b-lightning",
        label="Wan 2.2 I2V A14B · Lightning",
        space="Saravutw/WAN2.2_I2V_LIGHTNING_4-8step_custom",
        api="/generate_video",
        model="Wan 2.2 I2V A14B",
        max_duration=5.0,
        max_steps=8,
        extra={
            "last_image": None,
            "quality": 5,
            "scheduler": "UniPCMultistep",
            "flow_shift": 3.0,
            "frame_multiplier": 16,
            "safe_mode": False,
            "video_component": True,
        },
    ),
    SpaceProvider(
        key="wan-presales",
        label="Wan 2.2 I2V (PreSales, butuh PRO)",
        space="preSalesAIAutomation/imagetovideo",
        api="/generate_video_sync",
        model="Wan 2.2 I2V A14B",
        max_duration=5.0,
        max_steps=30,
    ),
]

if CUSTOM_SPACE_URL:
    PROVIDERS.insert(
        0,
        SpaceProvider(
            key="custom",
            label="Endpoint sendiri",
            space=CUSTOM_SPACE_URL,
            api=CUSTOM_SPACE_API,
            model="Kustom",
            max_duration=10.0,
            max_steps=50,
            generic=True,
            strict=False,
        ),
    )

PROVIDER_MAP = {p.key: p for p in PROVIDERS}

_client_lock = threading.Lock()
_clients: dict[tuple[str, str | None], Client] = {}
_quota_block: dict[str, float] = {}


def credentials() -> list[tuple[str, str | None]]:
    creds: list[tuple[str, str | None]] = []
    if HF_TOKEN:
        creds.append(("token", HF_TOKEN))
    if ALLOW_ANONYMOUS:
        creds.append(("anonymous", None))
    return creds


def quota_status() -> dict[str, Any]:
    now = time.time()
    blocked = {k: v for k, v in _quota_block.items() if v > now}
    return {
        "blocked_credentials": sorted(blocked),
        "reset_in_seconds": int(min(blocked.values()) - now) if blocked else 0,
    }


def _client(space: str, token: str | None) -> Client:
    key = (space, token)
    with _client_lock:
        client = _clients.get(key)
        if client is None:
            client = Client(space, hf_token=token, verbose=False)
            _clients[key] = client
    return client


def _drop_client(space: str, token: str | None) -> None:
    with _client_lock:
        _clients.pop((space, token), None)


def _parse_quota_reset(message: str) -> float | None:
    match = re.search(r"try again in (\d+):(\d{2}):(\d{2})", message, re.IGNORECASE)
    if match:
        h, m, s = (int(x) for x in match.groups())
        return time.time() + h * 3600 + m * 60 + s
    match = re.search(r"try again in (\d+) ?(second|minute|hour)", message, re.IGNORECASE)
    if match:
        amount = int(match.group(1))
        unit = match.group(2).lower()
        factor = {"second": 1, "minute": 60, "hour": 3600}[unit]
        return time.time() + amount * factor
    return None


def _classify(exc: Exception) -> ProviderError:
    raw = getattr(exc, "message", None) or str(exc) or exc.__class__.__name__
    text = raw.strip()
    lowered = text.lower()

    if "zerogpu quota" in lowered or "exceeded your free" in lowered:
        return ProviderError(
            f"Kuota ZeroGPU habis: {text}", kind="quota", retry_at=_parse_quota_reset(text)
        )
    if "quota" in lowered and "gpu" in lowered:
        return ProviderError(f"Kuota GPU habis: {text}", kind="quota", retry_at=_parse_quota_reset(text))
    if "at capacity" in lowered or "queue is full" in lowered or "too many requests" in lowered:
        return ProviderError(f"Space sedang penuh: {text}", kind="busy")
    if "runtimerror" in lowered or "runtime_error" in lowered or "invalid state" in lowered:
        return ProviderError(f"Space sedang bermasalah: {text}", kind="unavailable")
    if "401" in text or "unauthorized" in lowered or "invalid token" in lowered:
        return ProviderError(f"Token HF ditolak: {text}", kind="auth")
    if isinstance(exc, TimeoutError):
        return ProviderError("Waktu tunggu generasi habis.", kind="timeout")
    return ProviderError(text, kind="error")


def _walk_videos(node: Any, found: list[str]) -> None:
    if isinstance(node, str):
        if node.lower().split("?")[0].endswith(VIDEO_SUFFIXES) and node not in found:
            found.append(node)
    elif isinstance(node, dict):
        for key in ("video", "path", "url", "name", "value"):
            if key in node:
                _walk_videos(node[key], found)
    elif isinstance(node, (list, tuple)):
        for item in node:
            _walk_videos(item, found)


def _store_video(reference: str) -> Path:
    target = OUTPUT_DIR / f"{uuid.uuid4().hex}.mp4"
    source = Path(reference)
    if source.is_file():
        shutil.copyfile(source, target)
        return target
    if reference.startswith(("http://", "https://")):
        with urllib.request.urlopen(reference, timeout=120) as response, target.open("wb") as fh:
            shutil.copyfileobj(response, fh)
        return target
    raise ProviderError(f"Hasil video tidak ditemukan: {reference[:120]}")


def _filter_payload(client: Client, api_name: str, payload: dict[str, Any]) -> dict[str, Any]:
    try:
        info = client.view_api(return_format="dict", print_info=False)
        endpoint = info.get("named_endpoints", {}).get(api_name) or {}
        allowed = {p["parameter_name"] for p in endpoint.get("parameters", [])}
    except Exception:
        return payload
    if not allowed:
        return payload
    return {key: value for key, value in payload.items() if key in allowed}


def _run_provider(
    provider: SpaceProvider,
    req: GenerationRequest,
    token: str | None,
    seed: int,
    on_progress: ProgressFn,
) -> Any:
    client = _client(provider.space, token)
    payload = provider.build(req, seed)
    if not provider.strict:
        payload = _filter_payload(client, provider.api, payload)
    job = client.submit(api_name=provider.api, **payload)

    deadline = time.time() + JOB_TIMEOUT
    last_note = ""
    while True:
        status = job.status()
        code = str(getattr(status, "code", "")).split(".")[-1].upper()
        if code == "FINISHED":
            if getattr(status, "success", True) is False:
                exc = job.future.exception() if job.future.done() else None
                raise exc or ProviderError("Generasi gagal tanpa pesan.")
            return job.result(timeout=JOB_TIMEOUT)

        progress_data = getattr(status, "progress_data", None)
        if progress_data:
            values = []
            for entry in progress_data:
                value = entry.get("progress") if isinstance(entry, dict) else None
                if isinstance(value, (int, float)):
                    values.append(float(value))
            if values:
                if max(values) > 1.5:  # sebagian Space melaporkan progres dalam persen
                    values = [value / 100 for value in values]
                pct = max(0.0, min(1.0, sum(values) / len(values)))
                desc = ""
                if isinstance(progress_data[0], dict):
                    desc = progress_data[0].get("desc") or ""
                on_progress("processing", pct, desc or "Membangun frame video")
                last_note = desc
        else:
            queue_size = getattr(status, "queue_size", None)
            rank = getattr(status, "rank", None)
            if code in {"QUEUED", "JOINING"} or (rank and rank > 0):
                position = rank if rank else queue_size
                on_progress("queued", None, f"Menunggu antrean (posisi {position})")
            else:
                eta = getattr(status, "eta", None)
                note = "Model sedang memuat & merender"
                if eta:
                    note = f"Merender video, ±{int(eta)}s lagi"
                on_progress("processing", None, note)
                last_note = note

        if time.time() > deadline:
            try:
                job.cancel()
            except Exception:
                pass
            raise ProviderError(f"Timeout setelah {JOB_TIMEOUT}s ({last_note or 'tanpa progres'}).")
        time.sleep(1.2)


def _human_wait(seconds: float) -> str:
    seconds = max(0, int(seconds))
    hours, remainder = divmod(seconds, 3600)
    minutes = remainder // 60
    if hours and minutes:
        return f"{hours} jam {minutes} menit"
    if hours:
        return f"{hours} jam"
    if minutes:
        return f"{minutes} menit"
    return f"{max(seconds, 1)} detik"


def generate(
    req: GenerationRequest,
    provider_key: str = "auto",
    on_progress: ProgressFn | None = None,
) -> GenerationResult:
    notify = on_progress or (lambda *_: None)
    seed = req.seed if req.seed >= 0 else random.randint(0, 2**31 - 1)

    if provider_key in PROVIDER_MAP:
        order = [PROVIDER_MAP[provider_key]] + [p for p in PROVIDERS if p.key != provider_key]
    else:
        order = list(PROVIDERS)

    failures: list[str] = []
    quota_hits: list[float] = []
    started = time.time()

    for provider in order:
        provider_creds = [("kustom", None)] if not provider.strict else credentials()
        for cred_label, token in provider_creds:
            if _quota_block.get(cred_label, 0) > time.time():
                failures.append(f"{provider.label} [{cred_label}]: kuota masih habis")
                quota_hits.append(_quota_block[cred_label])
                continue
            notify("connecting", None, f"Menghubungkan ke {provider.label} ({cred_label})")
            try:
                output = _run_provider(provider, req, token, seed, notify)
                videos: list[str] = []
                _walk_videos(output, videos)
                if not videos:
                    raise ProviderError(f"Respons tidak berisi video: {str(output)[:160]}")
                notify("saving", 0.98, "Menyimpan video")
                saved = _store_video(videos[0])
                return GenerationResult(
                    video_path=saved,
                    seed=seed,
                    provider=provider.key,
                    provider_label=provider.label,
                    credential=cred_label,
                    elapsed=time.time() - started,
                )
            except Exception as exc:  # noqa: BLE001 - semua kegagalan dicatat lalu fallback
                error = _classify(exc)
                _drop_client(provider.space, token)
                if error.kind == "quota":
                    if error.retry_at:
                        _quota_block[cred_label] = error.retry_at
                        quota_hits.append(error.retry_at)
                    failures.append(f"{provider.label} [{cred_label}]: kuota GPU habis")
                    continue
                failures.append(f"{provider.label} [{cred_label}]: {error}")
                break

    real_quota = [moment for moment in quota_hits if moment]
    if real_quota and all("kuota" in failure for failure in failures):
        reset_at = min(real_quota)
        raise ProviderError(
            "Kuota GPU gratis untuk image-to-video sedang habis di semua kredensial "
            f"(token HF dan anonim). Coba lagi dalam {_human_wait(reset_at - time.time())}, "
            "atau pakai token akun Hugging Face PRO yang punya kuota harian jauh lebih besar.",
            kind="quota",
            retry_at=reset_at,
        )

    detail = " | ".join(failures[-4:]) if failures else "Tidak ada provider yang tersedia."
    raise ProviderError(f"Semua provider gagal. {detail}", kind="exhausted")


def available_providers() -> list[dict[str, Any]]:
    return [
        {
            "key": p.key,
            "label": p.label,
            "model": p.model,
            "space": p.space,
            "max_duration": p.max_duration,
        }
        for p in PROVIDERS
    ]
