// Sailox Panel v2 — panel web untuk sailox-bot (Node.js bawaan, tanpa
// dependensi tambahan). Bot dijalankan pm2 (bukan panel); panel hanya
// dashboard: status, log, stop/restart/kill, console (lewat jembatan
// lokal bot), file manager, backup, update dari GitHub, dan settings.
//
// AUTH (2026-12-05, dibangun Ryn; Eriri membangun UI + monitoring
// multi-bot + bridge): login per-user, BUKAN 1 token untuk semua bot.
//  - User: users.json (chmod 600, gitignored) — {id, username,
//    passwordHash (scrypt), role: admin|user, bots: [botIds], createdAt}.
//    Password TIDAK PERNAH disimpan/dilog plaintext.
//  - Session: sessions.json (chmod 600, gitignored, persisten) — cookie
//    HttpOnly + Secure + SameSite=Lax, 7 hari. Logout menghancurkan session.
//  - Admin melihat semua bot; user biasa hanya bot yang ditetapkan ke
//    mereka (request ke bot lain -> 403). Bot saat ini: 'sailox-bot'
//    (Velaryna). Bot kedua (Shizu) ditambahkan Eriri ke botRegistry().
//  - CSRF: request POST/PUT/DELETE wajib header X-CSRF-Token + Origin
//    cocok dengan origin panel sendiri.
//  - Login: maks 5 gagal per 15 menit per (IP + User-Agent), lalu 429
//    (+ Retry-After). Spam berat -> hard block 24 jam (403 semua request).
//    Kunci BUKAN per-username (keputusan Veo 2026-12-05).
//  - SETUP SATU KALI (anti-lockout): selama belum ada user, token lama
//    (.panel-token) TETAP berlaku + halaman login menampilkan alur setup
//    (token sekali -> pilih username admin + password). Begitu admin
//    pertama dibuat, token lama PENSIUN untuk login/API (file .panel-token
//    tetap disimpan untuk recovery). JANGAN hapus file itu.
//
// Cara pakai (VPS, sebagai dailox):
//   BOT_DIR=/home/dailox/apps/bots/WA/sailox-bot PANEL_HOST=127.0.0.1 \
//   PANEL_PORT=8787 PANEL_TOKEN=$(cat .panel-token) node panel.js
//   (lihat run-vps.sh di VPS; di VM pakai run-vm.sh)
// Akses publik lewat Cloudflare Tunnel -> https://panel.sailox.my.id.
// Panel HANYA dengar di 127.0.0.1:8787; jangan ubah PANEL_HOST.
//
// Pengaturan lewat environment variable:
//   PANEL_PORT   port panel            (default 8787)
//   PANEL_HOST   alamat bind           (default 127.0.0.1 = hanya localhost)
//   PANEL_TOKEN  token akses panel     (wajib; dari file .panel-token)
//   BOT_DIR      folder sailox-bot     (default: folder induk panel ini, atau folder ini sendiri)
//   BOT_HEALTH_PORT  port health bot   (default 3000)
//   HEALTH_TOKEN     token health bot (opsional, sama seperti di bot)
//   PANEL_BACKUPS_DIR  folder backup  (default ~/backups/panel)
//   BOT_NAME     nama proses pm2 bot   (default sailox-bot)
//
// Aturan keras:
//  - pm2 tetap bos. Panel mengadopsi bot eksternal (findExternalBot) dan
//    TIDAK PERNAH menjalankan bot sendiri sebagai anak panel.
//    Start/Restart bot selalu lewat pm2 (pm2 restart); Start ditolak
//    bila bot sudah berjalan, Restart = SIGTERM lalu pm2 yang
//    menghidupkan lagi.
//  - Watchdog TETAP OFF (keputusan Veo 2026-12-05). Jangan nyalakan.
//  - File manager HANYA di dalam BOT_DIR; sessions/, bots/, .git/,
//    node_modules/, config.js, .env*, universal.local.json, users.json,
//    sessions.json, blocked.json, .panel-token, dan lockfile tidak bisa dibuka/diubah
//    dari panel.
//  - Backup (tar.gz) mengecualikan sessions/, bots/, node_modules/,
//    tmp/, src/downloads/, users.json, sessions.json, blocked.json, .panel-token,
//    dan lockfile. Restore belum ada di v1.
//  - Update dari GitHub: fast-forward saja; tolak bila tree kotor.
//  - Console input lewat jembatan lokal bot (bridge 'cmd'); butuh
//    saklar bridge menyala (.config set bridge on). JANGAN suntik stdin
//    ke proses pm2.

import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'

const panelDir = path.dirname(fileURLToPath(import.meta.url))
const defaultBotDir = fs.existsSync(path.join(panelDir, 'index.js'))
  ? panelDir
  : path.resolve(panelDir, '..')
const BOT_DIR = process.env.BOT_DIR ? path.resolve(process.env.BOT_DIR) : defaultBotDir
const PORT = Number(process.env.PANEL_PORT || 8787)
const HOST = process.env.PANEL_HOST || '127.0.0.1'
const TOKEN = process.env.PANEL_TOKEN || ''
const HEALTH_PORT = Number(process.env.BOT_HEALTH_PORT || 3000)
const PUBLIC_DIR = path.join(panelDir, 'public')

if (HOST !== '127.0.0.1' && HOST !== 'localhost' && !TOKEN) {
  console.log('[panel] PERINGATAN: panel dibuka ke jaringan lain (PANEL_HOST=' + HOST + ') tanpa PANEL_TOKEN.')
  console.log('[panel] Siapa pun yang bisa menjangkau alamat ini bisa mengendalikan bot. Isi PANEL_TOKEN dulu.')
}

// ---------- authentication & authorization ----------
// Login per-user (bukan 1 token untuk semua bot). Dibangun Ryn 2026-12-05
// sebagai bagian pembagian tugas dengan Eriri (Eriri: UI + monitoring
// multi-bot + bridge; Ryn: auth). Model: admin melihat semua bot;
// user biasa hanya bot yang ditetapkan ke mereka.
//
// File (di folder panel, chmod 600, gitignored — JANGAN PERNAH di-commit,
// di-backup, atau diekspos lewat file manager / API):
//   users.json    — [{id, username, passwordHash, role, bots, createdAt}]
//   sessions.json — [{id, userId, username, role, csrf, createdAt, expiresAt}]
//   blocked.json  — [{ip, ua, key, reason, blockedAt, expiresAt}] (hard block
//     login spam, 24 jam, bisa dibuka manual admin dari Settings)
// Password: scrypt (crypto bawaan, tanpa dependensi). Session ID:
// crypto.randomBytes(32). Cookie: HttpOnly, Secure, SameSite=Lax, Path=/,
// Max-Age 7 hari. Session persisten ke file supaya tidak hilang saat
// panel restart.
//
// Migrasi (ANTI-LOCKOUT — baca dulu sebelum mengubah):
//   Selama BELUM ADA user sama sekali, token lama (.panel-token) TETAP
//   berlaku untuk semua endpoint (mode "legacy") supaya Veo tidak pernah
//   terkunci. Alur setup satu kali (POST /api/auth/setup) memakai token
//   itu untuk membuat admin pertama. Begitu ada >= 1 user, token lama
//   DINONAKTIFKAN untuk endpoint normal (hanya setup yang memakainya,
//   dan setup hanya jalan bila belum ada user).
const USERS_FILE = path.join(panelDir, 'users.json')
const SESSIONS_FILE = path.join(panelDir, 'sessions.json')
const SESSION_MAX_AGE_MS = 7 * 24 * 3600 * 1000 // 7 hari
const SESSION_COOKIE = 'panel_session'
const SCRYPT_N = 16384, SCRYPT_R = 8, SCRYPT_P = 1, SCRYPT_KEYLEN = 64
const PUBLIC_ORIGIN = process.env.PANEL_PUBLIC_ORIGIN || 'https://panel.sailox.my.id'

// Tulis file JSON secara atomik (tmp + rename) + chmod 600, supaya tidak
// ada file setengah tertulis bila panel mati di tengah jalan, dan supaya
// tidak bisa dibaca user lain di VPS.
function writeJsonAtomic(file, obj) {
  const tmp = file + '.tmp-' + process.pid + '-' + crypto.randomBytes(3).toString('hex')
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), { mode: 0o600 })
  try { fs.chmodSync(tmp, 0o600) } catch {}
  fs.renameSync(tmp, file)
  try { fs.chmodSync(file, 0o600) } catch {}
}
function readJsonFile(file, fallback) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
    return parsed && typeof parsed === 'object' ? parsed : fallback
  } catch { return fallback }
}

// --- user store ---
let usersCache = null
function loadUsers() {
  if (usersCache) return usersCache
  const data = readJsonFile(USERS_FILE, { users: [] })
  usersCache = Array.isArray(data.users) ? data.users : []
  return usersCache
}
function saveUsers() { writeJsonAtomic(USERS_FILE, { users: loadUsers() }) }
function publicUser(u) {
  // TIDAK PERNAH mengembalikan passwordHash ke API mana pun.
  return { id: u.id, username: u.username, role: u.role, bots: [...(u.bots || [])], createdAt: u.createdAt }
}
function findUserByUsername(username) {
  const name = String(username || '').trim().toLowerCase()
  if (!name) return null
  return loadUsers().find(u => u.username === name) || null
}
function findUserById(id) { return loadUsers().find(u => u.id === id) || null }
function adminCount() { return loadUsers().filter(u => u.role === 'admin').length }

// --- password (scrypt, crypto bawaan) ---
function hashPassword(password) {
  const salt = crypto.randomBytes(16)
  const hash = crypto.scryptSync(String(password), salt, SCRYPT_KEYLEN, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P })
  return ['scrypt', SCRYPT_N, SCRYPT_R, SCRYPT_P, salt.toString('hex'), hash.toString('hex')].join(':')
}
function verifyPassword(password, stored) {
  try {
    const parts = String(stored || '').split(':')
    if (parts.length !== 6 || parts[0] !== 'scrypt') return false
    const hash = crypto.scryptSync(String(password), Buffer.from(parts[4], 'hex'), SCRYPT_KEYLEN, { N: Number(parts[1]), r: Number(parts[2]), p: Number(parts[3]) })
    const expected = Buffer.from(parts[5], 'hex')
    return hash.length === expected.length && crypto.timingSafeEqual(hash, expected)
  } catch { return false }
}
function validUsername(name) {
  return /^[a-z0-9][a-z0-9_-]{2,31}$/.test(String(name || '').trim().toLowerCase())
}
function validPassword(pw) {
  const s = String(pw || '')
  return s.length >= 8 && s.length <= 256
}

// --- session store (persisten) ---
let sessionsCache = null
function loadSessions() {
  if (sessionsCache) return sessionsCache
  const data = readJsonFile(SESSIONS_FILE, { sessions: [] })
  sessionsCache = Array.isArray(data.sessions) ? data.sessions : []
  return sessionsCache
}
function saveSessions() { writeJsonAtomic(SESSIONS_FILE, { sessions: loadSessions() }) }
function pruneSessions() {
  const now = Date.now()
  const kept = loadSessions().filter(s => s.expiresAt > now)
  if (kept.length !== loadSessions().length) { sessionsCache = kept; saveSessions() }
  return kept
}
setInterval(pruneSessions, 3600000).unref() // bersihkan session kedaluwarsa tiap jam
function createSession(user) {
  pruneSessions()
  const now = Date.now()
  const s = {
    id: crypto.randomBytes(32).toString('hex'),
    userId: user.id,
    username: user.username,
    role: user.role,
    csrf: crypto.randomBytes(24).toString('hex'),
    createdAt: now,
    expiresAt: now + SESSION_MAX_AGE_MS,
  }
  loadSessions().push(s)
  saveSessions()
  return s
}
function destroySession(sessionId) {
  const list = loadSessions()
  const i = list.findIndex(s => s.id === sessionId)
  if (i >= 0) { list.splice(i, 1); saveSessions(); return true }
  return false
}
function destroyUserSessions(userId, exceptSessionId) {
  const list = loadSessions()
  let changed = false
  for (let i = list.length - 1; i >= 0; i--) {
    if (list[i].userId === userId && list[i].id !== exceptSessionId) { list.splice(i, 1); changed = true }
  }
  if (changed) saveSessions()
  return changed
}
function sessionCookieHeader(sessionId) {
  // Secure: panel diakses lewat https://panel.sailox.my.id (Cloudflare
  // Tunnel). 127.0.0.1/localhost juga dihitung secure context oleh
  // browser modern, jadi cookie tetap terkirim saat tes lokal.
  return SESSION_COOKIE + '=' + sessionId + '; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=' + Math.floor(SESSION_MAX_AGE_MS / 1000)
}
function clearSessionCookieHeader() {
  return SESSION_COOKIE + '=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0'
}
function parseCookies(req) {
  const out = {}
  const raw = req.headers.cookie || ''
  for (const part of raw.split(';')) {
    const i = part.indexOf('=')
    if (i < 0) continue
    try { out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim()) } catch {}
  }
  return out
}

