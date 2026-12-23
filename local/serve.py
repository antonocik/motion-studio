"""Server image-to-video di PC sendiri: Gradio + tunnel publik + publikasi status.

Tautan `gradio.live` mati bersama prosesnya, jadi skrip ini yang menjaganya:
bila tunnel putus, ia membuka tunnel baru lalu menerbitkan URL barunya ke repo
sehingga aplikasi di GitHub Pages otomatis mengikuti.

Pemakaian:
    pip install -r requirements-local.txt
    GITHUB_TOKEN=... python local/serve.py

Hanya butuh GPU saat benar-benar melayani; `--publish-only` bisa jalan tanpa torch.
"""
from __future__ import annotations

import argparse
import base64
import json
import os
import sys
import tempfile
import time
import urllib.error
import urllib.request
import uuid
from datetime import datetime, timezone
from pathlib import Path

DEFAULT_MODEL = "Lightricks/LTX-Video"
FPS = 24
STATUS_REPO = os.getenv("STATUS_REPO", "antonocik/motion-studio")
STATUS_PATH = os.getenv("STATUS_PATH", "status.json")
STATUS_BRANCH = os.getenv("STATUS_BRANCH", "gh-pages")
HEARTBEAT_SECONDS = int(os.getenv("HEARTBEAT_SECONDS", "300"))


def log(message: str) -> None:
    stamp = datetime.now().strftime("%H:%M:%S")
    print(f"[{stamp}] {message}", flush=True)


def publish_status(endpoint: str, healthy: bool, note: str, token: str) -> str:
    """Tulis status.json ke repo supaya aplikasi memakai endpoint yang aktif."""
    if not token:
        return "GITHUB_TOKEN kosong, status tidak diterbitkan"
    if not endpoint:
        return "endpoint kosong, status tidak diterbitkan"

    api = f"https://api.github.com/repos/{STATUS_REPO}/contents/{STATUS_PATH}?ref={STATUS_BRANCH}"
    headers = {
        "Authorization": f"Bearer {token}",
        "Accept": "application/vnd.github+json",
        "User-Agent": "motion-studio-local/1.0",
    }

    sha = None
    try:
        request = urllib.request.Request(api, headers=headers)
        with urllib.request.urlopen(request, timeout=20) as response:
            sha = json.loads(response.read())["sha"]
    except urllib.error.HTTPError as exc:
        if exc.code != 404:
            return f"gagal membaca status lama: {exc}"

    payload = {
        "endpoint": endpoint,
        "api": "/generate_video",
        "healthy": healthy,
        "checked_at": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "note": note,
        "failures": 0 if healthy else 1,
        "source": "local-gpu",
    }
    body = {
        "branch": STATUS_BRANCH,
        "message": f"chore(status): PC lokal {'aktif' if healthy else 'berhenti'}",
        "content": base64.b64encode((json.dumps(payload, indent=2) + "\n").encode()).decode(),
    }
    if sha:
        body["sha"] = sha

    request = urllib.request.Request(
        api,
        data=json.dumps(body).encode(),
        headers={**headers, "Content-Type": "application/json"},
        method="PUT",
    )
    try:
        with urllib.request.urlopen(request, timeout=30) as response:
            return f"status terbit: HTTP {response.status}"
    except Exception as exc:  # noqa: BLE001
        return f"status gagal terbit: {exc}"


def frames_for(duration: float) -> int:
    """LTX-Video butuh jumlah frame kelipatan 8 ditambah 1."""
    frames = round(float(duration) * FPS / 8) * 8 + 1
    return max(9, min(frames, 121))


def load_pipe(model_id: str, low_vram: bool):
    import torch
    from diffusers import LTXImageToVideoPipeline

    pipe = LTXImageToVideoPipeline.from_pretrained(model_id, torch_dtype=torch.bfloat16)
    if low_vram:
        pipe.enable_model_cpu_offload()
    else:
        pipe.to("cuda")
    pipe.vae.enable_tiling()
    return pipe


