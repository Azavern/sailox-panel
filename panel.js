// Sailox Panel v2 — panel web untuk sailox-bot (Node.js bawaan, tanpa
// dependensi tambahan). Bot dijalankan pm2 (bukan panel); panel hanya
// dashboard: status, log, stop/restart/kill, console (lewat jembatan
// lokal bot), file manager, backup, update dari GitHub, dan settings.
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
//    node_modules/, config.js, .env*, universal.local.json, dan lockfile
//    tidak bisa dibuka/diubah dari panel.
//  - Backup (tar.gz) mengecualikan sessions/, bots/, node_modules/,
//    tmp/, src/downloads/, dan lockfile. Restore belum ada di v1.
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
    const d = new Date(2000 + Number(m[3]), Number(m[2]) - 1, Number(m[1]), Number(m[4]), Number(m[5]), Number(m[6]))
    return Number.isNaN(d.getTime()) ? null : d.getTime()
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
    lines.push(...raw)
  }
  collect(outFile, 'info', 65536, 200)
  collect(errFile, 'error', 32768, 100)
  // Urut kronologis (baris tanpa timestamp sama sekali ditaruh di belakang).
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
function newJob(kind, labels) {
  const id = 'job-' + Date.now().toString(36) + '-' + crypto.randomBytes(3).toString('hex')
  const job = {
    id, kind,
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
const FM_BLOCKED_FILES = new Set(['config.js', 'universal.local.json'])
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
function authorized(req) {
  if (!TOKEN) return true
  return req.headers['x-panel-token'] === TOKEN
}

const MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.ico': 'image/x-icon', '.svg': 'image/svg+xml', '.webp': 'image/webp' }

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost')

  if (url.pathname.startsWith('/api/')) {
    // Login/logout tidak butuh token (di sinilah token dibuktikan).
    if (url.pathname === '/api/auth/login' && req.method === 'POST') {
      const body = await readBody(req)
      if (!TOKEN) return sendJson(res, 200, { ok: true })
      if (String(body.password || '') === TOKEN) return sendJson(res, 200, { ok: true })
      return sendJson(res, 401, { ok: false, error: 'Token salah.' })
    }
    if (url.pathname === '/api/auth/logout' && req.method === 'POST') return sendJson(res, 200, { ok: true })
    if (!authorized(req)) return sendJson(res, 401, { ok: false, error: 'Token panel salah atau belum diisi.' })
    const seg = url.pathname.split('/').filter(Boolean)
    if (url.pathname === '/api/status' && req.method === 'GET') return sendJson(res, 200, await status())
    if (url.pathname === '/api/logs' && req.method === 'GET') return sendJson(res, 200, { logs: logs.slice(-300) })
    if (url.pathname === '/api/bot-logs' && req.method === 'GET') return sendJson(res, 200, botLogs())
    if (url.pathname === '/api/start' && req.method === 'POST') return sendJson(res, 200, await startBot())
    if (url.pathname === '/api/stop' && req.method === 'POST') return sendJson(res, 200, stopBot())
    if (url.pathname === '/api/restart' && req.method === 'POST') return sendJson(res, 200, await restartBot())
    if (url.pathname === '/api/kill' && req.method === 'POST') return sendJson(res, 200, killBot())
    if (url.pathname === '/api/command' && req.method === 'POST') return sendJson(res, 200, await runBridgeCommand((await readBody(req)).text))
    if (url.pathname === '/api/cleanup' && req.method === 'POST') return sendJson(res, 200, await cleanup(await readBody(req)))
    if (url.pathname === '/api/watchdog' && req.method === 'POST') {
      const body = await readBody(req)
      return sendJson(res, 200, { ok: true, watchdog: { enabled: setWatchdog(Boolean(body.enabled)) } })
    }
    if (url.pathname === '/api/input' && req.method === 'POST') {
      const { line } = await readBody(req)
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
      if (activeJob) return sendJson(res, 200, { ok: false, error: 'Ada job lain yang sedang berjalan (' + activeJob.kind + '). Tunggu sampai selesai.' })
      const kind = String(body.kind || '')
      if (kind === 'update') {
        const job = newJob('update', ['Buat backup', 'git pull', 'npm install (jika dependensi berubah)', 'Restart bot'])
        runUpdateJob(job)
        return sendJson(res, 200, { ok: true, jobId: job.id })
      }
      if (kind === 'reinstall') {
        const job = newJob('reinstall', ['Buat backup', 'Hentikan bot', 'Hapus node_modules', 'npm install'])
        runReinstallJob(job)
        return sendJson(res, 200, { ok: true, jobId: job.id })
      }
      if (kind === 'backup') {
        const job = newJob('backup', ['Buat backup'])
        runBackupJob(job, String(body.name || ''))
        return sendJson(res, 200, { ok: true, jobId: job.id })
      }
      return sendJson(res, 400, { ok: false, error: 'Jenis job tidak dikenal: ' + kind })
    }
    if (seg[0] === 'api' && seg[1] === 'jobs' && seg.length === 3 && req.method === 'GET') {
      const job = jobs.get(seg[2])
      if (!job) return sendJson(res, 404, { ok: false, error: 'Job tidak ditemukan.' })
      return sendJson(res, 200, { id: job.id, kind: job.kind, steps: job.steps, done: job.done, ok: job.ok, error: job.error, result: job.result })
    }
    // File manager.
    if (url.pathname === '/api/files' && req.method === 'GET') {
      try { return sendJson(res, 200, { ok: true, files: listFilesHandler(url.searchParams.get('path') || '/') }) }
      catch (e) { return sendJson(res, 400, { ok: false, error: e.message }) }
    }
    if (url.pathname === '/api/files/content' && req.method === 'GET') {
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
        const abs = fmTarget(body.path || '/', true)
        if (abs === BOT_DIR) throw new Error('Folder bot tidak bisa dihapus.')
        fs.rmSync(abs, { recursive: true, force: true })
        return sendJson(res, 200, { ok: true })
      } catch (e) { return sendJson(res, 400, { ok: false, error: e.message }) }
    }
    // Backups.
    if (url.pathname === '/api/backups' && req.method === 'GET') {
      return sendJson(res, 200, { ok: true, backups: listBackups() })
    }
    if (seg[0] === 'api' && seg[1] === 'backups' && seg.length === 3 && req.method === 'DELETE') {
      try {
        fs.unlinkSync(backupPath(seg[2]))
        return sendJson(res, 200, { ok: true })
      } catch (e) { return sendJson(res, 400, { ok: false, error: e.message }) }
    }
    if (seg[0] === 'api' && seg[1] === 'backups' && seg.length === 4 && seg[3] === 'download' && req.method === 'GET') {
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
})
