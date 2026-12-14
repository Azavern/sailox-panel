import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { createPanel } from '../panel.js'
import { readRegistry, writeRegistry } from '../lib/registry.mjs'
import { parseConfig, patchConfig } from '../lib/config-files.mjs'
import { configSchema, universalMap, getPath } from '../lib/config-schema.mjs'
import { createFixture } from './fixtures/create-fixture.mjs'
import { removeFixtureTree } from './helpers/sandbox.mjs'
const example=fs.readFileSync(new URL('./fixtures/myties-config.example.txt',import.meta.url),'utf8')
const phone='12025550123'
async function setup(t) {
 const f=await createFixture();t.after(()=>removeFixtureTree(f.root))
 fs.mkdirSync(path.join(f.root,'proc'),{recursive:true})
 const data=path.join(f.root,'panel-data'),registryFile=path.join(data,'data/bots.json')
 writeRegistry(registryFile,{schemaVersion:1,revision:1,bots:[{id:'sailox-bot',label:'Legacy fixture',dir:f.manifest.bots[0].expectedCwd,adapter:{kind:'legacy',version:1},process:{manager:'pm2',pm2Name:'fixture-a',entrypoint:'index.js',adopted:true},health:{port:32001,host:'127.0.0.1'},protection:{liveProtected:true,mutationsEnabled:false}}]})
 const users=[{id:'admin',username:'admin',role:'admin',bots:[]},{id:'user',username:'user',role:'user',bots:[]}]
 fs.writeFileSync(path.join(data,'users.json'),JSON.stringify({users}));fs.writeFileSync(path.join(data,'sessions.json'),JSON.stringify({sessions:users.map(u=>({id:u.id,userId:u.id,csrf:'fixture',expiresAt:Date.now()+3600000}))}))
 function code(dir,failInstall=false){fs.mkdirSync(dir,{recursive:true});fs.writeFileSync(path.join(dir,'config.example.js'),example);fs.writeFileSync(path.join(dir,'index.js'),'throw new Error("BOT_MUST_NEVER_RUN")\n');fs.writeFileSync(path.join(dir,'package.json'),JSON.stringify({name:'synthetic-myties',version:'1.0.0',type:'module',engines:{node:'>=22.13.0'},...(failInstall?{scripts:{install:'node -e "process.exit(17)"'}}:{})}));fs.writeFileSync(path.join(dir,'package-lock.json'),JSON.stringify({name:'synthetic-myties',version:'1.0.0',lockfileVersion:3,packages:{'':{name:'synthetic-myties',version:'1.0.0',...(failInstall?{hasInstallScript:true}:{})}}}))}
 const adopt=path.join(f.root,'approved-bots/myties-bot');code(adopt);fs.mkdirSync(path.join(adopt,'node_modules'))
 function git(dir,args){return execFileSync('git',['-C',dir,...args],{encoding:'utf8',env:{PATH:process.env.PATH,GIT_CONFIG_NOSYSTEM:'1'},stdio:['ignore','pipe','pipe']}).trim()}
 function repo(dir,bad=false){code(dir,bad);git(dir,['init','-q','-b','main']);git(dir,['add','package.json','package-lock.json','config.example.js','index.js']);git(dir,['-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','-qm','synthetic']);return git(dir,['rev-parse','HEAD'])}
 const remote=path.join(f.root,'remote'),badRemote=path.join(f.root,'bad-remote'),commit=repo(remote),badCommit=repo(badRemote,true)
 const sources=[{id:'existing',kind:'adopt',label:'Folder sintetis',dir:adopt,repo:'Azavern/myties-bot'},...[
  ['local',remote,commit],['install-fail',badRemote,badCommit],['clone-fail',path.join(f.root,'missing-remote'),commit],['changed',remote,'a'.repeat(40)]
 ].map(([id,remote,commit])=>({id,kind:'template',label:id,remote,commit,branch:'main'}))]
 const sourcesFile=path.join(f.root,'sources.json');fs.writeFileSync(sourcesFile,JSON.stringify(sources))
 const env={PATH:process.env.PATH,PANEL_PORT:'0',PANEL_DATA_DIR:data,PANEL_BOT_ROOT:f.manifest.bots[0].expectedCwd,PANEL_PM2_COMMAND:f.mockPm2Path,FIXTURE_ROOT:f.root,PANEL_PROC_ROOT:path.join(f.root,'proc'),PANEL_BACKUPS_DIR:path.join(f.root,'backups'),PANEL_CREATE_ROOT:path.join(f.root,'created'),PANEL_SOURCES_FILE:sourcesFile}
 const gitMock=path.join(f.root,'git-mock');fs.writeFileSync(gitMock, '#!/usr/bin/env node\nconst args=process.argv.slice(2);process.stdout.write(args[0]==="rev-parse"?"ea38f3b"+"0".repeat(33):args[0]==="remote"?"git@github-myties:Azavern/myties-bot.git":"main")\n',{mode:0o700});fs.mkdirSync(path.join(adopt,'.git'));env.PANEL_GIT_COMMAND=gitMock;
 const panel=createPanel(env),addr=await panel.listen();t.after(()=>panel.close())
 const req=async(route,{method='GET',body,user='admin',csrf='fixture',origin}={})=>{const res=await fetch(`http://127.0.0.1:${addr.port}/api/${route}`,{method,headers:{cookie:`panel_session=${user}`,'Content-Type':'application/json','X-CSRF-Token':csrf,...(origin?{Origin:origin}:{})},body:body===undefined?undefined:JSON.stringify(body)});return {status:res.status,data:await res.json(),cache:res.headers.get('cache-control')}}
 const create=(id='newbot',sourceId='existing',extra={},opts={})=>req('bots',{method:'POST',body:{id,label:'Panel '+id,phone,sourceId,idempotencyKey:'synthetic-'+id,...extra},...opts})
 const wait=async(id)=>{for(let n=0;n<400;n++){const res=await req('provision-jobs/'+id);if(res.data.done)return res.data;await new Promise(r=>setTimeout(r,20))}assert.fail('job timeout')}
 const read=id=>req('bots/'+id+'/config')
 const save=(id,patch,revision)=>req('bots/'+id+'/config',{method:'PATCH',body:{revision,patch}})
 return {f,data,adopt,registryFile,create,wait,req,read,save,env,code,git}
}