// --- konteks auth per request ---
// null bila tidak terautentikasi, atau:
//   { type: 'session', user, session } — login per-user (normal)
//   { type: 'legacy' } — token lama, HANYA bila belum ada user sama sekali
//   (jendela migrasi; begitu ada >= 1 user, token lama mati untuk endpoint
//   normal). Legacy diperlakukan sebagai admin penuh (semua bot).
function authContext(req) {
  const sid = parseCookies(req)[SESSION_COOKIE]
  if (sid) {
    const s = loadSessions().find(x => x.id === sid)
    if (s) {
      if (s.expiresAt <= Date.now()) destroySession(sid)
      else {
        const user = findUserById(s.userId)
        if (user) return { type: 'session', user, session: s }
        destroySession(sid) // user sudah dihapus
      }
    }
  }
  // Fallback token lama — hanya selama belum ada user (migrasi).
  if (TOKEN && loadUsers().length === 0 && req.headers['x-panel-token'] === TOKEN) {
    return { type: 'legacy' }
  }
  return null
}
function ctxRole(ctx) {
  if (!ctx) return null
  return ctx.type === 'legacy' ? 'admin' : ctx.user.role
}
function ctxBots(ctx) {
  // Bot yang boleh diakses konteks ini. Admin/legacy: semua bot.
  if (!ctx) return []
  if (ctx.type === 'legacy' || ctx.user.role === 'admin') return botRegistry().map(b => b.id)
  return [...(ctx.user.bots || [])]
}
function canAccessBot(ctx, botId) { return ctxBots(ctx).includes(botId) }

// --- CSRF + Origin (untuk request yang mengubah state) ---
// CSRF token diterbitkan bersama session dan dikirim frontend sebagai
// header X-CSRF-Token. Mode legacy (belum ada user) tidak punya session,
// jadi tidak ada CSRF — token lama sendiri sudah jadi bukti kuat, dan
// jendela legacy hanya sampai setup selesai.
function checkCsrf(req, ctx) {
  if (!ctx || ctx.type !== 'session') return true // legacy: tidak ada CSRF
  const token = req.headers['x-csrf-token']
  return typeof token === 'string' && token.length > 0 && token === ctx.session.csrf
}
function checkOrigin(req) {
  const origin = req.headers.origin
  if (!origin) return true // tidak ada header Origin: biarkan (CSRF token yang utama)
  try {
    const o = new URL(origin)
    if (o.origin === PUBLIC_ORIGIN) return true
    if (o.origin === 'http://127.0.0.1:8787' || o.origin === 'http://localhost:8787') return true
    const host = String(req.headers.host || '')
    if (host && (o.host === host || o.hostname === host.split(':')[0])) return true
  } catch {}
  return false
}
function requireCsrf(req, res, ctx) {
  if (!checkOrigin(req)) { sendJson(res, 403, { ok: false, error: 'Origin tidak diizinkan.' }); return false }
  if (!checkCsrf(req, ctx)) { sendJson(res, 403, { ok: false, error: 'Token CSRF tidak valid. Muat ulang halaman lalu coba lagi.' }); return false }
  return true
}

// --- rate limit login + hard block (kunci: IP + User-Agent) ---
// Kunci ember BUKAN per-username (keputusan Veo 2026-12-05: "jangan per
// username") — username yang dicoba hanya muncul sebagai konteks di log,
// TIDAK PERNAH dipakai sebagai kunci limit/blokir. IP diambil dari
// CF-Connecting-IP / X-Forwarded-For (panel di belakang Cloudflare
// Tunnel, jadi remoteAddress selalu 127.0.0.1 — tanpa header ini semua
// user akan berbagi satu ember).
//   Soft limit: 5 gagal per 15 menit per (IP+UA) -> 429 + Retry-After.
//   Hard block: 20 gagal dalam 1 jam ATAU 3x pemicu soft limit (429)
//   dalam 1 jam -> (IP+UA) masuk blocklist persisten (blocked.json,
//   24 jam), dan SEMUA request dari (IP+UA) itu dijawab 403.
//   Login berhasil menghapus seluruh counter kegagalan (IP+UA) itu
//   (user yang salah ketik lalu berhasil tidak dihukum), TAPI tidak
//   membuka hard block (hanya kedaluwarsa 24 jam atau admin).
const SOFT_LIMIT_MAX = 5
const SOFT_LIMIT_WINDOW_MS = 15 * 60 * 1000
const HARD_FAILS_MAX = 20
const HARD_FAILS_WINDOW_MS = 3600 * 1000
const HARD_TRIGGERS_MAX = 3
const BLOCK_TTL_MS = 24 * 3600 * 1000 // 24 jam
const loginFails = new Map() // key -> { fails, firstAt, hourFails: [], triggers: [] }
function clientIp(req) {
  const cf = String(req.headers['cf-connecting-ip'] || '').trim()
  if (cf) return cf.split(',')[0].trim()
  const xff = String(req.headers['x-forwarded-for'] || '').trim()
  if (xff) return xff.split(',')[0].trim()
  return (req.socket && req.socket.remoteAddress) || 'unknown'
}
function clientUa(req) {
  return String(req.headers['user-agent'] || '').trim() || 'unknown'
}
// UA dipotong untuk log (User-Agent bisa sangat panjang).
function shortUa(ua) {
  const s = String(ua || '')
  return s.length > 120 ? s.slice(0, 120) + '…' : s
}
function clientKey(req) {
  const ip = clientIp(req)
  const ua = clientUa(req)
  return { ip, ua, key: JSON.stringify([ip, ua]) }
}
function loginFailEntry(key) {
  let e = loginFails.get(key)
  if (!e) { e = { fails: 0, firstAt: Date.now(), hourFails: [], triggers: [] }; loginFails.set(key, e) }
  return e
}
// Detik sampai soft limit berakhir (0 = tidak kena limit).
function loginRateLimited(key) {
  const e = loginFails.get(key)
  if (!e) return 0
  const left = SOFT_LIMIT_WINDOW_MS - (Date.now() - e.firstAt)
  if (left <= 0) {
    // Jendela 15 menit habis: reset counter soft SAJA. hourFails dan
    // triggers (jendela 1 jam untuk hard block) TETAP dipertahankan —
    // kalau entri dihapus di sini, hitungan "20 gagal dalam 1 jam"
    // ikut hilang setiap ganti jendela dan hard block tidak pernah tercapai.
    e.fails = 0
    e.firstAt = Date.now()
    return 0
  }
  return e.fails >= SOFT_LIMIT_MAX ? Math.ceil(left / 1000) : 0
}
// Bersihkan entri yang sudah tidak relevan (jendela 15 menit habis +
// tidak ada lagi jejak 1 jam) supaya Map tidak membesar tanpa batas.
function pruneLoginFails() {
  const now = Date.now()
  for (const [key, e] of loginFails) {
    e.hourFails = e.hourFails.filter(t => now - t <= HARD_FAILS_WINDOW_MS)
    e.triggers = e.triggers.filter(t => now - t <= HARD_FAILS_WINDOW_MS)
    if (now - e.firstAt > SOFT_LIMIT_WINDOW_MS && e.hourFails.length === 0 && e.triggers.length === 0) {
      loginFails.delete(key)
    }
  }
}
setInterval(pruneLoginFails, 3600000).unref()
function loginRateFail(key, ip, ua) {
  const now = Date.now()
  const e = loginFailEntry(key)
  if (now - e.firstAt > SOFT_LIMIT_WINDOW_MS) { e.fails = 0; e.firstAt = now }
  e.fails += 1
  e.hourFails = e.hourFails.filter(t => now - t <= HARD_FAILS_WINDOW_MS)
  e.hourFails.push(now)
  if (e.hourFails.length >= HARD_FAILS_MAX) {
    blockKey(key, ip, ua, HARD_FAILS_MAX + ' percobaan login gagal dalam 1 jam')
  }
}
// Satu pemicu soft limit (satu respons 429). 3 pemicu dalam 1 jam -> blokir.
function loginRateTrigger(key, ip, ua) {
  const now = Date.now()
  const e = loginFailEntry(key)
  e.triggers = e.triggers.filter(t => now - t <= HARD_FAILS_WINDOW_MS)
  e.triggers.push(now)
  if (e.triggers.length >= HARD_TRIGGERS_MAX) {
    blockKey(key, ip, ua, HARD_TRIGGERS_MAX + 'x rate-limit (429) dalam 1 jam')
  }
}
function loginRateReset(key) { loginFails.delete(key) }

