# rappbot-wa

Base bot WhatsApp modular berbasis **Node.js** dan **Baileys** dengan setup wizard CLI di terminal, konfigurasi `.env` dinamis, dukungan PM2, serta unit test bawaan (`node:test`).

> **Fitur inti:** download audio penuh via `yt-dlp` (fallback preview 30 detik Deezer), pengolahan media (`ffmpeg` & `ImageMagick`), menu interaktif + fallback teks, serta lisensi **GPL-3.0**.

---

## Cara Kerja Setup Awal

Saat menjalankan `npm start` **pertama kali di terminal** (selama `.env` belum ada atau `OWNER_NUMBER` masih kosong / placeholder `6281234567890`), bot otomatis menjalankan **setup wizard interaktif** sebelum tersambung ke WhatsApp:

1. **Nomor Owner WA** (format angka saja, contoh `62812...`)
2. **Nama Bot** *(opsional — tekan `Enter` untuk default `WA Bot`)*
3. **Gambar Menu** *(opsional — tekan `Enter` untuk skip, bisa isi URL `https://...` atau path file lokal)*

Setelah wizard selesai, `.env` dibuat otomatis dan terminal langsung lanjut meminta nomor untuk **pairing code** WhatsApp. Saat bot dijalankan lewat PM2 / non-interaktif, wizard otomatis dilewati.

---

## 1. Instalasi di Termux (Android)