def build_demo(pipe, output_dir: Path, on_request=None):
    import gradio as gr

    def generate_video(
        input_image,
        prompt: str,
        negative_prompt: str = "",
        steps: int = 8,
        duration_seconds: float = 3.5,
        seed: int = -1,
        guidance_scale: float = 3.0,
    ):
        import torch
        from diffusers.utils import export_to_video

        if input_image is None:
            raise gr.Error("Gambar masukan kosong.")
        generator = None
        if int(seed) >= 0:
            generator = torch.Generator(device="cpu").manual_seed(int(seed))

        frames = pipe(
            image=input_image.convert("RGB"),
            prompt=prompt,
            negative_prompt=negative_prompt or None,
            width=704,
            height=480,
            num_frames=frames_for(duration_seconds),
            num_inference_steps=max(1, min(int(steps), 50)),
            guidance_scale=float(guidance_scale),
            generator=generator,
        ).frames[0]

        target = output_dir / f"{uuid.uuid4().hex}.mp4"
        export_to_video(frames, str(target), fps=FPS)
        if on_request:
            on_request()
        return str(target)

    with gr.Blocks(title="Motion Studio lokal") as demo:
        gr.Markdown("## Motion Studio — server lokal\nGambar + prompt menjadi klip pendek.")
        with gr.Row():
            image = gr.Image(label="Gambar", type="pil", height=320)
            video = gr.Video(label="Hasil")
        prompt = gr.Textbox(label="Prompt", lines=3)
        negative = gr.Textbox(label="Negative prompt", value="blurry, low quality, jitter")
        with gr.Row():
            steps = gr.Slider(1, 30, value=8, step=1, label="Langkah difusi")
            duration = gr.Slider(1.0, 5.0, value=3.5, step=0.5, label="Durasi (detik)")
        with gr.Row():
            seed = gr.Number(value=-1, precision=0, label="Seed (-1 acak)")
            guidance = gr.Slider(1.0, 6.0, value=3.0, step=0.1, label="Guidance")
        run = gr.Button("Generate video", variant="primary")
        run.click(
            generate_video,
            inputs=[image, prompt, negative, steps, duration, seed, guidance],
            outputs=[video],
            api_name="generate_video",
        )
    return demo


def tunnel_alive(url: str) -> bool:
    try:
        with urllib.request.urlopen(f"{url}/config", timeout=20) as response:
            return response.status == 200
    except Exception:  # noqa: BLE001
        return False


def serve(model_id: str, low_vram: bool, share: bool, token: str) -> None:
    output_dir = Path(os.getenv("OUTPUT_DIR", tempfile.mkdtemp(prefix="motion-studio-")))
    output_dir.mkdir(parents=True, exist_ok=True)
    log(f"memuat model {model_id} (low_vram={low_vram})")
    pipe = load_pipe(model_id, low_vram)
    log("model siap")

    while True:
        demo = build_demo(pipe, output_dir)
        app, local_url, share_url = demo.launch(
            server_name=os.getenv("HOST", "127.0.0.1"),
            server_port=int(os.getenv("PORT", "7860")),
            share=share,
            prevent_thread_lock=True,
            quiet=True,
        )
        public = (share_url or local_url or "").rstrip("/")
        log(f"melayani di {public}")
        published = publish_status(public, True, "PC lokal siap", token)
        log(published)
        if "terbit:" not in published:
            log("PERINGATAN: aplikasi TIDAK akan tahu URL di atas. Perbaiki token GitHub")
            log("            (butuh izin Contents: read & write), lalu jalankan: python local/serve.py --doctor")

        last_beat = time.time()
        try:
            while True:
                time.sleep(60)
                if share and not tunnel_alive(public):
                    log("tunnel mati, membuka tunnel baru")
                    break
                if time.time() - last_beat >= HEARTBEAT_SECONDS:
                    last_beat = time.time()
                    log(publish_status(public, True, "detak rutin", token))
        finally:
            try:
                demo.close()
            except Exception:  # noqa: BLE001
                pass

        log(publish_status(public, False, "tunnel putus, menyiapkan ulang", token))