// --- blocklist persisten (blocked.json) ---
// {ip, ua, key, reason, blockedAt, expiresAt}. chmod 600, gitignored,
// TIDAK PERNAH di-commit/di-backup/diekspos lewat file manager/API.
// Kedaluwarsa otomatis 24 jam; admin bisa membuka manual dari Settings.
const BLOCKED_FILE = path.join(panelDir, 'blocked.json')
let blockedCache = null
function loadBlocked() {
  if (blockedCache) return blockedCache
  const data = readJsonFile(BLOCKED_FILE, { blocked: [] })
  blockedCache = Array.isArray(data.blocked) ? data.blocked : []
  return blockedCache
}
function saveBlocked() { writeJsonAtomic(BLOCKED_FILE, { blocked: loadBlocked() }) }
function pruneBlocked() {
  const now = Date.now()
  const list = loadBlocked()
  const kept = list.filter(b => b.expiresAt > now)
  const removed = list.filter(b => b.expiresAt <= now)
  if (removed.length) {
    blockedCache = kept
    saveBlocked()
    for (const b of removed) authLog('Blokir kedaluwarsa: IP ' + b.ip + ' (UA ' + shortUa(b.ua) + ')')
  }
  return kept
}
setInterval(pruneBlocked, 3600000).unref() // bersihkan blokir kedaluwarsa tiap jam
function isBlockedKey(key) {
  return pruneBlocked().find(b => b.key === key) || null
}
function blockKey(key, ip, ua, reason) {
  const list = pruneBlocked()
  if (list.some(b => b.key === key)) return false // sudah diblokir
  const now = Date.now()
  list.push({ ip, ua, key, reason, blockedAt: now, expiresAt: now + BLOCK_TTL_MS })
  blockedCache = list
  saveBlocked()
  authLog('Blokir otomatis: IP ' + ip + ' (UA ' + shortUa(ua) + ') — ' + reason + '. Berlaku 24 jam.')
  return true
}
function unblockKey(key, byUser) {
  const list = loadBlocked()
  const i = list.findIndex(b => b.key === key)
  if (i < 0) return null
  const [removed] = list.splice(i, 1)
  blockedCache = list
  saveBlocked()
  authLog('Blokir dibuka manual: IP ' + removed.ip + ' (UA ' + shortUa(removed.ua) + ') oleh "' + byUser + '"')
  return removed
}
// 403 untuk SEMUA request dari (IP+UA) yang diblokir (halaman login +
// semua API). Kembalikan true bila request sudah dijawab di sini.
// (Request dari (IP+UA) yang diblokir TIDAK dicatat satu per satu —
// kalau tidak, spammer yang terus menghantam akan membanjiri Log Panel.
// Yang dicatat: event blokir (saat dibuat), kedaluwarsa, dan buka manual.)
function rejectIfBlocked(req, res) {
  const { key } = clientKey(req)
  if (!isBlockedKey(key)) return false
  const msg = 'Akses diblokir karena terlalu banyak percobaan login gagal. Coba lagi nanti atau hubungi admin.'
  if (String(req.url || '').startsWith('/api/')) {
    sendJson(res, 403, { ok: false, error: msg })
  } else {
    res.writeHead(403, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
    res.end('<!doctype html><html lang="id"><head><meta charset="utf-8"><title>Diblokir · Sailox Panel</title></head><body style="font-family:sans-serif;background:#0c1424;color:#e8e8e8;padding:2rem"><h1>Akses diblokir</h1><p>' + msg + '</p></body></html>')
  }
  return true
}

// --- registry bot (siap multi-bot) ---
// Saat ini satu bot: Velaryna (id 'sailox-bot'). Eriri akan menambah bot
// Shizu di sini (id + nama + BOT_DIR/PM2 name per bot). Semua endpoint
// sudah memakai botId, jadi bot kedua langsung jalan tanpa mengubah
// logika auth. Nama dibaca dari config.js bot (global.namebot) bila ada.
function botRegistry() {
  let name = 'Velaryna'
  try {
    const cfg = fs.readFileSync(path.join(BOT_DIR, 'config.js'), 'utf8')
    const m = cfg.match(/global\.namebot\s*=\s*['"]([^'"]+)['"]/)
    if (m) name = m[1]
  } catch {}
  return [{ id: 'sailox-bot', name, botDir: BOT_DIR, pm2Name: process.env.BOT_NAME || 'sailox-bot' }]
}
function botById(id) { return botRegistry().find(b => b.id === id) || null }
function resolveBotId(req, body) {
  let raw
  // GET/DELETE tidak membawa body — botId lewat query ?bot=.
  // POST/PUT/PATCH lewat body.botId.
  if (req.method === 'GET' || req.method === 'DELETE') raw = new URL(req.url, 'http://localhost').searchParams.get('bot')
  else raw = body && body.botId
  const id = String(raw || 'sailox-bot')
  return botRegistry().some(b => b.id === id) ? id : null
}
// Resolve botId + cek akses user ke bot itu. Null bila ditolak (dan
// respons 400/403 sudah dikirim).
function requireBot(req, res, ctx, body) {
  const botId = resolveBotId(req, body)
  if (!botId) { sendJson(res, 400, { ok: false, error: 'Bot tidak dikenal.' }); return null }
  if (!canAccessBot(ctx, botId)) { sendJson(res, 403, { ok: false, error: 'Kamu tidak punya akses ke bot ini.' }); return null }
  return botId
}
// Admin saja (harus session admin sungguhan — mode legacy tidak cukup,
// karena user management hanya bermakna setelah ada user).
function requireAdmin(req, res, ctx) {
  if (!ctx || ctx.type !== 'session' || ctx.user.role !== 'admin') {
    sendJson(res, 403, { ok: false, error: 'Hanya admin yang bisa melakukan ini.' })
    return false
  }
  return true
}

// Log event auth ke Log Panel (tanpa password/token/session ID).
function authLog(text) { addLog('panel', '[auth] ' + text) }

// --- setup satu kali (membuat admin pertama) ---
// Hanya jalan bila BELUM ADA user. Veo membuktikan kepemilikan dengan
// token .panel-token (sekali saja), lalu memilih username + password admin.
// Setelah admin pertama dibuat, token lama langsung pensiun untuk login/API.
async function handleSetup(req, res) {
  const { ip, ua, key } = clientKey(req)
  const body = await readBody(req)
  const retryAfter = loginRateLimited(key)
  if (retryAfter > 0) {
    loginRateTrigger(key, ip, ua)
    authLog('Setup ditolak (rate-limit): IP ' + ip + ' (UA ' + shortUa(ua) + ')')
    res.writeHead(429, { 'Content-Type': 'application/json; charset=utf-8', 'Retry-After': String(retryAfter) })
    return res.end(JSON.stringify({ ok: false, error: 'Terlalu banyak percobaan login gagal, coba lagi nanti.' }))
  }
  if (loadUsers().length > 0) return sendJson(res, 400, { ok: false, error: 'Setup sudah selesai. Masuk dengan username + password.' })
  if (!TOKEN || String(body.token || '') !== TOKEN) {
    loginRateFail(key, ip, ua)
    authLog('Setup gagal: token salah (IP ' + ip + ', UA ' + shortUa(ua) + ')')
    return sendJson(res, 401, { ok: false, error: 'Token salah.' })
  }
  const username = String(body.username || 'veo').trim().toLowerCase()
  const password = String(body.password || '')
  const confirm = String(body.confirmPassword || '')
  if (!validUsername(username)) return sendJson(res, 400, { ok: false, error: 'Username 3–32 karakter (huruf kecil, angka, _ atau -).' })
  if (!validPassword(password)) return sendJson(res, 400, { ok: false, error: 'Password minimal 8 karakter.' })
  if (password !== confirm) return sendJson(res, 400, { ok: false, error: 'Password dan konfirmasi tidak sama.' })
  const user = {
    id: 'u-' + crypto.randomBytes(6).toString('hex'),
    username,
    passwordHash: hashPassword(password),
    role: 'admin',
    bots: botRegistry().map(b => b.id),
    createdAt: Date.now(),
  }
  loadUsers().push(user)
  saveUsers()
  loginRateReset(key)
  const session = createSession(user)
  authLog('Setup selesai: admin "' + username + '" dibuat. Token lama pensiun.')
  res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Set-Cookie': sessionCookieHeader(session.id) })
  return res.end(JSON.stringify({ ok: true, user: publicUser(user), csrf: session.csrf, redirect: 'index.html' }))
}

// --- login ---
async function handleLogin(req, res) {
  const { ip, ua, key } = clientKey(req)
  const body = await readBody(req)
  const username = String(body.username || '').trim().toLowerCase()
  const password = String(body.password || '')
  const retryAfter = loginRateLimited(key)
  if (retryAfter > 0) {
    loginRateTrigger(key, ip, ua)
    authLog('Login ditolak (rate-limit): "' + (username || '?') + '" (IP ' + ip + ', UA ' + shortUa(ua) + ')')
    res.writeHead(429, { 'Content-Type': 'application/json; charset=utf-8', 'Retry-After': String(retryAfter) })
    return res.end(JSON.stringify({ ok: false, error: 'Terlalu banyak percobaan login gagal, coba lagi nanti.' }))
  }
  const user = findUserByUsername(username)
  // Pesan error sama baik username salah maupun password salah (supaya
  // tidak bisa dipakai untuk menebak username yang ada).
  if (!user || !verifyPassword(password, user.passwordHash)) {
    loginRateFail(key, ip, ua)
    authLog('Login gagal: "' + (username || '?') + '" (IP ' + ip + ', UA ' + shortUa(ua) + ')')
    return sendJson(res, 401, { ok: false, error: 'Username atau password salah.' })
  }
  loginRateReset(key)
  const session = createSession(user)
  authLog('Login berhasil: "' + user.username + '" (' + user.role + ')')
  const redirect = user.role === 'admin' ? 'index.html'
    : (user.bots && user.bots.length === 1 ? 'console.html#' + user.bots[0] : 'index.html')
  res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Set-Cookie': sessionCookieHeader(session.id) })
  return res.end(JSON.stringify({ ok: true, user: publicUser(user), csrf: session.csrf, redirect }))
}

// ---------- status & log ----------
let bot = null // child process
let startedAt = null
let lastExit = null
const logs = []
function addLog(stream, text) {
  for (const line of String(text).split(/\r?\n/)) {
    if (line.length === 0) continue
    logs.push({ t: new Date().toISOString(), stream, text: line })
    if (logs.length > 500) logs.splice(0, logs.length - 500)
  }
}

// Cari proses bot yang berjalan di luar panel (mis. dijalankan dari shell/chat
// lain): proses node dengan cwd == BOT_DIR dan argumen index.js. Panel
// mengadopsi proses itu untuk status/stop, supaya tidak menampilkan status
// yang salah dan tidak menjalankan instance kedua pada sesi yang sama.
function findExternalBot() {
  if (bot) return null
  let entries
  try { entries = fs.readdirSync('/proc') } catch { return null }
  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue
    const pid = Number(name)
    if (pid === process.pid) continue
    try {
      if (fs.readlinkSync('/proc/' + pid + '/cwd') !== BOT_DIR) continue
      const cmd = fs.readFileSync('/proc/' + pid + '/cmdline', 'utf8').split('\0').filter(Boolean)
      if (!cmd.some(a => a === 'index.js' || a.endsWith('/index.js'))) continue
      const startedAtMs = fs.statSync('/proc/' + pid).mtimeMs
      return { pid, startedAtMs }
    } catch {}
  }
  return null
}

// Token health milik proses bot eksternal, dibaca dari environment prosesnya
// hanya untuk header health-check di memori. Tidak pernah disimpan,
// ditampilkan, atau ditulis ke log.
function externalHealthToken(pid) {
  try {
    const env = fs.readFileSync('/proc/' + pid + '/environ', 'utf8').split('\0')
    for (const item of env) {
      if (item.startsWith('HEALTH_TOKEN=')) return item.slice('HEALTH_TOKEN='.length)
    }
  } catch {}
  return ''
}

// ---------- bot control ----------
// Start bot — SELALU lewat pm2, tidak pernah sebagai anak panel.
// (v1 dulu menjalankan bot sebagai anak panel; itu memindahkan bot
// keluar dari pm2 dan membuat dua bos — panel jadi bos kedua. Di v2
// panel hanya dashboard: bot yang mati dihidupkan lagi oleh pm2.)
async function startBot() {
  if (bot) return { ok: false, error: 'Bot sudah berjalan. Stop dulu sebelum start lagi.' }
  const ext = findExternalBot()
  if (ext) return { ok: false, error: 'Bot sudah berjalan di luar panel (PID ' + ext.pid + ').' }
  if (!fs.existsSync(path.join(BOT_DIR, 'index.js'))) {
    return { ok: false, error: 'index.js tidak ditemukan di BOT_DIR: ' + BOT_DIR + '. Cek posisi folder panel / BOT_DIR.' }
  }
  if (!fs.existsSync(path.join(BOT_DIR, 'config.js'))) {
    return { ok: false, error: 'config.js belum ada. Salin config.example.js menjadi config.js lalu isi nomor founder/owner dulu.' }
  }
  addLog('panel', 'Start bot lewat pm2: pm2 restart ' + BOT_NAME + '…')
  const r = await runCmd('pm2', ['restart', BOT_NAME], { cwd: BOT_DIR, timeoutMs: 30000 })
  if (!r.ok) return { ok: false, error: 'pm2 gagal menjalankan bot: ' + (r.stderr || r.error || '').trim() }
  addLog('panel', 'pm2 menjalankan bot.')
  return { ok: true, restarted: true }
}

function stopBot() {
  if (!bot) {
    const ext = findExternalBot()
    if (!ext) return { ok: false, error: 'Bot tidak sedang berjalan.' }
    addLog('panel', 'Menghentikan bot eksternal PID ' + ext.pid + ' (SIGTERM)…')
    try { process.kill(ext.pid, 'SIGTERM') } catch (e) { return { ok: false, error: 'Gagal menghentikan bot eksternal: ' + e.message } }
    setTimeout(() => { try { process.kill(ext.pid, 'SIGKILL') } catch {} }, 10000).unref()
    return { ok: true }
  }
  addLog('panel', 'Menghentikan bot (SIGTERM)…')
  const child = bot
  child.kill('SIGTERM')
  setTimeout(() => { try { child.kill('SIGKILL') } catch {} }, 10000).unref()
  return { ok: true }
}

// Restart yang AMAN untuk bot eksternal (pm2): kirim SIGTERM saja, lalu
// tunggu pm2 menghidupkan lagi (pid baru). JANGAN memanggil startBot()
// untuk bot eksternal — itu akan memindahkan bot dari pm2 ke panel dan
// bikin bot dobel pada satu sesi.
async function restartBot() {
  if (bot) {
    // Sisa v1: bot yang dikelola panel (tidak pernah terjadi di v2).
    // Hentikan anak panel, lalu kembalikan bot ke pm2.
    stopBot()
    const deadline = Date.now() + 12000
    while (Date.now() < deadline) {
      if (!bot && !findExternalBot()) return startBot()
      await sleep(400)
    }
    return { ok: false, error: 'Bot lama belum berhenti setelah 12 detik.' }
  }
  const ext = findExternalBot()
  if (!ext) return startBot() // Bot mati: restart = hidupkan lagi lewat pm2.
  const oldPid = ext.pid
  addLog('panel', 'Restart bot eksternal PID ' + oldPid + ' (SIGTERM; pm2 menghidupkan lagi)…')
  try { process.kill(oldPid, 'SIGTERM') } catch (e) { return { ok: false, error: 'Gagal me-restart bot: ' + e.message } }
  const deadline = Date.now() + 15000
  while (Date.now() < deadline) {
    await sleep(500)
    const cur = findExternalBot()
    if (cur && cur.pid !== oldPid) {
      addLog('panel', 'Bot kembali (PID ' + cur.pid + ').')
      return { ok: true, pid: cur.pid, restarted: true }
    }
  }
  return { ok: false, error: 'Bot belum kembali setelah 15 detik. Cek pm2 / log bot.' }
}

// Kill paksa (SIGKILL). pm2 menghidupkan lagi. Dipakai saat bot macet /
// bocor dan Stop biasa tidak cukup. Konfirmasi ada di UI.
function killBot() {
  if (bot) {
    addLog('panel', 'Kill bot yang dikelola panel (SIGKILL)…')
    try { bot.kill('SIGKILL') } catch (e) { return { ok: false, error: 'Gagal kill bot: ' + e.message } }
    return { ok: true }
  }
  const ext = findExternalBot()
  if (!ext) return { ok: false, error: 'Bot tidak sedang berjalan.' }
  addLog('panel', 'Kill bot eksternal PID ' + ext.pid + ' (SIGKILL; pm2 menghidupkan lagi)…')
  try { process.kill(ext.pid, 'SIGKILL') } catch (e) { return { ok: false, error: 'Gagal kill bot: ' + e.message } }
  return { ok: true }
}

async function healthCheck() {
  try {
    const headers = {}
    const ext = bot ? null : findExternalBot()
    const token = process.env.HEALTH_TOKEN || (ext ? externalHealthToken(ext.pid) : '')
    if (token) headers.Authorization = 'Bearer ' + token
    const res = await fetch('http://127.0.0.1:' + HEALTH_PORT + '/', {
      headers, signal: AbortSignal.timeout(1500),
    })
    // Bot yang berjalan tanpa HEALTH_TOKEN selalu membalas 401 dari endpoint
    // health-nya (fail-closed, lihat lib/helpers/health.js di bot). Bila tidak
    // ada token yang diketahui panel dan server membalas 401, artinya server
    // health hidup — bukan mati.
    if (!res.ok && res.status === 401 && !token) {
      return { ok: true, status: res.status, note: 'Health merespons (401 wajar: bot berjalan tanpa HEALTH_TOKEN)' }
    }
    return { ok: res.ok, status: res.status }
  } catch (e) {
    return { ok: false, status: 0, error: e.name === 'TimeoutError' ? 'timeout' : 'tidak terjangkau' }
  }
}

