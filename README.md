# Sailox Panel v2

Panel web untuk bot Sailox (Etherveo/sailox-bot), dibangun dari prototipe
Claude (27 file, data mock) yang disambungkan ke backend beneran.
Full JavaScript (Node.js bawaan, **tanpa dependensi tambahan**).

Desain (dark, biru #3b82f6, mobile-first, file terpisah) dipertahankan
persis seperti prototipe yang disetujui Veo. Satu server: bot Sailox.

## Halaman

| Halaman | Isi (beneran) |
| --- | --- |
| `login.html` | Masuk dengan **username + password** (login per-user, bukan 1 token). Bila belum ada user sama sekali, tampil alur **Setup admin pertama** (token panel lama sekali saja → pilih username + password admin) |
| `index.html` | Dashboard: 1 server + VPS (RAM/swap/disk/CPU) + banner peringatan RAM (bot > 1 GB atau swap terisi). User biasa dengan tepat 1 bot langsung diarahkan ke console bot-nya |
| `console.html` | Log bot (dari log pm2), grafik RAM/CPU 2 menit, tombol Start/Stop/Restart/Kill, kirim perintah, Update dari GitHub |
| `files.html` | File manager di dalam folder bot (edit teks, upload, ganti nama, hapus) |
| `backups.html` | Buat / unduh / hapus backup (tar.gz). Restore menyusul |
| `settings.html` | Nama tampil, batas peringatan RAM/swap, **ganti password**, **manajemen pengguna (admin saja)**, info SFTP, Reinstall |

## Auth & authorization (2026-12-05, dibangun Ryn; Eriri: UI + monitoring multi-bot + bridge)

Login per-user — **bukan** 1 token untuk semua bot (model lama itu jelek
untuk multi-bot: siapa pun yang pegang token bisa akses semua bot).

- **User store:** `users.json` di folder panel (chmod 600, gitignored) —
  `{id, username, passwordHash (scrypt), role: admin|user, bots: [botIds], createdAt}`.
  Password TIDAK PERNAH disimpan/dilog plaintext. Hash tidak pernah
  dikirim ke API mana pun.
- **Session:** `sessions.json` (chmod 600, gitignored, persisten — session
  tidak hilang saat panel restart). Cookie HttpOnly + Secure + SameSite=Lax,
  Path=/, Max-Age 7 hari. Logout menghancurkan session + menghapus cookie.
- **Peran:** admin melihat semua bot; user biasa hanya bot yang ditetapkan
  ke mereka (request ke bot lain → 403). Bot saat ini: `sailox-bot`
  (Velaryna). Bot kedua (Shizu) ditambahkan Eriri ke `botRegistry()`
  di `panel.js`; admin tinggal menetapkan bot itu ke user Shizu.
- **Landing:** admin → dashboard; user 1 bot → console bot-nya; user 0 bot →
  pesan "belum ada bot yang ditetapkan, hubungi admin"; user >1 bot → dashboard.
- **CSRF:** request POST/PUT/DELETE wajib header `X-CSRF-Token` (diterbitkan
  bersama session) + Origin cocok dengan origin panel sendiri.
- **Rate limit login (kunci: IP + User-Agent — BUKAN per-username):**
  maks 5 gagal per 15 menit per (IP+UA), lalu 429 + header `Retry-After`.
  IP dari `CF-Connecting-IP` / `X-Forwarded-For` / socket; User-Agent dari
  header `User-Agent` ("unknown" bila kosong). Username yang dicoba HANYA
  konteks di log, tidak pernah jadi kunci limit/blokir.
- **Hard block (spam berat):** (IP+UA) yang mencapai 20 gagal dalam 1 jam
  ATAU memicu soft limit (429) 3x dalam 1 jam langsung masuk blocklist
  persisten `blocked.json` (chmod 600, gitignored, 24 jam) — dan SEMUA
  request dari (IP+UA) itu dijawab 403 (termasuk halaman login + semua API).
  Login berhasil menghapus counter kegagalan (IP+UA) itu, TAPI tidak membuka
  hard block (hanya kedaluwarsa 24 jam atau admin). Admin melihat daftar
  blokir + membuka manual di **Settings → IP yang diblokir**. Setiap
  percobaan login gagal dicatat ke Log Panel (timestamp, IP, User-Agent,
  username sebagai konteks, hasil) — password tidak pernah dicatat.
- **Setup satu kali (anti-lockout):** selama belum ada user, token lama
  (`.panel-token`) TETAP berlaku + halaman login menampilkan alur setup.
  Begitu admin pertama dibuat, token lama **pensiun** untuk login/API
  (file `.panel-token` tetap disimpan untuk recovery — JANGAN dihapus).
- **Manajemen user (admin, di Settings):** daftar user, buat user (username
  + password awal + peran + bot), ubah daftar bot user, hapus user (tidak
  boleh hapus admin terakhir / hapus diri sendiri), reset password user.
  User bisa ganti password sendiri (wajib password lama). Ganti/reset
  password mencabut semua session lain akun itu.
- **`users.json` / `sessions.json` / `blocked.json` TIDAK PERNAH** di-commit,
  di-backup, atau diekspos lewat file manager (diblokir) maupun API apa pun.
  Event auth (login berhasil/gagal, user dibuat/dihapus, password diganti,
  rate-limit, blokir/dibuka blokir) dicatat ke Log Panel (tanpa password/token).

## Backend (`panel.js`)

Endpoint (semua butuh session valid, kecuali yang ditandai publik):

- `GET /api/auth/status` — **publik**: apakah panel masih butuh setup admin pertama
- `POST /api/auth/setup` `{token, username, password, confirmPassword}` — **publik, hanya bila belum ada user**: buat admin pertama, token lama langsung pensiun
- `POST /api/auth/login` `{username, password}` — **publik**: buat session (cookie) + kembalikan `{user, csrf, redirect}`
- `POST /api/auth/logout` — hancurkan session + hapus cookie
- `GET /api/auth/me` — user login + daftar bot + token CSRF
- `POST /api/auth/change-password` `{oldPassword, newPassword}` — ganti password sendiri
- `POST /api/auth/reset-password` `{userId, newPassword}` — admin saja
- `GET /api/users` · `POST /api/users` · `PATCH /api/users/:id` · `DELETE /api/users/:id` — admin saja
- `GET /api/blocks` · `POST /api/blocks/unblock` `{key}` — admin saja (daftar blokir login + buka blokir manual)
- `GET /api/status?bot=` — bot (running/pid/managed/uptime/node/pm2Args/health) + server (RAM/swap/disk/CPU/tren) + daftar bot yang bisa diakses
- `GET /api/bot-logs?bot=` — ekor log pm2 bot (out+err, kronologis)
- `POST /api/stop` — SIGTERM (pm2 menghidupkan lagi)
- `POST /api/restart` — SIGTERM lalu tunggu pid baru dari pm2 (AMAN untuk bot eksternal); bila bot mati, sama dengan Start
- `POST /api/kill` — SIGKILL (pm2 menghidupkan lagi)
- `POST /api/start` — hidupkan bot lewat pm2 (`pm2 restart`); ditolak bila bot sudah berjalan
- `POST /api/command` `{text, botId}` — perintah dijalankan bot sebagai owner lewat jembatan lokal (bridge 'cmd'); butuh saklar bridge menyala. Balasan ditangkap dari outbox. Perintah + balasan juga terkirim ke DM WhatsApp owner (penanda `[tes Ryn]`).
- `POST /api/jobs` `{kind: update|reinstall|backup, botId}` + `GET /api/jobs/:id` — job latar (polling)
- `GET /api/files?path=&bot=` · `GET /api/files/content?path=&bot=` · `POST /api/files/write|upload|rename|delete` `{..., botId}`
- `GET /api/backups?bot=` · `DELETE /api/backups/:id?bot=` · `GET /api/backups/:id/download?bot=`

## Aturan keras

- **pm2 tetap bos, panel tetap dashboard.** Panel mengadopsi bot eksternal
  dan tidak pernah menjalankan bot sendiri bila ada bot eksternal.
- **Watchdog TETAP OFF** (keputusan Veo 2026-12-05). Tidak ada tombolnya di UI.
- **Panel hanya di 127.0.0.1:8787.** Akses publik hanya lewat Cloudflare
  Tunnel (`https://panel.sailox.my.id`). Jangan ubah `PANEL_HOST`.
- **Token lama (`.panel-token`) pensiun begitu admin pertama dibuat.**
  Token hidup di `.panel-token` di VPS (chmod 600) — JANGAN dihapus
  (untuk recovery) dan JANGAN ditulis ke file repo/frontend/log.
  Session login memakai cookie (HttpOnly + Secure + SameSite=Lax, 7 hari);
  frontend tidak menyimpan password/token apa pun di localStorage.
- **File manager hanya di dalam `BOT_DIR`.** Tidak bisa membuka:
  `sessions/`, `bots/`, `.git/`, `node_modules/`, `config.js`, `.env*`,
  `universal.local.json`, `users.json`, `sessions.json`, `blocked.json`, `.panel-token`,
  lockfile. Symlink yang keluar dari `BOT_DIR` ditolak.
- **Backup (tar.gz)** mengecualikan `sessions/`, `bots/`, `node_modules/`,
  `tmp/`, `src/downloads/`, `users.json`, `sessions.json`, `blocked.json`, `.panel-token`,
  lockfile. Folder: `~/backups/panel/` (di luar repo).
- **Update dari GitHub: fast-forward saja.** Ditolak bila tree VPS kotor
  (ada editan lokal) atau pull bukan fast-forward. Backup dibuat dulu.
- **Jangan suntik stdin ke proses pm2.** Console input hanya lewat bridge.

## Deploy (VPS, sebagai dailox)

Edit di VM (`~/workspace/00_Projects/Bots/sailox-panel/`), lalu tar-push
`panel.js` + `public/` ke `/home/dailox/apps/bots/sailox-panel/` dan
`pm2 restart sailox-panel`. Jangan restart bot saat deploy panel.
Jalankan panel via `run-vps.sh` (BOT_DIR, PANEL_HOST=127.0.0.1,
PANEL_TOKEN dari `.panel-token`, source nvm). Backup v1 tersimpan di
`/home/dailox/backups/panel-v1-before-v2-20261205.tar.gz` (VPS).

## Pengaturan (environment variable)

| Variabel | Default | Fungsi |
| --- | --- | --- |
| `PANEL_PORT` | `8787` | Port panel |
| `PANEL_HOST` | `127.0.0.1` | Alamat bind panel |
| `PANEL_TOKEN` | kosong | Token akses panel (wajib) |
| `BOT_DIR` | folder induk panel | Folder sailox-bot |
| `BOT_HEALTH_PORT` | `3000` | Port health-check bot |
| `HEALTH_TOKEN` | kosong | Token health bot |
| `PANEL_BACKUPS_DIR` | `~/backups/panel` | Folder backup panel |
| `BOT_NAME` | `sailox-bot` | Nama proses pm2 bot |
