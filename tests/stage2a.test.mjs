import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import net from 'node:net'
import { createPanel } from '../panel.js'
import { createProcessManager, shutdownTimeout } from '../lib/process-manager.mjs'
import { writeRegistry } from '../lib/registry.mjs'
import { createFixture, setPm2Scenario, readPm2State } from './fixtures/create-fixture.mjs'
import { removeFixtureTree } from './helpers/sandbox.mjs'

test('adapter Velaryna didukung kendali proses', () => {
  assert.equal(shutdownTimeout({adapter:{kind:'velaryna'}}), 20000)
})

async function setup(t, options = {}) {
  const f = await createFixture(); t.after(() => removeFixtureTree(f.root))
  fs.mkdirSync(path.join(f.root,'proc'),{recursive:true})
  const ports = []
  for (let i=0;i<2;i++) {
    const s = net.createServer(); await new Promise(resolve => s.listen(0,'127.0.0.1',resolve)); ports.push(s.address().port); await new Promise(resolve=>s.close(resolve))
  }
  const bots=f.manifest.bots.map((b,i)=>({id:i?'B':'sailox-bot',label:b.label,dir:b.expectedCwd,adapter:{kind:'myties',version:1},process:{manager:'pm2',pm2Name:b.pm2Name,entrypoint:'index.js',adopted:!!options.adopted},health:{host:'127.0.0.1',port:ports[i]},protection:{liveProtected:false,mutationsEnabled:true}}))
  if(options.legacy) bots[0].protection={liveProtected:true,mutationsEnabled:false}
  writeRegistry(path.join(f.root,'panel-data/data/bots.json'),{schemaVersion:1,revision:1,bots})
  for (const b of bots) { fs.mkdirSync(path.join(b.dir,'src/config'),{recursive:true}); fs.writeFileSync(path.join(b.dir,'config.js'), fs.readFileSync(new URL('./fixtures/myties-config.example.txt', import.meta.url),'utf8').replace("global.nomorbot = ''", "global.nomorbot = '12025550123'")); fs.mkdirSync(path.join(b.dir,'node_modules'),{recursive:true}) }
  const users=[{id:'admin',role:'admin',bots:[]},{id:'a',role:'user',bots:['sailox-bot']}]
  fs.writeFileSync(path.join(f.root,'panel-data/users.json'),JSON.stringify({users}))
  fs.writeFileSync(path.join(f.root,'panel-data/sessions.json'),JSON.stringify({sessions:users.map(u=>({id:u.id,userId:u.id,csrf:'synthetic-csrf',expiresAt:Date.now()+60000}))}))
  const env={PATH:process.env.PATH,PANEL_PORT:'0',PANEL_DATA_DIR:path.join(f.root,'panel-data'),PANEL_BOT_ROOT:bots[0].dir,BOT_NAME:'fixture-a',PANEL_PM2_COMMAND:f.mockPm2Path,FIXTURE_ROOT:f.root,PANEL_PROC_ROOT:path.join(f.root,'proc'),PANEL_BACKUPS_DIR:path.join(f.root,'backups'),PANEL_TOKEN:'synthetic-panel-secret',BOT_PROXY:'synthetic-proxy',SETUP_PASSWORD:'synthetic-password',NODE_OPTIONS:'--trace-warnings',ARBITRARY_SECRET:'synthetic-private'}
  const panel=createPanel(env);const address=await panel.listen();t.after(()=>panel.close())
  const post=async(action,id='B',extra={},user='admin',csrf='synthetic-csrf')=>{
    const r=await fetch(`http://127.0.0.1:${address.port}/api/${action}`,{method:'POST',headers:{cookie:`panel_session=${user}`,'Content-Type':'application/json','X-CSRF-Token':csrf},body:JSON.stringify({botId:id,...extra})});return {status:r.status,...await r.json()}
  }
  const trace=()=>fs.readFileSync(f.pm2TracePath,'utf8').trim().split('\n').filter(Boolean).map(JSON.parse)
  const change=fn=>{const state=readPm2State(f);fn(state);fs.writeFileSync(f.pm2StatePath,JSON.stringify(state))}
  return {f,bots,env,post,trace,change}
}

