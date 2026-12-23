# Menjalankan Motion Studio di PC sendiri

Tujuan: klip dibuat oleh GPU milikmu, tanpa kuota Hugging Face, dan aplikasi di
`https://antonocik.github.io/motion-studio/` otomatis memakai server itu.

## 1. Siapkan sekali

Butuh **GPU NVIDIA, VRAM ±12 GB** (LTX-Video 2B). Python 3.10+.

```bash
git clone https://github.com/antonocik/motion-studio.git
cd motion-studio
python -m venv .venv && source .venv/bin/activate   # Windows: .venv\Scripts\activate
pip install -r requirements-local.txt
```

Buat token GitHub (fine-grained, izin **Contents: Read and write** pada repo
`antonocik/motion-studio`) lalu simpan sebagai variabel lingkungan:

```bash
export GITHUB_TOKEN=github_pat_xxx        # Windows PowerShell: $env:GITHUB_TOKEN="github_pat_xxx"
```

## 2. Periksa dulu (opsional, tanpa GPU terpakai)

```bash
python local/serve.py --doctor
```

Ia melaporkan: versi Python, modul yang belum terpasang, apakah CUDA/GPU terdeteksi
beserta VRAM, apakah token GitHub benar-benar punya izin tulis, dan apakah
`status.json` sudah pernah terbit. Kalau ada yang merah, ia menuliskan perbaikannya.

## 2. Jalankan

```bash
python local/serve.py
```

Yang terjadi:

1. model LTX-Video dimuat ke GPU (sekali, ±1–2 menit);
2. Gradio menyala dan membuka tunnel `https://xxxx.gradio.live`;
3. URL itu langsung diterbitkan ke `status.json` di branch `gh-pages`;
4. aplikasi membacanya dan mulai memakai servermu lebih dulu;
5. tiap 5 menit status diperbarui; bila tunnel putus, tunnel baru dibuka dan
   URL barunya otomatis terbit lagi.

Opsi berguna:

| Perintah | Arti |
| --- | --- |
| `python local/serve.py --no-share` | hanya `http://127.0.0.1:7860`, tanpa tunnel |
| `python local/serve.py --model Wan-AI/Wan2.2-TI2V-5B-Diffusers` | model lain (butuh VRAM lebih besar) |
| `LOW_VRAM=0 python local/serve.py` | tidak memakai CPU offload (lebih cepat, butuh VRAM lebih) |
| `python local/serve.py --publish-only URL` | hanya menerbitkan status, tanpa memuat model |

## 3. Biar tetap hidup setelah reboot

**Linux (systemd):**

```ini
# ~/.config/systemd/user/motion-studio.service
[Unit]
Description=Motion Studio local GPU server
After=network-online.target

[Service]
WorkingDirectory=%h/motion-studio
Environment=GITHUB_TOKEN=github_pat_xxx
ExecStart=%h/motion-studio/.venv/bin/python local/serve.py
Restart=always
RestartSec=10

[Install]
WantedBy=default.target
```

```bash
systemctl --user daemon-reload
systemctl --user enable --now motion-studio
loginctl enable-linger "$USER"   # tetap jalan walau belum login
```

**Windows (Task Scheduler):** buat tugas "At startup", aksi
`powershell -Command "cd $env:USERPROFILE\motion-studio; .venv\Scripts\python.exe local\serve.py"`,
centang "Restart the task if it fails".

## 4. Pasang automation pengawas

Automation `Motion Studio Endpoint Watchdog` (cron 20 menit) membaca
`status.json`, mengecek apakah endpoint benar-benar melayani, dan menulis
laporan `watchdog.json`. Bila kamu ingin ia sekaligus menyalakan ulang PC-mu,
isi `restart_command` dengan perintah SSH, misalnya:

```
ssh -o BatchMode=yes user@host 'systemctl --user restart motion-studio'
```

Perintah itu harus mencetak URL baru (skrip `serve.py` melakukannya) atau
setidaknya berakhir dengan kode 0; watchdog lalu menunggu endpoint pulih.

## Batas yang perlu diketahui

- Tautan `gradio.live` hidup selama prosesnya hidup. Kalau PC mati atau
  notebook ditutup, tautannya mati — `serve.py` dan automation hanya mempersingkat
  waktu pulihnya.
- Saat PC menyala tapi aplikasi baru dibuka, permintaan pertama tetap perlu
  menunggu model selesai dimuat bila server baru dijalankan.
- Token GitHub hanya dipakai untuk menulis `status.json`/`watchdog.json` di repo.
