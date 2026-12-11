import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import http from 'node:http'
import { createPanel } from '../panel.js'
import { loadOrMigrateRegistry, validateRegistry, writeRegistry } from '../lib/registry.mjs'
import { createFixture, setPm2Scenario } from './fixtures/create-fixture.mjs'
import { removeFixtureTree, withNetworkBlocked } from './helpers/sandbox.mjs'

async function health(t, code) {
  const server = http.createServer((req, res) => { res.writeHead(code); res.end('fixture') })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  return server.address().port
}
function environment(f) {
  return { PATH: process.env.PATH, PANEL_DATA_DIR: path.join(f.root, 'panel-data'), PANEL_BOT_ROOT: f.manifest.bots[0].expectedCwd, PANEL_PM2_COMMAND: f.mockPm2Path, FIXTURE_ROOT: f.root, PANEL_PORT: '0', PANEL_PROC_ROOT: path.join(f.root, 'proc'), PANEL_BACKUPS_DIR: path.join(f.root, 'backups'), PM2_LOG_DIR: path.join(f.root, 'logs') }
}
function seedAuth(f) {
  const users = ['admin', 'a', 'b'].map(id => ({ id, username: id, role: id === 'admin' ? 'admin' : 'user', bots: id === 'a' ? ['sailox-bot'] : ['B'] }))
  fs.writeFileSync(path.join(f.root, 'panel-data/users.json'), JSON.stringify({ users }))
  fs.writeFileSync(path.join(f.root, 'panel-data/sessions.json'), JSON.stringify({ sessions: users.map(u => ({ id: u.id, userId: u.id, csrf: 'fixture-csrf', expiresAt: Date.now() + 60000 })) }))
}
function registryFor(f, ports) {
  return { schemaVersion: 1, revision: 1, bots: f.manifest.bots.map((b, i) => ({ id: i === 0 ? 'sailox-bot' : 'B', label: b.label, dir: b.expectedCwd, process: { manager: 'pm2', pm2Name: b.pm2Name, entrypoint: 'index.js', adopted: true, logOutPath: b.stdoutLogAbsolute, logErrPath: b.stderrLogAbsolute }, health: { host: '127.0.0.1', port: ports[i] }, protection: { liveProtected: true, mutationsEnabled: false } })) }
}
function fakeProc(f, bot, pid, rss, ticks) {
  const root = path.join(f.root, 'proc', String(pid))
  fs.mkdirSync(root, { recursive: true }); fs.symlinkSync(bot.expectedCwd, path.join(root, 'cwd'))
  fs.writeFileSync(path.join(root, 'cmdline'), 'node\0index.js\0--secret\0synthetic-secret\0')
  fs.writeFileSync(path.join(root, 'status'), `VmRSS: ${rss} kB\n`)
  const fields = Array(20).fill('0'); fields[11] = String(ticks)
  fs.writeFileSync(path.join(root, 'stat'), `${pid} (fixture) ${fields.join(' ')}`)
}

