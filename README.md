# Motion Studio

Aplikasi web untuk mengubah **satu gambar + satu prompt** menjadi klip video pendek.
Backend FastAPI, frontend statis tanpa build step, dan generasi dijalankan lewat
Gradio API milik Hugging Face Spaces (model Wan 2.2 Image-to-Video).

**Demo online:** https://antonocik.github.io/motion-studio/ — versi statis yang
memanggil Space langsung dari browser (tanpa backend).

![alur](https://img.shields.io/badge/stack-FastAPI%20%2B%20vanilla%20JS-6ff2c0)

## Dua mode

| Mode | Lokasi | Backend | Kapan dipakai |
| --- | --- | --- | --- |
| Server | `app/` + `static/` | FastAPI (Python) | Lokal/VPS, riwayat klip permanen di disk |
| Statis | `docs/` | tidak ada (browser → HF Space) | GitHub Pages, cukup hosting statis |

Keduanya memakai daftar Space dan strategi fallback yang sama. Versi statis
memanggil protokol antrean Gradio (`/upload`, `/queue/join`, `/queue/data`)
langsung dengan `fetch`, tanpa library dan tanpa CDN — sehingga pesan error asli
dari Space (misalnya kuota ZeroGPU habis) bisa ditampilkan apa adanya. Token HF
(opsional) disimpan di localStorage, bukan di server.

## Fitur

- Unggah gambar (drag & drop), tulis prompt gerakan, atur durasi/langkah/seed/guidance.
- Progres job real-time (antrean, merender, menyimpan) dengan polling ringan.
- Fallback otomatis ke beberapa Space bila antrean penuh atau kuota GPU habis.
- **Mode hemat kuota**: 4 langkah dan durasi maks 2 detik. Kuota ZeroGPU dihitung
  dalam detik-GPU, jadi biaya per klip turun beberapa kali lipat.
- **Abaikan token**: memaksa pemakaian kuota anonim, berguna saat jatah token habis
  karena kuota token dan kuota anonim adalah dua jatah terpisah di Hugging Face.
- Normalisasi parameter otomatis dari metadata `/gradio_api/info` tiap Space
  (clamp min/max, konversi enum), sehingga Space dengan batasan berbeda tetap jalan.
- Riwayat klip tersimpan di `outputs/` lengkap dengan metadata (prompt, seed, model).
- Tanpa database, tanpa build step: cukup Python + browser.

## Menjalankan

```bash
cd /workspace/project
python3 -m pip install -r requirements.txt
cp .env.example .env          # lalu isi HF_TOKEN
python3 -m app.main           # default: http://0.0.0.0:12000
```

Buka `http://localhost:12000`.

## Konfigurasi (`.env`)

| Variabel | Default | Keterangan |
| --- | --- | --- |
| `HF_TOKEN` | kosong | Token Hugging Face. Dipakai untuk kuota akun. |
| `ALLOW_ANONYMOUS` | `1` | Pakai kuota anonim per-IP bila kuota token habis. |
| `DEFAULT_PROVIDER` | `auto` | `auto` atau key provider (lihat `/api/config`). |
| `MAX_CONCURRENT_JOBS` | `2` | Jumlah worker generasi paralel. |
| `JOB_TIMEOUT` | `900` | Batas waktu satu job (detik). |
| `MAX_UPLOAD_MB` | `15` | Batas ukuran gambar unggahan. |
| `HOST` / `PORT` | `0.0.0.0` / `12000` | Alamat server. |

`.env` berisi token dan **tidak** ikut ter-commit (lihat `.gitignore`).

## Cara kerja

Serverless router Hugging Face tidak menyajikan model video, sehingga generasi
memakai Gradio API Space publik. Setiap permintaan dicoba berurutan:

1. Provider sesuai pilihan (atau semua provider bila `auto`).
2. Kredensial `token` lebih dulu, lalu `anonymous` bila kuota token habis.
3. Bila Space error/penuh, lanjut ke provider berikutnya.

Kuota ZeroGPU gratis terbatas (± beberapa puluh detik GPU per hari per kredensial),
jadi klip pendek dengan langkah rendah lebih hemat. Akun PRO mendapat kuota jauh
lebih besar; atur lewat `HF_TOKEN`.

## API

| Method | Path | Keterangan |
| --- | --- | --- |
| `GET` | `/api/config` | Provider, status token, kuota. |
| `GET` | `/api/health` | Health check. |
| `POST` | `/api/generate` | Multipart: `image`, `prompt`, `duration`, `steps`, `seed`, `guidance`, `negative_prompt`, `provider`. |
| `GET` | `/api/jobs/{id}` | Status satu job. |
| `GET` | `/api/jobs` | Daftar job terbaru. |
| `GET` | `/api/gallery` | Riwayat klip. |
| `DELETE` | `/api/gallery/{id}` | Hapus klip. |
| `GET` | `/media/videos/{file}` | File MP4 hasil. |

Contoh:

```bash
curl -X POST localhost:12000/api/generate \
  -F image=@foto.jpg \
  -F "prompt=kamera bergerak maju perlahan, ombak lembut" \
  -F duration=3 -F steps=6
```

## Struktur

```
app/
  config.py     # env & path
  providers.py  # adapter Space + fallback + klasifikasi error
  jobs.py       # job manager, penyimpanan metadata, galeri
  main.py       # route FastAPI
static/         # UI untuk mode server
docs/           # UI statis untuk GitHub Pages (browser → HF Space)
outputs/        # MP4 + JSON metadata (gitignored)
uploads/        # gambar ternormalisasi (gitignored)
```

## Batasan

- Durasi per klip maksimal 5 detik (batas model Wan 2.2 I2V di Space tersebut).
- Bergantung pada Space komunitas; bila Space berhenti, tambahkan provider baru
  di `PROVIDERS` pada `app/providers.py` (dan `docs/app.js` untuk mode statis).

## Gratis tanpa batas

Tidak ada API image-to-video gratis yang benar-benar tanpa batas — semuanya memakai
kredit atau kuota. Yang benar-benar tanpa batas adalah **menjalankan modelnya sendiri**:
kuota ZeroGPU tidak tersentuh karena GPU-nya milikmu (atau GPU gratis Kaggle/Colab).

### Cara tercepat: notebook siap pakai

`notebooks/free-i2v-ltx.ipynb` menjalankan **LTX-Video** (2B, image-to-video, muat di
T4 15 GB) di Kaggle atau Colab, lalu membuka endpoint Gradio publik.

1. Kaggle → New Notebook → *Accelerator: GPU T4 x2*, *Internet: On*.
2. Jalankan semua sel; sel terakhir mencetak `https://xxxxx.gradio.live`.
3. Di aplikasi, buka **Pengaturan lanjutan** → **Endpoint Gradio milik sendiri**, tempel URL.
4. Generate. Token HF dan kuota ZeroGPU tidak dipakai.

Di mode server, setara dengan `CUSTOM_SPACE_URL` di `.env`:

```bash
CUSTOM_SPACE_URL=https://xxxxx.gradio.live
CUSTOM_SPACE_API=/generate_video
```

Parameter yang tidak dikenal endpoint otomatis dibuang, jadi endpoint apa pun yang
punya parameter `input_image` + `prompt` bisa dipakai.

### Pilihan model

| Model | VRAM | Catatan |
| --- | --- | --- |
| `Lightricks/LTX-Video` | ~12 GB | tercepat, dipakai notebook bawaan |
| `Wan-AI/Wan2.2-TI2V-5B-Diffusers` | ~20 GB | kualitas lebih baik, 720p 24fps |
| `Wan-AI/Wan2.1-I2V-14B-480P-Diffusers` | ~30 GB+ | kualitas terbaik, butuh GPU besar |
| `stabilityai/stable-video-diffusion-img2vid-xt` | ~10 GB | 25 frame, tanpa prompt |

### Kenapa bukan Space publik lain

Kuota ZeroGPU dihitung per akun/IP dan berlaku lintas semua Space ZeroGPU. Mengganti
Space publik tidak menambah jatah. Hanya GPU milik sendiri (atau GPU gratis notebook)
yang benar-benar tanpa batas.

## Mode tanpa kuota: gerak kamera

Bila semua provider AI gagal (kuota ZeroGPU habis) kotak error menampilkan tombol
**Buat gerak kamera (tanpa kuota)**. Klip 2–5 detik dirender di browser dari
gambarmu sendiri: canvas + `MediaRecorder`, arah gerak mengikuti kata kunci prompt
(dolly in/out, pan kiri/kanan, drone, plus ayunan untuk ombak/angin/hujan).
Hasilnya bukan difusi AI, tapi selalu tersedia tanpa server dan tanpa kuota.

## Menjalankan model di PC sendiri (tanpa kuota)

`local/serve.py` menjalankan LTX-Video di GPU-mu, membuka tunnel `gradio.live`,
dan menerbitkan URL-nya ke `status.json`. Aplikasi membaca berkas itu dan
memakai servermu lebih dulu. Panduan lengkap: [`local/README.md`](local/README.md).

## Automation pengawas endpoint

`automation/endpoint-watchdog/` adalah plugin automation (`runner: script`, tanpa
LLM) yang berjalan cron tiap 20 menit:

1. membaca `status.json` milik PC pemilik untuk tahu URL yang sedang hidup;
2. mengecek `{endpoint}/gradio_api/info` dan `/config`;
3. bila mati, menjalankan `restart_command` (mis. SSH ke PC) atau me-restart Space
   HF, lalu memakai URL baru yang dicetak perintah itu;
4. menulis laporan `watchdog.json` — terpisah dari `status.json` supaya dua
   penulis tidak saling menimpa.

Batasnya: satu run automation maksimal 30 menit, dan tautan `gradio.live` hidup di
dalam proses yang membuatnya. Jadi automation ini **menyalakan ulang** endpoint,
bukan menahan satu tautan yang sama selamanya.

## Batas kuota GPU

Kuota ZeroGPU ditetapkan oleh Hugging Face dan berlaku **per akun/IP, lintas semua
Space ZeroGPU** — menambah Space tidak menambah jatah, dan aplikasi tidak bisa
melewatinya. Yang bisa dilakukan:

| Cara | Efek |
| --- | --- |
| Mode hemat kuota | klip lebih murah, jumlah klip per jatah bertambah |
| Token PRO | kuota harian jauh lebih besar |
| Mode server di mesin sendiri | tanpa batas layanan pihak ketiga |

Provider yang dipakai:

| Key | Space | Catatan |
| --- | --- | --- |
| `wan-upsampler` | `Upsampler/wan-2-2-14b-image-to-video` | kualitas terbaik, 12 langkah maks |
| `wan-lightning` | `AST-1320/Wan-2.2-14B-Image-to-Video-Lightning` | 30 langkah maks |
| `wan-a14b-lightning` | `Saravutw/WAN2.2_I2V_LIGHTNING_4-8step_custom` | 4–8 langkah, paling hemat |
| `wan-presales` | `preSalesAIAutomation/imagetovideo` | hanya berguna dengan token PRO |