> Pasang **Termux** dari [F-Droid](https://f-droid.org/en/packages/com.termux/) atau [GitHub Releases](https://github.com/termux/termux-app/releases). Build Google Play berasal dari repositori terpisah dengan *signing key* berbeda, jadi jangan mencampur sumber Termux dan add-on-nya.

### A. Install paket sistem
```bash
pkg update && pkg upgrade -y && pkg install -y git nodejs-lts ffmpeg imagemagick python python-yt-dlp nano
```

*(Opsional)* Jika ingin memakai gambar menu dari penyimpanan HP (folder Download), jalankan sekali lalu izinkan akses penyimpanan:
```bash
termux-setup-storage
```

### B. Clone & install dependency bot
```bash
git clone https://github.com/zyoleina/rappbot-wa.git && cd rappbot-wa && npm install --legacy-peer-deps
```

> Flag `--legacy-peer-deps` digunakan untuk menghindari konflik *peer dependency* pada `jimp`.

### C. Jalankan pertama kali (wajib lewat `npm start`)
```bash
npm start
```
Ikuti wizard di layar (Nomor Owner, Nama Bot, Gambar Menu), lalu lanjutkan pairing WhatsApp. Jika memakai gambar lokal di HP setelah menjalankan `termux-setup-storage`, isi path seperti:
```text
~/storage/downloads/menu.jpg
```

### D. Jalankan di background dengan PM2 (opsional)
Setelah `.env` terbentuk dan pairing WhatsApp berhasil, tekan `Ctrl+C`, lalu jalankan:
```bash
npm install -g pm2 && pm2 start ecosystem.config.js && pm2 save
```

Cek log & restart cepat:
```bash
pm2 logs
pm2 restart all
```

### E. Supaya Termux tidak dimatikan Android
1. Aktifkan wake-lock:
   ```bash
   termux-wake-lock
   ```
2. Di **Pengaturan Android → Aplikasi → Termux → Baterai**, pilih **Unrestricted / Tidak dibatasi** (cek panduan merek HP masing-masing di [dontkillmyapp.com](https://dontkillmyapp.com/)).
3. *(Opsional, Android 12+)* Jika Termux masih sering mati mendadak oleh *Phantom Process Killer*, aktifkan **Wireless debugging**, install `android-tools` (`pkg install -y android-tools`), lakukan `adb pair` & `adb connect` ke `127.0.0.1:<port>`, lalu jalankan:
   ```bash
   adb shell "settings put global settings_enable_monitor_phantom_procs false"
   ```

---

## 2. Instalasi di Windows (PowerShell)

### A. Install prasyarat lewat WinGet
```powershell
winget install -e --id Git.Git
winget install -e --id OpenJS.NodeJS.LTS
winget install -e --id Gyan.FFmpeg
winget install -e --id ImageMagick.ImageMagick
winget install -e --id yt-dlp.yt-dlp
```

**Tutup dan buka ulang PowerShell** supaya `PATH` ter-refresh, lalu cek semua binary sudah terbaca:
```powershell
node -v; yt-dlp --version; ffmpeg -version; ffprobe -version; magick -version
```

### B. Clone, install & jalankan
```powershell
git clone https://github.com/zyoleina/rappbot-wa.git
cd rappbot-wa
npm install --legacy-peer-deps
npm start
```

*(Opsional)* Setelah `.env` dan pairing beres, tekan `Ctrl+C` lalu pindah ke PM2:
```powershell
npm install -g pm2
pm2 start ecosystem.config.js
pm2 save
```

---

## 3. Instalasi di Linux / VPS (Ubuntu / Debian)

### A. Install prasyarat & Node.js LTS
```bash
sudo apt update && sudo apt install -y git ffmpeg imagemagick python3 curl wget nano
curl -fsSL https://deb.nodesource.com/setup_lts.x -o nodesource_setup.sh && sudo -E bash nodesource_setup.sh && sudo apt install -y nodejs && rm -f nodesource_setup.sh
sudo wget https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp -O /usr/local/bin/yt-dlp && sudo chmod a+rx /usr/local/bin/yt-dlp
```

### B. Clone, install & jalankan
```bash
git clone https://github.com/zyoleina/rappbot-wa.git && cd rappbot-wa && npm install --legacy-peer-deps && npm start
```

Setelah pairing selesai, tekan `Ctrl+C` lalu jalankan dengan PM2:
```bash
npm install -g pm2 && pm2 start ecosystem.config.js && pm2 save
```

---

## Cara Atur & Edit `.env` (Termasuk di HP)

Untuk pemakaian normal, **kamu tidak perlu mengedit `.env` secara manual** — cukup jalankan `npm start` dan ikuti wizard.

Jika nanti ingin mengubah konfigurasi:

- **Opsi 1 — Paling cepat (ulang wizard):**
  Hapus `.env` lalu jalankan ulang bot:
  ```bash
  rm .env && npm start
  ```
  > *Catatan:* cara ini mereset `.env` kembali ke template `.env.example`, jadi pakai opsi ini hanya jika belum mengubah variabel lain secara manual.

- **Opsi 2 — Edit langsung di Termux (`nano`):**
  ```bash
  nano .env
  ```
  Simpan perubahan dengan **`Ctrl+O` → `Enter`**, keluar dengan **`Ctrl+X`**, lalu restart bot (`Ctrl+C` lalu `npm start`, atau `pm2 restart all`).

- **Opsi 3 — Edit pakai aplikasi editor teks di HP (tanpa ribet di terminal):**
  Pastikan sudah pernah menjalankan `termux-setup-storage`, salin `.env` ke folder Download tanpa awalan titik supaya tidak tersembunyi di file manager:
  ```bash
  cp .env ~/storage/downloads/rappbot.env
  ```
  Edit file `rappbot.env` di aplikasi editor teks HP, simpan, lalu kembalikan ke folder bot dan restart:
  ```bash
  cp ~/storage/downloads/rappbot.env .env && pm2 restart all
  ```

Beberapa variabel yang diatur wizard antara lain `OWNER_NUMBER`, `BOT_DISPLAY_NAME`, `MENU_IMAGE_URL`, dan `MENU_IMAGE_PATH` (prefix command memakai `BOT_PREFIX`, default `.`, agar tidak bentrok dengan `$PREFIX` bawaan Termux). Cek file `.env.example` di repo untuk daftar lengkap variabel yang tersedia.

---

## Update & Test

### Update bot
```bash
git pull && npm install --legacy-peer-deps
```

Jika memakai PM2, restart setelah update:
```bash
pm2 restart all
```

### Update `yt-dlp` (kalau `.lagu` gagal / jatuh ke preview 30 detik)
- **Termux:** `pkg update && pkg upgrade -y` *(paket `python-yt-dlp` tidak memakai `yt-dlp -U`)*
- **Windows:** `winget upgrade --source winget --id yt-dlp.yt-dlp`
- **Linux binary:** `sudo yt-dlp -U`

### Jalankan unit test
```bash
node --test tests/core.test.js tests/services.test.js tests/commands.test.js tests/parity.test.js
```

---

## Struktur Proyek & Perintah Utama

```text
├── assets/          # Font & aset media
├── scripts/         # Script tambahan opsional (yamnet_check.py, yamnet.tflite)
├── src/
│   ├── commands/    # ai_info, confess, download, fun, group, media, menu, owner
│   ├── core/        # db, group, limiter, quota
│   └── services/    # media, trap
├── tests/           # Unit test node:test
├── config.js        # Konfigurasi dinamis & helper setup wizard
├── ecosystem.config.js
├── index.js         # Entry point & setup wizard
└── .env.example     # Template environment variable
```

Contoh perintah bot: `.menu`, `.allmenu`, `.info`, `.owner`, `.lagu`, `.yt`, `.ytmp3`, `.setlog`.

---

## Catatan

- **Privasi:** Jangan pernah meng-upload file `.env` atau folder `data/` (keduanya sudah masuk `.gitignore`).
- **Python opsional:** Script tambahan `scripts/yamnet_check.py` memerlukan dependensi Python ekstra; tanpa itu fitur utama bot (`node`, `ffmpeg`, `ImageMagick`, `yt-dlp`) tetap berjalan.
- **Pengembangan:** Sebagian proses pengembangan (refactoring, debugging, dan dokumentasi) dibantu oleh AI.
- **Lisensi:** [GPL-3.0](LICENSE) — Base by [zyoleina](https://github.com/zyoleina).
