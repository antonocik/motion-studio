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
