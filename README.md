# WhatsApp Bot (Modular Baileys)

Bot WhatsApp modular berbasis `@whiskeysockets/baileys` (CommonJS) yang dirancang ringan untuk dijalankan di **Termux (Android)** maupun **Linux/VPS (PM2)**. Seluruh konfigurasi dipisahkan melalui `.env`, penyimpanan database menggunakan penulisan atomik (`data/database.json`), dan seluruh command dikelola melalui registry `Map` terpusat.

## Ringkasan Fitur

- **Moderasi & Keamanan Grup**
  - **Anti-Trap Audio 3 Lapis**: deteksi sidik jari hash PCM (`trapHashes`), klasifikasi AI opsional Layer 2 menggunakan YAMNet (`scripts/yamnet_check.py` + `scripts/yamnet.tflite`), dan analisis akustik PCM 20ms (earrape, jumpscare, pola vokal berulang) dengan **bypass Voice Note (`ptt: true`)** agar VN biasa tidak ikut dipindai.
  - **Anti-Delete** (`protocolMessage`), **Anti-Toxic** per grup, **Blacklist Grup** (auto-leave permanen), **Blacklist User** (PN + `@lid`), serta rate-limiter per chat (`15 pesan/menit`) dan antrean CPU untuk proses berat.
  - Resolusi identitas Multi-Device `@lid` ↔ nomor telepon (PN) untuk validasi admin grup dan perintah `.kick`, `.tagall`, `.hidetag`.
- **Media & Stiker**
  - `.brat` (engine **ImageMagick MVG v3** dengan pengukuran lebar kata, word-justify, auto-fit, Gaussian blur dinamis, serta flag warna putih / `-g` hijau / `-b` hitam).
  - `.s` / `.sticker` (foto & video hingga 20fps), `.smeme` (teks atas/bawah via FFmpeg `drawtext` + `assets/meme.ttf`), `.saudio` (stiker bersuara 2 langkah foto/stiker + audio atau langsung dari video), `.toimg`, `.hd`, `.removebg` / `.rbg`, dan `.leak` / `.wow` / `.rvo` (view-once, khusus Premium/Owner).
- **Downloader & Musik**
  - `.tt` / `.tiktok`, `.ttmp3`, `.yt` / `.ytmp4` (maks. 480p), `.ytmp3` / `.yta`, dan `.lagu` / `.play` / `.deezer`.
- **AI, Informasi & Utilitas**
  - `.ai` / `.chatgpt`, `.lirik`, `.ping`, `.info`, `.myid`, `.menu`, `.allmenu`, `.instruksi`, `.limit`, dan `.owner`.
- **Confess / Anonim (PM, Khusus Premium)**
  - `.confess` / `.anonim` / `.menfess`, `.balas` (mendukung reply langsung di PM), `.stop`, `.block`, `.tolakanonim`, dan `.lapor`.
- **Hiburan**
  - `.meme`, `.waifu`, `.quote`, `.khodam`, `.jodoh` (murni acak), serta kuis `.tebak` / `.jawab`.
- **Manajemen Owner**
  - `.setlog`, `.update`, `.private`, `.antidel`, `.antitrap`, `.antitoxic`, `.blgc` / `.unblgc` / `.listblgc`, `.bl` / `.unbl` / `.listbl`, `.addtrap` / `.deltrap` / `.testtrap`, `.resetwarn`, `.resetlimit`, serta manajemen `.addowner`/`.delowner`/`.listowner` dan `.addpremium`/`.delpremium`/`.listpremium`.

## Dependensi Sistem

- **Wajib**:
  - **Node.js** (disarankan v18+ atau v20+) dan `npm`
  - **FFmpeg** (`ffmpeg`) — untuk konversi stiker, audio sticker, ekstraksi PCM, dan `.hd`/`.smeme`/`.ttmp3`
  - **ImageMagick** (`magick`) — untuk engine `.brat` MVG v3
  - **yt-dlp** (`yt-dlp`) — untuk fitur `.yt`, `.ytmp3`, dan `.lagu`
- **Opsional (Layer 2 AI Trap Detector)**:
  - **Python 3** (`python3`) dengan `numpy` dan salah satu runtime TFLite (`ai-edge-litert`, `tflite-runtime`, atau `tensorflow`) untuk menjalankan `scripts/yamnet_check.py` bersama model `scripts/yamnet.tflite`. Jika Python atau dependensi TFLite tidak tersedia, bot otomatis jatuh kembali ke analisis akustik PCM (Layer 3).
- **Aset Font Lokal**:
  - `assets/fonts/LiberationSansNarrow-Regular.ttf` (font utama `.brat`)
  - `assets/meme.ttf` (font utama `.smeme`)

## Instalasi Cepat (`git clone`) & Setup `.env`

