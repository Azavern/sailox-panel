import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { assertSafeCommand, assertTestPath, runLocalGit } from '../helpers/sandbox.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const mockPm2Source = path.join(here, 'mock-pm2.mjs')

export function validateFixtureManifest(manifest, root) {
  if (!manifest || manifest.schemaVersion !== 1 || !Array.isArray(manifest.bots) || manifest.bots.length !== 2) {
    throw new Error('Fixture harus memiliki schemaVersion 1 dan tepat dua bot.')
  }
  const ids = new Set()
  const dirs = new Set()
  for (const bot of manifest.bots) {
    if (!bot || !['A', 'B'].includes(bot.id) || ids.has(bot.id)) throw new Error('ID fixture A/B tidak valid atau duplikat.')
    ids.add(bot.id)
    for (const key of ['dir', 'config', 'stdoutLog', 'stderrLog']) {
      if (typeof bot[key] !== 'string' || path.isAbsolute(bot[key])) throw new Error(`Path fixture ${key} harus relatif.`)
      assertTestPath(root, path.join(root, bot[key]))
      if (!fs.existsSync(path.join(root, bot[key]))) throw new Error(`File fixture tidak ada: ${bot[key]}`)
    }
    const absDir = path.resolve(root, bot.dir)
    if (dirs.has(absDir)) throw new Error('Folder bot A dan B harus berbeda.')
    dirs.add(absDir)
    if (!fs.statSync(path.join(root, bot.dir)).isDirectory()) throw new Error(`Folder bot tidak valid: ${bot.id}`)
    if (!fs.readFileSync(path.join(root, bot.config), 'utf8').includes('SYNTHETIC_FIXTURE')) {
      throw new Error(`Config ${bot.id} tidak ditandai sebagai sintetis.`)
    }
    if (!bot.pm2Name || !bot.expectedCwd) throw new Error(`Metadata proses ${bot.id} tidak lengkap.`)
  }
  if (!ids.has('A') || !ids.has('B')) throw new Error('Fixture wajib berisi bot A dan B.')
  return true
}

export function readPm2State(fixture) {
  return JSON.parse(fs.readFileSync(fixture.pm2StatePath, 'utf8'))
}

export function setPm2Scenario(fixture, botId, scenario, options = {}) {
  const bot = fixture.manifest.bots.find((item) => item.id === botId)
  if (!bot) throw new Error(`Bot fixture tidak dikenal: ${botId}`)
  const allowed = new Set(['absent', 'stopped', 'online', 'errored', 'wrong-cwd'])
  if (!allowed.has(scenario)) throw new Error(`Skenario pm2 tidak dikenal: ${scenario}`)
  const state = readPm2State(fixture)
  state.processes = state.processes.filter((entry) => entry.name !== bot.pm2Name)
  if (scenario !== 'absent') {
    const cwd = scenario === 'wrong-cwd'
      ? (options.cwd || fixture.manifest.bots.find((item) => item.id !== botId).expectedCwd)
      : (options.cwd || bot.expectedCwd)
    state.processes.push({
      name: bot.pm2Name,
      pm_id: botId === 'A' ? 0 : 1,
      pid: options.pid || 5200 + (botId === 'A' ? 1 : 2),
      pm2_env: {
        pm_cwd: cwd,
        pm_exec_path: path.join(cwd, 'index.js'),
        kill_timeout: 20000,
        status: scenario === 'wrong-cwd' ? (options.status || 'online') : scenario,
        pm_out_log_path: bot.stdoutLogAbsolute,
        pm_err_log_path: bot.stderrLogAbsolute,
      },
    })
  }
  fs.writeFileSync(fixture.pm2StatePath, JSON.stringify(state, null, 2), { mode: 0o600 })
  return state.processes
}

export function runMockPm2(fixture, args, options = {}) {
  assertSafeCommand(process.execPath, [fixture.mockPm2Path], {
    root: fixture.root,
    fixturePm2Path: fixture.mockPm2Path,
  })
  const cwd = assertTestPath(fixture.root, options.cwd || fixture.root)
  const result = spawnSync(process.execPath, [fixture.mockPm2Path, ...args], {
    cwd,
    encoding: 'utf8',
    env: { PATH: process.env.PATH || '', FIXTURE_ROOT: fixture.root },
    timeout: 5000,
  })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(`mock pm2 gagal (${result.status}): ${result.stderr}`)
  return { stdout: result.stdout.trim(), stderr: result.stderr.trim() }
}