// ---------- info server ----------
// RSS proses dari /proc (Linux), dalam byte. Null bila tidak terbaca.
function procRssBytes(pid) {
  try {
    const text = fs.readFileSync('/proc/' + pid + '/status', 'utf8')
    const m = text.match(/^VmRSS:\s*(\d+)\s*kB/m)
    return m ? Number(m[1]) * 1024 : null
  } catch { return null }
}

// Semua proses node milik bot (index.js induk + main.js pekerja, dan
// sub-bot bila ada): proses dengan cwd == BOT_DIR dan argumen .js.
// Sub-bot worker jalan dengan cwd di subfolder (bots/session@...), jadi
// subfolder BOT_DIR ikut dihitung supaya RAM bot tampil lengkap.
function botProcesses() {
  const result = []
  let entries
  try { entries = fs.readdirSync('/proc') } catch { return result }
  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue
    const pid = Number(name)
    try {
      const cwd = fs.readlinkSync('/proc/' + pid + '/cwd')
      if (cwd !== BOT_DIR && !cwd.startsWith(BOT_DIR + path.sep)) continue
      const cmd = fs.readFileSync('/proc/' + pid + '/cmdline', 'utf8').split('\0').filter(Boolean)
      // Ambil argumen script yang benar: .js terakhir yang bukan nilai flag.
      // Worker sub-bot membawa banyak --allow-fs-read=*.js, jadi .js pertama
      // yang ketemu malah handler.js — padahal prosesnya worker.js.
      const script = [...cmd].reverse().find(a => a.endsWith('.js') && !a.startsWith('--'))
      if (!script || !cmd.some(a => a.includes('node'))) continue
      result.push({ pid, script: path.basename(script), rssBytes: procRssBytes(pid) })
    } catch {}
  }
  return result
}

// Rincian memori dari /proc/meminfo (kB -> byte). Penting di VM ini:
// sebagian RAM "dipinjam" host lewat memory balloon (field Balloon), jadi
// angka used = total - free dari os sangat menyesatkan — balloon terhitung
// terpakai padahal tidak dipakai proses mana pun di dalam VM.
function meminfo() {
  const out = {}
  try {
    for (const line of fs.readFileSync('/proc/meminfo', 'utf8').split('\n')) {
      const m = line.match(/^(\w+):\s*(\d+)\s*kB/)
      if (m) out[m[1]] = Number(m[2]) * 1024
    }
  } catch {}
  return out
}

// Total RSS semua proses yang terlihat di VM ini (byte).
function allProcessesRssBytes() {
  let entries, sum = 0
  try { entries = fs.readdirSync('/proc') } catch { return null }
  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue
    const rss = procRssBytes(Number(name))
    if (rss) sum += rss
  }
  return sum
}

function serverInfo() {
  const totalMem = os.totalmem()
  const freeMem = os.freemem()
  const usedMem = totalMem - freeMem
  const mi = meminfo()
  const balloonBytes = mi.Balloon ?? 0
  const availableBytes = mi.MemAvailable ?? freeMem
  const cacheBytes = (mi.Cached ?? 0) + (mi.SReclaimable ?? 0)
  const swapTotalBytes = mi.SwapTotal ?? 0
  const swapFreeBytes = mi.SwapFree ?? 0
  const swapUsedBytes = Math.max(0, swapTotalBytes - swapFreeBytes)
  // RAM yang benar-benar jadi jatah VM setelah balloon ditarik host, dan
  // pemakaian efektif di dalamnya (available sudah menghitung cache yang
  // bisa dibebaskan kernel kapan saja).
  const effectiveTotalBytes = Math.max(0, totalMem - balloonBytes)
  const effectiveUsedBytes = Math.max(0, effectiveTotalBytes - availableBytes)
  const cpus = os.cpus() || []
  const pm = process.memoryUsage()
  const procs = botProcesses()
  let disk = null
  try {
    const s = fs.statfsSync(BOT_DIR)
    const total = s.blocks * s.bsize
    const free = s.bavail * s.bsize
    disk = { totalBytes: total, freeBytes: free, usedBytes: total - free, usagePct: total ? Math.round(((total - free) / total) * 10000) / 100 : 0 }
  } catch {}
  return {
    memory: {
      totalBytes: totalMem,
      usedBytes: usedMem,
      freeBytes: freeMem,
      usagePct: totalMem ? Math.round((usedMem / totalMem) * 10000) / 100 : 0,
      availableBytes,
      balloonBytes,
      cacheBytes,
      swapTotalBytes,
      swapFreeBytes,
      swapUsedBytes,
      swapUsagePct: swapTotalBytes ? Math.round((swapUsedBytes / swapTotalBytes) * 10000) / 100 : 0,
      processesRssBytes: allProcessesRssBytes(),
      effectiveTotalBytes,
      effectiveUsedBytes,
      effectiveUsagePct: effectiveTotalBytes ? Math.round((effectiveUsedBytes / effectiveTotalBytes) * 10000) / 100 : 0,
    },
    panelMemory: {
      rssBytes: pm.rss, heapUsedBytes: pm.heapUsed, heapTotalBytes: pm.heapTotal,
      externalBytes: pm.external, arrayBuffersBytes: pm.arrayBuffers || 0,
    },
    botProcesses: procs,
    botRssTotalBytes: procs.reduce((sum, p) => sum + (p.rssBytes || 0), 0),
    cpuPct: ramHistory.length ? (ramHistory[ramHistory.length - 1].cpuPct || 0) : 0,
    network: sampleNetRate(),
    botDiskBytes: cachedBotDiskBytes,
    cpu: {
      model: cpus[0] ? cpus[0].model : '-',
      speedGHz: cpus[0] && cpus[0].speed > 0 ? Math.round((cpus[0].speed / 1000) * 100) / 100 : null,
      cores: cpus.length,
    },
    loadAvg: os.loadavg().map(v => Math.round(v * 100) / 100),
    uptimeSec: { panel: Math.floor(process.uptime()), system: Math.floor(os.uptime()) },
    platform: { os: os.type() + ' ' + os.release(), arch: os.arch(), hostname: os.hostname() },
    disk,
    history: ramHistory.slice(),
  }
}

// CPU bot (% dari satu core), dihitung dari /proc/<pid>/stat (utime+stime).
// Disampel bersama RAM supaya grafik CPU di console punya data beneran.
let prevCpuSample = null
function botCpuTicks() {
  let total = 0
  for (const p of botProcesses()) {
    try {
      const stat = fs.readFileSync('/proc/' + p.pid + '/stat', 'utf8')
      const after = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
      total += (Number(after[11]) || 0) + (Number(after[12]) || 0)
    } catch {}
  }
  return total
}
function sampleCpuPct() {
  const now = Date.now()
  const ticks = botCpuTicks()
  let pct = 0
  if (prevCpuSample && now > prevCpuSample.timeMs) {
    pct = Math.max(0, (ticks - prevCpuSample.ticks) * 1000 / (now - prevCpuSample.timeMs))
  }
  prevCpuSample = { ticks, timeMs: now }
  return Math.round(pct * 10) / 10
}

// Laju network VPS (byte/detik) dari /proc/net/dev — jumlah semua
// interface kecuali loopback. Dihitung dari selisih antar panggilan
// serverInfo() (tiap poll /api/status, ~3 detik). Fail-soft: null bila
// belum ada sampel sebelumnya atau /proc/net/dev tidak bisa dibaca.
let prevNetSample = null
function sampleNetRate() {
  try {
    const lines = fs.readFileSync('/proc/net/dev', 'utf8').split('\n')
    let rx = 0, tx = 0
    for (const line of lines) {
      const m = line.match(/^\s*([^:]+):\s*(.*)$/)
      if (!m || m[1].trim() === 'lo') continue
      const f = m[2].trim().split(/\s+/)
      if (f.length < 16) continue
      rx += Number(f[0]) || 0
      tx += Number(f[8]) || 0
    }
    const now = Date.now()
    let rate = null
    if (prevNetSample && now > prevNetSample.timeMs) {
      const dt = (now - prevNetSample.timeMs) / 1000
      rate = {
        rxBps: Math.max(0, Math.round((rx - prevNetSample.rx) / dt)),
        txBps: Math.max(0, Math.round((tx - prevNetSample.tx) / dt)),
      }
    }
    prevNetSample = { rx, tx, timeMs: now }
    return rate
  } catch { return null }
}

// Sampling RAM berkala untuk melihat tren (indikasi memory leak adalah
// RSS bot yang naik terus). Sampel tiap 15 detik, simpan 120 sampel
// (30 menit terakhir) di memori panel.
const ramHistory = []
function sampleRam() {
  const procs = botProcesses()
  const mi = meminfo()
  const balloonBytes = mi.Balloon ?? 0
  const effectiveTotalBytes = Math.max(0, os.totalmem() - balloonBytes)
  const effectiveUsedBytes = Math.max(0, effectiveTotalBytes - (mi.MemAvailable ?? os.freemem()))
  ramHistory.push({
    t: new Date().toISOString(),
    sysUsagePct: Math.round(((os.totalmem() - os.freemem()) / os.totalmem()) * 10000) / 100,
    sysEffectiveUsagePct: effectiveTotalBytes ? Math.round((effectiveUsedBytes / effectiveTotalBytes) * 10000) / 100 : 0,
    balloonBytes,
    swapUsedBytes: Math.max(0, (mi.SwapTotal ?? 0) - (mi.SwapFree ?? 0)),
    botRssBytes: procs.reduce((sum, p) => sum + (p.rssBytes || 0), 0),
    panelRssBytes: process.memoryUsage().rss,
    cpuPct: sampleCpuPct(),
  })
  if (ramHistory.length > 120) ramHistory.splice(0, ramHistory.length - 120)
}
sampleRam()
setInterval(sampleRam, 15000).unref()

// Ukuran folder bot di disk (dipakai Dashboard/Console). Dihitung di latar
// tiap 60 detik supaya /api/status tidak jalan-jalan ke seluruh tree tiap
// 3 detik. Nilai awal 0 sampai hitungan pertama selesai.
let cachedBotDiskBytes = 0
function refreshBotDiskBytes() {
  try { cachedBotDiskBytes = dirSizeBytes(BOT_DIR) } catch { /* abaikan */ }
}
setImmediate(refreshBotDiskBytes)
setInterval(refreshBotDiskBytes, 60000).unref()

// ---------- bersih-bersih aman ----------
// Membersihkan hanya hal yang memang aman dibersihkan kapan saja, tanpa
// pernah menghentikan / me-restart bot dan tanpa menyentuh sessions/,
// databases/, config.js, atau plugins/:
//  - cache halaman kernel (drop_caches) — di VM ini /proc read-only, jadi
//    percobaannya dilaporkan apa adanya; cache sendiri memang dibebaskan
//    kernel otomatis saat RAM dibutuhkan, jadi kegagalan di sini aman.
//  - isi folder tmp/ milik bot (file sementara, bukan datanya)
//  - buffer log panel (hanya bila diminta eksplisit — log memuat kode pairing)
//  - riwayat sampel tren RAM (hanya bila diminta eksplisit)
function dirSizeBytes(dir) {
  let sum = 0
  let entries
  try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return 0 }
  for (const e of entries) {
    const p = path.join(dir, e.name)
    try {
      if (e.isDirectory()) sum += dirSizeBytes(p)
      else sum += fs.statSync(p).size
    } catch {}
  }
  return sum
}

function clearDirContents(dir) {
  let freed = 0
  let entries
  try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return 0 }
  for (const e of entries) {
    const p = path.join(dir, e.name)
    try {
      if (e.isDirectory()) { freed += dirSizeBytes(p); fs.rmSync(p, { recursive: true, force: true }) }
      else { freed += fs.statSync(p).size; fs.rmSync(p, { force: true }) }
    } catch {}
  }
  return freed
}

function cleanupSnapshot() {
  const mi = meminfo()
  return {
    cacheBytes: (mi.Cached ?? 0) + (mi.SReclaimable ?? 0),
    availableBytes: mi.MemAvailable ?? os.freemem(),
    balloonBytes: mi.Balloon ?? 0,
    processesRssBytes: allProcessesRssBytes(),
    tmpBytes: dirSizeBytes(path.join(BOT_DIR, 'tmp')),
    logCount: logs.length,
    historyCount: ramHistory.length,
  }
}

