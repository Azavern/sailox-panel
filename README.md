# Sailox Panel v2

Panel web untuk bot Sailox (Etherveo/sailox-bot), dibangun dari prototipe
Claude (27 file, data mock) yang disambungkan ke backend beneran.
Full JavaScript (Node.js bawaan, **tanpa dependensi tambahan**).

Desain (dark, biru #3b82f6, mobile-first, file terpisah) dipertahankan
seperti prototipe yang disetujui Veo. Registry persisten dan jalur baca per bot
tersedia pada Tahap 1. Tahap 2A membuka kendali daya target registry sesuai
proteksi. Tahap 2B mengisolasi file, bridge, cleanup, backup, dan job per bot;
Tahap 4 menambah preflight Start Myties dan kartu pairing berizin; Tahap 3 menyediakan create/adopsi dan konfigurasi awal bot mati; update/reinstall tetap terkunci sampai Tahap 6.
Kontrak terbaru, override tes, dan batas tahap: [docs/multibot-contract.md](docs/multibot-contract.md).

## Halaman

| Halaman | Isi (beneran) |
| --- | --- |
| `login.html` | Masuk dengan **username + password** (login per-user, bukan 1 token). Bila belum ada user sama sekali, tampil alur **Setup admin pertama** (token panel lama sekali saja → pilih username + password admin) |
| `index.html` | Dashboard: 1 server + VPS (RAM/swap/disk/CPU) + banner peringatan RAM (bot > 1 GB atau swap terisi). User biasa dengan tepat 1 bot langsung diarahkan ke console bot-nya |
| `console.html` | Log bot (dari log pm2), grafik RAM/CPU 2 menit, tombol Start/Stop/Restart/Kill, kirim perintah, Update dari GitHub |
| `files.html` | File manager di dalam folder bot (edit teks, upload, ganti nama, hapus) |
| `backups.html` | Buat / unduh / hapus backup (tar.gz). Restore menyusul |
| `create.html` | Wizard admin: sumber disetujui/adopsi → nomor → atur fitur → tinjau dan simpan. Bot tetap mati |
| `config.html#id` | Konfigurasi awal admin untuk bot mati tanpa data/sesi runtime; field belum terverifikasi terkunci |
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
  (Velaryna). Daftar bot dibaca dari registry privat `data/bots.json`;
  create/adopsi tersedia khusus admin pada Tahap 3.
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
- `GET /api/bots` — daftar bot dari registry, tersaring assignment
- `GET /api/logs` — log panel global, admin saja
- `POST /api/auth/change-password` `{oldPassword, newPassword}` — ganti password sendiri
- `POST /api/auth/reset-password` `{userId, newPassword}` — admin saja
- `GET /api/users` · `POST /api/users` · `PATCH /api/users/:id` · `DELETE /api/users/:id` — admin saja
- `GET /api/blocks` · `POST /api/blocks/unblock` `{key}` — admin saja (daftar blokir login + buka blokir manual)
- `GET /api/status?bot=` — bot (running/pid/managed/uptime/node/pm2Args/health) + server (RAM/swap/disk/CPU/tren) + daftar bot yang bisa diakses
- `GET /api/bot-logs?bot=` — ekor log pm2 bot (out+err, kronologis)
- `POST /api/stop` — PM2 stop target terverifikasi; tetap berhenti sampai Start
- `POST /api/restart` — PM2 stop, tunggu shutdown, lalu Start target yang sama
- `POST /api/kill` — SIGKILL via PM2 ID terverifikasi; `confirmed: true` wajib; PM2 dapat menyalakan lagi
- `POST /api/start` — daftar PM2 pertama atau start stopped; sudah hidup menjawab “Bot sudah berjalan”
- `POST /api/command` `{text, botId}` — perintah dijalankan bot sebagai owner lewat jembatan lokal (bridge 'cmd'); butuh saklar bridge menyala. Balasan ditangkap dari outbox. Perintah + balasan juga terkirim ke DM WhatsApp owner (penanda `[tes Ryn]`).
- `POST /api/jobs` `{kind: backup, botId}` + `GET /api/jobs/:id?bot=` — job terikat bot/actor/revisi; update/reinstall ditolak 403 sampai Tahap 6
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
- **File manager terikat root registry target.** Traversal, semua symlink,
  rahasia/config/database mentah, sesi/auth, private/bridge, repo/dependensi,
  dan direktori induk yang mencakup subtree terlindungi ditolak. Mutasi admin saja.
- **Backup unduhan hanya metadata tersaring dan manifest**, belum kode/aset/database.
  Folder: `~/backups/panel/<botId>/`; manifest mengikat botId dan hash arsip.
  Backup ini tidak menyimpan login WhatsApp atau kunci rahasia.
  Backup Sailox lama tetap ada, dikarantina untuk admin; tidak dihapus.
- **Bridge dan log bot berizin khusus.** Admin atau capability eksplisit per bot
  (`bridge`/`logs`) dengan assignment aktif. User biasa tidak otomatis mendapatnya.
  Bridge tidak diaktifkan otomatis; log panel global admin saja.
- **Cleanup bot terpisah host.** Hanya tmp regular file >24 jam saat bot berhenti;
  file baru, direktori, sesi/config, dan file aktif dipertahankan. Tidak ada aksi cache kernel.
- **Update/reinstall ditutup sampai Tahap 6.** Jalur global lama dihapus.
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
| `PANEL_DATA_DIR` | folder panel | Lokasi users/sessions/blocked; registry di subfolder data |
| `PANEL_BOT_ROOT` | `BOT_DIR` | Override root bot lama untuk tes/migrasi |
| `PANEL_PM2_COMMAND` | `pm2` | Executable mock pada tes |
| `PANEL_PROC_ROOT` | `/proc` | Pohon proses sintetis pada tes |
| `PANEL_PORT` | `8787` | Port panel |
| `PANEL_HOST` | `127.0.0.1` | Alamat bind panel |
| `PANEL_TOKEN` | kosong | Token akses panel (wajib) |
| `BOT_DIR` | folder induk panel | Folder sailox-bot |
| `BOT_HEALTH_PORT` | `3000` | Port health-check bot |
| `HEALTH_TOKEN` | kosong | Token health bot |
| `PANEL_BACKUPS_DIR` | `~/backups/panel` | Folder backup panel |
| `BOT_NAME` | `sailox-bot` | Nama proses pm2 bot |

## Persiapan bot — Tahap 3

Jalur bawaan **Buat bot → Adopsi Myties** memakai profil folder yang telah disiapkan operator. Menjalankan panel tidak mengakses folder tersebut; tombol persiapan memeriksa package, example, dependensi dan origin bila Git tersedia. Tidak clone/install ulang atau Start. Isi nomor 7–15 digit tanpa +, founder/owner/mods melalui baris, lalu tinjau perubahan dan simpan konfigurasi awal. Nama di panel berbeda dari nama WhatsApp. Bila refresh sebelum simpan, nomor perlu dimasukkan lagi. Job persiapan dapat dipantau kembali dari ID yang disimpan browser.

Untuk template tambahan, operator menyediakan daftar sumber privat server lewat `PANEL_SOURCES_FILE` dan root bot baru lewat `PANEL_CREATE_ROOT`. Contoh format berikut memakai **Git lokal sintetis**, tanpa credential. Ganti commit dengan SHA penuh hasil peninjauan sumber; jangan isi URL yang mengandung token/password.

```json
[
  {"id":"fixture-existing","label":"Folder uji yang disiapkan","kind":"adopt","dir":"/tmp/panel-fixture/adopt","repo":"Azavern/myties-bot"},
  {"id":"fixture-template","label":"Template uji lokal","kind":"template","remote":"/tmp/panel-fixture/remote","branch":"main","commit":"<SHA-1 penuh 40 karakter hasil peninjauan>"}
]
```

Daftar sumber ditetapkan server, bukan repo/path bebas dari GUI. Template menjalankan clone ke staging + verifikasi commit/example + npm ci. Paket sumber yang disetujui dapat menjalankan lifecycle install; gunakan hanya sumber yang telah ditinjau. Kegagalan mempertahankan lokasi persiapan dan memblokir Start. Profil default adopsi tetap tersedia bila environment sumber tidak ditetapkan; tidak ada default template jaringan yang dijalankan tanpa commit disetujui.

Config awal menulis `config.js` melalui parser literal aman dan `src/config/universal.local.json` sesuai peta resmi. **Tidak menulis databases/config.json. Override runtime .config adalah Tahap 5.** Panel menolak edit jika bot aktif, sesi/database berisi data, revisi stale, atau struktur JavaScript tidak didukung. Nilai secret write-only; HEALTH_TOKEN dibuat server dan hanya ref masuk registry. Snapshot privat ada pada `data/config-history/`, token/fingerprint pada `data/secrets/`; keduanya tidak masuk backup unduhan. Status `saving`/lock sisa crash memerlukan pemeriksaan operator; tidak ada reset/penghapusan data otomatis.

Perintah tes tunggal: `node --test`. Seluruh clone/install tes memakai repository Git lokal sintetis, tanpa akses folder/proses Myties nyata atau WhatsApp. Kontrak lengkap dan batas verifikasi ada di [docs/multibot-contract.md](docs/multibot-contract.md).

Hasil fixture Tahap 3: `node --test` pada Node v24.23.0 — **43 tests, 41 pass, 0 fail, 2 todo** (TODO lama Tahap 6/8); `git diff --check` bersih. Wizard diuji melalui fixture DOM, belum melalui browser visual karena session lock browser ditolak sandbox dan eskalasi gagal.


## Start dan pairing — Tahap 4 (fixture saja pada implementasi ini)

1. Masuk sebagai **admin**, buka **Buat bot**, pilih **Myties — folder yang sudah disiapkan**. Profil default menunjuk folder Myties yang disetujui; panel tidak clone/install ulang pada adopsi. Folder nyata tidak diperiksa pada sesi pengembangan ini.
2. Isi ID bot, label panel, dan nomor WhatsApp bot (7–15 digit internasional tanpa `+`). Jalankan persiapan dan tunggu **Siap dikonfigurasi**. Port bebas dialokasikan otomatis, bukan memakai port Velaryna.
3. Isi/periksa **Nomor WhatsApp bot**, nama WhatsApp, founder/owner dan fitur. Klik **Tinjau sebelum simpan**, lalu **Simpan konfigurasi awal**. Ini membuat config valid dan health token privat; bot masih mati. Jika refresh sebelum simpan, isi nomor lagi.
4. Klik **Buka console untuk Start dan lihat kode pairing**. Pastikan nama bot target benar, lalu tekan **Start** sekali. Start memeriksa config/nomor/dependensi/source/port/proses/sesi bentrok. Kegagalan tidak menambah retry panel dan tidak menghapus sesi. Start pertama Myties memakai satu fork PM2 dengan autorestart mati; definisi PM2 adopsi yang sudah ada mempertahankan kebijakannya.
5. Baca kode di kartu **Pairing WhatsApp** bot target. Kartu memakai log khusus setelah Start tersebut; log umum menyembunyikan kode. Pengguna biasa perlu assignment **dan** capability `logs` dari admin. Masa berlaku belum diketahui: gunakan kode paling baru, tanpa hitung mundur rekaan.
6. Pada WhatsApp ponsel nomor bot, buka **Setelan/menu ⋮ → Perangkat tertaut → Tautkan perangkat → Tautkan dengan nomor telepon**. Masukkan kode terbaru. PM2 online/health sukses belum membuktikan WhatsApp terhubung; panel menampilkan **Koneksi WhatsApp belum dapat dipastikan** sampai adapter status terstruktur Tahap 5 tersedia.
7. Bila proses berhenti, kode tidak ditampilkan lagi. Periksa pesan dan log kesalahan tersaring sebelum mencoba Start manual. Sesi tetap disimpan. Tombol minta kode baru belum tersedia. Restart panel, rotasi log, atau pergantian proses membatalkan pembacaan kode lama; tidak mengambil kembali kode historis sebagai aktif.

Endpoint khusus: `GET /api/pairing?bot=<id>` (assignment + izin logs/admin, no-store). Environment Start pertama hanya pairing, port/host health target dan token dari secret ref. Override server `PANEL_GIT_COMMAND` tersedia untuk mock metadata Git dalam fixture; jangan arahkan tes ke sumber nyata. Detail pemeriksaan, batas sesi, dan format parser ada pada [kontrak Tahap 4](docs/multibot-contract.md).

Hasil verifikasi Tahap 4 (fixture): `node --test` — **47 tests, 45 pass, 0 fail, 0 cancelled, 0 skipped, 2 todo**, durasi **18424.948027 ms**. Dua TODO lama Tahap 6/8 tetap di luar cakupan. `git diff --check` dan pemeriksaan sintaks file implementasi yang diubah lulus. UI diuji dengan VM/DOM sintetis, belum layout browser. Tidak ada Start nyata, pembacaan folder Myties nyata, operasi PM2 daemon, koneksi WhatsApp, commit, git add, push atau deploy.