export async function createFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'panel-stage0-'))
  const safe = (relative) => assertTestPath(root, path.join(root, relative))
  for (const dir of ['bots/A/src/private/bridge', 'bots/B/src/private/bridge', 'logs', 'panel-data', 'backups', 'git-local']) {
    fs.mkdirSync(safe(dir), { recursive: true, mode: 0o700 })
  }

  const manifest = {
    schemaVersion: 1,
    generatedFor: 'node:test stage 0; all values synthetic',
    bots: ['A', 'B'].map((id) => {
      const slug = id.toLowerCase()
      const dir = `bots/${id}`
      const config = `${dir}/config.js`
      const stdoutLog = `logs/${slug}-out.log`
      const stderrLog = `logs/${slug}-error.log`
      fs.writeFileSync(safe(`${dir}/index.js`), `// SYNTHETIC_FIXTURE ${id}\n`, { mode: 0o600 })
      fs.writeFileSync(safe(config), [
        `// SYNTHETIC_FIXTURE ${id}; no live credentials or sessions`,
        `global.namebot = 'Fixture ${id}';`,
        `global.owner = ['000000000000000'];`,
        `global.fixtureBot = '${id}';`,
        '',
      ].join('\n'), { mode: 0o600 })
      fs.writeFileSync(safe(`${dir}/README.fixture`), `Fixture bot ${id}\n`, { mode: 0o600 })
      fs.writeFileSync(safe(stdoutLog), `[fixture ${id}] stdout\n`, { mode: 0o600 })
      fs.writeFileSync(safe(stderrLog), `[fixture ${id}] stderr\n`, { mode: 0o600 })
      return {
        id,
        label: `Fixture ${id}`,
        dir,
        config,
        stdoutLog,
        stderrLog,
        pm2Name: `fixture-${slug}`,
        expectedCwd: path.join(root, dir),
      }
    }),
  }
  fs.writeFileSync(safe('fixture-manifest.json'), JSON.stringify(manifest, null, 2), { mode: 0o600 })
  const mockPm2Path = safe('tests/mock-pm2.mjs')
  fs.mkdirSync(path.dirname(mockPm2Path), { recursive: true, mode: 0o700 })
  fs.copyFileSync(mockPm2Source, mockPm2Path)
  fs.chmodSync(mockPm2Path, 0o700)
  const fixture = {
    root,
    manifest,
    mockPm2Path,
    pm2StatePath: safe('pm2-state.json'),
    pm2TracePath: safe('pm2-args.jsonl'),
    gitRepo: safe('git-local'),
  }
  for (const bot of manifest.bots) {
    bot.stdoutLogAbsolute = safe(bot.stdoutLog)
    bot.stderrLogAbsolute = safe(bot.stderrLog)
  }
  fs.writeFileSync(fixture.pm2StatePath, JSON.stringify({ processes: [] }, null, 2), { mode: 0o600 })
  fs.writeFileSync(fixture.pm2TracePath, '', { mode: 0o600 })
  fs.writeFileSync(safe('git-local/README.md'), '# Local fixture repository\n', { mode: 0o600 })

  const gitArgs = [
    ['-C', fixture.gitRepo, 'init', '--quiet'],
    ['-C', fixture.gitRepo, 'config', 'user.name', 'Stage 0 Fixture'],
    ['-C', fixture.gitRepo, 'config', 'user.email', 'fixture@example.invalid'],
    ['-C', fixture.gitRepo, 'add', 'README.md'],
    ['-C', fixture.gitRepo, 'commit', '--quiet', '-m', 'fixture baseline'],
  ]
  for (const args of gitArgs) runLocalGit(root, args)
  fixture.manifest.bots.forEach((bot) => { bot.expectedCwd = safe(bot.dir) })
  validateFixtureManifest(manifest, root)
  return fixture
}