test('Tahap 1: dua bot HTTP terpisah untuk status/proses/log/health/RAM/CPU/disk/files/settings dan ACL', async t => {
  const f = await createFixture(); t.after(() => removeFixtureTree(f.root))
  const ports = [await health(t, 200), await health(t, 503)]
  const value = registryFor(f, ports)
  writeRegistry(path.join(f.root, 'panel-data/data/bots.json'), value); seedAuth(f)
  fakeProc(f, f.manifest.bots[0], 5201, 1024, 10); fakeProc(f, f.manifest.bots[1], 5202, 4096, 100)
  fs.writeFileSync(path.join(f.manifest.bots[1].expectedCwd, 'large.fixture'), 'B'.repeat(20000))
  for (const id of ['A','B']) setPm2Scenario(f, id, 'online')
  const panel = createPanel(environment(f)); const address = await panel.listen(); t.after(() => panel.close())
  const request = async (url, user = 'admin', method = 'GET', body) => {
    const response = await fetch(`http://127.0.0.1:${address.port}${url}`, { method, headers: { cookie: `panel_session=${user}`, 'X-CSRF-Token': 'fixture-csrf', 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })
    const data = await response.json(); return { status: response.status, data }
  }
  await withNetworkBlocked(async () => {
    const a = (await request('/api/status?bot=sailox-bot')).data
    const b = (await request('/api/status?bot=B')).data
    assert.equal(a.botId, 'sailox-bot'); assert.equal(b.botId, 'B')
    assert.equal(a.pid, 5201); assert.equal(b.pid, 5202)
    assert.deepEqual(a.server.botProcesses.map(p=>p.pid), [5201]); assert.deepEqual(b.server.botProcesses.map(p=>p.pid), [5202])
    assert.equal(a.server.botRssTotalBytes, 1024*1024); assert.equal(b.server.botRssTotalBytes, 4096*1024)
    assert.equal(a.health.status, 200); assert.equal(b.health.status, 503)
    assert.ok(b.server.botDiskBytes > a.server.botDiskBytes + 19000)
    assert.equal(a.server.history.at(-1).botRssBytes, 1024*1024)
    assert.equal(b.server.history.at(-1).botRssBytes, 4096*1024)
    assert.equal(a.pm2Args, ''); assert.equal(a.startup.file, 'index.js'); assert.ok(!JSON.stringify(a).includes('synthetic-secret'))
    // CPU delta belongs to B only.
    const stat = path.join(f.root, 'proc/5202/stat'); fs.writeFileSync(stat, fs.readFileSync(stat, 'utf8').replace('100', '110'))
    await new Promise(resolve => setTimeout(resolve, 120))
    const b2 = (await request('/api/status?bot=B')).data; const a2 = (await request('/api/status?bot=sailox-bot')).data
    assert.ok(b2.server.cpuPct > 0); assert.equal(a2.server.cpuPct, 0)
    for (const [id, marker] of [['sailox-bot', 'A'], ['B', 'B']]) {
      const logs = (await request('/api/bot-logs?bot='+id)).data
      assert.equal(logs.botId, id); assert.ok(logs.lines.every(l=>l.text.includes(`fixture ${marker}`)))
      const files = (await request('/api/files?bot='+id)).data
      assert.equal(files.botId, id); assert.ok(!files.files.some(x=>x.name === 'config.js'))
      const content = (await request('/api/files/content?bot='+id+'&path=/README.fixture')).data
      assert.equal(content.botId, id); assert.match(content.content, new RegExp(marker))
    }
    for (const route of ['/api/status','/api/bot-logs','/api/files','/api/files/content','/api/backups']) {
      assert.equal((await request(route)).status, 400)
      assert.equal((await request(route+'?bot=B', 'a')).status, 403)
      assert.equal((await request(route+'?bot=sailox-bot', 'b')).status, 403)
    }
    assert.deepEqual((await request('/api/bots','a')).data.bots.map(x=>x.id), ['sailox-bot'])
    assert.deepEqual((await request('/api/auth/me','b')).data.bots.map(x=>x.id), ['B'])
    assert.equal((await request('/api/logs','a')).status, 403)
    // Every old mutation is denied before commands or file writes for new targets.
    for (const route of ['/api/start','/api/stop','/api/restart','/api/kill','/api/command','/api/cleanup','/api/input','/api/jobs','/api/files/write','/api/files/upload','/api/files/rename','/api/files/delete','/api/watchdog']) {
      assert.equal((await request(route, 'admin', 'POST', {})).status, 400, route)
      assert.equal((await request(route, 'admin', 'POST', { botId: 'B', path: '/README.fixture', kind: 'backup' })).status, 403, route)
    }
    assert.equal((await request('/api/backups/missing.tar.gz?bot=B','admin','DELETE')).status,403)
    assert.equal((await request('/api/bots', 'admin', 'POST', { botId: 'B' })).status, 400)
  })
  const trace = fs.readFileSync(f.pm2TracePath,'utf8').trim().split('\n').filter(Boolean).map(JSON.parse)
  assert.ok(trace.length > 0); assert.ok(trace.every(x=>x.argv[0] === 'jlist'))
})

test('Tahap 1: migrasi metadata idempotent, chmod 600, assignment tetap, nol mutasi pm2', async t => {
  const f = await createFixture(); t.after(()=>removeFixtureTree(f.root)); seedAuth(f)
  const env = environment(f); env.BOT_NAME = 'fixture-a'; env.BOT_HEALTH_PORT = '32123'
  const before = fs.readFileSync(path.join(f.root,'panel-data/users.json'),'utf8')
  const panel = createPanel(env); await panel.close()
  const file = path.join(f.root,'panel-data/data/bots.json'), bytes = fs.readFileSync(file,'utf8'), value = JSON.parse(bytes)
  assert.equal(value.bots[0].id,'sailox-bot'); assert.equal(value.bots[0].process.adopted,true)
  assert.equal(value.bots[0].protection.liveProtected,true); assert.equal(value.bots[0].health.port,32123)
  assert.equal(fs.statSync(file).mode & 0o777,0o600)
  assert.equal(fs.readFileSync(f.pm2TracePath,'utf8'),'')
  assert.equal(fs.readFileSync(path.join(f.root,'panel-data/users.json'),'utf8'),before)
  const again = createPanel({...env,BOT_HEALTH_PORT:'32124'}); await again.close()
  assert.equal(fs.readFileSync(file,'utf8'),bytes)
})

test('Tahap 1: registry korup/versi salah gagal tertutup; validasi dir/pm2Name/port unik termasuk symlink dan root tumpang tindih', async t => {
  const f = await createFixture(); t.after(()=>removeFixtureTree(f.root))
  const value = registryFor(f,[32123,32124])
  for (const [field, change] of [ ['id',v=>v.bots[1].id=v.bots[0].id], ['dir',v=>v.bots[1].dir=v.bots[0].dir], ['pm2Name',v=>v.bots[1].process.pm2Name=v.bots[0].process.pm2Name], ['port',v=>v.bots[1].health.port=v.bots[0].health.port] ]) {
    const v=structuredClone(value);change(v); assert.throws(()=>validateRegistry(v), /duplikat/,field)
  }
  const nested=structuredClone(value);nested.bots[1].dir=path.join(nested.bots[0].dir,'child');assert.throws(()=>validateRegistry(nested),/duplikat/)
  const alias=path.join(f.root,'alias');fs.symlinkSync(value.bots[0].dir,alias); const v=structuredClone(value);v.bots[1].dir=alias;assert.throws(()=>validateRegistry(v),/duplikat/)
  const file=path.join(f.root,'panel-data/data/bots.json');fs.mkdirSync(path.dirname(file),{recursive:true})
  for (const contents of ['{bad',JSON.stringify({...value,schemaVersion:99}),JSON.stringify({...value,bots:[]})]) {
    fs.writeFileSync(file,contents)
    assert.throws(()=>createPanel(environment(f)), /Registry|registry/)
    assert.equal(fs.readFileSync(file,'utf8'),contents)
    assert.throws(()=>loadOrMigrateRegistry({file,botDir:value.bots[0].dir}), /Registry|registry/)
  }
  assert.equal(fs.readFileSync(f.pm2TracePath,'utf8'),'')
})

test('Tahap 1: registry rusak setelah boot menolak baca dan mutasi tanpa fallback; impor tidak membuka listener', async t => {
 const f=await createFixture(); t.after(()=>removeFixtureTree(f.root));seedAuth(f)
 const file=path.join(f.root,'panel-data/data/bots.json');writeRegistry(file,registryFor(f,[32123,32124]))
 const panel=createPanel(environment(f));assert.equal(panel.server.listening,false)
 const address=await panel.listen();t.after(()=>panel.close())
 fs.writeFileSync(file,'{broken')
 for (const [method,url,body] of [['GET','/api/status?bot=B'],['POST','/api/start',{botId:'sailox-bot'}]]) {
   const res=await fetch(`http://127.0.0.1:${address.port}${url}`,{method,headers:{cookie:'panel_session=admin','X-CSRF-Token':'fixture-csrf'},body:body?JSON.stringify(body):undefined})
   assert.equal(res.status,503);assert.match((await res.json()).error,/Registry/)
 }
 assert.equal(fs.readFileSync(file,'utf8'),'{broken');assert.equal(fs.readFileSync(f.pm2TracePath,'utf8'),'')
})

test('Tahap 1: entry point CLI memakai override data/root/pm2/port efemer', async t => {
 const { spawn } = await import('node:child_process')
 const f=await createFixture(); t.after(()=>removeFixtureTree(f.root));seedAuth(f)
 const child=spawn(process.execPath,[new URL('../panel.js',import.meta.url).pathname],{cwd:f.root,env:environment(f),stdio:['ignore','pipe','pipe']})
 t.after(()=>new Promise(resolve=>{if(child.exitCode!==null||child.signalCode)return resolve();child.once('exit',resolve);child.kill('SIGTERM')}))
 const output=await new Promise((resolve,reject)=>{let value='';child.stdout.on('data',chunk=>{value+=chunk;if(/127\.0\.0\.1:\d+/.test(value))resolve(value)});child.once('error',reject);child.once('exit',code=>reject(new Error('CLI keluar '+code)));setTimeout(()=>reject(new Error('CLI timeout')),5000).unref()})
 const port=Number(output.match(/127\.0\.0\.1:(\d+)/)[1]);assert.ok(port>0)
 const res=await fetch(`http://127.0.0.1:${port}/api/bots`,{headers:{cookie:'panel_session=a'}})
 assert.equal(res.status,200);assert.equal((await res.json()).bots[0].id,'sailox-bot')
 assert.equal(fs.readFileSync(f.pm2TracePath,'utf8'),'')
})
