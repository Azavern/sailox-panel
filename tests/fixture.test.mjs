import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import http from 'node:http'
import net from 'node:net'
import { createFixture, readPm2State, runMockPm2, setPm2Scenario, validateFixtureManifest } from './fixtures/create-fixture.mjs'
import { assertNoOutboundNetwork, assertSafeCommand, assertTestPath, removeFixtureTree, withNetworkBlocked } from './helpers/sandbox.mjs'

test('dua fixture bot terpisah, berisi config/log sintetis, dan repo Git lokal valid', async (t) => {
  const fixture = await createFixture()
  t.after(() => removeFixtureTree(fixture.root))

  assert.equal(validateFixtureManifest(fixture.manifest, fixture.root), true)
  assert.notEqual(fixture.manifest.bots[0].expectedCwd, fixture.manifest.bots[1].expectedCwd)
  assert.notEqual(fixture.manifest.bots[0].config, fixture.manifest.bots[1].config)
  assert.match(fs.readFileSync(path.join(fixture.root, fixture.manifest.bots[0].config), 'utf8'), /SYNTHETIC_FIXTURE A/)
  assert.match(fs.readFileSync(path.join(fixture.root, fixture.manifest.bots[1].stdoutLog), 'utf8'), /fixture B/)

  const head = (await import('./helpers/sandbox.mjs')).runLocalGit(fixture.root, ['-C', fixture.gitRepo, 'rev-parse', '--verify', 'HEAD'])
  assert.match(head, /^[a-f0-9]{40,64}$/)
  const status = (await import('./helpers/sandbox.mjs')).runLocalGit(fixture.root, ['-C', fixture.gitRepo, 'status', '--porcelain'])
  assert.equal(status, '')
})

test('fixture manifest rejeita ID duplikat, path externo, file hilang, dan config bukan sintetis', async (t) => {
  const fixture = await createFixture()
  t.after(() => removeFixtureTree(fixture.root))
  const clone = () => structuredClone(fixture.manifest)

  const duplicate = clone()
  duplicate.bots[1].id = 'A'
  assert.throws(() => validateFixtureManifest(duplicate, fixture.root), /duplikat/)

  const external = clone()
  external.bots[0].config = '../../outside/config.js'
  assert.throws(() => validateFixtureManifest(external, fixture.root), /Path fixture config harus relatif|Path di luar/)

  const missing = clone()
  missing.bots[0].stdoutLog = 'logs/missing.log'
  assert.throws(() => validateFixtureManifest(missing, fixture.root), /File fixture tidak ada/)

  const notSynthetic = clone()
  notSynthetic.bots[1].config = 'bots/B/README.fixture'
  assert.throws(() => validateFixtureManifest(notSynthetic, fixture.root), /tidak ditandai sebagai sintetis/)
})

test('fixture pm2 mensimulasikan absent, stopped, online, errored, cwd berbeda, dan mencatat argumen', async (t) => {
  const fixture = await createFixture()
  t.after(() => removeFixtureTree(fixture.root))
  const botA = fixture.manifest.bots[0]

  assert.deepEqual(setPm2Scenario(fixture, 'A', 'absent'), [])
  assert.equal(JSON.parse(runMockPm2(fixture, ['jlist']).stdout).length, 0)
  for (const state of ['stopped', 'online', 'errored', 'wrong-cwd']) {
    const processes = setPm2Scenario(fixture, 'A', state)
    assert.equal(processes.length, 1)
    assert.equal(processes[0].name, botA.pm2Name)
    assert.equal(processes[0].pm2_env.status, state === 'wrong-cwd' ? 'online' : state)
    assert.equal(processes[0].pm2_env.pm_cwd, state === 'wrong-cwd' ? fixture.manifest.bots[1].expectedCwd : botA.expectedCwd)
  }
  setPm2Scenario(fixture, 'A', 'stopped')
  runMockPm2(fixture, ['restart', botA.pm2Name], { cwd: botA.expectedCwd })
  assert.equal(readPm2State(fixture).processes[0].pm2_env.status, 'online')
  const recorded = fs.readFileSync(fixture.pm2TracePath, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
  assert.ok(recorded.some((entry) => entry.argv.join(' ') === `restart ${botA.pm2Name}`))
  assert.ok(recorded.every((entry) => entry.cwd === fixture.root || entry.cwd.startsWith(fixture.root + path.sep)))
})

test('guard menolak pm2 nyata, command jaringan, URL keluar, dan path keluar fixture', async (t) => {
  const fixture = await createFixture()
  t.after(() => removeFixtureTree(fixture.root))
  assert.throws(() => assertSafeCommand('pm2', ['restart', 'fixture-a'], { root: fixture.root }), /pm2 nyata dilarang/)
  assert.throws(() => assertSafeCommand('curl', ['https://example.invalid'], { root: fixture.root }), /Command jaringan keluar/)
  assert.throws(() => assertSafeCommand('git', ['-C', fixture.gitRepo, 'push'], { root: fixture.root }), /tidak diizinkan/)
  assert.throws(() => assertTestPath(fixture.root, path.join(fixture.root, '..', 'outside')), /Path di luar/)
  assert.throws(() => assertNoOutboundNetwork('https://example.invalid/'), /jaringan keluar/)
  await withNetworkBlocked(async () => {
    await assert.rejects(globalThis.fetch('https://example.invalid/'), /jaringan keluar/)
    assert.throws(() => http.request('https://example.invalid/'), /jaringan keluar/)
    assert.throws(() => net.connect(443, '203.0.113.10'), /jaringan keluar/)
  })
})
