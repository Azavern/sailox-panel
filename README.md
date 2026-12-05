# Sailox Panel v2

Panel web untuk bot Sailox (Etherveo/sailox-bot), dibangun dari prototipe
Claude (27 file, data mock) yang disambungkan ke backend beneran.
Full JavaScript (Node.js bawaan, **tanpa dependensi tambahan**).

Desain (dark, biru #3b82f6, mobile-first, file terpisah) dipertahankan
persis seperti prototipe yang disetujui Veo. Satu server: bot Sailox.

## Halaman

| Halaman | Isi (beneran) |
| --- | --- |
| `login.html` | Masuk dengan token panel (disimpan di browser ini saja) |
| `index.html` | Dashboard: 1 server + VPS (RAM/swap/disk/CPU) + banner peringatan RAM (bot > 1 GB atau swap terisi) |
| `console.html` | Log bot (dari log pm2), grafik RAM/CPU 2 menit, tombol Start/Stop/Restart/Kill, kirim perintah, Update dari GitHub |
| `files.html` | File manager di dalam folder bot (edit teks, upload, ganti nama, hapus) |
| `backups.html` | Buat / unduh / hapus backup (tar.gz). Restore menyusul |
| `settings.html` | Nama tampil, batas peringatan RAM/swap, info SFTP, Reinstall |

## Backend (`panel.js`)

Endpoint (semua butuh header `x-panel-token`, kecuali login):

- `POST /api/auth/login` `{password}` — password = token panel
- `GET /api/status` — bot (running/pid/managed/uptime/node/pm2Args/health) + server (RAM/swap/disk/CPU/tren)
- `GET /api/bot-logs` — ekor log pm2 bot (out+err, kronologis)
- `POST /api/stop` — SIGTERM (pm2 menghidupkan lagi)
- `POST /api/restart` — SIGTERM lalu tunggu pid baru dari pm2 (AMAN untuk bot eksternal); bila bot mati, sama dengan Start
- `POST /api/kill` — SIGKILL (pm2 menghidupkan lagi)
- `POST /api/start` — hidupkan bot lewat pm2 (`pm2 restart`); ditolak bila bot sudah berjalan
- `POST /api/command` `{text}` — perintah dijalankan bot sebagai owner lewat jembatan lokal (bridge 'cmd'); butuh saklar bridge menyala. Balasan ditangkap dari outbox. Perintah + balasan juga terkirim ke DM WhatsApp owner (penanda `[tes Ryn]`).
- `POST /api/jobs` `{kind: update|reinstall|backup}` + `GET /api/jobs/:id` — job latar (polling)
- `GET /api/files?path=` · `GET /api/files/content?path=` · `POST /api/files/write|upload|rename|delete`
- `GET /api/backups` · `DELETE /api/backups/:id` · `GET /api/backups/:id/download`

## Aturan keras

- **pm2 tetap bos, panel tetap dashboard.** Panel mengadopsi bot eksternal
  dan tidak pernah menjalankan bot sendiri bila ada bot eksternal.
- **Watchdog TETAP OFF** (keputusan Veo 2026-12-05). Tidak ada tombolnya di UI.
- **Panel hanya di 127.0.0.1:8787.** Akses publik hanya lewat Cloudflare
  Tunnel (`https://panel.sailox.my.id`). Jangan ubah `PANEL_HOST`.
- **Token tidak pernah ditulis ke file repo/frontend/log.** Token hidup di
  `.panel-token` di VPS (chmod 600) dan di localStorage browser.
- **File manager hanya di dalam `BOT_DIR`.** Tidak bisa membuka:
  `sessions/`, `bots/`, `.git/`, `node_modules/`, `config.js`, `.env*`,
  `universal.local.json`, lockfile. Symlink yang keluar dari `BOT_DIR` ditolak.
- **Backup (tar.gz)** mengecualikan `sessions/`, `bots/`, `node_modules/`,
  `tmp/`, `src/downloads/`, lockfile. Folder: `~/backups/panel/` (di luar repo).
- **Update dari GitHub: fast-forward saja.** Ditolak bila tree VPS kotor
  (ada editan lokal) atau pull bukan fast-forward. Backup dibuat dulu.
- **Jangan suntik stdin ke proses pm2.** Console input hanya lewat bridge.

## Deploy (VPS, sebagai dailox)

Edit di VM (`~/workspace/00_Projects/Bots/sailox-panel/`), lalu tar-push
`panel.js` + `public/` ke `/home/dailox/apps/bots/sailox-panel/` dan
`pm2 restart sailox-panel`. Jangan restart bot saat deploy panel.
Jalankan panel via `run-vps.sh` (BOT_DIR, PANEL_HOST=127.0.0.1,
PANEL_TOKEN dari `.panel-token`, source nvm). Backup v1 tersimpan di
`~/workspace/00_Projects/Bots/sailox-panel-backup-v1-20261205/`.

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
