import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'

export const REGISTRY_SCHEMA_VERSION = 1

export class RegistryError extends Error {
  constructor(message, code = 'REGISTRY_INVALID') {
    super(message)
    this.name = 'RegistryError'
    this.code = code
  }
}

function atomicWrite(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  fs.chmodSync(path.dirname(file), 0o700)
  const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 })
  fs.chmodSync(tmp, 0o600)
  fs.renameSync(tmp, file)
  fs.chmodSync(file, 0o600)
}

function fail(message) { throw new RegistryError(message) }
function nonEmpty(value, label) {
  if (typeof value !== 'string' || !value.trim()) fail(`${label} registry tidak valid.`)
  return value.trim()
}
function integer(value, label, min, max) {
  if (!Number.isInteger(value) || value < min || value > max) fail(`${label} registry tidak valid.`)
  return value
}

function normalizeBot(input, index) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail(`Entri bot ke-${index + 1} registry tidak valid.`)
  const id = nonEmpty(input.id, `ID bot ke-${index + 1}`)
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(id)) fail(`ID bot ${id} registry tidak valid.`)
  const rawDir = nonEmpty(input.dir, `dir bot ${id}`)
  if (!path.isAbsolute(rawDir)) fail('dir bot harus absolut.')
  let dir = path.resolve(rawDir)
  try { dir = fs.realpathSync(dir) } catch (e) { if (e.code !== 'ENOENT') fail('dir bot tidak dapat divalidasi.') }
  const processInfo = input.process && typeof input.process === 'object' ? input.process : {}
  const health = input.health && typeof input.health === 'object' ? input.health : {}
  const protection = input.protection && typeof input.protection === 'object' ? input.protection : {}
  const processManager = nonEmpty(processInfo.manager || 'pm2', `manager bot ${id}`)
  if (processManager !== 'pm2') fail(`manager bot ${id} harus pm2.`)
  const pm2Name = nonEmpty(processInfo.pm2Name || input.pm2Name, `pm2Name bot ${id}`)
  const entrypoint = nonEmpty(processInfo.entrypoint || 'index.js', `entrypoint bot ${id}`)
  const port = integer(health.port, `port bot ${id}`, 1, 65535)
  const host = nonEmpty(health.host || '127.0.0.1', `health.host bot ${id}`)
  if (!['127.0.0.1', 'localhost', '::1'].includes(host)) fail('Health host harus loopback.')
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(pm2Name)) fail('pm2Name tidak valid.')
  if (entrypoint !== 'index.js') fail('Entrypoint belum didukung.')
  for (const value of [processInfo.adopted, protection.liveProtected, protection.mutationsEnabled]) { if (typeof value !== 'boolean') fail('Flag proteksi/adopsi harus boolean.') }
  const label = nonEmpty(input.label || input.name || id, `label bot ${id}`)
  const logOutPath = input.logOutPath || processInfo.logOutPath || health.logOutPath || null
  const logErrPath = input.logErrPath || processInfo.logErrPath || health.logErrPath || null
  for (const [key, value] of [['logOutPath', logOutPath], ['logErrPath', logErrPath]]) {
    if (value !== null && (typeof value !== 'string' || !path.isAbsolute(value))) fail(`${key} bot ${id} registry tidak valid.`)
  }
  return {
    id, label, name: label, dir, adapter: input.adapter || { kind: 'legacy', version: 1 },
    source: input.source || { kind: 'legacy-panel' },
    process: {
      manager: processManager, pm2Name, entrypoint,
      adopted: Boolean(processInfo.adopted),
      desiredState: processInfo.desiredState || 'unknown',
      logOutPath, logErrPath,
    },
    health: { host, port },
    env: input.env && typeof input.env === 'object' ? { ...input.env } : {},
    envSecretRefs: input.envSecretRefs && typeof input.envSecretRefs === 'object' ? { ...input.envSecretRefs } : {},
    access: input.access && typeof input.access === 'object' ? { ...input.access } : {},
    identity: input.identity && typeof input.identity === 'object' ? { ...input.identity } : {},
    provisioning: input.provisioning && typeof input.provisioning === 'object' ? { ...input.provisioning } : {},
    protection: {
      liveProtected: Boolean(protection.liveProtected),
      mutationsEnabled: Boolean(protection.mutationsEnabled),
    },
    createdAt: input.createdAt || 0,
    updatedAt: input.updatedAt || 0,
  }
}

