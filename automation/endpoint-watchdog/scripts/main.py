"""Watchdog endpoint image-to-video: cek kesehatan, restart bila mati, tulis laporan.

Dijalankan automation OpenHands dengan cron. Tanpa LLM: hanya HTTP + subprocess.

Pembagian peran: PC pemilik menerbitkan `status.json` (URL yang sedang hidup),
watchdog ini hanya membaca berkas itu dan menulis `watchdog.json`, sehingga
keduanya tidak saling menimpa.
"""
from __future__ import annotations

import base64
import json
import os
import re
import subprocess
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone

URL_RE = re.compile(
    r"https://[A-Za-z0-9.\-]+(?:\.gradio\.live|\.hf\.space|\.ngrok\.io|\.trycloudflare\.com)(?:[^\s\"']*)?"
)
DEFAULT_STATUS_URL = "https://antonocik.github.io/motion-studio/status.json"
HEALTH_TIMEOUT = 25
RESTART_GRACE = 600
POLL_INTERVAL = 20


def get_secret(name: str) -> str:
    if os.environ.get(name):
        return os.environ[name].strip()
    key = os.environ.get("SESSION_API_KEY") or os.environ.get("OH_SESSION_API_KEYS_0", "")
    agent_url = os.environ.get("AGENT_SERVER_URL", "").rstrip("/")
    cloud_url = os.environ.get("OPENHANDS_CLOUD_API_URL", "").rstrip("/")
    sandbox_id = os.environ.get("SANDBOX_ID", "")
    if agent_url:
        target = f"{agent_url}/api/settings/secrets/{name}"
    elif cloud_url and sandbox_id:
        target = f"{cloud_url}/api/v1/sandboxes/{sandbox_id}/settings/secrets/{name}"
    else:
        print(f"secret {name} tidak tersedia: backend secret tidak dikonfigurasi")
        return ""
    request = urllib.request.Request(target, headers={"X-Session-API-Key": key})
    try:
        with urllib.request.urlopen(request, timeout=20) as response:
            return response.read().decode().strip()
    except Exception as exc:  # noqa: BLE001 - secret opsional, jangan gagalkan run
        print(f"secret {name} tidak tersedia: {exc}")
        return ""


def fire_callback(status: str = "COMPLETED", error: str | None = None) -> None:
    url = os.environ.get("AUTOMATION_CALLBACK_URL", "")
    if not url:
        return
    body = {"status": status, "run_id": os.environ.get("AUTOMATION_RUN_ID", "")}
    if error:
        body["error"] = error
    request = urllib.request.Request(
        url,
        data=json.dumps(body).encode(),
        headers={
            "Content-Type": "application/json",
            "Authorization": f"Bearer {os.environ.get('AUTOMATION_CALLBACK_API_KEY', '')}",
        },
    )
    try:
        urllib.request.urlopen(request, timeout=20)
    except Exception as exc:  # noqa: BLE001
        print(f"Callback error: {exc}")


_KV_TOKEN = os.environ.get("AUTOMATION_KV_TOKEN", "")
_KV_BASE = os.environ.get("AUTOMATION_API_URL", "").rstrip("/")


def kv_available() -> bool:
    return bool(_KV_TOKEN and _KV_BASE)


def kv_get(key: str):
    if not kv_available():
        return None
    request = urllib.request.Request(
        f"{_KV_BASE}/v1/kv/{key}", headers={"Authorization": f"Bearer {_KV_TOKEN}"}
    )
    try:
        with urllib.request.urlopen(request, timeout=20) as response:
            return json.loads(response.read())["value"]
    except urllib.error.HTTPError as exc:
        if exc.code == 404:
            return None
        raise


def kv_set(key: str, value) -> None:
    if not kv_available():
        return
    request = urllib.request.Request(
        f"{_KV_BASE}/v1/kv/{key}",
        data=json.dumps(value).encode(),
        headers={"Authorization": f"Bearer {_KV_TOKEN}", "Content-Type": "application/json"},
        method="PUT",
    )
    with urllib.request.urlopen(request, timeout=20) as response:
        response.read()


def load_config() -> dict:
    path = os.environ.get("AUTOMATION_CONFIG_PATH", "")
    if path and os.path.exists(path):
        with open(path, encoding="utf-8") as handle:
            return json.load(handle)
    return json.loads(os.environ.get("AUTOMATION_CONFIG", "{}"))