test('2A HTTP: klik ganda Start hanya satu registrasi, env allowlist, target B, Stop tetap berhenti, start stopped dan restart',async t=>{
  const {f,bots,post,trace,change}=await setup(t)
  const results=await Promise.all([post('start'),post('start')])
  assert.ok(results.every(r=>r.ok));assert.ok(results.some(r=>r.message==='Bot sudah berjalan'))
  let mutations=trace().filter(x=>x.argv && x.argv[0]!=='jlist')
  assert.equal(mutations.length,1);assert.equal(mutations[0].argv[0],'start');assert.equal(mutations[0].argv.at(-1),'fixture-b')
  const def=trace().find(x=>x.definition).definition
  assert.deepEqual(def.env,{BOT_LOGIN_METHOD:'pairing',PORT:String(JSON.parse(fs.readFileSync(path.join(f.root,'panel-data/data/bots.json'))).bots[1].health.port),HEALTH_HOST:'127.0.0.1'})
  assert.equal(def.kill_timeout,20000);assert.equal(def.instances,1)
  for(const record of trace().filter(x=>x.argv)) for(const key of ['PANEL_TOKEN','BOT_PROXY','SETUP_PASSWORD','NODE_OPTIONS','ARBITRARY_SECRET']) assert.equal(record.env[key],undefined,key)
  change(s=>s.stopDelay=1800)
  const oldPid=readPm2State(f).processes[0].pid
  const worker=path.join(f.root,'proc/8801');fs.mkdirSync(worker,{recursive:true})
  fs.symlinkSync(bots[1].dir,path.join(worker,'cwd'));fs.writeFileSync(path.join(worker,'cmdline'),'node\0main.js\0')
  const release=setTimeout(()=>fs.rmSync(worker,{recursive:true}),2400);t.after(()=>clearTimeout(release))
  const begin=Date.now();assert.equal((await post('restart')).ok,true);assert.ok(Date.now()-begin>=2300)
  assert.notEqual(readPm2State(f).processes[0].pid,oldPid)
  assert.equal((await post('stop')).ok,true)
  await new Promise(resolve=>setTimeout(resolve,150))
  assert.equal(readPm2State(f).processes[0].pm2_env.status,'stopped');assert.equal(readPm2State(f).processes[0].pid,0)
  assert.equal((await post('start')).ok,true)
  assert.ok(trace().filter(x=>x.argv).every(x=>!x.argv.includes('fixture-a')&&!x.argv.includes('all')))
  assert.equal(trace().filter(x=>x.definition).length,1)
})

test('2A HTTP: cwd/entrypoint konflik, PID berubah dan port bentrok ditolak sebelum mutasi',async t=>{
 const {f,bots,post,trace,change}=await setup(t)
 for(const action of ['start','stop','restart','kill']) {
  setPm2Scenario(f,'B','wrong-cwd');assert.equal((await post(action,'B',{confirmed:true})).ok,false)
 }
 setPm2Scenario(f,'B','online');change(s=>s.processes[0].pm2_env.pm_exec_path=path.join(bots[0].dir,'index.js'))
 assert.match((await post('stop')).error,/identitas/)
 setPm2Scenario(f,'B','online');change(s=>{s.changePidOnRead=true;s.reads=0})
 assert.match((await post('kill','B',{confirmed:true})).error,/PID/)
 change(s=>{delete s.changePidOnRead});setPm2Scenario(f,'B','absent')
 const server=net.createServer();await new Promise(resolve=>server.listen(bots[1].health.port,'127.0.0.1',resolve));t.after(()=>new Promise(resolve=>server.close(resolve)))
 assert.match((await post('start')).error,/Port/)
 assert.equal(trace().filter(x=>x.argv&&x.argv[0]!=='jlist').length,0)
})

