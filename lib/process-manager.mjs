import fs from 'node:fs'
import path from 'node:path'
import net from 'node:net'
import { execFile } from 'node:child_process'

const locks = new Map()
const pause = ms => new Promise(resolve => setTimeout(resolve, ms))
const fail = message => { throw new Error(message) }
const real = value => fs.realpathSync(value)

// Myties supervisor allows 15s for its worker (operations.md); give it 5s margin.
export function shutdownTimeout(target) {
  if (!['legacy', 'velaryna', 'myties'].includes(target.adapter.kind)) fail('Adapter proses belum didukung.')
  return 20000
}
export function processEnvironment(env) {
  const clean = {}
  for (const key of ['PATH', 'HOME', 'USER', 'LOGNAME', 'LANG', 'TZ', 'PM2_HOME']) {
    if (typeof env[key] === 'string') clean[key] = env[key]
  }
  return clean
}

export function createProcessManager({ command, env, dataDir, verify, processes, resolveSecret = async () => null, preflight = async () => {}, pairing, onStarted = () => {} }) {
  // Test plumbing is explicit and only supplied to the mock executable.
  const clientEnv = processEnvironment(env)
  if (env.FIXTURE_ROOT && command.startsWith(env.FIXTURE_ROOT + '/')) clientEnv.FIXTURE_ROOT = env.FIXTURE_ROOT
  async function run(args, target, timeout = 30000) {
    return new Promise((resolve, reject) => execFile(command, args, {
      cwd: target.botDir, env: clientEnv, timeout, maxBuffer: 1024 * 1024,
    }, (error, stdout) => error ? reject(new Error('Operasi PM2 gagal atau melewati batas waktu. Periksa proses sebelum mencoba lagi.')) : resolve(stdout)))
  }
  async function observe(target) {
    let list
    try { list = JSON.parse(await run(['jlist'], target)) } catch { fail('Identitas PM2 tidak dapat diperiksa.') }
    if (!Array.isArray(list)) fail('Daftar PM2 tidak valid.')
    for (const other of list) {
      if (other.name === target.pm2Name) continue
      const cwd = other.pm2_env?.pm_cwd
      if (typeof cwd !== 'string') fail('Metadata PM2 tidak lengkap.')
      let resolved
      try { resolved = real(cwd) } catch { fail('Cwd PM2 tidak dapat diperiksa.') }
      if ((resolved === target.botDir || resolved.startsWith(target.botDir + path.sep)) && (other.pid > 0 || !['stopped','errored'].includes(other.pm2_env?.status))) fail('Konflik: proses PM2 lain memakai folder target.')
    }
    const named = list.filter(p => p.name === target.pm2Name)
    if (named.length > 1) fail('Konflik: nama PM2 memiliki beberapa instance.')
    const p = named[0]
    if (!p) return null
    try {
      if (real(p.pm2_env.pm_cwd) !== real(target.botDir) || real(p.pm2_env.pm_exec_path) !== real(path.join(target.botDir, target.entrypoint))) fail('identity')
    } catch { fail('Konflik identitas proses: nama, cwd, atau entrypoint berbeda.') }
    if (!Number.isInteger(p.pm_id) || p.pm_id < 0) fail('ID PM2 tidak valid.')
    if (p.pm2_env.exec_mode === 'cluster_mode' || Number(p.pm2_env.instances || 1) > 1) fail('Konflik: bot harus satu instance fork.')
    return p
  }
  async function portFree(target) {
    await new Promise((resolve, reject) => {
      const server = net.createServer()
      server.once('error', () => reject(new Error('Port bot sedang dipakai. Start ditolak.')))
      server.listen({ host: '127.0.0.1', port: target.healthPort, exclusive: true }, () => server.close(resolve))
    })
  }
  async function recheck(target, before) {
    verify(target)
    const after = await observe(target)
    if (Boolean(before) !== Boolean(after) || (before && (before.pm_id !== after.pm_id || before.pid !== after.pid || before.pm2_env.status !== after.pm2_env.status))) fail('Identitas/PID proses berubah. Ulangi aksi setelah memeriksa status.')
    return after
  }
  async function waitStopped(target, timeout) {
    const end = Date.now() + timeout
    do {
      verify(target)
      const p = await observe(target)
      if ((!p || (p.pm2_env.status === 'stopped' && !p.pid)) && processes(target).length === 0) return
      await pause(100)
    } while (Date.now() < end)
    fail('Shutdown belum selesai. Bot tidak dinyalakan kembali.')
  }
  async function start(target, before) {
    if (before && before.pm2_env.status === 'online') { onStarted(target); return { message: 'Bot sudah berjalan' } }
    if (before && !['stopped', 'errored'].includes(before.pm2_env.status)) fail('Proses sedang berubah status. Tunggu dan coba lagi.')
    if (processes(target).length) fail('Konflik: masih ada proses bot aktif di folder target.')
    await preflight(target, before)
    await portFree(target)
    await recheck(target, before)
    const logFiles = pairing?.begin(target, before)
    if (before) {
      if (target.adapter.kind === 'myties' && Number(before.pm2_env.kill_timeout || 1600) < shutdownTimeout(target)) fail('Timeout shutdown PM2 terlalu pendek; admin perlu menetapkan kill_timeout minimal 20000 ms.')
      await run(['start', String(before.pm_id)], target)
    } else {
      const botEnv = { BOT_LOGIN_METHOD: 'pairing', PORT: String(target.healthPort), HEALTH_HOST: '127.0.0.1' }
      const ref = target.envSecretRefs?.HEALTH_TOKEN
      if (ref) {
        let secret
        try { secret = await resolveSecret(ref, target.id) } catch { fail('Referensi rahasia health belum tersedia.') }
        if (typeof secret !== 'string' || !secret) fail('Referensi rahasia health belum tersedia.')
        botEnv.HEALTH_TOKEN = secret
      }
      const dir = fs.mkdtempSync(path.join(dataDir, 'power-'))
      const file = path.join(dir, 'ecosystem.json')
      try {
        fs.writeFileSync(file, JSON.stringify({ apps: [{ name: target.pm2Name, cwd: real(target.botDir), script: real(path.join(target.botDir, target.entrypoint)), interpreter: process.execPath, exec_mode: 'fork', instances: 1, ...(logFiles ? { out_file: logFiles.out, error_file: logFiles.err } : {}), ...(target.adapter.kind === 'myties' ? { autorestart: false } : {}), filter_env: ['PANEL_', 'BOT_PROXY', 'SETUP_PASSWORD', 'NODE_OPTIONS'], kill_timeout: shutdownTimeout(target), env: botEnv }] }), { mode: 0o600 })
        await recheck(target, null)
        await run(['start', file, '--only', target.pm2Name], target)
      } finally { fs.rmSync(dir, { recursive: true, force: true }) }
    }
    const after = await observe(target)
    if (!after || after.pm2_env.status !== 'online' || !(after.pid > 0)) fail('PM2 belum mengonfirmasi bot berjalan.')
    pairing?.started(target, after)
    onStarted(target)
    return { message: 'Proses bot dijalankan. Koneksi WhatsApp belum dapat dipastikan; buka pairing bot ini.', pid: after.pid }
  }
  return {
    observe,
    async assertStopped(target) {
      const list = JSON.parse(await run(['jlist'], target))
      if (!Array.isArray(list)) fail('Daftar PM2 tidak valid.')
      for (const p of list) {
        const cwd = p.pm2_env?.pm_cwd
        if (typeof cwd !== 'string') fail('Metadata PM2 tidak lengkap.')
        let resolvedCwd
        try { resolvedCwd = real(cwd) } catch { fail('Cwd PM2 tidak dapat diperiksa.') }
        const related = resolvedCwd === target.botDir || resolvedCwd.startsWith(target.botDir + path.sep)
        if ((related || p.name === target.pm2Name) && (p.pid > 0 || !['stopped', 'errored'].includes(p.pm2_env.status))) fail('Bot harus mati sebelum konfigurasi awal diubah.')
      }
      if (processes(target).length) fail('Proses target masih aktif.')
    },
    async power(target, action, confirmed = false) {
      const key = `${command}:${target.botDir}`
      const previous = locks.get(key) || Promise.resolve()
      const work = previous.catch(() => {}).then(async () => {
        const lockDir = path.join(dataDir, 'power-locks')
        fs.mkdirSync(lockDir, { recursive: true, mode: 0o700 })
        const lockFile = path.join(lockDir, target.id + '.lock')
        let fd
        try { fd = fs.openSync(lockFile, 'wx', 0o600) }
        catch { fail('Kendali daya terkunci. Periksa aksi aktif atau lock sisa crash sebelum pemulihan.') }
        try {
          verify(target)
          shutdownTimeout(target)
          if (real(path.join(target.botDir, target.entrypoint)) !== path.join(real(target.botDir), target.entrypoint)) fail('Entrypoint keluar dari root bot.')
          let before = await observe(target)
          if (action === 'start') return await start(target, before)
          if (action === 'kill') {
            if (confirmed !== true) fail('Kill memerlukan konfirmasi eksplisit.')
            if (!before || !before.pid || before.pm2_env.status !== 'online') fail('Bot tidak berjalan.')
            await recheck(target, before)
            await run(['sendSignal', 'SIGKILL', String(before.pm_id)], target)
            return { message: 'Sinyal Kill dikirim. PM2 dapat menyalakan bot kembali.' }
          }
          if (before) {
            // Existing adopted Myties must be configured by its operator first;
            // a CLI stop flag does not update the daemon's stored kill_timeout.
            if (target.adapter.kind === 'myties' && Number(before.pm2_env.kill_timeout || 1600) < shutdownTimeout(target)) fail('Timeout shutdown PM2 terlalu pendek; admin perlu menetapkan kill_timeout minimal 20000 ms.')
            await recheck(target, before)
            await run(['stop', String(before.pm_id)], target, shutdownTimeout(target) + 10000)
          }
          await waitStopped(target, shutdownTimeout(target) + 5000)
          if (action === 'restart') return await start(target, await observe(target))
          return { message: 'Bot dihentikan sampai Start berikutnya' }
        } finally { fs.closeSync(fd); fs.unlinkSync(lockFile) }
      })
      locks.set(key, work)
      try { return { ok: true, botId: target.id, ...await work } }
      catch (error) { if (['start','restart'].includes(action)) pairing?.invalidate(target); return { ok: false, botId: target.id, error: error.code ? 'Operasi proses belum berhasil. Periksa kesiapan bot dan izin file sebelum mencoba lagi.' : error.message } }
      finally { if (locks.get(key) === work) locks.delete(key) }
    },
  }
}