export function validateRegistry(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail('Registry bot harus berupa objek.')
  if (input.schemaVersion !== REGISTRY_SCHEMA_VERSION) fail('Versi registry bot tidak didukung.')
  const revision = integer(input.revision, 'revision', 1, Number.MAX_SAFE_INTEGER)
  if (!Array.isArray(input.bots) || input.bots.length === 0) fail('Registry bot harus memiliki minimal satu bot.')
  const ids = new Set(), dirs = new Set(), pm2Names = new Set(), ports = new Set()
  const bots = input.bots.map((raw, index) => {
    const bot = normalizeBot(raw, index)
    const realDir = path.normalize(bot.dir)
    if (ids.has(bot.id)) fail(`ID bot duplikat: ${bot.id}.`)
    if ([...dirs].some(dir => realDir === dir || realDir.startsWith(dir + path.sep) || dir.startsWith(realDir + path.sep))) fail(`dir bot duplikat: ${bot.id}.`)
    if (pm2Names.has(bot.process.pm2Name)) fail(`pm2Name bot duplikat: ${bot.id}.`)
    if (ports.has(bot.health.port)) fail(`port bot duplikat: ${bot.id}.`)
    ids.add(bot.id); dirs.add(realDir); pm2Names.add(bot.process.pm2Name); ports.add(bot.health.port)
    return bot
  })
  return { schemaVersion: REGISTRY_SCHEMA_VERSION, revision, bots }
}

export function readRegistry(file) {
  let parsed
  try { parsed = JSON.parse(fs.readFileSync(file, 'utf8')) }
  catch (error) { throw new RegistryError(`Registry bot tidak dapat dibaca: ${error.code === 'ENOENT' ? 'file tidak ada' : 'JSON rusak'}.`, error.code === 'ENOENT' ? 'REGISTRY_MISSING' : 'REGISTRY_CORRUPT') }
  try { const valid = validateRegistry(parsed); fs.chmodSync(file, 0o600); return valid }
  catch (error) { if (error instanceof RegistryError) throw error; throw new RegistryError('Registry bot tidak valid.') }
}

export function migrateLegacyRegistry({ file, botDir, pm2Name = 'sailox-bot', healthPort = 3000, now = Date.now(), label = 'Velaryna' }) {
  const absoluteDir = path.resolve(botDir)
  const registry = {
    schemaVersion: REGISTRY_SCHEMA_VERSION,
    revision: 1,
    bots: [{
      id: 'sailox-bot', label, dir: absoluteDir,
      adapter: { kind: 'legacy-sailox', version: 1 },
      source: { kind: 'legacy-panel', migratedAt: now },
      process: { manager: 'pm2', pm2Name, entrypoint: 'index.js', adopted: true, desiredState: 'unknown' },
      health: { host: '127.0.0.1', port: Number(healthPort) },
      env: {}, envSecretRefs: {}, access: {}, identity: {}, provisioning: { state: 'ready' },
      protection: { liveProtected: true, mutationsEnabled: false }, createdAt: now, updatedAt: now,
    }],
  }
  const valid = validateRegistry(registry)
  atomicWrite(file, valid)
  return valid
}

export function loadOrMigrateRegistry(options) {
  try { return readRegistry(options.file) }
  catch (error) {
    if (!(error instanceof RegistryError) || error.code !== 'REGISTRY_MISSING') throw error
    fs.mkdirSync(path.dirname(options.file), { recursive: true, mode: 0o700 })
    const lock = options.file + '.migration.lock'
    let fd
    try { fd = fs.openSync(lock, 'wx', 0o600) } catch { throw new RegistryError('Migrasi registry sedang terkunci; admin perlu memeriksa lock jika panel sebelumnya crash.') }
    try {
      try { return readRegistry(options.file) } catch (e) { if (e.code !== 'REGISTRY_MISSING') throw e }
      return migrateLegacyRegistry(options)
    } finally { fs.closeSync(fd); fs.unlinkSync(lock) }
  }
}

export function writeRegistry(file, value) {
  const valid = validateRegistry(value)
  atomicWrite(file, valid)
  return valid
}