> **Wizard Setup Otomatis**: Saat pertama kali menjalankan `npm start` di terminal interaktif (TTY) tanpa `.env` atau saat `OWNER_NUMBER` masih kosong/placeholder, bot otomatis menampilkan wizard interaktif untuk mengisi **Nomor Owner WA**, **Nama Bot**, dan **Gambar Menu** (URL `https://...` atau path file lokal) lalu menyimpannya ke `.env` sebelum terhubung ke WhatsApp. Untuk server headless / **VPS (PM2)**, edit `.env` secara manual tetap didukung penuh (wizard dilewati otomatis pada sesi non-TTY).

### 1. Konfigurasi Lingkungan (`.env`)

Salin berkas contoh dan sesuaikan nilainya:

```bash
cp .env.example .env
```

Variabel utama di `.env`:

- `OWNER_NUMBER` *(wajib)*: nomor WhatsApp Owner dengan kode negara tanpa `+` atau spasi (contoh: `6281234567890`).
- `BOT_NUMBER` *(opsional)*: nomor WA bot untuk pairing code otomatis (jika kosong, bot membaca sesi di `AUTH_DIR` atau meminta input terminal saat pertama kali jalan).
- `PREFIX`, `BOT_DISPLAY_NAME`, `STICKER_PACK`, `STICKER_AUTHOR`: identitas bot dan metadata EXIF stiker.
- `DATA_DIR=./data`, `AUTH_DIR=./data/auth_info`, `TMP_DIR=./tmp`: direktori penyimpanan runtime.
- `MAX_FREE_QUOTA`, `MAX_PREMIUM_QUOTA`, `MAX_FREE_YT`, `MAX_PREMIUM_YT`, `MAX_FREE_SAUDIO`, `MAX_PREMIUM_SAUDIO`: batas kuota harian per kasta.
- `MENU_IMAGE_PATH`, `MENU_IMAGE_URL`, `REMOVEBG_API_KEY`, `PYTHON_BIN`, `DEBUG_KEY`: konfigurasi opsional.

### 2. Instalasi di Windows (PowerShell + `winget`)

```powershell
# Instal dependensi sistem
winget install -e --id OpenJS.NodeJS.LTS
winget install -e --id Gyan.FFmpeg
winget install -e --id ImageMagick.ImageMagick
winget install -e --id yt-dlp.yt-dlp
# Opsional (Layer 2 AI YAMNet):
# winget install -e --id Python.Python.3.12

# Clone & jalankan bot (buka ulang PowerShell setelah winget agar PATH aktif)
git clone <url-repo-ini> wa-bot
cd wa-bot
npm install
Copy-Item .env.example .env
notepad .env
npm start
```

> Di Windows, `src/services/trap.js` otomatis jatuh kembali dari `python3` ke `python` (atau Anda dapat mengatur `PYTHON_BIN=python` di `.env`). Jika Python/TFLite tidak terpasang, deteksi trap tetap berjalan dengan Layer 3 analisis akustik PCM.

### 3. Instalasi di Termux (Android)

```bash
pkg update && pkg upgrade -y
pkg install -y git nodejs-lts ffmpeg imagemagick python yt-dlp

git clone <url-repo-ini> wa-bot
cd wa-bot
npm install
cp .env.example .env
nano .env

npm start
```

> Untuk mengaktifkan Layer 2 YAMNet di Termux secara opsional, instal `numpy` dan runtime TFLite Python yang kompatibel dengan arsitektur perangkat.

### 4. Instalasi di Linux / VPS (dengan PM2)

```bash
sudo apt update
sudo apt install -y git ffmpeg imagemagick python3 yt-dlp

git clone <url-repo-ini> wa-bot
cd wa-bot
npm install
cp .env.example .env
nano .env

# Jalankan langsung untuk pairing pertama kali:
npm start

# Setelah sesi tersimpan di data/auth_info, jalankan via PM2:
npm install -g pm2
pm2 start ecosystem.config.js
pm2 save
```

`ecosystem.config.js` sudah diarahkan ke entrypoint `index.js` dengan `stop_exit_codes: [2]` agar PM2 berhenti otomatis jika sesi WhatsApp di-logout atau diblokir (`403`/`440`).

### 5. Kustomisasi Nama & Gambar Bot

Pengguna yang melakukan `git clone` dapat mengganti identitas instansinya sepenuhnya melalui `.env`:

- `BOT_DISPLAY_NAME`: mengubah nama tampilan bot di `.menu`, `.owner`, `.setlog`, `.update`, dan default author stiker.
- **Gambar Header `.menu`** (urutan prioritas otomatis):
  1. `MENU_IMAGE_PATH` (contoh: `assets/menu.jpg`) — dipakai lebih dulu jika diisi dan berkas lokalnya ditemukan.
  2. `MENU_IMAGE_URL` — dipakai sebagai cadangan jika `MENU_IMAGE_PATH` kosong/tidak ada dan URL HTTPS valid.
  3. Jika keduanya kosong atau berkas tidak ditemukan, `.menu` tetap tampil bersih dalam mode teks tanpa error.
