from __future__ import annotations

import os
from pathlib import Path

from dotenv import load_dotenv

BASE_DIR = Path(__file__).resolve().parent.parent
load_dotenv(BASE_DIR / ".env")

STATIC_DIR = BASE_DIR / "static"
OUTPUT_DIR = BASE_DIR / "outputs"
UPLOAD_DIR = BASE_DIR / "uploads"

HF_TOKEN = os.getenv("HF_TOKEN", "").strip()
ALLOW_ANONYMOUS = os.getenv("ALLOW_ANONYMOUS", "1").lower() in {"1", "true", "yes"}
DEFAULT_PROVIDER = os.getenv("DEFAULT_PROVIDER", "auto").strip()
# Endpoint Gradio milik sendiri (notebook Kaggle/Colab atau server lokal).
CUSTOM_SPACE_URL = os.getenv("CUSTOM_SPACE_URL", "").strip().rstrip("/")
CUSTOM_SPACE_API = os.getenv("CUSTOM_SPACE_API", "/generate_video").strip() or "/generate_video"

HOST = os.getenv("HOST", "0.0.0.0")
PORT = int(os.getenv("PORT", "12000"))

MAX_UPLOAD_MB = int(os.getenv("MAX_UPLOAD_MB", "15"))
MAX_CONCURRENT_JOBS = max(1, int(os.getenv("MAX_CONCURRENT_JOBS", "2")))
JOB_TIMEOUT = int(os.getenv("JOB_TIMEOUT", "900"))

for _d in (OUTPUT_DIR, UPLOAD_DIR):
    _d.mkdir(parents=True, exist_ok=True)