def http_json(url: str, token: str | None = None, timeout: int = HEALTH_TIMEOUT):
    headers = {"User-Agent": "motion-studio-watchdog/1.0", "Cache-Control": "no-cache"}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    request = urllib.request.Request(url, headers=headers)
    with urllib.request.urlopen(request, timeout=timeout) as response:
        return json.loads(response.read().decode())


def read_published_status(status_url: str) -> dict | None:
    if not status_url:
        return None
    try:
        return http_json(status_url, timeout=20)
    except Exception as exc:  # noqa: BLE001
        print(f"status pemilik tidak terbaca: {exc}")
        return None


def check_health(endpoint: str, api_name: str) -> tuple[bool, str]:
    """Endpoint sehat bila /gradio_api/info memuat api_name dan /config bisa dibaca."""
    try:
        info = http_json(f"{endpoint}/gradio_api/info")
    except Exception as exc:  # noqa: BLE001
        return False, f"info gagal: {exc}"

    endpoints = info.get("named_endpoints") or {}
    if api_name not in endpoints:
        available = ", ".join(sorted(endpoints)[:3]) or "kosong"
        return False, f"endpoint {api_name} tidak ada (tersedia: {available})"

    try:
        http_json(f"{endpoint}/config")
    except Exception as exc:  # noqa: BLE001
        return False, f"config gagal: {exc}"
    return True, "ok"


