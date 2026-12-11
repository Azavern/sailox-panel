import fs from 'node:fs'
import path from 'node:path'

const clean = text => text.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
export const sensitiveLogLine = text => /pairing|kode penautan|token|secret|password|api.?key|authorization|credential|BEGIN .*PRIVATE KEY/i.test(clean(text))
const identity = p => JSON.stringify([p.pm_id, p.pid, p.pm2_env.pm_uptime, p.pm2_env.restart_time])
function snapshot(file) {
  try {
    const s = fs.lstatSync(file)
    if (!s.isFile() || s.isSymbolicLink()) return null
    return { dev: s.dev, ino: s.ino, offset: s.size }
  } catch { return null }
}
// Only bytes written after this panel's explicit Start may supply a code.
// No timestamp guessing, historical tail fallback, or expiry invented by the panel.
export function createPairingLog(dataDir) {
  const runs = new Map()
  function paths(target, p) {
    return { out: p?.pm2_env.pm_out_log_path || path.join(dataDir, 'bot-logs', target.id, 'out.log'), err: p?.pm2_env.pm_err_log_path || path.join(dataDir, 'bot-logs', target.id, 'error.log') }
  }
  return {
    begin(target, before) {
      const files = paths(target, before)
      if (!before) {
        fs.mkdirSync(path.dirname(files.out), { recursive: true, mode: 0o700 })
        for (const file of Object.values(files)) {
          const fd=fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_APPEND | fs.constants.O_NOFOLLOW, 0o600)
          try { if (!fs.fstatSync(fd).isFile()) throw new Error('File log tidak valid.'); fs.fchmodSync(fd,0o600) } finally { fs.closeSync(fd) }
        }
      }
      runs.set(target.id, { files, cursors: Object.fromEntries(Object.entries(files).map(([k,v]) => [k, snapshot(v)])), code: null, identity: null })
      return files
    },
    started(target, p) { const run = runs.get(target.id); if (run) run.identity = identity(p) },
    invalidate(target) { runs.delete(target.id) },
    read(target, p) {
      const result = { ok: true, botId: target.id, code: null, active: false, validity: 'unknown', whatsapp: 'unknown', message: 'Koneksi WhatsApp belum dapat dipastikan. Belum ada kode baru dari Start panel ini.' }
      const run = runs.get(target.id)
      // Polling may observe stopped/launching or a stale jlist while Start is in flight.
      // started() anchors the identity; never consume bytes or discard that pending run.
      if (run && !run.identity) { result.active = true; return result }
      if (!p || p.pm2_env.status !== 'online' || !p.pid) {
        result.active = !!run
        runs.delete(target.id)
        result.message = 'Proses bot berhenti sebelum penautan dapat dipastikan. Periksa log kesalahan. Sesi tetap disimpan; panel tidak mencoba Start ulang.'
        return result
      }
      if (!run || !run.identity || identity(p) !== run.identity) { runs.delete(target.id); return result }
      result.active = true
      for (const key of ['out','err']) {
        const file = run.files[key], now = snapshot(file), prev = run.cursors[key]
        if (!now) continue
        if (prev && (now.ino !== prev.ino || now.dev !== prev.dev || now.offset < prev.offset)) { runs.delete(target.id); return result }
        const start = prev?.offset || 0
        if (now.offset - start > 262144) { runs.delete(target.id); return result }
        const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW)
        let text
        try { const buf = Buffer.alloc(now.offset-start); fs.readSync(fd,buf,0,buf.length,start); text=buf.toString('utf8') } finally { fs.closeSync(fd) }
        const end = text.lastIndexOf('\n') + 1
        run.cursors[key] = { ...now, offset: start + Buffer.byteLength(text.slice(0,end)) }
        for (const line of clean(text.slice(0,end)).split('\n')) {
          const match = line.match(/(?:^|\s)Kode pairing:\s*([A-Z0-9]{4})-?([A-Z0-9]{4})\s*$/i)
          if (match) run.code = match[1] + '-' + match[2]
          else if (/pairing.*(?:expired|kedaluwarsa|tidak berlaku)|logged.?out|session replaced|connection.*(?:closed|open)/i.test(line)) run.code = null
        }
      }
      result.code = run.code
      if (run.code) result.message = 'Kode terbaru dari log bot ini. Masa berlaku kode belum dapat dipastikan. Gunakan kode terbaru. Koneksi WhatsApp belum dapat dipastikan.'
      return result
    },
  }
}