test('2A HTTP: Kill terkonfirmasi, ACL silang 403, CSRF, stdin/watchdog ditolak dan legacy protected kompatibel',async t=>{
 const {f,post,trace}=await setup(t,{legacy:true})
 setPm2Scenario(f,'B','online')
 assert.equal((await post('kill')).ok,false)
 assert.equal((await post('kill','B',{confirmed:true})).ok,true)
 for(const action of ['start','stop','restart','kill','input']) assert.equal((await post(action,'B',{confirmed:true},'a')).status,403)
 for(const action of ['start','stop','restart','kill']) assert.equal((await post(action,'B',{confirmed:true},'admin','')).status,403)
 assert.equal((await post('input')).status,403)
 assert.equal((await post('watchdog','B',{enabled:true})).status,403)
 assert.equal(fs.existsSync(path.join(f.root,'panel-data/watchdog.enabled')),false)
 assert.equal((await post('kill','sailox-bot',{confirmed:true})).status,403)
 for(const action of ['start','stop','restart']) assert.equal((await post(action,'sailox-bot')).ok,true,action)
 assert.equal(trace().filter(x=>x.argv?.[0]==='sendSignal').length,1)
})

test('2A HTTP: timeout Myties adopsi terlalu pendek ditolak; root realpath alias diterima',async t=>{
 const {f,bots,post,change}=await setup(t,{adopted:true})
 setPm2Scenario(f,'B','online');change(s=>s.processes[0].pm2_env.kill_timeout=1600)
 assert.match((await post('stop')).error,/Timeout/)
 const alias=path.join(f.root,'alias-b');fs.symlinkSync(bots[1].dir,alias)
 change(s=>{s.processes[0].pm2_env.pm_cwd=alias;s.processes[0].pm2_env.pm_exec_path=path.join(alias,'index.js');s.processes[0].pm2_env.kill_timeout=20000})
 assert.equal((await post('stop')).ok,true)
})

test('2A secret ref diselesaikan ke ecosystem sementara privat, ref hilang gagal tertutup',async t=>{
 const {f,bots,env,trace}=await setup(t)
 const target={...bots[1],botDir:bots[1].dir,pm2Name:'fixture-b',entrypoint:'index.js',healthPort:bots[1].health.port,envSecretRefs:{HEALTH_TOKEN:'fixture/ref'}}
 const manager=createProcessManager({command:f.mockPm2Path,env,dataDir:path.join(f.root,'panel-data'),verify:()=>{},processes:()=>[],resolveSecret:async(ref,id)=>{assert.equal(ref,'fixture/ref');assert.equal(id,'B');assert.equal(fs.existsSync(path.join(f.root,'panel-data/power-locks/B.lock')),true);return 'synthetic-health'}})
 assert.equal((await manager.power(target,'start')).ok,true)
 assert.equal(trace().find(x=>x.definition).definition.env.HEALTH_TOKEN,'synthetic-health')
 assert.ok(!fs.readdirSync(path.join(f.root,'panel-data')).some(x=>x.startsWith('power-') && x !== 'power-locks'))
 setPm2Scenario(f,'B','absent')
 const missing=createProcessManager({command:f.mockPm2Path,env,dataDir:path.join(f.root,'panel-data'),verify:()=>{},processes:()=>[]})
 assert.match((await missing.power(target,'start')).error,/rahasia/)
})


test('2A lock sisa crash menolak aksi tanpa PM2 dan kegagalan melepas lock aktif',async t=>{
 const {f,post,trace}=await setup(t)
 const dir=path.join(f.root,'panel-data/power-locks');fs.mkdirSync(dir)
 const file=path.join(dir,'B.lock');fs.writeFileSync(file,'synthetic-crash-lock')
 assert.match((await post('start')).error,/terkunci/);assert.equal(trace().length,0)
 fs.unlinkSync(file)
 setPm2Scenario(f,'B','wrong-cwd');assert.equal((await post('start')).ok,false)
 assert.equal(fs.existsSync(file),false)
 setPm2Scenario(f,'B','absent');assert.equal((await post('start')).ok,true)
})