async function cleanup({ dropCache = true, clearTmp = true, clearLogs = false, resetHistory = false } = {}) {
  const before = cleanupSnapshot()
  const items = []
  if (dropCache) {
    try {
      // sync dulu lewat /proc/sys/kernel tidak tersedia; drop_caches '3'
      // membebaskan page cache + dentries/inodes yang bisa dibebaskan.
      fs.writeFileSync('/proc/sys/vm/drop_caches', '3')
      items.push({ id: 'dropCache', label: 'Cache halaman kernel', ok: true, detail: 'Kernel diminta membebaskan cache halaman.', freedBytes: null })
    } catch (e) {
      items.push({ id: 'dropCache', label: 'Cache halaman kernel', ok: false, detail: 'Tidak bisa dari dalam VM ini (' + e.message + '). Aman: kernel membebaskan cache ini otomatis begitu ada proses yang butuh RAM — tidak perlu dibersihkan manual dan tidak akan membuat bot mati.', freedBytes: null })
    }
  }
  if (clearTmp) {
    const tmpDir = path.join(BOT_DIR, 'tmp')
    const freed = fs.existsSync(tmpDir) ? clearDirContents(tmpDir) : 0
    items.push({ id: 'clearTmp', label: 'File sementara bot (tmp/)', ok: true, detail: freed > 0 ? 'Isi tmp/ bot dikosongkan.' : 'tmp/ bot sudah kosong.', freedBytes: freed })
  }
  if (clearLogs) {
    const n = logs.length
    logs.splice(0, logs.length)
    items.push({ id: 'clearLogs', label: 'Log panel', ok: true, detail: n + ' baris log panel dikosongkan.', freedBytes: null })
  }
  if (resetHistory) {
    const n = ramHistory.length
    ramHistory.splice(0, ramHistory.length)
    sampleRam()
    items.push({ id: 'resetHistory', label: 'Riwayat tren RAM', ok: true, detail: n + ' sampel tren direset; sampling dimulai lagi dari sekarang.', freedBytes: null })
  }
  const after = cleanupSnapshot()
  const ext = bot ? null : findExternalBot()
  if (items.length) addLog('panel', 'Bersih-bersih aman dijalankan dari panel web: ' + items.map(i => i.label + (i.ok ? ' ✓' : ' ✗')).join(', ') + '. Bot tidak dihentikan.')
  return { ok: true, botRunning: Boolean(bot || ext), botPid: bot ? bot.pid : ext ? ext.pid : null, before, after, items }
}

// ---------- watchdog ----------
// Saklar watchdog berupa file penanda di folder panel: file ada = nyala.
// Yang membaca saklar ini adalah tugas terjadwal Muse (cron); panel hanya
// menyediakan saklar + statusnya. Default mati (file tidak ada).
const WATCHDOG_FLAG = path.join(panelDir, 'watchdog.enabled')
function watchdogEnabled() { return fs.existsSync(WATCHDOG_FLAG) }
function setWatchdog(enabled) {
  if (enabled) fs.writeFileSync(WATCHDOG_FLAG, 'enabled\n')
  else { try { fs.unlinkSync(WATCHDOG_FLAG) } catch {} }
  addLog('panel', 'Watchdog ' + (enabled ? 'dinyalakan' : 'dimatikan') + ' lewat panel.')
  return watchdogEnabled()
}

// Argumen startup bot (setelah 'index.js'), dibaca dari cmdline prosesnya.
// Dipakai halaman Settings sebagai info (bot dijalankan pm2, bukan panel).
function botArgs() {
  if (bot && Array.isArray(bot.spawnargs)) return bot.spawnargs.slice(1).join(' ')
  // Argumen startup (--login pairing --phone ...) ada di proses main.js
  // (anak index.js), bukan di index.js sendiri — pindai semua proses bot
  // dan ambil argumen sesudah file .js yang dijalankan (bukan nilai flag,
  // mis. --allow-fs-read=*.js di worker).
  for (const p of botProcesses()) {
    try {
      const cmd = fs.readFileSync('/proc/' + p.pid + '/cmdline', 'utf8').split('\0').filter(Boolean)
      const i = cmd.findIndex(a => a.endsWith('.js') && !a.startsWith('-'))
      if (i >= 0 && cmd.length > i + 1) return cmd.slice(i + 1).join(' ')
    } catch { /* lanjut ke proses berikutnya */ }
  }
  return ''
}

async function status() {
  const ext = bot ? null : findExternalBot()
  return {
    running: Boolean(bot || ext),
    pid: bot ? bot.pid : ext ? ext.pid : null,
    managed: bot ? 'panel' : ext ? 'external' : null,
    uptimeSec: bot && startedAt
      ? Math.floor((Date.now() - startedAt) / 1000)
      : ext ? Math.max(0, Math.floor((Date.now() - ext.startedAtMs) / 1000)) : 0,
    lastExit,
    botDir: BOT_DIR,
    configExists: fs.existsSync(path.join(BOT_DIR, 'config.js')),
    node: process.version,
    pm2Args: botArgs(),
    health: await healthCheck(),
    watchdog: { enabled: watchdogEnabled() },
    server: serverInfo(),
  }
}

// ---------- log bot (dari file log pm2) ----------
// Dalam mode dashboard, panel TIDAK menjalankan bot (pm2 yang jadi bos),
// jadi panel tidak menangkap stdout bot. Tapi pm2 sudah menulis output
// bot ke ~/.pm2/logs/<nama>-out.log dan <nama>-error.log — panel tinggal
// membaca ekor file itu, tanpa pindah bos dan tanpa risiko bot dobel.
// (Ini jawaban "log itu penting": log bot tampil di panel, tetap lewat pm2.)
const PM2_LOG_DIR = process.env.PM2_LOG_DIR || path.join(os.homedir(), '.pm2', 'logs')
const BOT_LOG_NAME = process.env.BOT_NAME || 'sailox-bot'
// Nama proses pm2 bot (dipakai restart/stop/start).
const BOT_NAME = process.env.BOT_NAME || 'sailox-bot'
// Folder backup panel (di luar repo bot, supaya tidak mengotori git status).
const BACKUPS_DIR = process.env.PANEL_BACKUPS_DIR || path.join(os.homedir(), 'backups', 'panel')

const sleep = ms => new Promise(r => setTimeout(r, ms))

// Jalankan perintah sistem dengan array argumen (TANPA merangkai string
// shell dari input). Mengembalikan {ok, code, stdout, stderr, error}.
function runCmd(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    execFile(cmd, args, {
      cwd: opts.cwd || BOT_DIR,
      env: { ...process.env, ...(opts.env || {}) },
      timeout: opts.timeout || 120000,
      maxBuffer: 1024 * 1024,
    }, (err, stdout, stderr) => {
      resolve({ ok: !err, code: err ? err.code : 0, stdout: String(stdout || ''), stderr: String(stderr || ''), error: err ? err.message : '' })
    })
  })
}
function tailFileLines(file, maxBytes, maxLines) {
  try {
    const fd = fs.openSync(file, 'r')
    try {
      const size = fs.fstatSync(fd).size
      const start = Math.max(0, size - maxBytes)
      const buf = Buffer.alloc(Math.max(0, size - start))
      fs.readSync(fd, buf, 0, buf.length, start)
      const lines = buf.toString('utf8').split('\n')
      if (start > 0) lines.shift() // baris pertama terpotong di tengah — buang
      if (lines.length && lines[lines.length - 1] === '') lines.pop()
      return lines.slice(-maxLines)
    } finally { fs.closeSync(fd) }
  } catch { return [] }
}
// Ambil timestamp dari awal baris log bot, bila ada.
// Format logger bot: "[DD/MM/YY, HH.MM.SS] LEVEL ..." atau ISO.
function parseLogTs(line) {
  let m = line.match(/^\[(\d{2})\/(\d{2})\/(\d{2}), (\d{2})\.(\d{2})\.(\d{2})\]/)
  if (m) {
    // Log bot memakai WIB (UTC+7), sementara server VPS berzona UTC.
    // Hitung sebagai UTC lalu kurangi 7 jam supaya epoch-nya benar;
    // tanpa ini semua waktu log tampil 7 jam ke depan.
    const t = Date.UTC(2000 + Number(m[3]), Number(m[2]) - 1, Number(m[1]), Number(m[4]), Number(m[5]), Number(m[6])) - 7 * 3600 * 1000
    return Number.isNaN(t) ? null : t
  }
  m = line.match(/^\[?(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})/)
  if (m) {
    const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6]))
    return Number.isNaN(d.getTime()) ? null : d.getTime()
  }
  return null
}
function botLogs() {
  const outFile = path.join(PM2_LOG_DIR, BOT_LOG_NAME + '-out.log')
  const errFile = path.join(PM2_LOG_DIR, BOT_LOG_NAME + '-error.log')
  const lines = []
  // Baris tanpa timestamp mewarisi timestamp dari tetangga terdekat
  // (sebelum/sesudah) di file yang sama. Format log bot tidak konsisten:
  // kotak pesan TIDAK punya timestamp — timestamp-nya justru SETELAH
  // kotak; stack trace sebaliknya (timestamp dulu, baru trace). Jadi
  // cari ke dua arah; tanpa ini ekor log isinya baris tanpa waktu yang
  // menumpuk di belakang dan urutannya salah seiring waktu.
  const collect = (file, level, maxBytes, maxLines) => {
    const raw = []
    for (const text of tailFileLines(file, maxBytes, maxLines)) {
      raw.push({ t: parseLogTs(text), level, text })
    }
    for (let i = 0; i < raw.length; i++) {
      if (raw[i].t != null) continue
      let before = null, after = null
      for (let j = i - 1; j >= 0; j--) { if (raw[j].t != null) { before = { t: raw[j].t, d: i - j }; break } }
      for (let j = i + 1; j < raw.length; j++) { if (raw[j].t != null) { after = { t: raw[j].t, d: j - i }; break } }
      if (before && after) raw[i].t = before.d <= after.d ? before.t : after.t
      else if (before) raw[i].t = before.t
      else if (after) raw[i].t = after.t
    }
    // Baris yang tetap tanpa timestamp (mis. error log pm2: stderr libsignal
    // "Bad MAC" tanpa prefix waktu sama sekali) memakai mtime file sebagai
    // perkiraan waktu. Tanpa ini mereka jadi t=null, ke-sort paling akhir
    // (Infinity) dan tampil seolah-olah baru saja terjadi — padahal
    // sebenarnya sudah lama, dari restart bot.
    let mtime = null
    try { mtime = fs.statSync(file).mtimeMs } catch { /* abaikan */ }
    if (mtime != null) for (const r of raw) if (r.t == null) r.t = mtime
    lines.push(...raw)
  }
  collect(outFile, 'info', 65536, 200)
  collect(errFile, 'error', 32768, 100)
  // Urut kronologis (baris tanpa timestamp sama sekali, bila mtime file
  // juga tak didapat, ditaruh di belakang).
  lines.sort((a, b) => (a.t ?? Infinity) - (b.t ?? Infinity))
  return {
    ok: true,
    lines: lines.slice(-200),
    files: { out: fs.existsSync(outFile), err: fs.existsSync(errFile) },
  }
}

// ---------- perintah console lewat jembatan lokal bot ----------
// Panel TIDAK menyuntik stdin ke proses pm2 (dilarang). Jalur yang sah
// adalah jembatan lokal bot (lib/helpers/localBridge.js): panel menulis
// satu file job ke src/private/bridge/inbox/, bot membacanya (bila
// saklar bridge menyala) dan menjalankan perintah sebagai owner, lalu
// balasannya ditangkap ke outbox. Konsekuensi yang wajar dari jalur ini:
// perintah + balasan juga terkirim ke DM WhatsApp owner dengan penanda
// "[tes Ryn]" — itu penanda audit bawaan jembatan, bukan dari panel.
const BRIDGE_DIR = path.join(BOT_DIR, 'src', 'private', 'bridge')
const BRIDGE_INBOX = path.join(BRIDGE_DIR, 'inbox')
const BRIDGE_OUTBOX = path.join(BRIDGE_DIR, 'outbox')
async function runBridgeCommand(text) {
  const clean = String(text || '').trim()
  if (!clean) return { ok: false, error: 'Perintah kosong.' }
  if (clean.length > 4000) return { ok: false, error: 'Perintah maksimal 4000 karakter.' }
  if (!bot && !findExternalBot()) return { ok: false, error: 'Bot tidak sedang berjalan.' }
  try {
    await fs.promises.mkdir(BRIDGE_INBOX, { recursive: true })
    await fs.promises.mkdir(BRIDGE_OUTBOX, { recursive: true })
  } catch (e) { return { ok: false, error: 'Folder bridge tidak bisa dibuat: ' + e.message } }
  const id = 'panel-' + Date.now().toString(36) + '-' + crypto.randomBytes(3).toString('hex')
  const jobFile = path.join(BRIDGE_INBOX, id + '.json')
  const tmpFile = path.join(BRIDGE_INBOX, '.' + id + '.tmp')
  const outFile = path.join(BRIDGE_OUTBOX, id + '.json')
  try {
    await fs.promises.writeFile(tmpFile, JSON.stringify({ type: 'cmd', text: clean }))
    await fs.promises.rename(tmpFile, jobFile)
  } catch (e) { return { ok: false, error: 'Gagal menulis job bridge: ' + e.message } }
  // Tunggu hasil di outbox (maks 30 detik).
  const deadline = Date.now() + 30000
  while (Date.now() < deadline) {
    await sleep(500)
    let result = null
    try { result = JSON.parse(await fs.promises.readFile(outFile, 'utf8')) } catch { /* belum ada */ }
    if (result) {
      if (!result.ok) return { ok: false, error: result.error || 'Perintah gagal di bot.' }
      const replies = []
      for (const r of result.replies || []) {
        if (!r || typeof r !== 'object') continue
        if (r.kind === 'text' && r.text) replies.push(r.text)
        else if (r.kind) replies.push('[' + r.kind + (r.caption ? ': ' + r.caption : '') + (r.bytes ? ' (' + r.bytes + ' byte)' : '') + ']')
      }
      return { ok: true, replies }
    }
  }
  // Timeout: hapus job dari inbox supaya tidak jalan belakangan sebagai
  // perintah basi (mis. bila bridge baru dinyalakan sesudahnya).
  try { await fs.promises.unlink(jobFile) } catch {}
  return { ok: false, error: 'Bot tidak memproses perintah dalam 30 detik. Jembatan (bridge) kemungkinan mati — nyalakan dengan .config set bridge on dari WhatsApp, lalu coba lagi.' }
}