async function ready(t) {
 const x=await setup(t),created=await x.create()
 assert.equal((await x.wait(created.data.id)).ok,true)
 const bot=readRegistry(x.registryFile).bots.find(b=>b.id==='newbot')
 assert.equal(path.basename(bot.dir),'myties-bot')
 assert.equal(bot.provisioning.evidence.commit,'ea38f3b'+'0'.repeat(33))
 assert.equal(bot.provisioning.evidence.remoteVerified,true)
 assert.equal(fs.existsSync(path.join(x.adopt,'config.js')),false)
 const v=await x.read('newbot');assert.equal((await x.save('newbot',{nomorbot:phone},v.data.revision)).status,200)
 const change=fn=>{const state=JSON.parse(fs.readFileSync(x.f.pm2StatePath));fn(state);fs.writeFileSync(x.f.pm2StatePath,JSON.stringify(state))}
 const start=opts=>x.req('start',{method:'POST',body:{botId:'newbot'},...opts})
 const pair=opts=>x.req('pairing?bot=newbot',opts)
 return {...x,bot,change,start,pair}
}

test('Tahap 4 adopsi main ea38f3b dengan alias origin: Start env khusus, kode terbaru target+izin, health ref dan crash sintetis',async t=>{
 const x=await ready(t),{req,start,pair,bot,change,data,adopt,f}=x
 const secret=JSON.parse(fs.readFileSync(path.join(data,'data/secrets',bot.envSecretRefs.HEALTH_TOKEN+'.json'))).value
 const logs=path.join(data,'bot-logs/newbot');fs.mkdirSync(logs,{recursive:true});const out=path.join(logs,'out.log')
 fs.writeFileSync(out,'Kode pairing: OLD1-OLD2\n')
 const started=await start();assert.equal(started.data.ok,true,JSON.stringify(started))
 assert.equal((await pair()).data.code,null,'historical code ignored')
 const trace=fs.readFileSync(f.pm2TracePath,'utf8').trim().split('\n').map(JSON.parse),def=trace.find(x=>x.definition).definition
 assert.deepEqual(def.env,{BOT_LOGIN_METHOD:'pairing',PORT:String(bot.health.port),HEALTH_HOST:'127.0.0.1',HEALTH_TOKEN:secret})
 assert.equal(def.autorestart,false);assert.equal(def.cwd,adopt);assert.equal(def.instances,1)
 assert.ok(!JSON.stringify(started).includes(secret));assert.ok(!JSON.stringify(trace.filter(x=>x.argv)).includes(secret))
 fs.appendFileSync(out,'Kode pairing: NEW1-NEW2\nKode pairing: LAST-CODE\n')
 const code=await pair();assert.equal(code.data.code,'LAST-CODE');assert.equal(code.cache,'no-store');assert.equal(code.data.validity,'unknown')
 const http=await import('node:http');let authorization
 const health=http.createServer((request,response)=>{authorization=request.headers.authorization;response.end('supervisor only')})
 await new Promise(r=>health.listen(bot.health.port,'127.0.0.1',r))
 const healthStatus=await req('status?bot=newbot');await new Promise(r=>health.close(r))
 assert.equal(authorization,'Bearer '+secret);assert.equal(healthStatus.data.health.ok,true);assert.equal(healthStatus.data.health.port,bot.health.port)
 assert.equal(healthStatus.data.whatsapp.status,'unknown');assert.ok(!JSON.stringify(healthStatus).includes(secret))
 const st=await req('status?bot=newbot');assert.equal(st.data.running,true);assert.equal(st.data.whatsapp.status,'unknown')
 const general=await req('bot-logs?bot=newbot');assert.ok(!JSON.stringify(general).includes('LAST-CODE'));assert.ok(!JSON.stringify(await req('logs')).includes('LAST-CODE'))
 assert.equal((await pair({user:'user'})).status,403)
 await req('users/user',{method:'PATCH',body:{bots:['newbot']}})
 assert.equal((await pair({user:'user'})).status,403,'assignment alone is insufficient')
 await req('users/user',{method:'PATCH',body:{bots:['newbot'],capabilities:{newbot:['logs']}}})
 assert.equal((await pair({user:'user'})).data.code,'LAST-CODE')
 assert.equal((await req('pairing?bot=sailox-bot',{user:'user'})).status,403)
 for(const opts of [{csrf:''},{origin:'https://evil.invalid'},{user:'user',body:{botId:'sailox-bot'}}])assert.equal((await start(opts)).status,403)
 // A separate synthetic process emits pairing then crashes; the panel never executes bot entrypoint.
 const {spawnSync}=await import('node:child_process')
 const emitted=spawnSync(process.execPath,['-e',"console.log('Kode pairing: CRAS-HNOW');process.exit(17)"],{encoding:'utf8',env:{}})
 assert.equal(emitted.status,17);fs.appendFileSync(out,emitted.stdout)
 assert.equal((await pair()).data.code,'CRAS-HNOW')
 fs.mkdirSync(path.join(adopt,'sessions'));fs.writeFileSync(path.join(adopt,'sessions/sentinel'),'KEEP_SYNTHETIC_STATE')
 change(s=>{s.processes[0].pid=0;s.processes[0].pm2_env.status='errored'})
 const crashed=await pair();assert.equal(crashed.data.code,null);assert.match(crashed.data.message,/berhenti/)
 assert.equal(fs.readFileSync(path.join(adopt,'sessions/sentinel'),'utf8'),'KEEP_SYNTHETIC_STATE')
 change(s=>{s.processes[0].pm2_env.env.BOT_LOGIN_METHOD='qr'})
 assert.equal((await start()).data.ok,false,'existing PM2 env must match managed pairing environment')
 assert.equal(fs.readFileSync(f.pm2TracePath,'utf8').split('\n').filter(l=>l.includes('"argv":["start"')).length,1,'no panel retry loop')
})

