# AGENTS.md

## Ringkasan proyek

Motion Studio: aplikasi image-to-video. FastAPI (`app/`) + frontend statis (`static/`).
Generasi dijalankan lewat Gradio API Space publik di Hugging Face karena serverless
router HF tidak menyajikan model video.

## Perintah

```bash
python3 -m pip install -r requirements.txt
python3 -m app.main                 # server di http://0.0.0.0:12000
node --check static/app.js          # cek sintaks JS
python3 -m compileall -q app        # cek sintaks Python
curl -s localhost:12000/api/health
```

## Konvensi

- Semua pesan UI, komentar kode, dan pesan error memakai Bahasa Indonesia.
- `.env` menyimpan `HF_TOKEN` dan tidak boleh di-commit; `.gitignore` sudah menutupinya.
- Jangan pernah mengembalikan nilai token lewat API/log.
- Metadata klip ditulis sebagai `outputs/{video_stem}.json` dengan `id` = nama stem,
  karena endpoint hapus galeri memakai id tersebut.
- Provider baru: tambahkan entri `SpaceProvider` di `app/providers.py`, lalu uji
  `/api/generate` dengan `provider=<key>`.

## Catatan operasional

- Kuota ZeroGPU gratis kecil (~2 klip pendek/hari per kredensial) dan dipakai bersama
  oleh semua Space. `_quota_block` menyimpan waktu reset agar tidak menembak berulang.
- Kegagalan kuota diklasifikasikan sebagai `kind="quota"`; kegagalan Space sebagai
  `unavailable`/`busy` sehingga fallback tetap berjalan.

## Catatan mode statis (GitHub Pages)

- `docs/` adalah build statis untuk Pages; `static/` adalah UI yang memakai backend FastAPI.
- Jangan pakai `@gradio/client` di `docs/app.js`: `submit()` menelan error server sehingga semua
  kegagalan tampil sebagai "Space tidak mengembalikan data". Pakai protokol antrean Gradio
  langsung: `GET /config` (fn_index), `GET /gradio_api/info` (urutan parameter),
  `POST /gradio_api/upload`, `POST /gradio_api/queue/join`, lalu
  `GET /gradio_api/queue/data?session_hash=...`.
- Pesan error asli hanya muncul di `queue/data` sebagai `process_completed` dengan
  `success: false` dan `output.error`; endpoint `/gradio_api/call/{api}/{event_id}` memberi
  `event: error` dengan `data: null` (tidak berguna).
- Kuota ZeroGPU gratis dibatasi per IP (jumlah run) dan per detik GPU; habis -> tunggu reset
  atau pakai token. Uji di sandbox ikut menghabiskan kuota IP sandbox, bukan IP pengguna.
- Parameter tiap Space berbeda: `steps` Upsampler maks 12 (Lightning 30), `frame_multiplier`
  Lightning harus angka (16/32/64/128), dan `video_component` harus `true` agar video dikembalikan.
  `docs/app.js` menormalkan ini otomatis dari metadata `/gradio_api/info` (clamp min/max + enum);
  backend `app/providers.py` memakai `max_steps` per provider.
- Space `preSalesAIAutomation/imagetovideo` meminta durasi GPU ~318s sehingga selalu ditolak untuk
  kredensial anonim; ia ditaruh paling akhir dan hanya berguna dengan token PRO.

## Kuota ZeroGPU (temuan lapangan)

- Kuota ZeroGPU bersifat **global per akun/IP**, bukan per Space: Space ZeroGPU baru
  yang belum pernah dipakai tetap menolak dengan pesan yang sama. Menambah provider
  ZeroGPU tidak menambah jatah; nilainya hanya untuk fallback saat Space sibuk/mati.
- Kuota dihitung dalam detik-GPU, jadi `steps` dan `duration_seconds` adalah tuas
  utama untuk menambah jumlah klip per jatah (lihat mode hemat kuota).
- Kuota token dan kuota anonim adalah dua jatah terpisah; sakelar "abaikan token"
  membuat aplikasi memakai jatah anonim saat jatah token habis.

## Automation (endpoint-watchdog)

- `automation/endpoint-watchdog/` = plugin-spec automation (`runner: script`, tanpa LLM).
- Batas platform: satu run automation maksimal 30 menit (`maxAutomationTimeoutSeconds`),
  jadi automation tidak bisa menahan satu tautan `gradio.live`; ia me-restart endpoint
  dan menangkap URL baru dari output `restart_command`.
- Status diterbitkan ke `status.json` di branch `gh-pages` (bukan `docs/status.json` di
  branch kerja) karena GitHub Pages melayani branch itu.
- Aplikasi menandai asal endpoint di localStorage `motion-studio-web:endpoint-source`
  (`user` vs `status`) supaya isian pengguna tidak ditimpa watchdog.
- Endpoint sendiri selalu dicoba lebih dulu, provider publik tetap jadi fallback.
