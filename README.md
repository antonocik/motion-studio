# Motion Studio

Aplikasi web untuk mengubah **satu gambar + satu prompt** menjadi klip video pendek.
Frontend statis tanpa build step, generasi lewat **fal.ai**, ditambah endpoint Gradio
milik sendiri dan mode gerak kamera yang bekerja tanpa jaringan.

**Demo online:** https://antonocik.github.io/motion-studio/

![stack](https://img.shields.io/badge/stack-vanilla%20JS%20%2B%20FastAPI%20opsional-6ff2c0)

## Dua mode

| Mode | Lokasi | Backend | Kapan dipakai |
| --- | --- | --- | --- |
| Statis | `docs/` | tidak ada (browser → fal.ai) | GitHub Pages, hosting statis apa pun |
| Server | `app/` + `static/` | FastAPI (Python) | lokal/VPS, riwayat klip tersimpan di disk |

Keduanya memakai model dan urutan provider yang sama: **endpoint Gradio milik sendiri
lebih dulu**, lalu **fal.ai**.

## Fitur

- Unggah gambar (drag & drop), prompt gerakan, durasi/langkah/seed/guidance.
- Lima model fal.ai bisa dipilih: HappyWan, Kling v3 Standard, Seedance 2.6 Flash,
  Veo 3.1 Fast, MiniMax H3 Max Turbo.
- **Tanpa Hugging Face**: tidak ada token HF, tidak ada Space, tidak ada kuota ZeroGPU.
- Progres job real-time (antrean fal.ai, posisi antrean, merender).
- **Mode gerak kamera** yang dirender di browser: selalu bisa dipakai, tanpa kuota,
  tanpa server.
- Riwayat klip pada mode server tersimpan di `outputs/` beserta metadata.
- Tanpa database, tanpa build step.

## Menjalankan mode statis

```bash
python3 -m http.server 12001 --directory docs
```

Buka `http://localhost:12001`, isi **API key fal.ai** di *Pengaturan lanjutan*
(dibuat di fal.ai → Keys), lalu Generate.

## Menjalankan mode server

```bash
pip install -r requirements.txt
export FAL_KEY="key-id:key-secret"
uvicorn app.main:app --host 0.0.0.0 --port 12000
```

## Konfigurasi

| Variabel | Default | Arti |
| --- | --- | --- |
| `FAL_KEY` | kosong | API key fal.ai untuk mode server |
| `CUSTOM_SPACE_URL` | kosong | URL endpoint Gradio milik sendiri, dicoba lebih dulu |
| `CUSTOM_SPACE_API` | `/generate_video` | Nama API pada endpoint sendiri |
| `DEFAULT_PROVIDER` | `auto` | `auto` atau key model (lihat `/api/config`) |
| `JOB_TIMEOUT` | `900` | Batas tunggu satu job (detik) |

API key di mode statis hanya disimpan di `localStorage` browser dan dikirim langsung
ke `queue.fal.run`.

## Cara kerja

1. Gambar dikirim sebagai data URI bersama prompt ke `POST https://queue.fal.run/{model}`.
2. fal.ai mengembalikan `request_id`, `status_url`, `response_url`.
3. Browser/backend mem-polling `status_url` sampai `COMPLETED`, lalu mengambil video
   dari `response_url`.
4. Video ditampilkan di panel hasil dan bisa diunduh.

Tiap model punya nama field gambar sendiri (`start_image_url` atau `image_url`), itu
saja yang berbeda; selebihnya protokolnya sama.

## API (mode server)

| Endpoint | Fungsi |
| --- | --- |
| `POST /api/jobs` | buat job baru (multipart: gambar + prompt) |
| `GET /api/jobs/{id}` | status dan progres job |
| `GET /api/config` | daftar model, status API key, status kuota |
| `GET /api/health` | health check |
| `GET /api/gallery` | riwayat klip |

## Struktur

```
app/                 backend FastAPI (opsional)
docs/                versi statis untuk GitHub Pages (yang dipakai sehari-hari)
endpoint-watchdog/   otomasi pemantau endpoint
local/               server GPU sendiri (LTX-Video) + dokumentasi
notebooks/           notebook GPU siap pakai
```

## Batasan

- fal.ai berbayar per detik video. Tanpa saldo, generasi AI gagal dan aplikasi
  menawarkan mode gerak kamera.
- Durasi ditentukan model, bukan slider durasi di UI.
- Mode statis mengirim API key dari browser; jangan pakai key dengan limit tinggi
  di komputer bersama.

## Tanpa kuota sama sekali

Tiga jalur yang tidak memakai kredit penyedia mana pun:

1. **Gerak kamera (browser)** — tombol di kotak error. Klip 2–5 detik dari gambarmu,
   arah gerak mengikuti kata kunci prompt (dolly, pan, drone, ayunan ombak/angin).
   Hasilnya gerak kamera, bukan difusi AI.
2. **Server GPU sendiri** — `python local/serve.py` di PC ber-GPU, lalu isi URL
   gradio di *Pengaturan lanjutan*.
3. **Notebook GPU gratis** — Kaggle/Colab, lihat `notebooks/`.

## Automation pengawas endpoint

`.plugin` di `automation/endpoint-watchdog` memantau endpoint milik sendiri tiap 20
menit dan menulis `watchdog.json` ke branch `gh-pages`. Bila endpoint mati, ia bisa
menjalankan `restart_command` (mis. lewat SSH) dan memakai URL baru yang dicetak.

Batas platform: satu run otomasi maksimal 30 menit, jadi tunnel `--share` tetap harus
hidup di komputermu sendiri.