def restart_space(space_id: str) -> tuple[str, None]:
    token = get_secret("HF_TOKEN")
    if not token:
        return "HF_TOKEN tidak tersedia, restart Space dilewati", None
    request = urllib.request.Request(
        f"https://huggingface.co/api/spaces/{space_id}/restart",
        data=b"",
        headers={"Authorization": f"Bearer {token}", "User-Agent": "motion-studio-watchdog/1.0"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(request, timeout=60) as response:
            return f"restart Space {space_id}: HTTP {response.status}", None
    except Exception as exc:  # noqa: BLE001
        return f"restart Space {space_id} gagal: {exc}", None


def restart_command(command: str) -> tuple[str, str | None]:
    """Jalankan perintah restart dan ambil URL baru bila dicetak (mis. tautan gradio.live)."""
    try:
        result = subprocess.run(  # noqa: S602 - perintah berasal dari konfigurasi pemilik automation
            command, shell=True, capture_output=True, text=True, timeout=300
        )
        output = f"{result.stdout}\n{result.stderr}"
        match = URL_RE.search(output)
        new_url = match.group(0).rstrip("/.,") if match else None
        tail = (result.stdout or result.stderr or "").strip().splitlines()[-1:] or [""]
        note = f"restart_command keluar {result.returncode}: {tail[0][:160]}"
        if new_url:
            note += f" | URL baru: {new_url}"
        return note, new_url
    except Exception as exc:  # noqa: BLE001
        return f"restart_command gagal: {exc}", None


def probe_fallbacks(spaces: list[str], api_name: str) -> tuple[str, bool, str]:
    """Periksa Space publik berurutan; kembalikan yang pertama hidup."""
    notes = []
    for space in spaces:
        candidate = (space or "").strip().rstrip("/")
        if not candidate:
            continue
        healthy, note = check_health(candidate, api_name)
        notes.append(f"{candidate}: {note}")
        if healthy:
            return candidate, True, "ok"
    return "", False, " | ".join(notes[-3:]) or "daftar fallback kosong"


def wait_until_healthy(endpoint: str, api_name: str, deadline: float) -> tuple[bool, str]:
    note = "belum dicek"
    while time.time() < deadline:
        healthy, note = check_health(endpoint, api_name)
        if healthy:
            return True, note
        time.sleep(POLL_INTERVAL)
    return False, note


def publish_report(repo: str, path: str, branch: str, report: dict) -> str:
    token = get_secret("GITHUB_TOKEN")
    if not token:
        return "GITHUB_TOKEN tidak tersedia, laporan dilewati"

    api = f"https://api.github.com/repos/{repo}/contents/{path}?ref={branch}"
    headers = {
        "Authorization": f"Bearer {token}",
        "Accept": "application/vnd.github+json",
        "User-Agent": "motion-studio-watchdog/1.0",
    }

    sha = None
    try:
        sha = http_json(api, token=token, timeout=20).get("sha")
    except urllib.error.HTTPError as exc:
        if exc.code != 404:
            return f"baca laporan lama gagal: {exc}"

    body = {
        "branch": branch,
        "message": f"chore(watchdog): endpoint {'sehat' if report.get('healthy') else 'bermasalah'}",
        "content": base64.b64encode((json.dumps(report, indent=2, ensure_ascii=False) + "\n").encode()).decode(),
    }
    if sha:
        body["sha"] = sha

    request = urllib.request.Request(
        api, data=json.dumps(body).encode(), headers={**headers, "Content-Type": "application/json"}, method="PUT"
    )
    try:
        with urllib.request.urlopen(request, timeout=30) as response:
            return f"laporan terbit: HTTP {response.status}"
    except Exception as exc:  # noqa: BLE001
        return f"laporan gagal terbit: {exc}"


def main() -> int:
    config = load_config()
    api_name = config.get("api_name") or "/generate_video"
    state = kv_get("state") or {}

    published = read_published_status(config.get("status_url") or DEFAULT_STATUS_URL)
    endpoint = (config.get("endpoint_url") or "").strip()
    if not endpoint and published:
        endpoint = (published.get("endpoint") or "").strip()
    if not endpoint:
        endpoint = (state.get("endpoint") or "").strip()
    endpoint = endpoint.rstrip("/")

    report_repo = config.get("report_repo") or "antonocik/motion-studio"
    report_path = config.get("report_path") or "watchdog.json"
    report_branch = config.get("report_branch") or "gh-pages"

    if not endpoint:
        print("belum ada endpoint dari PC pemilik, memeriksa Space publik")
        fallbacks = config.get("fallback_spaces") or []
        fallback_url, fallback_ok, fallback_note = probe_fallbacks(fallbacks, api_name)
        print(f"fallback: {'hidup ' + fallback_url if fallback_ok else fallback_note}")
        report = {
            "checked_at": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
            "endpoint": fallback_url,
            "healthy": fallback_ok,
            "source": "public-fallback" if fallback_ok else "none",
            "note": (
                "PC pemilik belum menerbitkan status.json; memakai Space publik yang hidup"
                if fallback_ok
                else "PC pemilik belum menerbitkan status.json dan tidak ada Space publik yang hidup"
            ),
        }
        print(publish_report(report_repo, report_path, report_branch, report))
        kv_set("state", {**state, "last_run": report["checked_at"], "fallback": report})
        fire_callback("COMPLETED")
        return 0

    healthy, note = check_health(endpoint, api_name)
    print(f"cek {endpoint} -> {'sehat' if healthy else 'mati'} ({note})")

    restart_note = ""
    if not healthy:
        command = (config.get("restart_command") or "").strip()
        space_id = (config.get("hf_space_id") or "").strip()
        restarted = False
        if command:
            restart_note, new_url = restart_command(command)
            if new_url and new_url.rstrip("/") != endpoint:
                endpoint = new_url.rstrip("/")
                print(f"endpoint baru dari restart: {endpoint}")
            restarted = "keluar 0" in restart_note
        elif space_id:
            restart_note, _ = restart_space(space_id)
            restarted = "HTTP 2" in restart_note
        else:
            restart_note = "tidak ada target restart yang dikonfigurasi"

        print(restart_note)
        if restarted:
            healthy, note = wait_until_healthy(endpoint, api_name, time.time() + RESTART_GRACE)
            print(f"setelah restart: {'sehat' if healthy else 'masih mati'} ({note})")

    report = {
        "checked_at": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "endpoint": endpoint,
        "healthy": healthy,
        "note": note if healthy else f"{note} | {restart_note}".strip(" |"),
        "restart": restart_note,
        "consecutive_failures": 0 if healthy else int(state.get("consecutive_failures", 0)) + 1,
        "owner_status_checked_at": (published or {}).get("checked_at", ""),
        "source": "owner",
    }

    print(publish_report(report_repo, report_path, report_branch, report))

    kv_set(
        "state",
        {
            "endpoint": endpoint,
            "last_run": report["checked_at"],
            "consecutive_failures": report["consecutive_failures"],
            "last_restart": restart_note or state.get("last_restart", ""),
        },
    )
    fire_callback("COMPLETED")
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as exc:  # noqa: BLE001 - setiap jalur keluar harus melapor
        print(f"ERROR: {exc}", file=sys.stderr)
        fire_callback("FAILED", str(exc))
        sys.exit(1)