- **Kredit & Lisensi (GPLv3)**: Kredit penulis asli (`zyoleina`) dan tautan repositori pada footer/tampilan bawaan serta berkas `LICENSE` wajib dipertahankan saat mendistribusikan ulang atau mempublikasikan fork sesuai ketentuan **GNU GPLv3**.

### 6. Migrasi dari Versi Lama (`database.json` & `auth_info/`)

Jika sebelumnya menjalankan versi monolitik lama yang menyimpan data di root proyek, pindahkan berkas sesi dan database ke direktori `data/` sebelum menjalankan `npm start`:

```bash
mkdir -p data
[ -f database.json ] && mv database.json data/database.json
[ -d auth_info ] && mv auth_info data/auth_info
```

Pastikan `DATA_DIR=./data` dan `AUTH_DIR=./data/auth_info` di `.env` sesuai dengan lokasi tersebut.

## Pengujian (Unit & Parity Tests)

Pengujian menggunakan runner bawaan Node.js (`node:test`) tanpa dependensi tambahan:

```bash
node --test tests/core.test.js tests/services.test.js tests/commands.test.js tests/parity.test.js
```

## Struktur Direktori

```text
wa-bot/
├── index.js                         # Entrypoint utama, Baileys socket, router pesan, timer & shutdown
├── config.js                        # Loader konfigurasi .env & path lintas-OS
├── ecosystem.config.js              # Konfigurasi proses PM2 (script: index.js)
├── package.json
├── .env.example                     # Template konfigurasi lingkungan
├── .gitignore
├── assets/
│   ├── meme.ttf                     # Font stiker meme (.smeme)
│   └── fonts/
│       └── LiberationSansNarrow-Regular.ttf  # Font stiker brat (.brat)
├── scripts/
│   ├── yamnet_check.py              # Klasifikasi audio trap opsional (Layer 2 AI)
│   └── yamnet.tflite                # Model TFLite YAMNet
├── src/
│   ├── core/
│   │   ├── db.js                    # Database JSON atomik, debounce saveDB & flushDB
│   │   ├── quota.js                 # Kuota harian, cooldown & refund idempoten
│   │   ├── group.js                 # Metadata grup, cache & resolusi @lid <-> PN
│   │   └── limiter.js               # Rate limiter per chat, antrean CPU, timeout & logger
│   ├── services/
│   │   ├── trap.js                  # Detektor trap audio 3 lapis & eksekusi sanksi
│   │   └── media.js                 # FFmpeg/WebP/EXIF, sesi .saudio & renderer .brat MVG v3
│   └── commands/
│       ├── index.js                 # Registry command berbasis Map (fail-fast anti-duplikat)
│       ├── owner.js                 # Manajemen bot, blacklist, trap & role
│       ├── group.js                 # Perintah admin grup (kick, tagall, hidetag)
│       ├── media.js                 # Stiker, brat, smeme, saudio, hd, removebg, leak
│       ├── download.js              # TikTok, YouTube & pencarian lagu Deezer
│       ├── ai_info.js               # AI, lirik, ping, info & myid
│       ├── confess.js               # Pesan anonim 2 arah, blokir & laporan
│       ├── fun.js                   # Meme, waifu, quote, khodam, jodoh & kuis tebak
│       └── menu.js                  # Menu interaktif, allmenu, instruksi, limit & owner
└── tests/
    ├── core.test.js
    ├── services.test.js
    ├── commands.test.js
    └── parity.test.js
```

## Disclaimer

- **Otomasi WhatsApp Tidak Resmi**: Proyek ini menggunakan pustaka pihak ketiga (`@whiskeysockets/baileys`) dan tidak berafiliasi dengan WhatsApp maupun Meta. Penggunaan bot tidak resmi memiliki risiko pembatasan sementara hingga pemblokiran permanen akun WhatsApp. Gunakan nomor khusus bot dan jangan gunakan untuk spam.
- **Privasi & Fitur Moderasi**: Bot ini menyertakan fitur moderasi dan inspeksi pesan seperti Anti-Delete, deteksi audio trap, serta `.leak` (membuka media sekali lihat / view-once). Pengelola bot bertanggung jawab penuh untuk mematuhi hukum yang berlaku, menjaga privasi pengguna, dan memberitahu anggota grup tempat bot diaktifkan.

## Lisensi

Hak Cipta © 2026 Raffasya Tsaqif A. / zyoleina.

Proyek ini dilisensikan di bawah **GNU General Public License v3.0 (GPL-3.0-only)**. Lihat berkas [LICENSE](LICENSE) untuk teks lisensi lengkap.

### Aset Pihak Ketiga

- `scripts/yamnet.tflite`: Model audio **YAMNet**, dilisensikan di bawah **Apache License 2.0**.
- `assets/fonts/LiberationSansNarrow-Regular.ttf`: **Liberation Fonts 1**, dilisensikan di bawah **modified GPL** (GPL dengan pengecualian font).
- `assets/meme.ttf`: Aset font yang disediakan oleh pengguna (*user-provided*) — periksa asal dan ketentuan lisensi berkas ini sebelum mendistribusikan ulang repositori secara publik.
