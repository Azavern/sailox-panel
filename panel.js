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
//    Kendali daya memakai konteks registry dan PM2; Stop tetap berhenti.
//    Restart menunggu proses lama berhenti sebelum Start target yang sama.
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
import { containedPath } from './lib/security-policy.mjs'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { createPairingLog, sensitiveLogLine } from './lib/pairing-log.mjs'
import { createProcessManager, processEnvironment } from './lib/process-manager.mjs'
import { loadOrMigrateRegistry, readRegistry, RegistryError } from './lib/registry.mjs'
import { createSecretStore } from './lib/secret-store.mjs'
import { createProvisioner } from './lib/provisioning.mjs'

export function createPanel(env = process.env, { resolveSecret } = {}) {
const timers = []
const panelDir = path.dirname(fileURLToPath(import.meta.url))
const defaultBotDir = fs.existsSync(path.join(panelDir, 'index.js'))
  ? panelDir
  : path.resolve(panelDir, '..')
// Semua lokasi yang berisi state panel dapat diarahkan ke fixture terisolasi.
// Nama lama tetap didukung agar cara menjalankan panel live tidak berubah.
const PANEL_DATA_DIR = path.resolve(env.PANEL_DATA_DIR || panelDir)
const BOT_DIR = env.PANEL_BOT_ROOT || env.BOT_DIR
  ? path.resolve(env.PANEL_BOT_ROOT || env.BOT_DIR)
  : defaultBotDir
const PORT = Number(env.PANEL_PORT ?? 8787)
const HOST = env.PANEL_HOST || '127.0.0.1'
const TOKEN = env.PANEL_TOKEN || ''
const HEALTH_PORT = Number(env.BOT_HEALTH_PORT || 3000)
const PUBLIC_DIR = path.join(panelDir, 'public')
const REGISTRY_FILE = env.PANEL_REGISTRY_FILE || path.join(PANEL_DATA_DIR, 'data', 'bots.json')
const PROC_ROOT = env.PANEL_PROC_ROOT || '/proc'
const PM2_COMMAND = env.PANEL_PM2_COMMAND || env.PM2_BIN || 'pm2'
const secretStore = createSecretStore(PANEL_DATA_DIR)
resolveSecret ||= (ref, botId) => secretStore.read(ref, botId)
let registry
try {
  registry = loadOrMigrateRegistry({
    file: REGISTRY_FILE,
    botDir: BOT_DIR,
    pm2Name: env.BOT_NAME || 'sailox-bot',
    healthPort: HEALTH_PORT,
    label: env.PANEL_LEGACY_LABEL || 'Velaryna',
  })
} catch (error) {
  // Registry rusak adalah kondisi gagal tertutup. Jangan membuat registry
  // kosong dan jangan membuka listener yang dapat mengendalikan target salah.
  const message = error instanceof RegistryError ? error.message : 'Registry bot tidak dapat dimuat.'
  console.error('[panel] GAGAL MEMUAT REGISTRY: ' + message)
  throw error
}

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
const USERS_FILE = path.join(PANEL_DATA_DIR, 'users.json')
const SESSIONS_FILE = path.join(PANEL_DATA_DIR, 'sessions.json')
const SESSION_MAX_AGE_MS = 7 * 24 * 3600 * 1000 // 7 hari
const SESSION_COOKIE = 'panel_session'
const SCRYPT_N = 16384, SCRYPT_R = 8, SCRYPT_P = 1, SCRYPT_KEYLEN = 64
const PUBLIC_ORIGIN = env.PANEL_PUBLIC_ORIGIN || 'https://panel.sailox.my.id'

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
  return { id: u.id, username: u.username, role: u.role, capabilities: u.capabilities || {}, bots: [...(u.bots || [])], createdAt: u.createdAt }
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
timers.push(setInterval(pruneSessions, 3600000).unref()) // bersihkan session kedaluwarsa tiap jam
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
timers.push(setInterval(pruneLoginFails, 3600000).unref())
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
const BLOCKED_FILE = path.join(PANEL_DATA_DIR, 'blocked.json')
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
timers.push(setInterval(pruneBlocked, 3600000).unref()) // bersihkan blokir kedaluwarsa tiap jam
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

// --- registry bot persisten dan konteks tervalidasi ---
// Registry dibaca sekali saat boot, lalu seluruh jalur baca mengonsumsi
// konteks immutable dari data yang sudah divalidasi. Request hanya boleh
// memilih ID; path, port, dan nama pm2 tidak pernah dipercaya dari request.
function botRegistry() {
  return registry.bots.map((b) => ({
    id: b.id, name: b.label, label: b.label, botDir: b.dir,
    pm2Name: b.process.pm2Name, entrypoint: b.process.entrypoint,
    healthHost: b.health.host, healthPort: b.health.port,
    envSecretRefs: { ...b.envSecretRefs }, process: { ...b.process }, health: { ...b.health }, adapter: { ...b.adapter },
    protection: { ...b.protection }, adopted: Boolean(b.process.adopted),
    logOutPath: b.process.logOutPath, logErrPath: b.process.logErrPath,
    registryRevision: registry.revision, permissions: { read: true, mutate: b.protection.mutationsEnabled && !b.protection.liveProtected },
  }))
}
function botById(id) { return botRegistry().find(b => b.id === id) || null }
function resolveBotId(req, body) {
  const raw = (req.method === 'GET' || req.method === 'DELETE')
    ? new URL(req.url, 'http://localhost').searchParams.get('bot')
    : body && body.botId
  // Missing ID is an error. This deliberately has no Sailox fallback.
  const id = typeof raw === 'string' ? raw.trim() : ''
  return id && botRegistry().some(b => b.id === id) ? id : null
}
function requireBotContext(req, res, ctx, body, { allowMutation = false } = {}) {
  const botId = resolveBotId(req, body)
  if (!botId) { sendJson(res, 400, { ok: false, error: 'botId wajib diisi dan harus dikenal.' }); return null }
  const botCtx = botById(botId)
  if (!botCtx) { sendJson(res, 400, { ok: false, error: 'Bot tidak dikenal.' }); return null }
  if (!canAccessBot(ctx, botId)) { sendJson(res, 403, { ok: false, error: 'Kamu tidak punya akses ke bot ini.' }); return null }
  if (allowMutation && (botCtx.protection.liveProtected || !botCtx.protection.mutationsEnabled)) {
    sendJson(res, 403, { ok: false, error: 'Mutasi bot dilindungi oleh registry.' }); return null
  }
  return Object.freeze({ ...botCtx, process: Object.freeze(botCtx.process), health: Object.freeze(botCtx.health), protection: Object.freeze(botCtx.protection) })
}
function requireBot(req, res, ctx, body) {
  const mutating = !['GET', 'HEAD'].includes(req.method)
  const target = requireBotContext(req, res, ctx, body, { allowMutation: mutating })
  if (target && mutating && ctxRole(ctx) !== 'admin' && !req.url.startsWith('/api/jobs') && !req.url.startsWith('/api/backups')) {
    sendJson(res, 403, { ok: false, error: 'Pengelolaan file dan cleanup hanya untuk admin.' }); return null
  }
  return target
}
function requireCapability(res, ctx, target, capability) {
  if (ctx.type === 'session' && (ctx.user.role === 'admin' || ctx.user.capabilities?.[target.id]?.includes(capability))) return true
  sendJson(res, 403, { ok: false, error: 'Izin khusus ' + capability + ' diperlukan.' })
  return false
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
function findExternalBot(botCtx) {
  if (!botCtx) return null
  let entries
  try { entries = fs.readdirSync(PROC_ROOT) } catch { return null }
  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue
    const pid = Number(name)
    if (pid === process.pid) continue
    try {
      if (fs.realpathSync(PROC_ROOT + '/' + pid + '/cwd') !== path.resolve(botCtx.botDir)) continue
      const cmd = fs.readFileSync(PROC_ROOT + '/' + pid + '/cmdline', 'utf8').split('\0').filter(Boolean)
      if (!cmd.some(a => a === botCtx.entrypoint || a.endsWith('/' + botCtx.entrypoint))) continue
      const startedAtMs = fs.statSync(PROC_ROOT + '/' + pid).mtimeMs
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
    const env = fs.readFileSync(PROC_ROOT + '/' + pid + '/environ', 'utf8').split('\0')
    for (const item of env) {
      if (item.startsWith('HEALTH_TOKEN=')) return item.slice('HEALTH_TOKEN='.length)
    }
  } catch {}
  return ''
}

// ---------- kendali daya per bot ----------
const pairingLog = createPairingLog(PANEL_DATA_DIR)
const processManager = createProcessManager({
  pairing: pairingLog, onStarted: target => provisioner.markStarted(target), preflight: (target, before) => { try { fs.readdirSync(PROC_ROOT) } catch { throw new Error('Daftar proses belum dapat diperiksa. Start ditolak.') }; return provisioner.preflight(target, before) },
  command: PM2_COMMAND, env, dataDir: PANEL_DATA_DIR, resolveSecret,
  processes: target => botProcesses(target),
  verify(target) {
    if (JSON.stringify(readRegistry(REGISTRY_FILE)) !== JSON.stringify(registry)) throw new Error('Registry berubah; muat ulang panel.')
    if (fs.realpathSync(target.botDir) !== target.botDir) throw new Error('Root bot berubah.')
  },
})
const provisioner = createProvisioner({
  env, dataDir: PANEL_DATA_DIR, registryFile: REGISTRY_FILE,
  getRegistry: () => registry, setRegistry: value => { registry = value }, secretStore,
  authorized: job => { const u = findUserById(job.actorId); return u?.role === 'admin' && (u.accessRevision || 0) === job.actorRevision },
  stopped: async bot => {
    // Failure to inspect the process source must not mean "stopped".
    fs.readdirSync(PROC_ROOT)
    await processManager.assertStopped({ ...bot, botDir: bot.dir, pm2Name: bot.process.pm2Name })
  },
})
async function powerBot(target, action, confirmed) {
  const result = await processManager.power(target, action, confirmed)
  addLog('panel', target.id + ': ' + action + (result.ok ? ' selesai' : ' ditolak'))
  return result
}
function requirePower(req, res, ctx, body, action) {
  const target = requireBotContext(req, res, ctx, body)
  if (!target) return null
  const legacy = target.id === 'sailox-bot' && target.botDir === BOT_DIR && target.pm2Name === (env.BOT_NAME || 'sailox-bot') && ['start','stop','restart'].includes(action)
  if (!legacy && (!target.protection.mutationsEnabled || target.protection.liveProtected)) {
    sendJson(res, 403, { ok: false, error: 'Kendali daya bot dikunci oleh kebijakan proteksi.' }); return null
  }
  return target
}

async function healthCheck(botCtx) {
  if (!botCtx) return { ok: false, status: 0, error: 'bot context tidak tersedia' }
  try {
    const headers = {}
    const ext = findExternalBot(botCtx)
    const token = (botCtx.envSecretRefs?.HEALTH_TOKEN && resolveSecret ? await resolveSecret(botCtx.envSecretRefs.HEALTH_TOKEN, botCtx.id) : '') || (botCtx.id === 'sailox-bot' ? env.HEALTH_TOKEN : '') || (ext ? externalHealthToken(ext.pid) : '')
    if (token) headers.Authorization = 'Bearer ' + token
    const res = await fetch('http://' + (botCtx.healthHost === '::1' ? '[::1]' : botCtx.healthHost) + ':' + botCtx.healthPort + '/', {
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
    const text = fs.readFileSync(PROC_ROOT + '/' + pid + '/status', 'utf8')
    const m = text.match(/^VmRSS:\s*(\d+)\s*kB/m)
    return m ? Number(m[1]) * 1024 : null
  } catch { return null }
}

// Semua proses node milik bot (index.js induk + main.js pekerja, dan
// sub-bot bila ada): proses dengan cwd == BOT_DIR dan argumen .js.
// Sub-bot worker jalan dengan cwd di subfolder (bots/session@...), jadi
// subfolder BOT_DIR ikut dihitung supaya RAM bot tampil lengkap.
function botProcesses(botCtx) {
  if (!botCtx) return []
  const root = path.resolve(botCtx.botDir)
  const result = []
  let entries
  try { entries = fs.readdirSync(PROC_ROOT) } catch { return result }
  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue
    const pid = Number(name)
    try {
      const cwd = fs.readlinkSync(PROC_ROOT + '/' + pid + '/cwd')
      if (cwd !== root && !cwd.startsWith(root + path.sep)) continue
      const cmd = fs.readFileSync(PROC_ROOT + '/' + pid + '/cmdline', 'utf8').split('\0').filter(Boolean)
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
let hostMemorySnapshot = null
function meminfo() {
  if (hostMemorySnapshot && Date.now() - hostMemorySnapshot.at < 1000) return hostMemorySnapshot.value
  const out = {}
  try {
    for (const line of fs.readFileSync('/proc/meminfo', 'utf8').split('\n')) {
      const m = line.match(/^(\w+):\s*(\d+)\s*kB/)
      if (m) out[m[1]] = Number(m[2]) * 1024
    }
  } catch {}
  hostMemorySnapshot = { at: Date.now(), value: out }
  return out
}

// Total RSS semua proses yang terlihat di VM ini (byte).
function allProcessesRssBytes() {
  let entries, sum = 0
  try { entries = fs.readdirSync(PROC_ROOT) } catch { return null }
  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue
    const rss = procRssBytes(Number(name))
    if (rss) sum += rss
  }
  return sum
}

function serverInfo(botCtx) {
  if (!botCtx) return {}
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
  const procs = botProcesses(botCtx)
  let disk = null
  try {
    const s = fs.statfsSync(botCtx.botDir)
    const total = s.blocks * s.bsize
    const free = s.bavail * s.bsize
    disk = { totalBytes: total, freeBytes: free, usedBytes: total - free, usagePct: total ? Math.round(((total - free) / total) * 10000) / 100 : 0 }
  } catch {}
  return {
    scope: { memory: 'host', disk: 'host filesystem', network: 'host', botProcesses: botCtx.id },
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
    cpuPct: (ramHistories.get(botCtx.id) || []).length ? ((ramHistories.get(botCtx.id).at(-1).cpuPct) || 0) : 0,
    network: sampleNetRate(),
    botDiskBytes: cachedBotDiskBytesByBot.get(botCtx.id) || 0,
    cpu: {
      model: cpus[0] ? cpus[0].model : '-',
      speedGHz: cpus[0] && cpus[0].speed > 0 ? Math.round((cpus[0].speed / 1000) * 100) / 100 : null,
      cores: cpus.length,
    },
    loadAvg: os.loadavg().map(v => Math.round(v * 100) / 100),
    uptimeSec: { panel: Math.floor(process.uptime()), system: Math.floor(os.uptime()) },
    platform: { os: os.type() + ' ' + os.release(), arch: os.arch(), hostname: os.hostname() },
    disk,
    history: (ramHistories.get(botCtx.id) || []).slice(),
  }
}

// CPU bot (% dari satu core), dihitung dari /proc/<pid>/stat (utime+stime).
// Disampel bersama RAM supaya grafik CPU di console punya data beneran.
const prevCpuSamples = new Map()
function botCpuTicks(botCtx) {
  let total = 0
  for (const p of botProcesses(botCtx)) {
    try {
      const stat = fs.readFileSync(PROC_ROOT + '/' + p.pid + '/stat', 'utf8')
      const after = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
      total += (Number(after[11]) || 0) + (Number(after[12]) || 0)
    } catch {}
  }
  return total
}
function sampleCpuPct(botCtx) {
  const now = Date.now()
  const ticks = botCpuTicks(botCtx)
  let pct = 0
  const previous = prevCpuSamples.get(botCtx?.id)
  if (previous && now > previous.timeMs) {
    pct = Math.max(0, (ticks - previous.ticks) * 1000 / (now - previous.timeMs))
  }
  if (botCtx) prevCpuSamples.set(botCtx.id, { ticks, timeMs: now })
  return Math.round(pct * 10) / 10
}

// Laju network VPS (byte/detik) dari /proc/net/dev — jumlah semua
// interface kecuali loopback. Dihitung dari selisih antar panggilan
// serverInfo() (tiap poll /api/status, ~3 detik). Fail-soft: null bila
// belum ada sampel sebelumnya atau /proc/net/dev tidak bisa dibaca.
let prevNetSample = null
let networkSnapshot = null
function sampleNetRate() {
  if (networkSnapshot && Date.now() - networkSnapshot.at < 1000) return networkSnapshot.value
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
    networkSnapshot = { at: now, value: rate }
    return rate
  } catch { return null }
}

// Sampling RAM berkala untuk melihat tren (indikasi memory leak adalah
// RSS bot yang naik terus). Sampel tiap 15 detik, simpan 120 sampel
// (30 menit terakhir) di memori panel.
const ramHistories = new Map()
function sampleRam(botCtx) {
  if (!botCtx) return
  const previous = ramHistories.get(botCtx.id)?.at(-1)
  if (previous && Date.now() - Date.parse(previous.t) < 100) return
  const procs = botProcesses(botCtx)
  const mi = meminfo()
  const balloonBytes = mi.Balloon ?? 0
  const effectiveTotalBytes = Math.max(0, os.totalmem() - balloonBytes)
  const effectiveUsedBytes = Math.max(0, effectiveTotalBytes - (mi.MemAvailable ?? os.freemem()))
  const history = ramHistories.get(botCtx.id) || []
  history.push({
    t: new Date().toISOString(),
    sysUsagePct: Math.round(((os.totalmem() - os.freemem()) / os.totalmem()) * 10000) / 100,
    sysEffectiveUsagePct: effectiveTotalBytes ? Math.round((effectiveUsedBytes / effectiveTotalBytes) * 10000) / 100 : 0,
    balloonBytes,
    swapUsedBytes: Math.max(0, (mi.SwapTotal ?? 0) - (mi.SwapFree ?? 0)),
    botRssBytes: procs.reduce((sum, p) => sum + (p.rssBytes || 0), 0),
    panelRssBytes: process.memoryUsage().rss,
    cpuPct: sampleCpuPct(botCtx),
  })
  if (history.length > 120) history.splice(0, history.length - 120)
  ramHistories.set(botCtx.id, history)
}
for (const ctx of botRegistry()) sampleRam(ctx)
timers.push(setInterval(() => { for (const ctx of botRegistry()) sampleRam(ctx) }, 15000).unref())

// Ukuran folder bot di disk (dipakai Dashboard/Console). Dihitung di latar
// tiap 60 detik supaya /api/status tidak jalan-jalan ke seluruh tree tiap
// 3 detik. Nilai awal 0 sampai hitungan pertama selesai.
function dirSizeBytes(dir) {
  let sum = 0
  try {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name)
      if (e.isSymbolicLink()) continue
      if (e.isDirectory()) sum += dirSizeBytes(p)
      else if (e.isFile()) sum += fs.lstatSync(p).size
    }
  } catch {}
  return sum
}
const cachedBotDiskBytesByBot = new Map()
function refreshBotDiskBytes(botCtx) {
  try { cachedBotDiskBytesByBot.set(botCtx.id, dirSizeBytes(botCtx.botDir)) } catch { /* abaikan */ }
}
for (const ctx of botRegistry()) refreshBotDiskBytes(ctx)
timers.push(setInterval(() => { for (const ctx of botRegistry()) refreshBotDiskBytes(ctx) }, 60000).unref())

// ---------- bersih-bersih aman ----------
// Cleanup hanya menyentuh file sementara bot yang berhenti.
async function cleanup(botCtx, { dropCache = false, clearTmp = true, clearLogs = false, resetHistory = false } = {}) {
  if (dropCache || clearLogs) return { ok: false, error: 'Pembersihan host/log global tidak tersedia sebagai aksi bot.' }
  const items = []
  // Fail closed while any target process exists: no active temporary file is deleted.
  const observed = await processManager.observe(botCtx)
  if (clearTmp && (botProcesses(botCtx).length > 0 || observed?.pid > 0 || observed?.pm2_env?.status === 'online')) return { ok: false, error: 'Bot harus berhenti sebelum membersihkan file sementara.' }
  if (clearTmp && fs.existsSync(path.join(botCtx.botDir, 'tmp'))) {
    const tmp = containedPath(botCtx.botDir, '/tmp', { write: true, subtree: true })
    // Keep fresh files and directories; remove only regular files older than 24 hours.
    let freedBytes = 0
    for (const e of fs.readdirSync(tmp, { withFileTypes: true })) {
      const p = containedPath(botCtx.botDir, '/tmp/' + e.name, { write: true, subtree: true })
      const st = fs.lstatSync(p)
      if (st.isFile() && st.mtimeMs < Date.now() - 86400000) { fs.unlinkSync(p); freedBytes += st.size }
    }
    items.push({ id: 'clearTmp', ok: true, freedBytes, label: 'File sementara bot berusia lebih dari 24 jam' })
  }
  if (resetHistory) { ramHistories.set(botCtx.id, []); sampleRam(botCtx) }
  return { ok: true, botId: botCtx.id, items }
}

// Watchdog tidak dapat diaktifkan panel.
function watchdogEnabled() { return false }

// Argumen startup bot (setelah 'index.js'), dibaca dari cmdline prosesnya.
// Dipakai halaman Settings sebagai info (bot dijalankan pm2, bukan panel).
function botArgs(botCtx) {
  return botCtx.entrypoint // Raw argv may contain phone numbers and secrets.
}

async function status(botCtx) {
  sampleRam(botCtx)
  const ext = findExternalBot(botCtx)
  let pm2Process = null
  try { pm2Process = await processManager.observe(botCtx) } catch {}
  const observed = ext || pm2Process
  const pm2Status = pm2Process?.pm2_env?.status || null
  return {
    botId: botCtx.id,
    running: Boolean((pm2Status === 'online') || ext),
    pid: ext ? ext.pid : pm2Process?.pid || null,
    managed: observed ? 'pm2' : null,
    process: { status: pm2Status || (observed ? 'online' : 'absent'), pm2Name: botCtx.pm2Name, cwd: botCtx.botDir },
    uptimeSec: ext ? Math.max(0, Math.floor((Date.now() - ext.startedAtMs) / 1000)) : 0,
    observedAt: new Date().toISOString(),
    whatsapp: { status: 'unknown', message: 'Koneksi WhatsApp belum dapat dipastikan.' },
    lastExit: null,
    botDir: botCtx.botDir,
    configExists: fs.existsSync(path.join(botCtx.botDir, 'config.js')),
    node: process.version,
    pm2Args: '',
    startup: { file: botCtx.entrypoint, autoRestart: typeof pm2Process?.pm2_env?.autorestart === 'boolean' ? pm2Process.pm2_env.autorestart : null },
    health: { ...await healthCheck(botCtx), port: botCtx.healthPort },
    watchdog: { enabled: watchdogEnabled() },
    server: serverInfo(botCtx),
  }
}

// ---------- log bot (dari file log pm2) ----------
// Dalam mode dashboard, panel TIDAK menjalankan bot (pm2 yang jadi bos),
// jadi panel tidak menangkap stdout bot. Tapi pm2 sudah menulis output
// bot ke ~/.pm2/logs/<nama>-out.log dan <nama>-error.log — panel tinggal
// membaca ekor file itu, tanpa pindah bos dan tanpa risiko bot dobel.
// (Ini jawaban "log itu penting": log bot tampil di panel, tetap lewat pm2.)
// Nama proses pm2 bot (dipakai restart/stop/start).
// Folder backup panel (di luar repo bot, supaya tidak mengotori git status).
const BACKUPS_DIR = env.PANEL_BACKUPS_DIR || path.join(os.homedir(), 'backups', 'panel')

const sleep = ms => new Promise(r => setTimeout(r, ms))

// Jalankan perintah sistem dengan array argumen (TANPA merangkai string
// shell dari input). Mengembalikan {ok, code, stdout, stderr, error}.
function runCmd(cmd, args, opts) {
  if (!opts?.cwd) throw new Error("cwd eksplisit wajib.")
  return new Promise((resolve) => {
    execFile(cmd === 'pm2' ? PM2_COMMAND : cmd, args, {
      cwd: opts.cwd,
      env: { ...processEnvironment(env), ...(env.FIXTURE_ROOT && PM2_COMMAND.startsWith(env.FIXTURE_ROOT + '/') ? { FIXTURE_ROOT: env.FIXTURE_ROOT } : {}) },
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
async function botLogs(botCtx) {
  let observed
  try { observed = await processManager.observe(botCtx) } catch { return { ok: false, lines: [], note: 'Identitas log belum terverifikasi.' } }
  const outFile = observed?.pm2_env?.pm_out_log_path || botCtx.process.logOutPath
  const errFile = observed?.pm2_env?.pm_err_log_path || botCtx.process.logErrPath
  if (!outFile && !errFile) return { ok: true, lines: [], files: { out: false, err: false }, note: 'Lokasi log belum terverifikasi.' }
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
      raw.push({ t: parseLogTs(text), level, text: sensitiveLogLine(text) ? '[Baris rahasia disembunyikan]' : text })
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
    files: { out: Boolean(outFile && fs.existsSync(outFile)), err: Boolean(errFile && fs.existsSync(errFile)) },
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
async function runBridgeCommand(botCtx, text, authorize) {
  const clean = String(text || '').trim()
  if (!clean || clean.length > 4000) return { ok: false, error: 'Perintah harus berisi 1–4000 karakter.' }
  if (!findExternalBot(botCtx)) return { ok: false, error: 'Bot tidak sedang berjalan.' }
  const folder = '/src/private/bridge/'
  // Never follow even an internal symlink: an inbox alias to another bot is invalid.
  const inbox = containedPath(botCtx.botDir, folder + 'inbox', { policy: false })
  const outbox = containedPath(botCtx.botDir, folder + 'outbox', { policy: false })
  const id = 'panel-' + crypto.randomBytes(16).toString('hex') + '.json'
  const jobFile = path.join(inbox, id)
  const outFile = path.join(outbox, id)
  authorize()
  fs.writeFileSync(jobFile, JSON.stringify({ type: 'cmd', text: clean }), { flag: 'wx', mode: 0o600 })
  try {
    const deadline = Date.now() + 30000
    while (Date.now() < deadline) {
      await sleep(250)
      authorize()
      containedPath(botCtx.botDir, folder + 'inbox', { policy: false })
      containedPath(botCtx.botDir, folder + 'outbox', { policy: false })
      if (!fs.existsSync(outFile)) continue
      containedPath(botCtx.botDir, folder + 'outbox/' + id, { policy: false })
      // Raw replies may contain credentials; expose completion only.
      const result = JSON.parse(fs.readFileSync(outFile, 'utf8'))
      return result.ok ? { ok: true, botId: botCtx.id, replies: ['Perintah selesai.'] } : { ok: false, error: 'Perintah gagal di bot.' }
    }
    return { ok: false, error: 'Bridge tidak merespons dalam 30 detik.' }
  } finally {
    containedPath(botCtx.botDir, folder + 'inbox', { policy: false })
    try { fs.unlinkSync(jobFile) } catch {}
  }
}

// ---------- job latar (update / reinstall / backup) ----------
// Satu job berjalan dalam satu waktu; progresnya dibaca klien lewat
// GET /api/jobs/:id (polling 1 detik). Langkahnya mengikuti prototype.
const jobs = new Map()
const activeJobs = new Map()
function newJob(kind, labels, botId, ctx) {
  const id = 'job-' + Date.now().toString(36) + '-' + crypto.randomBytes(3).toString('hex')
  const job = {
    id, kind, botId: botId.id, actorId: ctx.user.id, actorRevision: ctx.user.accessRevision || 0, registryRevision: botId.registryRevision, targetFingerprint: botId.botDir,
    steps: labels.map(l => ({ label: l, state: 'wait', detail: '' })),
    done: false, ok: false, error: '', result: null,
    startedAt: new Date().toISOString(),
  }
  jobs.set(id, job)
  if (jobs.size > 10) {
    const first = jobs.keys().next().value
    if (first !== id) jobs.delete(first)
  }
  activeJobs.set(botId.id, job)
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
  activeJobs.delete(job.botId)
}

// ---------- backup allowlist: generated metadata only ----------
function backupFileName(name) {
  const d = new Date()
  const ts = d.getFullYear() + String(d.getMonth() + 1).padStart(2, '0') + String(d.getDate()).padStart(2, '0')
    + String(d.getHours()).padStart(2, '0') + String(d.getMinutes()).padStart(2, '0') + String(d.getSeconds()).padStart(2, '0')
  const clean = String(name || 'backup').trim().replace(/[^A-Za-z0-9_-]+/g, '_').slice(0, 40) || 'backup'
  return ts + '_' + clean + '.tar.gz'
}
function backupRoot(botCtx) {
  fs.mkdirSync(BACKUPS_DIR, { recursive: true, mode: 0o700 })
  const root = path.join(BACKUPS_DIR, botCtx.id)
  if (!fs.existsSync(root)) fs.mkdirSync(root, { mode: 0o700 })
  if (fs.lstatSync(root).isSymbolicLink() || fs.realpathSync(root) !== path.join(fs.realpathSync(BACKUPS_DIR), botCtx.id)) throw new Error('Folder backup tidak valid.')
  return root
}
async function createBackupArchive(botCtx) {
  const root = backupRoot(botCtx)
  const file = backupFileName('metadata-' + crypto.randomBytes(8).toString('hex'))
  const outPath = path.join(root, file)
  const staging = fs.mkdtempSync(path.join(root, '.staging-'))
  fs.chmodSync(staging, 0o700)
  try {
    // Only generated, projected metadata is audited for download at this stage.
    // Never recursively copy a bot tree; raw code/assets/database may embed secrets.
    const metadata = { schemaVersion: 1, botId: botCtx.id, registryRevision: botCtx.registryRevision, adapter: botCtx.adapter.kind || 'unknown' }
    fs.writeFileSync(path.join(staging, 'metadata.json'), JSON.stringify(metadata), { mode: 0o600 })
    const digest = crypto.createHash('sha256').update(fs.readFileSync(path.join(staging, 'metadata.json'))).digest('hex')
    const manifest = { schemaVersion: 1, botId: botCtx.id, policy: 'generated-metadata-only-v1', files: [{ path: 'metadata.json', sha256: digest }], notice: 'Backup ini tidak menyimpan login WhatsApp atau kunci rahasia.' }
    fs.writeFileSync(path.join(staging, 'manifest.json'), JSON.stringify(manifest), { mode: 0o600 })
    const r = await runCmd('tar', ['-czf', outPath, '--', 'manifest.json', 'metadata.json'], { cwd: staging, timeout: 60000 })
    if (!r.ok) throw new Error('Pembuatan backup gagal.')
    fs.chmodSync(outPath, 0o600)
    fs.writeFileSync(outPath + '.manifest.json', JSON.stringify({ botId: botCtx.id, policy: 'generated-metadata-only-v1', sha256: crypto.createHash('sha256').update(fs.readFileSync(outPath)).digest('hex') }), { flag: 'wx', mode: 0o600 })
    const stat = fs.statSync(outPath)
    return { id: file, botId: botCtx.id, name: 'Backup metadata', t: stat.mtimeMs, size: stat.size, auto: false }
  } finally { fs.rmSync(staging, { recursive: true, force: true }) }
}
function safeBackup(p, botId) {
  if (fs.lstatSync(p + '.manifest.json').isSymbolicLink()) throw new Error('Symlink manifest ditolak.')
  const m = JSON.parse(fs.readFileSync(p + '.manifest.json', 'utf8'))
  if (m.botId !== botId || m.policy !== 'generated-metadata-only-v1' || m.sha256 !== crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex')) throw new Error('Manifest backup tidak valid.')
}
function listBackups(root, botId) {
  let names = []
  try { names = fs.readdirSync(root) } catch { return [] }
  const out = []
  for (const n of names) {
    if (!/\.tar\.gz$/.test(n)) continue
    try {
      const st = fs.lstatSync(path.join(root, n))
      if (!st.isFile()) continue
      if (botId) safeBackup(path.join(root, n), botId)
      const m = n.match(/^\d{14}_(.+)\.tar\.gz$/)
      const label = m ? m[1].replace(/_/g, ' ') : n
      out.push({ id: n, name: label, t: st.mtimeMs, size: st.size, auto: /otomatis/i.test(label) })
    } catch {}
  }
  out.sort((a, b) => b.t - a.t)
  return out
}
function backupPath(id, root) {
  if (!/^[A-Za-z0-9_.-]+\.tar\.gz$/.test(String(id || ''))) throw new Error('ID backup tidak valid.')
  const p = path.resolve(root, id)
  if (p !== path.join(root, id) || !p.startsWith(root + path.sep)) throw new Error('ID backup tidak valid.')
  if (fs.lstatSync(p).isSymbolicLink()) throw new Error('Symlink backup ditolak.')
  return p
}

async function runBackupJob(botCtx, job) {
  try {
    setStep(job, 0, 'run', 'Membuat arsip…')
    const b = await createBackupArchive(botCtx)
    setStep(job, 0, 'ok', b.id)
    finishJob(job, true, '', { backup: { id: b.id, name: b.name, t: b.t, size: b.size, auto: false } })
  } catch (e) {
    setStep(job, 0, 'fail', 'Pembuatan backup gagal.')
    finishJob(job, false, 'Pembuatan backup gagal.', null)
  }
}

// ---------- file manager (hanya di dalam BOT_DIR) ----------
// Yang TIDAK PERNAH bisa dibuka dari panel:
//  - sessions/ dan bots/ (sesi WhatsApp live + sub-bot — kredensial akun)
//  - .git/ dan node_modules/ (repo + dependensi, bukan untuk diedit dari HP)
//  - config.js, .env*, universal.local.json (berisi rahasia / API key)
//  - process.lockfile / *.lockfile (lock proses hidup, khusus tulis/hapus)
const FM_BINARY_EXT = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'ico', 'mp4', 'webm', 'mov', 'mp3', 'ogg', 'wav', 'm4a', 'pdf', 'zip', 'tar', 'gz', 'xz', '7z', 'rar', 'sqlite', 'db', 'ttf', 'otf', 'woff', 'woff2', 'eot', 'exe', 'so', 'dll', 'node', 'pyc', 'class', 'wasm'])

function fmCheck(abs, forWrite, root) {
  return containedPath(root, '/' + path.relative(root, abs), { write: forWrite })
}
function fmTarget(relPath, forWrite, root) {
  return containedPath(root, relPath, { write: forWrite, subtree: forWrite })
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
function listFilesHandler(rel, root) {
  const abs = fmTarget(rel, false, root)
  const st = fs.statSync(abs)
  if (!st.isDirectory()) throw new Error('Bukan folder.')
  const entries = fs.readdirSync(abs, { withFileTypes: true })
  const out = []
  for (const e of entries) {
    const p = path.join(abs, e.name)
    try { fmCheck(p, false, root) } catch { continue } // yang dilarang tidak ditampilkan
    let s
    try { fmTarget('/' + path.relative(root, p), false, root); s = fs.statSync(p) } catch { continue }
    const relP = '/' + path.relative(root, p).split(path.sep).join('/')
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
    fs.writeFileSync(tmp, data, { mode: 0o600, flag: 'wx' })
    fs.renameSync(tmp, abs)
  } catch (e) {
    try { fs.unlinkSync(tmp) } catch {}
    throw e
  }
}

// ---------- http helpers ----------
function sendJson(res, code, obj) {
  const body = JSON.stringify(obj)
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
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
    try {
      const onDisk = readRegistry(REGISTRY_FILE)
      if (JSON.stringify(onDisk) !== JSON.stringify(registry)) throw new RegistryError('Registry berubah; muat ulang panel setelah verifikasi admin.')
    } catch {
      return sendJson(res, 503, { ok: false, error: 'Registry bot tidak valid atau berubah. Admin perlu memulihkan registry valid lalu memuat ulang panel.' })
    }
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
      user.accessRevision = (user.accessRevision || 0) + 1
      if (body.capabilities !== undefined) {
        user.capabilities = Object.fromEntries(botRegistry().map(b => [b.id, Array.isArray(body.capabilities?.[b.id]) ? body.capabilities[b.id].filter(c => ['logs','bridge'].includes(c)) : []]))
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

    if (url.pathname === '/api/bots' && req.method === 'GET') {
      return sendJson(res, 200, { ok: true, bots: ctxBots(ctx).map(id => botById(id)).filter(Boolean).map(b => ({ id: b.id, name: b.name })) })
    }
    if (url.pathname === '/api/bot-sources' && req.method === 'GET') {
      if (!requireAdmin(req, res, ctx)) return
      return sendJson(res, 200, { ok: true, sources: provisioner.sources() })
    }
    if (url.pathname === '/api/bots' && req.method === 'POST') {
      if (!requireAdmin(req, res, ctx)) return
      try {
        const body = await readBody(req)
        if (body.ownerUserId && !findUserById(body.ownerUserId)) return sendJson(res, 400, { ok: false, error: 'Pemilik panel tidak dikenal.' })
        const job = await provisioner.create(body, ctx.user)
        const owner = findUserById(body.ownerUserId || ctx.user.id)
        if (owner && !owner.bots?.includes(job.botId)) { owner.bots = [...(owner.bots || []), job.botId]; saveUsers() }
        return sendJson(res, 202, { ok: true, ...job })
      }
      catch (e) { return sendJson(res, 400, { ok: false, error: e.message }) }
    }
    if (seg[0] === 'api' && seg[1] === 'provision-jobs' && seg.length === 3 && req.method === 'GET') {
      if (!requireAdmin(req, res, ctx)) return
      try { return sendJson(res, 200, { ok: true, ...provisioner.job(seg[2], ctx.user) }) }
      catch { return sendJson(res, 403, { ok: false, error: 'Pekerjaan tidak tersedia untuk akun ini.' }) }
    }
    if (seg[0] === 'api' && seg[1] === 'bots' && seg.length === 4 && seg[3] === 'config' && req.method === 'GET') {
      if (!requireAdmin(req, res, ctx)) return
      try { return sendJson(res, 200, await provisioner.read(seg[2], ctx.user)) }
      catch { return sendJson(res, 409, { ok: false, error: 'Konfigurasi awal terkunci: bot harus mati, tanpa data/sesi runtime, dan memakai struktur yang didukung. Override runtime adalah Tahap 5.' }) }
    }
    if (seg[0] === 'api' && seg[1] === 'bots' && seg.length === 4 && seg[3] === 'config' && req.method === 'PATCH') {
      if (!requireAdmin(req, res, ctx)) return
      try { return sendJson(res, 200, await provisioner.save(seg[2], await readBody(req), ctx.user)) }
      catch { return sendJson(res, 409, { ok: false, error: 'Gagal menyimpan: periksa tipe field, revisi, reservasi nomor, struktur config, dan pastikan bot mati tanpa data/sesi runtime. Muat ulang untuk mencoba lagi.' }) }
    }

    // --- status / log / power (per-bot) ---
    if (url.pathname === '/api/status' && req.method === 'GET') {
      const botId = requireBot(req, res, ctx, null)
      if (!botId) return
      const st = await status(botId)
      st.bots = ctxBots(ctx).map(id => botById(id)).filter(Boolean).map(b => ({ id: b.id, name: b.name }))
      return sendJson(res, 200, st)
    }
    if (url.pathname === '/api/logs' && req.method === 'GET') {
      if (ctxRole(ctx) !== 'admin') return sendJson(res, 403, { ok: false, error: 'Log panel hanya untuk admin.' })
      return sendJson(res, 200, { logs: logs.slice(-300) })
    }
    if (url.pathname === '/api/pairing' && req.method === 'GET') {
      const target = requireBot(req, res, ctx, null)
      if (!target || !requireCapability(res, ctx, target, 'logs')) return
      try {
        const observed = await processManager.observe(target)
        const actor = ctx.type === 'session' && findUserById(ctx.user.id)
        if (!actor || !canAccessBot({type:'session',user:actor},target.id) || !(actor.role==='admin'||actor.capabilities?.[target.id]?.includes('logs'))) return sendJson(res,403,{ok:false,error:'Izin pairing dicabut.'})
        return sendJson(res, 200, pairingLog.read(target, observed))
      }
      catch { pairingLog.invalidate(target); return sendJson(res, 503, { ok: false, botId: target.id, code: null, error: 'Pairing belum dapat diperiksa. Periksa proses bot.' }) }
    }
    if (url.pathname === '/api/bot-logs' && req.method === 'GET') {
      const botId = requireBot(req, res, ctx, null)
      if (!botId) return
      if (!requireCapability(res, ctx, botId, 'logs')) return
      return sendJson(res, 200, { ...await botLogs(botId), botId: botId.id })
    }
    if (url.pathname === '/api/start' && req.method === 'POST') {
      const body = await readBody(req)
      const target = requirePower(req, res, ctx, body, 'start')
      if (!target) return
      return sendJson(res, 200, await powerBot(target, 'start', body.confirmed))
    }
    if (url.pathname === '/api/stop' && req.method === 'POST') {
      const body = await readBody(req)
      const target = requirePower(req, res, ctx, body, 'stop')
      if (!target) return
      return sendJson(res, 200, await powerBot(target, 'stop', body.confirmed))
    }
    if (url.pathname === '/api/restart' && req.method === 'POST') {
      const body = await readBody(req)
      const target = requirePower(req, res, ctx, body, 'restart')
      if (!target) return
      return sendJson(res, 200, await powerBot(target, 'restart', body.confirmed))
    }
    if (url.pathname === '/api/kill' && req.method === 'POST') {
      const body = await readBody(req)
      const target = requirePower(req, res, ctx, body, 'kill')
      if (!target) return
      return sendJson(res, 200, await powerBot(target, 'kill', body.confirmed))
    }
    if (url.pathname === '/api/command' && req.method === 'POST') {
      const body = await readBody(req)
      const botId = requireBotContext(req, res, ctx, body, { allowMutation: true })
      if (!botId || !requireCapability(res, ctx, botId, 'bridge')) return
      try { return sendJson(res, 200, await runBridgeCommand(botId, body.text, () => {
        const actor = findUserById(ctx.user.id)
        if (JSON.stringify(readRegistry(REGISTRY_FILE)) !== JSON.stringify(registry)) throw new Error('Registry berubah.')
        if (!actor || !canAccessBot({ type: 'session', user: actor }, botId.id) || !(actor.role === 'admin' || actor.capabilities?.[botId.id]?.includes('bridge'))) throw new Error('Izin dicabut.')
      })) }
      catch { return sendJson(res, 400, { ok: false, error: 'Folder bridge tidak valid atau operasi gagal.' }) }
    }
    if (url.pathname === '/api/cleanup' && req.method === 'POST') {
      const body = await readBody(req)
      const botId = requireBot(req, res, ctx, body)
      if (!botId) return
      try { return sendJson(res, 200, await cleanup(botId, body)) }
      catch { return sendJson(res, 400, { ok: false, error: 'Cleanup ditolak: target tidak valid atau terlindungi.' }) }
    }
    if (url.pathname === '/api/watchdog' && req.method === 'POST') {
      if (!requireAdmin(req, res, ctx)) return
      const body = await readBody(req)
      if (!requireBotContext(req, res, ctx, body)) return
      return sendJson(res, 403, { ok: false, error: 'Watchdog dinonaktifkan.', watchdog: { enabled: false } })
    }
    if (url.pathname === '/api/input' && req.method === 'POST') {
      const body = await readBody(req)
      if (!requireBotContext(req, res, ctx, body)) return
      return sendJson(res, 403, { ok: false, error: 'Input stdin tidak didukung. Bot dikelola PM2.' })
    }
    // Job latar (update / reinstall / backup) — satu dalam satu waktu.
    if (url.pathname === '/api/jobs' && req.method === 'POST') {
      const body = await readBody(req)
      const target = requireBotContext(req, res, ctx, body)
      if (!target) return
      const kind = String(body.kind || '')
      if (kind === 'update' || kind === 'reinstall') return sendJson(res, 403, { ok: false, error: 'Update/reinstall belum tersedia. Fitur dibuka pada Tahap 6.' })
      const botId = requireBot(req, res, ctx, body)
      if (!botId) return
      if (activeJobs.has(botId.id)) return sendJson(res, 409, { ok: false, error: 'Pekerjaan bot masih berjalan.' })
      if (kind === 'backup') {
        const job = newJob('backup', ['Buat backup'], botId, ctx)
        runBackupJob(botId, job)
        return sendJson(res, 200, { ok: true, botId: botId.id, jobId: job.id })
      }
      return sendJson(res, 400, { ok: false, error: 'Jenis job tidak dikenal: ' + kind })
    }
    if (seg[0] === 'api' && seg[1] === 'jobs' && seg.length === 3 && req.method === 'GET') {
      const job = jobs.get(seg[2])
      if (!job) return sendJson(res, 404, { ok: false, error: 'Job tidak ditemukan.' })
      const target = requireBot(req, res, ctx, null)
      if (!target) return
      if (target.id !== job.botId || ctx.user?.id !== job.actorId || (ctx.user.accessRevision || 0) !== job.actorRevision || target.registryRevision !== job.registryRevision || target.botDir !== job.targetFingerprint || !canAccessBot(ctx, job.botId)) return sendJson(res, 403, { ok: false, error: 'Kamu tidak punya akses ke bot ini.' })
      return sendJson(res, 200, { botId: job.botId, id: job.id, kind: job.kind, steps: job.steps, done: job.done, ok: job.ok, error: job.error, result: job.result })
    }
    // File manager.
    if (url.pathname === '/api/files' && req.method === 'GET') {
      const botId = requireBot(req, res, ctx, null)
      if (!botId) return
      try { return sendJson(res, 200, { ok: true, botId: botId.id, files: listFilesHandler(url.searchParams.get('path') || '/', botId.botDir) }) }
      catch (e) { return sendJson(res, 400, { ok: false, error: e.message }) }
    }
    if (url.pathname === '/api/files/content' && req.method === 'GET') {
      const botId = requireBot(req, res, ctx, null)
      if (!botId) return
      try {
        const abs = fmTarget(url.searchParams.get('path') || '/', false, botId.botDir)
        const st = fs.statSync(abs)
        if (!st.isFile()) throw new Error('Bukan file.')
        if (st.size > 200000) throw new Error('File terlalu besar untuk diedit di panel (maks 200 KB).')
        if (isBinaryFile(abs, st.size)) throw new Error('File biner tidak bisa diedit di sini.')
        return sendJson(res, 200, { ok: true, botId: botId.id, content: fs.readFileSync(abs, 'utf8') })
      } catch (e) { return sendJson(res, 400, { ok: false, error: e.message }) }
    }
    if (url.pathname === '/api/files/write' && req.method === 'POST') {
      try {
        const body = await readBody(req, 512 * 1024)
        const botId = requireBot(req, res, ctx, body)
        if (!botId) return
        const content = String(body.content ?? '')
        if (content.length > 200000) throw new Error('Isi file maksimal 200 KB.')
        const abs = fmTarget(body.path || '/', true, botId.botDir)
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
        const abs = fmTarget(body.path || '/', true, botId.botDir)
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
        const abs = fmTarget(body.path || '/', true, botId.botDir)
        if (abs === botId.botDir) throw new Error('Folder bot tidak bisa diganti namanya.')
        const target = path.join(path.dirname(abs), newName)
        fmCheck(target, true, botId.botDir)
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
        const abs = fmTarget(body.path || '/', true, botId.botDir)
        if (abs === botId.botDir) throw new Error('Folder bot tidak bisa dihapus.')
        fs.rmSync(abs, { recursive: true, force: true })
        return sendJson(res, 200, { ok: true })
      } catch (e) { return sendJson(res, 400, { ok: false, error: e.message }) }
    }
    // Backups.
    if (url.pathname === '/api/backups' && req.method === 'GET') {
      const botId = requireBot(req, res, ctx, null)
      if (!botId) return
      return sendJson(res, 200, { ok: true, botId: botId.id, backups: [...listBackups(backupRoot(botId), botId.id), ...(ctxRole(ctx) === 'admin' && botId.id === 'sailox-bot' ? listBackups(BACKUPS_DIR).map(b => ({ ...b, id: 'legacy-' + b.id, quarantined: true, name: 'Karantina: ' + b.name })) : [])] })
    }
    if (seg[0] === 'api' && seg[1] === 'backups' && seg.length === 3 && req.method === 'DELETE') {
      const botId = requireBot(req, res, ctx, null)
      if (!botId) return
      try {
        const p = backupPath(seg[2], backupRoot(botId))
        safeBackup(p, botId.id)
        fs.unlinkSync(p)
        fs.unlinkSync(p + '.manifest.json')
        return sendJson(res, 200, { ok: true })
      } catch (e) { return sendJson(res, 400, { ok: false, error: e.message }) }
    }
    if (seg[0] === 'api' && seg[1] === 'backups' && seg.length === 4 && seg[3] === 'download' && req.method === 'GET') {
      const botId = requireBot(req, res, ctx, null)
      if (!botId) return
      try {
        if (seg[2].startsWith('legacy-') && (ctxRole(ctx) !== 'admin' || botId.id !== 'sailox-bot')) return sendJson(res, 403, { ok: false, error: 'Backup lama dikarantina untuk admin.' })
        const p = seg[2].startsWith('legacy-') ? backupPath(seg[2].slice(7), BACKUPS_DIR) : backupPath(seg[2], backupRoot(botId))
        if (!seg[2].startsWith('legacy-')) safeBackup(p, botId.id)
        const st = fs.statSync(p)
        res.writeHead(200, { 'Cache-Control': 'no-store', 'Content-Type': 'application/gzip', 'Content-Length': st.size, 'Content-Disposition': 'attachment; filename="' + path.basename(p) + '"' })
        fs.createReadStream(p).pipe(res)
        return
      } catch (e) { return sendJson(res, 403, { ok: false, error: 'Backup tidak tersedia untuk bot ini.' }) }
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

server.on('close', () => timers.forEach(clearInterval))
return { server, listen: () => new Promise((resolve, reject) => {
  server.once('error', reject)
  server.listen(PORT, HOST, () => { server.off('error', reject); resolve(server.address()) })
}), close: async () => { timers.forEach(clearInterval); await provisioner.close(); return new Promise(resolve => server.close(resolve)) } }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const panel = createPanel()
  panel.listen().then(address => console.log('[panel] Sailox Panel jalan di http://' + address.address + ':' + address.port)).catch(() => { process.exitCode = 1 })
}