test('Tahap 4 preflight config hilang/nomor kosong/deps/sesi/proses ganda/port; PM2 gagal tidak membocorkan output',async t=>{
 const {adopt,start,change,bot,f,pair}=await ready(t),config=path.join(adopt,'config.js'),original=fs.readFileSync(config,'utf8')
 fs.renameSync(config,config+'.fixture');assert.equal((await start()).data.ok,false);fs.renameSync(config+'.fixture',config)
 fs.writeFileSync(config,patchConfig(original,{nomorbot:''}));assert.equal((await start()).data.ok,false);fs.writeFileSync(config,original)
 fs.renameSync(path.join(adopt,'node_modules'),path.join(adopt,'deps.fixture'));assert.equal((await start()).data.ok,false);fs.renameSync(path.join(adopt,'deps.fixture'),path.join(adopt,'node_modules'))
 fs.mkdirSync(path.join(adopt,'sessions'));fs.writeFileSync(path.join(adopt,'sessions/sentinel'),'KEEP');assert.equal((await start()).data.ok,false);fs.renameSync(path.join(adopt,'sessions'),path.join(adopt,'sessions.fixture'))
 change(s=>s.processes.push({name:'other-name',pid:123,pm_id:9,pm2_env:{pm_cwd:adopt,pm_exec_path:path.join(adopt,'index.js'),status:'online'}}))
 assert.match((await start()).data.error,/Konflik/);change(s=>s.processes=[])
 const net=await import('node:net'),busy=net.createServer();await new Promise(r=>busy.listen(bot.health.port,'127.0.0.1',r));assert.match((await start()).data.error,/Port/);await new Promise(r=>busy.close(r))
 change(s=>s.failStart=true)
 const failed=await start();assert.equal(failed.data.ok,false);assert.ok(!JSON.stringify(failed).includes('SYNTHETIC_SECRET_ERROR'));assert.equal((await pair()).data.code,null)
 assert.equal(fs.readFileSync(path.join(adopt,'sessions.fixture/sentinel'),'utf8'),'KEEP')
 assert.equal(fs.readFileSync(f.pm2TracePath,'utf8').split('\n').filter(l=>l.includes('"argv":["start"')).length,1)
})

