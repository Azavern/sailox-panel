import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import { spawnSync } from 'node:child_process'

const allowedGitVerbs = new Set(['init', 'config', 'add', 'commit', 'status', 'rev-parse', 'log'])

function inside(root, candidate) {
  return candidate === root || candidate.startsWith(root + path.sep)
}

export function assertTestPath(root, candidate) {
  const realRoot = fs.realpathSync(root)
  const tempRoot = fs.realpathSync(os.tmpdir())
  if (path.dirname(realRoot) !== tempRoot || !path.basename(realRoot).startsWith('panel-stage0-')) {
    throw new Error('Root fixture harus berupa direktori panel-stage0-* di temp OS.')
  }
  const absolute = path.resolve(realRoot, candidate)
  if (!inside(realRoot, absolute)) throw new Error('Path di luar direktori uji ditolak.')

  let existing = absolute
  while (!fs.existsSync(existing)) {
    const parent = path.dirname(existing)
    if (parent === existing) throw new Error('Tidak dapat memeriksa path fixture.')
    existing = parent
  }
  const realExisting = fs.realpathSync(existing)
  if (!inside(realRoot, realExisting)) throw new Error('Symlink keluar direktori uji ditolak.')
  return absolute
}

export function assertSafeCommand(command, args = [], { root, fixturePm2Path } = {}) {
  const name = path.basename(String(command))
  if (name === 'pm2' || name === 'pm2.cmd') throw new Error('pm2 nyata dilarang dalam harness.')
  if (name === 'curl' || name === 'wget' || name === 'nc' || name === 'ssh') {
    throw new Error('Command jaringan keluar dilarang dalam harness.')
  }
  if (name === 'node' || name === 'node.exe') {
    const script = args[0]
    if (!fixturePm2Path || path.resolve(String(script)) !== path.resolve(fixturePm2Path)) {
      throw new Error('Node hanya boleh menjalankan skrip pm2 fixture yang terdaftar.')
    }
    assertTestPath(root, script)
    return true
  }
  if (name !== 'git') throw new Error('Command tidak diizinkan oleh harness: ' + name)

  const verb = args.find((part) => !String(part).startsWith('-') && !String(part).includes(path.sep))
  if (!allowedGitVerbs.has(verb)) throw new Error('Operasi Git ini tidak diizinkan: ' + String(verb || '(kosong)'))
  if (args.some((part) => /^\w+:\/\//.test(String(part)) || /^git@/.test(String(part)))) {
    throw new Error('Remote Git/jaringan keluar dilarang dalam harness.')
  }
  const cIndex = args.indexOf('-C')
  if (cIndex < 0 || !args[cIndex + 1]) throw new Error('Git wajib dibatasi dengan -C ke repository fixture.')
  assertTestPath(root, args[cIndex + 1])
  return true
}

export function runLocalGit(root, args, options = {}) {
  assertSafeCommand('git', args, { root })
  const result = spawnSync('git', args, {
    cwd: root,
    encoding: 'utf8',
    env: { PATH: process.env.PATH || '', HOME: root, GIT_CONFIG_NOSYSTEM: '1', ...options.env },
    ...options,
  })
  if (result.error) throw result.error
  if (result.status !== 0) {
    throw new Error(`git ${args.join(' ')} gagal (${result.status}): ${result.stderr}`)
  }
  return result.stdout.trim()
}

function requestHost(input, options) {
  if (typeof input === 'string' || input instanceof URL) {
    try { return new URL(input).hostname } catch {}
  }
  return String(options?.hostname || options?.host || input?.hostname || input?.host || 'localhost').replace(/^\[|\]$/g, '')
}

function assertLocalHost(host) {
  const normalized = String(host).toLowerCase()
  if (!['localhost', '127.0.0.1', '::1', ''].includes(normalized)) {
    throw new Error('Akses jaringan keluar ditolak oleh harness: ' + normalized)
  }
}

export function assertNoOutboundNetwork(value) {
  const url = new URL(String(value))
  assertLocalHost(url.hostname)
  return true
}

export async function withNetworkBlocked(work) {
  const originals = {
    fetch: globalThis.fetch,
    httpRequest: http.request,
    httpGet: http.get,
    httpsRequest: https.request,
    httpsGet: https.get,
    netConnect: net.connect,
    netCreateConnection: net.createConnection,
    socketConnect: net.Socket.prototype.connect,
  }
  globalThis.fetch = async (input, init) => {
    assertNoOutboundNetwork(typeof input === 'string' || input instanceof URL ? input : input.url)
    return originals.fetch(input, init)
  }
  const wrapRequest = (original) => function guardedRequest(input, options, ...rest) {
    assertLocalHost(requestHost(input, options))
    return original.call(this, input, options, ...rest)
  }
  http.request = wrapRequest(originals.httpRequest)
  http.get = wrapRequest(originals.httpGet)
  https.request = wrapRequest(originals.httpsRequest)
  https.get = wrapRequest(originals.httpsGet)
  const wrapConnect = (original) => function guardedConnect(...args) {
    const first = args[0]
    const opts = typeof first === 'object' ? first : args[1]
    const host = opts?.host || opts?.hostname || (typeof opts === 'string' ? opts : 'localhost')
    assertLocalHost(host)
    return original.apply(this, args)
  }
  net.connect = wrapConnect(originals.netConnect)
  net.createConnection = wrapConnect(originals.netCreateConnection)
  net.Socket.prototype.connect = wrapConnect(originals.socketConnect)
  try { return await work() }
  finally {
    globalThis.fetch = originals.fetch
    http.request = originals.httpRequest
    http.get = originals.httpGet
    https.request = originals.httpsRequest
    https.get = originals.httpsGet
    net.connect = originals.netConnect
    net.createConnection = originals.netCreateConnection
    net.Socket.prototype.connect = originals.socketConnect
  }
}

export function removeFixtureTree(root) {
  const safeRoot = assertTestPath(root, root)
  fs.rmSync(safeRoot, { recursive: true, force: true })
}