// ---------- job latar (update / reinstall / backup) ----------
// Satu job berjalan dalam satu waktu; progresnya dibaca klien lewat
// GET /api/jobs/:id (polling 1 detik). Langkahnya mengikuti prototype.
const jobs = new Map()
let activeJob = null
function newJob(kind, labels, botId) {
  const id = 'job-' + Date.now().toString(36) + '-' + crypto.randomBytes(3).toString('hex')
  const job = {
    id, kind, botId: botId || 'sailox-bot',
    steps: labels.map(l => ({ label: l, state: 'wait', detail: '' })),
    done: false, ok: false, error: '', result: null,
    startedAt: new Date().toISOString(),
  }
  jobs.set(id, job)
  if (jobs.size > 10) {
    const first = jobs.keys().next().value
    if (first !== id) jobs.delete(first)
  }
  activeJob = job
  return job
}
function setStep(job, i, state, detail) {
  if (!job.steps[i]) return
  job.steps[i].state = state
  if (detail !== undefined) job.steps[i].detail = detail
}
function finishJob(job, ok, error, result) {
  job.done = true
  job.ok = ok
  job.error = error || ''
  job.result = result || null
  if (activeJob === job) activeJob = null
}

// ---------- backup (tar.gz) ----------
// Arsip isi BOT_DIR, KECUALI: sessions/, bots/ (sesi live + sub-bot),
// node_modules/, tmp/, src/downloads/ (unduhan besar), dan lockfile.
// .env / config.js / databases / src/private ikut (dibutuhkan untuk
// restore); arsipnya hanya bisa diunduh dengan token panel.
function backupFileName(name) {
  const d = new Date()
  const ts = d.getFullYear() + String(d.getMonth() + 1).padStart(2, '0') + String(d.getDate()).padStart(2, '0')
    + String(d.getHours()).padStart(2, '0') + String(d.getMinutes()).padStart(2, '0') + String(d.getSeconds()).padStart(2, '0')
  const clean = String(name || 'backup').trim().replace(/[^A-Za-z0-9_-]+/g, '_').slice(0, 40) || 'backup'
  return ts + '_' + clean + '.tar.gz'
}
async function createBackupArchive(name, auto) {
  await fs.promises.mkdir(BACKUPS_DIR, { recursive: true })
  const file = backupFileName(name)
  const outPath = path.join(BACKUPS_DIR, file)
  // PENTING: --exclude HARUS sebelum operand '.' — GNU tar hanya
  // menerapkan exclude ke file yang disebut SETELAH opsinya. Exclude
  // yang ditaruh sesudah '.' diabaikan (pernah kejadian: node_modules +
  // src/downloads 421 MB ikut masuk ke arsip).
  const r = await runCmd('tar', ['--exclude=./sessions', '--exclude=./bots', '--exclude=./node_modules',
    '--exclude=./tmp', '--exclude=./src/downloads', '--exclude=*/process.lockfile',
    '--exclude=./users.json', '--exclude=./sessions.json', '--exclude=./blocked.json', '--exclude=./.panel-token',
    '-czf', outPath, '-C', BOT_DIR, '.'],
  { cwd: BOT_DIR, timeout: 600000 })
  if (!r.ok) throw new Error('tar gagal: ' + (r.stderr || r.error).slice(0, 500))
  const stat = fs.statSync(outPath)
  return { id: file, name: name || 'Backup manual', t: stat.mtimeMs, size: stat.size, auto: !!auto }
}
function listBackups() {
  let names = []
  try { names = fs.readdirSync(BACKUPS_DIR) } catch { return [] }
  const out = []
  for (const n of names) {
    if (!/\.tar\.gz$/.test(n)) continue
    try {
      const st = fs.statSync(path.join(BACKUPS_DIR, n))
      const m = n.match(/^\d{14}_(.+)\.tar\.gz$/)
      const label = m ? m[1].replace(/_/g, ' ') : n
      out.push({ id: n, name: label, t: st.mtimeMs, size: st.size, auto: /otomatis/i.test(label) })
    } catch {}
  }
  out.sort((a, b) => b.t - a.t)
  return out
}
function backupPath(id) {
  if (!/^[A-Za-z0-9_.-]+\.tar\.gz$/.test(String(id || ''))) throw new Error('ID backup tidak valid.')
  const p = path.resolve(BACKUPS_DIR, id)
  if (p !== path.join(BACKUPS_DIR, id) || !p.startsWith(BACKUPS_DIR + path.sep)) throw new Error('ID backup tidak valid.')
  return p
}

async function runBackupJob(job, name) {
  try {
    setStep(job, 0, 'run', 'Membuat arsip…')
    const b = await createBackupArchive(name, false)
    setStep(job, 0, 'ok', b.id)
    finishJob(job, true, '', { backup: { id: b.id, name: b.name, t: b.t, size: b.size, auto: false } })
  } catch (e) {
    setStep(job, 0, 'fail', String(e.message || e).slice(0, 300))
    finishJob(job, false, String(e.message || e).slice(0, 500), null)
  }
}

// Update dari GitHub: backup dulu, lalu git pull --ff-only. TOLAK bila
// tree VPS kotor (ada editan lokal Veo) atau pull bukan fast-forward —
// jangan pernah menimpa editan lokal. npm install hanya bila
// package.json/package-lock.json berubah. Terakhir restart via pm2.
async function runUpdateJob(job) {
  try {
    setStep(job, 0, 'run', 'Membuat backup…')
    let backup = null
    try { backup = await createBackupArchive('Otomatis sebelum update', true) }
    catch (e) { setStep(job, 0, 'fail', e.message); throw new Error('Backup gagal: ' + e.message) }
    setStep(job, 0, 'ok', backup.id)

    setStep(job, 1, 'run', 'Memeriksa git…')
    const dirty = await runCmd('git', ['status', '--porcelain'], { timeout: 30000 })
    if (!dirty.ok) { setStep(job, 1, 'fail', dirty.stderr || dirty.error); throw new Error('git status gagal: ' + (dirty.stderr || dirty.error).slice(0, 300)) }
    const tracked = dirty.stdout.split('\n').filter(l => l.trim() && !l.startsWith('??'))
    if (tracked.length) {
      setStep(job, 1, 'fail', tracked.slice(0, 10).join('\n'))
      throw new Error('Tree VPS kotor — ada editan lokal yang akan tertimpa:\n' + tracked.slice(0, 10).join('\n') + (tracked.length > 10 ? '\n… +' + (tracked.length - 10) + ' file lagi' : ''))
    }
    const oldHead = (await runCmd('git', ['rev-parse', 'HEAD'], { timeout: 15000 })).stdout.trim()
    const fetch = await runCmd('git', ['fetch', 'origin'], { timeout: 120000 })
    if (!fetch.ok) { setStep(job, 1, 'fail', fetch.stderr || fetch.error); throw new Error('git fetch gagal: ' + (fetch.stderr || fetch.error).slice(0, 300)) }
    const sb = await runCmd('git', ['status', '-sb'], { timeout: 15000 })
    const behind = /\[behind (\d+)\]/.exec(sb.stdout)
    if (!behind) {
      setStep(job, 1, 'skip', 'Sudah yang terbaru')
      setStep(job, 2, 'skip', 'Dependensi tidak berubah')
      setStep(job, 3, 'skip', 'Tidak ada yang di-restart')
      finishJob(job, true, '', { message: 'Sudah yang terbaru.', backup })
      return
    }
    const pull = await runCmd('git', ['pull', '--ff-only'], { timeout: 120000 })
    if (!pull.ok) { setStep(job, 1, 'fail', pull.stderr || pull.error); throw new Error('git pull gagal (bukan fast-forward?): ' + (pull.stderr || pull.error).slice(0, 500)) }
    const newHead = (await runCmd('git', ['rev-parse', 'HEAD'], { timeout: 15000 })).stdout.trim()
    setStep(job, 1, 'ok', oldHead.slice(0, 7) + ' -> ' + newHead.slice(0, 7))

    setStep(job, 2, 'run', 'Memeriksa dependensi…')
    const diff = await runCmd('git', ['diff', '--name-only', oldHead, newHead], { timeout: 15000 })
    const changed = diff.stdout.split('\n').map(s => s.trim()).filter(Boolean)
    if (changed.includes('package-lock.json')) {
      const npm = await runCmd('npm', ['ci', '--no-audit', '--no-fund'], { timeout: 600000 })
      if (!npm.ok) { setStep(job, 2, 'fail', (npm.stderr || npm.error).slice(0, 500)); throw new Error('npm ci gagal: ' + (npm.stderr || npm.error).slice(0, 500)) }
      setStep(job, 2, 'ok', 'npm ci selesai')
    } else if (changed.includes('package.json')) {
      const npm = await runCmd('npm', ['install', '--no-audit', '--no-fund'], { timeout: 600000 })
      if (!npm.ok) { setStep(job, 2, 'fail', (npm.stderr || npm.error).slice(0, 500)); throw new Error('npm install gagal: ' + (npm.stderr || npm.error).slice(0, 500)) }
      setStep(job, 2, 'ok', 'npm install selesai')
    } else setStep(job, 2, 'skip', 'Dependensi tidak berubah')

    setStep(job, 3, 'run', 'Restart bot…')
    const rst = await restartBot()
    if (!rst.ok) { setStep(job, 3, 'fail', rst.error); throw new Error('Restart gagal: ' + rst.error) }
    setStep(job, 3, 'ok', 'Bot kembali (PID ' + rst.pid + ')')
    finishJob(job, true, '', { message: 'Update selesai.', backup, oldHead, newHead })
  } catch (e) {
    finishJob(job, false, String(e.message || e).slice(0, 1000), null)
  }
}

// Reinstall: backup, pm2 stop (supaya bot tidak hidup lagi di tengah
// hapus node_modules), hapus node_modules, npm ci, hidupkan lagi.
// Bot SELALU dihidupkan lagi, walau npm ci gagal.
async function runReinstallJob(job) {
  let stopped = false
  try {
    setStep(job, 0, 'run', 'Membuat backup…')
    let backup = null
    try { backup = await createBackupArchive('Otomatis sebelum reinstall', true) }
    catch (e) { setStep(job, 0, 'fail', e.message); throw new Error('Backup gagal: ' + e.message) }
    setStep(job, 0, 'ok', backup.id)

    setStep(job, 1, 'run', 'Menghentikan bot…')
    const stop = await runCmd('pm2', ['stop', BOT_NAME], { cwd: os.homedir(), timeout: 60000 })
    if (!stop.ok) { setStep(job, 1, 'fail', stop.stderr || stop.error); throw new Error('pm2 stop gagal: ' + (stop.stderr || stop.error).slice(0, 300)) }
    stopped = true
    setStep(job, 1, 'ok', 'Bot dihentikan')

    setStep(job, 2, 'run', 'Menghapus node_modules…')
    try { fs.rmSync(path.join(BOT_DIR, 'node_modules'), { recursive: true, force: true }) }
    catch (e) { setStep(job, 2, 'fail', e.message); throw new Error('Hapus node_modules gagal: ' + e.message) }
    setStep(job, 2, 'ok', 'node_modules dihapus')

    setStep(job, 3, 'run', 'npm ci…')
    const npm = await runCmd('npm', ['ci', '--no-audit', '--no-fund'], { timeout: 600000 })
    let npmErr = ''
    if (!npm.ok) { npmErr = 'npm ci gagal: ' + (npm.stderr || npm.error).slice(0, 500); setStep(job, 3, 'fail', npmErr) }
    else setStep(job, 3, 'ok', 'npm ci selesai')

    const start = await runCmd('pm2', ['restart', BOT_NAME], { cwd: os.homedir(), timeout: 60000 })
    if (!start.ok) throw new Error('Bot gagal dihidupkan lagi: ' + (start.stderr || start.error).slice(0, 300) + (npmErr ? ' | ' + npmErr : ''))
    stopped = false
    if (npmErr) throw new Error(npmErr + ' — bot sudah dihidupkan lagi, tapi dependensi mungkin belum lengkap.')
    finishJob(job, true, '', { message: 'Reinstall selesai.', backup })
  } catch (e) {
    if (stopped) { try { await runCmd('pm2', ['restart', BOT_NAME], { cwd: os.homedir(), timeout: 60000 }) } catch {} }
    finishJob(job, false, String(e.message || e).slice(0, 1000), null)
  }
}