test('Tahap 4 parser menolak kode sebelum Start, partial, restart, rotasi dan panel baru; hanya kode terbaru',async t=>{
 const {createPairingLog}=await import('../lib/pairing-log.mjs'),{f,bot}=await ready(t),target={...bot,id:'parser'},dir=path.join(f.root,'parser')
 const log=createPairingLog(dir),files=log.begin(target,null),p={pm_id:1,pid:123,pm2_env:{status:'online',restart_time:0,pm_uptime:1}}
 log.started(target,p);fs.writeFileSync(files.out,'Kode pairing: AAAA-BBBB')
 assert.equal(log.read(target,p).code,null);fs.appendFileSync(files.out,'\nKode pairing: CCCC-DDDD\n')
 assert.equal(log.read(target,p).code,'CCCC-DDDD');assert.equal(createPairingLog(dir).read(target,p).code,null)
 p.pm2_env.restart_time++;assert.equal(log.read(target,p).code,null)
 log.begin(target,p);log.started(target,p);fs.writeFileSync(files.out,'Kode pairing: OLD1-OLD2\n');assert.equal(log.read(target,p).code,null,'truncation invalidates')
})

test('pairing polling during registered stopped Start preserves run and out-4 cursor', async t => {
 const {createPairingLog}=await import('../lib/pairing-log.mjs'),{f,bot}=await ready(t)
 const log=createPairingLog(path.join(f.root,'race')),target={...bot,id:'race'}
 const out=path.join(f.root,'out-4.log'),err=path.join(f.root,'error-4.log')
 fs.writeFileSync(out,'Kode pairing: OLD1-OLD2\n');fs.writeFileSync(err,'')
 const before={pm_id:4,pid:0,pm2_env:{status:'stopped',pm_uptime:1,restart_time:0,pm_out_log_path:out,pm_err_log_path:err}}
 log.begin(target,before)
 assert.equal(log.read(target,before).code,null)
 const after={...before,pid:123,pm2_env:{...before.pm2_env,status:'online',pm_uptime:2,restart_time:1}}
 assert.equal(log.read(target,after).code,null)
 log.started(target,after)
 assert.equal(log.read(target,after).active,true)
 assert.equal(log.read(target,after).code,null)
 fs.appendFileSync(out,'Kode pairing: NEW1-NEW2\n')
 assert.equal(log.read(target,after).code,'NEW1-NEW2')
 assert.equal(log.read(target,{...after,pid:124}).active,false)
})


