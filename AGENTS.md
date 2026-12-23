# AGENTS.md — catatan kerja Motion Studio

## Ringkasan

Aplikasi gambar + prompt → klip video. Dua permukaan:

- `docs/` — versi statis (GitHub Pages). Yang benar-benar dipakai pengguna.
- `app/` + `static/` — backend FastAPI opsional untuk pemakaian lokal/VPS.

## Aturan produk yang berlaku sekarang

- **Jangan memakai Hugging Face.** Tidak ada Space, token HF, ZeroGPU, maupun
  `hf_space_id` di kode, konfigurasi, atau dokumentasi. Provider AI = **fal.ai**.
- Urutan eksekusi: endpoint Gradio milik sendiri (`customUrl`) → fal.ai.
- Jalur tanpa kredit: klip gerak kamera yang dirender di browser (`renderMotionClip`
  di `docs/app.js`). Jangan hapus; itu satu-satunya jalur yang selalu berhasil.

## fal.ai

- Protokol queue: `POST https://queue.fal.run/{model}` → `{status_url, response_url}`,
  polling `status_url` sampai `COMPLETED`, video di `response_url`.
- Auth: header `Authorization: Key <FAL_KEY>`.
- Nama field gambar **berbeda per model**: `start_image_url` (HappyWan, Kling) dan
  `image_url` (Seedance, Veo, MiniMax). Tabelnya ada di `docs/app.js` (`FAL_MODELS`)
  dan `app/providers.py` (`FAL_MODELS`). Kalau menambah model, ambil skema aslinya dari
  `https://fal.ai/api/openapi/queue/openapi.json?endpoint_id=<model>`.
- Kirim hanya `prompt`, gambar, dan (bila didukung) `negative_prompt`. Parameter durasi
  bertipe enum pada sebagian model, jadi sengaja tidak dikirim agar tidak 422.
- Gambar dikirim sebagai data URI base64.
- CORS: `queue.fal.run` mengizinkan origin apa pun, jadi panggilan dari browser aman.

## Mode statis (`docs/`)

- Tanpa build step, tanpa CDN. Semua `fetch` langsung dari browser.
- Kunci localStorage: `motion-studio-web:settings`, `motion-studio-web:fal-key`,
  `motion-studio-web:endpoint-source`. Nilai `customUrl` yang menunjuk `*.hf.space`
  dibuang saat restore (warisan versi lama).
- Menambah teks UI: bahasa Indonesia, sapaan netral, hindari klaim berlebihan.
- Naikkan query `?v=` di `docs/index.html` setiap kali `app.js`/`styles.css` berubah,
  supaya cache GitHub Pages tidak menyajikan versi lama.

## Automation pengawas endpoint

- Plugin: `automation/endpoint-watchdog`, entrypoint `python3 scripts/main.py`,
  runner skrip (tanpa LLM, tanpa biaya token), cron `*/20 * * * *` UTC.
- Skema konfigurasi: `status_url`, `endpoint_url`, `api_name`, `restart_command`,
  `report_repo`, `report_path`, `report_branch`. `fallback_spaces` dan `hf_space_id`
  sudah dihapus — jangan dikembalikan.
- Laporan ditulis ke `watchdog.json` di branch `gh-pages`; **jangan** menimpa
  `status.json` milik pemilik endpoint.
- Satu run otomasi dibatasi 30 menit oleh platform.

## Deploy

- Kode kerja: branch `static-mode-pages`. Aset yang dilayani: branch `gh-pages`
  (isi direktori `docs/` di root).
- Alur yang sudah terbukti: commit di `static-mode-pages` → push → salin isi `docs/`
  ke branch `gh-pages` → push → cek `https://antonocik.github.io/motion-studio/?v=N`.

## Uji cepat

```bash
node --check docs/app.js
python3 -m py_compile app/*.py automation/endpoint-watchdog/scripts/main.py local/serve.py
```