def doctor() -> int:
    """Periksa prasyarat di PC ini: dependensi, GPU, token GitHub, dan status terbit."""
    problems: list[str] = []
    print("== Motion Studio · pemeriksaan PC ==")
    print(f"python {sys.version.split()[0]} · {sys.platform}")

    missing = []
    for module in ("torch", "diffusers", "gradio", "imageio"):
        try:
            imported = __import__(module)
            print(f"  ok   {module} {getattr(imported, '__version__', '?')}")
        except Exception:  # noqa: BLE001
            print(f"  GAGAL {module} belum terpasang")
            missing.append(module)
    if missing:
        problems.append(f"pip install -r requirements-local.txt  (hilang: {', '.join(missing)})")

    try:
        import torch

        if torch.cuda.is_available():
            name = torch.cuda.get_device_name(0)
            vram = torch.cuda.get_device_properties(0).total_memory / 1024**3
            print(f"  ok   GPU: {name} ({vram:.1f} GB)")
            if vram < 11:
                print("  catatan: VRAM < 11 GB, gunakan LOW_VRAM=1 atau model lebih kecil")
        else:
            print("  GAGAL CUDA tidak tersedia")
            problems.append("pasang driver NVIDIA + torch versi CUDA (lihat pytorch.org)")
    except Exception:  # noqa: BLE001
        pass

    token = os.getenv("GITHUB_TOKEN", "").strip()
    if not token:
        print("  GAGAL GITHUB_TOKEN kosong")
        problems.append("set GITHUB_TOKEN (fine-grained, Contents: read & write pada repo status)")
    else:
        try:
            request = urllib.request.Request(
                f"https://api.github.com/repos/{STATUS_REPO}",
                headers={"Authorization": f"Bearer {token}", "User-Agent": "motion-studio-local/1.0"},
            )
            with urllib.request.urlopen(request, timeout=20) as response:
                data = json.loads(response.read())
            can_push = (data.get("permissions") or {}).get("push")
            print(f"  {'ok  ' if can_push else 'GAGAL'} token GitHub (push={can_push}, repo={STATUS_REPO})")
            if not can_push:
                problems.append("token GitHub tidak punya izin menulis ke repo status")
        except Exception as exc:  # noqa: BLE001
            print(f"  GAGAL token GitHub ditolak: {exc}")
            problems.append("token GitHub tidak valid atau kedaluwarsa")

    status_url = f"https://raw.githubusercontent.com/{STATUS_REPO}/{STATUS_BRANCH}/{STATUS_PATH}"
    try:
        with urllib.request.urlopen(status_url, timeout=20) as response:
            current = json.loads(response.read())
        print(f"  ok   status terbit: {current.get('endpoint')} (sehat={current.get('healthy')})")
    except Exception:  # noqa: BLE001
        print("  --   belum ada status terbit (server belum pernah jalan)")
        problems.append("jalankan: python local/serve.py")

    print()
    if problems:
        print("Yang perlu dibereskan:")
        for index, item in enumerate(dict.fromkeys(problems), start=1):
            print(f"  {index}. {item}")
        return 1
    print("Semua siap. Jalankan: python local/serve.py")
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description="Server image-to-video lokal + tunnel publik")
    parser.add_argument("--doctor", action="store_true", help="periksa dependensi, GPU, token, dan status")
    parser.add_argument("--publish-only", metavar="URL", help="hanya terbitkan status untuk URL ini")
    parser.add_argument("--unhealthy", action="store_true", help="tandai status sebagai mati")
    parser.add_argument("--model", default=os.getenv("MODEL_ID", DEFAULT_MODEL))
    parser.add_argument("--no-share", action="store_true", help="tanpa tunnel gradio.live")
    parser.add_argument("--low-vram", action="store_true", default=os.getenv("LOW_VRAM", "1") == "1")
    args = parser.parse_args()

    token = os.getenv("GITHUB_TOKEN", "").strip()

    if args.doctor:
        return doctor()

    if args.publish_only:
        note = "uji manual" if args.unhealthy else "PC lokal siap"
        print(publish_status(args.publish_only.rstrip("/"), not args.unhealthy, note, token))
        return 0

    if not args.no_share and not token:
        log("peringatan: GITHUB_TOKEN kosong, aplikasi tidak akan tahu URL tunnel-mu")

    try:
        serve(args.model, args.low_vram, not args.no_share, token)
    except KeyboardInterrupt:
        log("dihentikan")
    return 0


if __name__ == "__main__":
    sys.exit(main())