test('registered stopped process Start with concurrent HTTP polling keeps pairing active', async t => {
 const {start,pair,change,req,f}=await ready(t)
 assert.equal((await start()).data.ok,true)
 assert.equal((await req('stop',{method:'POST',body:{botId:'newbot'}})).data.ok,true)
 const out=path.join(f.root,'out-4.log'),err=path.join(f.root,'error-4.log')
 fs.writeFileSync(out,'Kode pairing: OLD1-OLD2\n');fs.writeFileSync(err,'')
 change(s=>{s.startDelay=500;s.processes[0].pm2_env.pm_out_log_path=out;s.processes[0].pm2_env.pm_err_log_path=err})
 const pending=start()
 // The mock trace confirms Start reached its command, after pairing.begin().
 for(let i=0;i<200;i++) {
   const commands=fs.readFileSync(f.pm2TracePath,'utf8').trim().split('\n').map(JSON.parse).filter(x=>x.argv?.[0]==='start')
   if(commands.length===2)break
   await new Promise(r=>setTimeout(r,10))
   if(i===199)assert.fail('second Start not observed')
 }
 assert.equal((await pair()).data.code,null)
 assert.equal((await pending).data.ok,true)
 const active=await pair();assert.equal(active.data.active,true);assert.equal(active.data.code,null)
 fs.appendFileSync(out,'Kode pairing: NEW1-NEW2\n')
 assert.equal((await pair()).data.code,'NEW1-NEW2')
})

test('noRuntime: bot pernah Start bisa jalan lagi saat registrasi PM2 hilang; bot baru ber-runtime tetap ditolak',async t=>{
 const x=await ready(t),{adopt,start,change,registryFile}=x
 fs.mkdirSync(path.join(adopt,'sessions'));fs.writeFileSync(path.join(adopt,'sessions/sentinel'),'KEEP')
 assert.equal((await start()).data.ok,false,'belum pernah Start + runtime terisi tetap ditolak')
 assert.equal(readRegistry(registryFile).bots.find(b=>b.id==='newbot').provisioning.firstStartedAt,undefined)
 fs.renameSync(path.join(adopt,'sessions'),path.join(adopt,'sessions.fixture'))
 assert.equal((await start()).data.ok,true)
 assert.equal(typeof readRegistry(registryFile).bots.find(b=>b.id==='newbot').provisioning.firstStartedAt,'number','penanda diset sesudah online')
 change(s=>s.processes=[])
 fs.renameSync(path.join(adopt,'sessions.fixture'),path.join(adopt,'sessions'))
 assert.equal((await start()).data.ok,true,'pernah jalan + PM2 hilang + runtime terisi bisa Start lagi')
 assert.equal(fs.readFileSync(path.join(adopt,'sessions/sentinel'),'utf8'),'KEEP')
})