// ---------- file manager (hanya di dalam BOT_DIR) ----------
// Yang TIDAK PERNAH bisa dibuka dari panel:
//  - sessions/ dan bots/ (sesi WhatsApp live + sub-bot — kredensial akun)
//  - .git/ dan node_modules/ (repo + dependensi, bukan untuk diedit dari HP)
//  - config.js, .env*, universal.local.json (berisi rahasia / API key)
//  - process.lockfile / *.lockfile (lock proses hidup, khusus tulis/hapus)
const FM_BLOCKED_DIRS = new Set(['sessions', 'bots', '.git', 'node_modules'])
const FM_BLOCKED_FILES = new Set(['config.js', 'universal.local.json', 'users.json', 'sessions.json', 'blocked.json', '.panel-token'])
const FM_BLOCKED_BASENAME_RE = /^\.env($|\.)/
const FM_BINARY_EXT = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'ico', 'mp4', 'webm', 'mov', 'mp3', 'ogg', 'wav', 'm4a', 'pdf', 'zip', 'tar', 'gz', 'xz', '7z', 'rar', 'sqlite', 'db', 'ttf', 'otf', 'woff', 'woff2', 'eot', 'exe', 'so', 'dll', 'node', 'pyc', 'class', 'wasm'])

function fmResolve(relPath) {
  let rel = String(relPath || '/').replace(/\\/g, '/')
  if (!rel.startsWith('/')) rel = '/' + rel
  const abs = path.resolve(BOT_DIR, '.' + rel)
  if (abs !== BOT_DIR && !abs.startsWith(BOT_DIR + path.sep)) throw new Error('Path di luar folder bot.')
  return abs
}
function fmCheck(abs, forWrite) {
  const rel = path.relative(BOT_DIR, abs)
  if (!rel || rel === '.') return
  const segs = rel.split(path.sep)
  if (segs.some(s => FM_BLOCKED_DIRS.has(s))) throw new Error('Folder itu tidak bisa dibuka dari panel (sesi / dependensi / repo).')
  const base = path.basename(abs)
  if (FM_BLOCKED_FILES.has(base)) throw new Error('File itu tidak bisa dibuka dari panel (berisi rahasia).')
  if (FM_BLOCKED_BASENAME_RE.test(base)) throw new Error('File itu tidak bisa dibuka dari panel (berisi rahasia).')
  if (forWrite && (base === 'process.lockfile' || base.endsWith('.lockfile'))) throw new Error('File lock tidak bisa diubah dari panel.')
}
// Selesaikan symlink (termasuk folder induk untuk file baru) lalu pastikan
// hasil akhirnya tetap di dalam BOT_DIR.
function fmTarget(relPath, forWrite) {
  const abs = fmResolve(relPath)
  let real
  try { real = fs.realpathSync(abs) }
  catch {
    const parent = path.dirname(abs)
    let realParent
    try { realParent = fs.realpathSync(parent) } catch { throw new Error('Folder induk tidak ada: ' + path.dirname(relPath)) }
    if (realParent !== BOT_DIR && !realParent.startsWith(BOT_DIR + path.sep)) throw new Error('Path di luar folder bot.')
    real = path.join(realParent, path.basename(abs))
  }
  if (real !== BOT_DIR && !real.startsWith(BOT_DIR + path.sep)) throw new Error('Path di luar folder bot.')
  fmCheck(real, forWrite)
  return real
}
function isBinaryFile(abs, size) {
  if (size > 200000) return true
  const ext = path.extname(abs).slice(1).toLowerCase()
  if (FM_BINARY_EXT.has(ext)) return true
  try {
    const fd = fs.openSync(abs, 'r')
    try {
      const buf = Buffer.alloc(Math.min(8192, size))
      fs.readSync(fd, buf, 0, buf.length, 0)
      return buf.includes(0)
    } finally { fs.closeSync(fd) }
  } catch { return false }
}
function listFilesHandler(rel) {
  const abs = fmTarget(rel, false)
  const st = fs.statSync(abs)
  if (!st.isDirectory()) throw new Error('Bukan folder.')
  const entries = fs.readdirSync(abs, { withFileTypes: true })
  const out = []
  for (const e of entries) {
    const p = path.join(abs, e.name)
    try { fmCheck(p, false) } catch { continue } // yang dilarang tidak ditampilkan
    let s
    try { s = fs.statSync(p) } catch { continue }
    const relP = '/' + path.relative(BOT_DIR, p).split(path.sep).join('/')
    out.push({
      name: e.name, path: relP,
      dir: s.isDirectory(),
      size: s.isDirectory() ? null : s.size,
      mtime: s.mtimeMs,
      binary: s.isDirectory() ? false : isBinaryFile(p, s.size),
    })
  }
  out.sort((a, b) => (b.dir - a.dir) || a.name.localeCompare(b.name))
  return out
}
function writeFileAtomic(abs, data) {
  const tmp = abs + '.tmp-' + process.pid + '-' + crypto.randomBytes(3).toString('hex')
  try {
    fs.writeFileSync(tmp, data)
    fs.renameSync(tmp, abs)
  } catch (e) {
    try { fs.unlinkSync(tmp) } catch {}
    throw e
  }
}

// ---------- http helpers ----------
function sendJson(res, code, obj) {
  const body = JSON.stringify(obj)
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' })
  res.end(body)
}
function readBody(req, maxBytes = 65536) {
  return new Promise(resolve => {
    let data = ''
    // Potong di batas (tanpa memutus koneksi) — JSON yang terpotong gagal
    // parse dan dianggap {} oleh handler, jadi request tidak menggantung.
    req.on('data', c => { if (data.length < maxBytes) data += String(c).slice(0, maxBytes - data.length) })
    req.on('end', () => { try { resolve(JSON.parse(data || '{}')) } catch { resolve({}) } })
  })
}

const MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.ico': 'image/x-icon', '.svg': 'image/svg+xml', '.webp': 'image/webp' }

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost')

  // Hard block: (IP+UA) yang diblokir mendapat 403 untuk SEMUA request
  // (halaman login + semua API). Login berhasil TIDAK membuka blokir.
  if (rejectIfBlocked(req, res)) return

  if (url.pathname.startsWith('/api/')) {
    // --- endpoint publik (tanpa session) ---
    // /api/auth/status: apakah panel masih butuh setup admin pertama.
    if (url.pathname === '/api/auth/status' && req.method === 'GET') {
      return sendJson(res, 200, { ok: true, setupNeeded: loadUsers().length === 0 })
    }
    if (url.pathname === '/api/auth/setup' && req.method === 'POST') return handleSetup(req, res)
    if (url.pathname === '/api/auth/login' && req.method === 'POST') return handleLogin(req, res)

    // --- semua endpoint lain WAJIB session valid (atau token lama,
    // selama belum ada user sama sekali — jendela migrasi) ---
    const ctx = authContext(req)
    if (!ctx) return sendJson(res, 401, { ok: false, error: 'Belum masuk. Silakan login dulu.' })
    const mutating = req.method === 'POST' || req.method === 'PUT' || req.method === 'DELETE' || req.method === 'PATCH'
    if (mutating && !requireCsrf(req, res, ctx)) return
    const seg = url.pathname.split('/').filter(Boolean)

    // --- auth: logout / me / ganti password ---
    if (url.pathname === '/api/auth/logout' && req.method === 'POST') {
      if (ctx.type === 'session') { destroySession(ctx.session.id); authLog('Logout: "' + ctx.user.username + '"') }
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Set-Cookie': clearSessionCookieHeader() })
      return res.end(JSON.stringify({ ok: true }))
    }
    if (url.pathname === '/api/auth/me' && req.method === 'GET') {
      const bots = ctxBots(ctx).map(id => botById(id)).filter(Boolean).map(b => ({ id: b.id, name: b.name }))
      const user = ctx.type === 'legacy'
        ? { id: 'legacy', username: '(token)', role: 'admin', bots: bots.map(b => b.id), createdAt: 0 }
        : publicUser(ctx.user)
      return sendJson(res, 200, { ok: true, user, legacy: ctx.type === 'legacy', bots, csrf: ctx.type === 'session' ? ctx.session.csrf : null })
    }
    if (url.pathname === '/api/auth/change-password' && req.method === 'POST') {
      if (ctx.type !== 'session') return sendJson(res, 400, { ok: false, error: 'Mode token lama tidak bisa ganti password. Selesaikan setup dulu.' })
      const body = await readBody(req)
      if (!verifyPassword(String(body.oldPassword || ''), ctx.user.passwordHash)) return sendJson(res, 401, { ok: false, error: 'Password lama salah.' })
      const next = String(body.newPassword || '')
      if (!validPassword(next)) return sendJson(res, 400, { ok: false, error: 'Password baru minimal 8 karakter.' })
      if (next === String(body.oldPassword || '')) return sendJson(res, 400, { ok: false, error: 'Password baru harus berbeda dari yang lama.' })
      ctx.user.passwordHash = hashPassword(next)
      saveUsers()
      // Cabut semua session lain user ini (supaya session yang mungkin
      // dicuri ikut mati); session sekarang tetap jalan.
      destroyUserSessions(ctx.user.id, ctx.session.id)
      authLog('Password diganti: "' + ctx.user.username + '"')
      return sendJson(res, 200, { ok: true })
    }

    // --- manajemen user (admin saja) ---
    if (url.pathname === '/api/users' && req.method === 'GET') {
      if (!requireAdmin(req, res, ctx)) return
      return sendJson(res, 200, { ok: true, users: loadUsers().map(publicUser), bots: botRegistry().map(b => ({ id: b.id, name: b.name })) })
    }
    if (url.pathname === '/api/users' && req.method === 'POST') {
      if (!requireAdmin(req, res, ctx)) return
      const body = await readBody(req)
      const username = String(body.username || '').trim().toLowerCase()
      const password = String(body.password || '')
      const role = body.role === 'admin' ? 'admin' : 'user'
      const known = botRegistry().map(b => b.id)
      let bots = Array.isArray(body.bots) ? body.bots.map(String).filter(id => known.includes(id)) : []
      if (!validUsername(username)) return sendJson(res, 400, { ok: false, error: 'Username 3–32 karakter (huruf kecil, angka, _ atau -).' })
      if (!validPassword(password)) return sendJson(res, 400, { ok: false, error: 'Password minimal 8 karakter.' })
      if (findUserByUsername(username)) return sendJson(res, 400, { ok: false, error: 'Username "' + username + '" sudah dipakai.' })
      if (role === 'admin' && bots.length === 0) bots = known
      const user = { id: 'u-' + crypto.randomBytes(6).toString('hex'), username, passwordHash: hashPassword(password), role, bots, createdAt: Date.now() }
      loadUsers().push(user)
      saveUsers()
      authLog('User dibuat: "' + username + '" (' + role + ') oleh "' + ctx.user.username + '"')
      return sendJson(res, 200, { ok: true, user: publicUser(user) })
    }
    if (seg[0] === 'api' && seg[1] === 'users' && seg.length === 3 && req.method === 'PATCH') {
      if (!requireAdmin(req, res, ctx)) return
      const body = await readBody(req)
      const user = findUserById(seg[2])
      if (!user) return sendJson(res, 404, { ok: false, error: 'User tidak ditemukan.' })
      if (body.role !== undefined) {
        const nextRole = body.role === 'admin' ? 'admin' : 'user'
        if (user.role === 'admin' && nextRole !== 'admin' && adminCount() <= 1) return sendJson(res, 400, { ok: false, error: 'Tidak bisa: ini admin terakhir.' })
        user.role = nextRole
      }
      if (body.bots !== undefined) {
        if (!Array.isArray(body.bots)) return sendJson(res, 400, { ok: false, error: 'bots harus berupa daftar.' })
        const known = botRegistry().map(b => b.id)
        user.bots = body.bots.map(String).filter(id => known.includes(id))
      }
      saveUsers()
      authLog('User diubah: "' + user.username + '" oleh "' + ctx.user.username + '"')
      return sendJson(res, 200, { ok: true, user: publicUser(user) })
    }
    if (seg[0] === 'api' && seg[1] === 'users' && seg.length === 3 && req.method === 'DELETE') {
      if (!requireAdmin(req, res, ctx)) return
      const user = findUserById(seg[2])
      if (!user) return sendJson(res, 404, { ok: false, error: 'User tidak ditemukan.' })
      if (user.id === ctx.user.id) return sendJson(res, 400, { ok: false, error: 'Tidak bisa menghapus diri sendiri.' })
      if (user.role === 'admin' && adminCount() <= 1) return sendJson(res, 400, { ok: false, error: 'Tidak bisa: ini admin terakhir.' })
      const list = loadUsers()
      list.splice(list.indexOf(user), 1)
      saveUsers()
      destroyUserSessions(user.id)
      authLog('User dihapus: "' + user.username + '" oleh "' + ctx.user.username + '"')
      return sendJson(res, 200, { ok: true })
    }
    if (url.pathname === '/api/auth/reset-password' && req.method === 'POST') {
      if (!requireAdmin(req, res, ctx)) return
      const body = await readBody(req)
      const user = findUserById(String(body.userId || ''))
      if (!user) return sendJson(res, 404, { ok: false, error: 'User tidak ditemukan.' })
      const next = String(body.newPassword || '')
      if (!validPassword(next)) return sendJson(res, 400, { ok: false, error: 'Password baru minimal 8 karakter.' })
      user.passwordHash = hashPassword(next)
      saveUsers()
      destroyUserSessions(user.id) // semua session user itu mati; login lagi dengan password baru
      authLog('Password direset: "' + user.username + '" oleh "' + ctx.user.username + '"')
      return sendJson(res, 200, { ok: true })
    }

    // --- blokir login (admin saja): daftar + buka blokir manual ---
    // GET /api/blocks: daftar (IP+UA) yang sedang diblokir (tanpa rahasia).
    // POST /api/blocks/unblock {key}: buka blokir satu entri.
    if (url.pathname === '/api/blocks' && req.method === 'GET') {
      if (!requireAdmin(req, res, ctx)) return
      const list = pruneBlocked().map(b => ({ ip: b.ip, ua: b.ua, reason: b.reason, blockedAt: b.blockedAt, expiresAt: b.expiresAt, key: b.key }))
      return sendJson(res, 200, { ok: true, blocked: list })
    }
    if (url.pathname === '/api/blocks/unblock' && req.method === 'POST') {
      if (!requireAdmin(req, res, ctx)) return
      const body = await readBody(req)
      const removed = unblockKey(String(body.key || ''), ctx.user.username)
      if (!removed) return sendJson(res, 404, { ok: false, error: 'Blokir tidak ditemukan (mungkin sudah kedaluwarsa).' })
      return sendJson(res, 200, { ok: true })
    }

    // --- status / log / power (per-bot) ---
    if (url.pathname === '/api/status' && req.method === 'GET') {
      const botId = requireBot(req, res, ctx, null)
      if (!botId) return
      const st = await status()
      st.bots = ctxBots(ctx).map(id => botById(id)).filter(Boolean).map(b => ({ id: b.id, name: b.name }))
      return sendJson(res, 200, st)
    }
    if (url.pathname === '/api/logs' && req.method === 'GET') return sendJson(res, 200, { logs: logs.slice(-300) })
    if (url.pathname === '/api/bot-logs' && req.method === 'GET') {
      const botId = requireBot(req, res, ctx, null)
      if (!botId) return
      return sendJson(res, 200, botLogs())
    }
    if (url.pathname === '/api/start' && req.method === 'POST') {
      const body = await readBody(req)
      const botId = requireBot(req, res, ctx, body)
      if (!botId) return
      return sendJson(res, 200, await startBot())
    }
    if (url.pathname === '/api/stop' && req.method === 'POST') {
      const body = await readBody(req)
      const botId = requireBot(req, res, ctx, body)
      if (!botId) return
      return sendJson(res, 200, stopBot())
    }
    if (url.pathname === '/api/restart' && req.method === 'POST') {
      const body = await readBody(req)
      const botId = requireBot(req, res, ctx, body)
      if (!botId) return
      return sendJson(res, 200, await restartBot())
    }
    if (url.pathname === '/api/kill' && req.method === 'POST') {
      const body = await readBody(req)
      const botId = requireBot(req, res, ctx, body)
      if (!botId) return
      return sendJson(res, 200, killBot())
    }
    if (url.pathname === '/api/command' && req.method === 'POST') {
      const body = await readBody(req)
      const botId = requireBot(req, res, ctx, body)
      if (!botId) return
      return sendJson(res, 200, await runBridgeCommand(body.text))
    }
    if (url.pathname === '/api/cleanup' && req.method === 'POST') {
      const body = await readBody(req)
      const botId = requireBot(req, res, ctx, body)
      if (!botId) return
      return sendJson(res, 200, await cleanup(body))
    }
    if (url.pathname === '/api/watchdog' && req.method === 'POST') {
      if (!requireAdmin(req, res, ctx)) return
      const body = await readBody(req)
      return sendJson(res, 200, { ok: true, watchdog: { enabled: setWatchdog(Boolean(body.enabled)) } })
    }
    if (url.pathname === '/api/input' && req.method === 'POST') {
      const body = await readBody(req)
      const botId = requireBot(req, res, ctx, body)
      if (!botId) return
      const { line } = body
      if (!bot) {
        if (findExternalBot()) return sendJson(res, 200, { ok: false, error: 'Bot berjalan di luar panel, jadi input prompt tidak bisa dikirim. Restart lewat panel dulu supaya bot dikelola panel dan input aktif.' })
        return sendJson(res, 200, { ok: false, error: 'Bot tidak berjalan.' })
      }
      bot.stdin.write(String(line || '') + '\n')
      addLog('panel', '> ' + String(line || ''))
      return sendJson(res, 200, { ok: true })
    }
    // Job latar (update / reinstall / backup) — satu dalam satu waktu.
    if (url.pathname === '/api/jobs' && req.method === 'POST') {
      const body = await readBody(req)
      const botId = requireBot(req, res, ctx, body)
      if (!botId) return
      if (activeJob) return sendJson(res, 200, { ok: false, error: 'Ada job lain yang sedang berjalan (' + activeJob.kind + '). Tunggu sampai selesai.' })
      const kind = String(body.kind || '')
      if (kind === 'update') {
        const job = newJob('update', ['Buat backup', 'git pull', 'npm install (jika dependensi berubah)', 'Restart bot'], botId)
        runUpdateJob(job)
        return sendJson(res, 200, { ok: true, jobId: job.id })
      }
      if (kind === 'reinstall') {
        const job = newJob('reinstall', ['Buat backup', 'Hentikan bot', 'Hapus node_modules', 'npm install'], botId)
        runReinstallJob(job)
        return sendJson(res, 200, { ok: true, jobId: job.id })
      }
      if (kind === 'backup') {
        const job = newJob('backup', ['Buat backup'], botId)
        runBackupJob(job, String(body.name || ''))
        return sendJson(res, 200, { ok: true, jobId: job.id })
      }
      return sendJson(res, 400, { ok: false, error: 'Jenis job tidak dikenal: ' + kind })
    }
    if (seg[0] === 'api' && seg[1] === 'jobs' && seg.length === 3 && req.method === 'GET') {
      const job = jobs.get(seg[2])
      if (!job) return sendJson(res, 404, { ok: false, error: 'Job tidak ditemukan.' })
      if (!canAccessBot(ctx, job.botId || 'sailox-bot')) return sendJson(res, 403, { ok: false, error: 'Kamu tidak punya akses ke bot ini.' })
      return sendJson(res, 200, { id: job.id, kind: job.kind, steps: job.steps, done: job.done, ok: job.ok, error: job.error, result: job.result })
    }
    // File manager.
    if (url.pathname === '/api/files' && req.method === 'GET') {
      const botId = requireBot(req, res, ctx, null)
      if (!botId) return
      try { return sendJson(res, 200, { ok: true, files: listFilesHandler(url.searchParams.get('path') || '/') }) }
      catch (e) { return sendJson(res, 400, { ok: false, error: e.message }) }
    }
    if (url.pathname === '/api/files/content' && req.method === 'GET') {
      const botId = requireBot(req, res, ctx, null)
      if (!botId) return
      try {
        const abs = fmTarget(url.searchParams.get('path') || '/', false)
        const st = fs.statSync(abs)
        if (!st.isFile()) throw new Error('Bukan file.')
        if (st.size > 200000) throw new Error('File terlalu besar untuk diedit di panel (maks 200 KB).')
        if (isBinaryFile(abs, st.size)) throw new Error('File biner tidak bisa diedit di sini.')
        return sendJson(res, 200, { ok: true, content: fs.readFileSync(abs, 'utf8') })
      } catch (e) { return sendJson(res, 400, { ok: false, error: e.message }) }
    }
    if (url.pathname === '/api/files/write' && req.method === 'POST') {
      try {
        const body = await readBody(req, 512 * 1024)
        const botId = requireBot(req, res, ctx, body)
        if (!botId) return
        const content = String(body.content ?? '')
        if (content.length > 200000) throw new Error('Isi file maksimal 200 KB.')
        const abs = fmTarget(body.path || '/', true)
        writeFileAtomic(abs, content)
        return sendJson(res, 200, { ok: true })
      } catch (e) { return sendJson(res, 400, { ok: false, error: e.message }) }
    }
    if (url.pathname === '/api/files/upload' && req.method === 'POST') {
      try {
        const body = await readBody(req, 16 * 1024 * 1024)
        const botId = requireBot(req, res, ctx, body)
        if (!botId) return
        const buf = Buffer.from(String(body.base64 || ''), 'base64')
        if (!buf.length) throw new Error('File kosong.')
        if (buf.length > 10 * 1024 * 1024) throw new Error('File maksimal 10 MB.')
        const abs = fmTarget(body.path || '/', true)
        writeFileAtomic(abs, buf)
        return sendJson(res, 200, { ok: true })
      } catch (e) { return sendJson(res, 400, { ok: false, error: e.message }) }
    }
    if (url.pathname === '/api/files/rename' && req.method === 'POST') {
      try {
        const body = await readBody(req)
        const botId = requireBot(req, res, ctx, body)
        if (!botId) return
        const newName = String(body.newName || '').trim()
        if (!newName || newName.includes('/') || newName.includes('\\') || newName === '.' || newName === '..') throw new Error('Nama tidak boleh kosong atau berisi "/".')
        const abs = fmTarget(body.path || '/', true)
        if (abs === BOT_DIR) throw new Error('Folder bot tidak bisa diganti namanya.')
        const target = path.join(path.dirname(abs), newName)
        fmCheck(target, true)
        if (fs.existsSync(target)) throw new Error('Nama itu sudah dipakai di folder ini.')
        fs.renameSync(abs, target)
        return sendJson(res, 200, { ok: true })
      } catch (e) { return sendJson(res, 400, { ok: false, error: e.message }) }
    }
    if (url.pathname === '/api/files/delete' && req.method === 'POST') {
      try {
        const body = await readBody(req)
        const botId = requireBot(req, res, ctx, body)
        if (!botId) return
        const abs = fmTarget(body.path || '/', true)
        if (abs === BOT_DIR) throw new Error('Folder bot tidak bisa dihapus.')
        fs.rmSync(abs, { recursive: true, force: true })
        return sendJson(res, 200, { ok: true })
      } catch (e) { return sendJson(res, 400, { ok: false, error: e.message }) }
    }
    // Backups.
    if (url.pathname === '/api/backups' && req.method === 'GET') {
      const botId = requireBot(req, res, ctx, null)
      if (!botId) return
      return sendJson(res, 200, { ok: true, backups: listBackups() })
    }
    if (seg[0] === 'api' && seg[1] === 'backups' && seg.length === 3 && req.method === 'DELETE') {
      const botId = requireBot(req, res, ctx, null)
      if (!botId) return
      try {
        fs.unlinkSync(backupPath(seg[2]))
        return sendJson(res, 200, { ok: true })
      } catch (e) { return sendJson(res, 400, { ok: false, error: e.message }) }
    }
    if (seg[0] === 'api' && seg[1] === 'backups' && seg.length === 4 && seg[3] === 'download' && req.method === 'GET') {
      const botId = requireBot(req, res, ctx, null)
      if (!botId) return
      try {
        const p = backupPath(seg[2])
        const st = fs.statSync(p)
        res.writeHead(200, { 'Content-Type': 'application/gzip', 'Content-Length': st.size, 'Content-Disposition': 'attachment; filename="' + path.basename(p) + '"' })
        fs.createReadStream(p).pipe(res)
        return
      } catch (e) { return sendJson(res, 404, { ok: false, error: e.message }) }
    }
    return sendJson(res, 404, { ok: false, error: 'Endpoint tidak dikenal.' })
  }

  // file statis dari public/ — '/' membuka halaman login.
  const name = url.pathname === '/' ? 'login.html' : url.pathname.slice(1)
  const file = path.join(PUBLIC_DIR, name)
  if (!file.startsWith(PUBLIC_DIR) || !fs.existsSync(file)) { res.writeHead(404); return res.end('Not found') }
  res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'text/plain', 'Cache-Control': 'no-store' })
  fs.createReadStream(file).pipe(res)
})

server.listen(PORT, HOST, () => {
  console.log('[panel] Sailox Panel jalan di http://' + HOST + ':' + PORT)
  console.log('[panel] BOT_DIR: ' + BOT_DIR)
  if (HOST === '127.0.0.1') console.log('[panel] Mode lokal: hanya bisa dibuka dari HP/perangkat ini sendiri.')
  const n = loadUsers().length
  if (n === 0) console.log('[panel] BELUM ADA USER: mode setup — token lama masih berlaku sampai admin pertama dibuat.')
  else console.log('[panel] Auth: ' + n + ' user terdaftar (token lama pensiun).')
})
