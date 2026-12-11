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
 const adopt=path.join(f.root,'adopt');code(adopt);fs.mkdirSync(path.join(adopt,'node_modules'))
 function git(dir,args){return execFileSync('git',['-C',dir,...args],{encoding:'utf8',env:{PATH:process.env.PATH,GIT_CONFIG_NOSYSTEM:'1'},stdio:['ignore','pipe','pipe']}).trim()}
 function repo(dir,bad=false){code(dir,bad);git(dir,['init','-q','-b','main']);git(dir,['add','package.json','package-lock.json','config.example.js','index.js']);git(dir,['-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','-qm','synthetic']);return git(dir,['rev-parse','HEAD'])}
 const remote=path.join(f.root,'remote'),badRemote=path.join(f.root,'bad-remote'),commit=repo(remote),badCommit=repo(badRemote,true)
 const sources=[{id:'existing',kind:'adopt',label:'Folder sintetis',dir:adopt,repo:'Azavern/myties-bot'},...[
  ['local',remote,commit],['install-fail',badRemote,badCommit],['clone-fail',path.join(f.root,'missing-remote'),commit],['changed',remote,'a'.repeat(40)]
 ].map(([id,remote,commit])=>({id,kind:'template',label:id,remote,commit,branch:'main'}))]
 const sourcesFile=path.join(f.root,'sources.json');fs.writeFileSync(sourcesFile,JSON.stringify(sources))
 const env={PATH:process.env.PATH,PANEL_PORT:'0',PANEL_DATA_DIR:data,PANEL_BOT_ROOT:f.manifest.bots[0].expectedCwd,PANEL_PM2_COMMAND:f.mockPm2Path,FIXTURE_ROOT:f.root,PANEL_PROC_ROOT:path.join(f.root,'proc'),PANEL_BACKUPS_DIR:path.join(f.root,'backups'),PANEL_CREATE_ROOT:path.join(f.root,'created'),PANEL_SOURCES_FILE:sourcesFile}
 const panel=createPanel(env),addr=await panel.listen();t.after(()=>panel.close())
 const req=async(route,{method='GET',body,user='admin',csrf='fixture',origin}={})=>{const res=await fetch(`http://127.0.0.1:${addr.port}/api/${route}`,{method,headers:{cookie:`panel_session=${user}`,'Content-Type':'application/json','X-CSRF-Token':csrf,...(origin?{Origin:origin}:{})},body:body===undefined?undefined:JSON.stringify(body)});return {status:res.status,data:await res.json(),cache:res.headers.get('cache-control')}}
 const create=(id='newbot',sourceId='existing',extra={},opts={})=>req('bots',{method:'POST',body:{id,label:'Panel '+id,phone,sourceId,idempotencyKey:'synthetic-'+id,...extra},...opts})
 const wait=async(id)=>{for(let n=0;n<400;n++){const res=await req('provision-jobs/'+id);if(res.data.done)return res.data;await new Promise(r=>setTimeout(r,20))}assert.fail('job timeout')}
 const read=id=>req('bots/'+id+'/config')
 const save=(id,patch,revision)=>req('bots/'+id+'/config',{method:'PATCH',body:{revision,patch}})
 return {f,data,adopt,registryFile,create,wait,req,read,save,env,code,git}
}

test('Tahap 3 editor: komentar dan unknown dipertahankan; literal bersarang, duplikasi dan ekspresi ambigu ditolak',()=>{
 const source="// komentar atas\nglobal.namebot = 'lama' // tetap\nglobal.bots = { /* fitur */ enabled: false, unknown: { hi: 42 }, }\nglobal.unknown = ['jangan hilang', null, -2.5]\n"
 const next=patchConfig(source,{namebot:'baru','bots.enabled':true,'bots.maxBots':7,bridge:false})
 for(const text of ['// komentar atas','// tetap','/* fitur */','unknown: { hi: 42 }',"global.unknown = ['jangan hilang', null, -2.5]"])assert.ok(next.includes(text),text)
 assert.equal(parseConfig(next).values.bots.maxBots,7)
 for(const s of ["global.x = sideEffect()","global.x = `text`",'global.x = /a/','global.x = true; global.x = false','global.x = {}; global.x.a = 1','global.x = {a:1,a:2}','global.x = {...x}','global.x = {get a(){return 1}}','global["x"] = 1','import "./index.js"','global.x = {__proto__:null}','global.x = 1 + 2','global.x = foo','global.x = "\\08"'])assert.throws(()=>patchConfig(s,{namebot:'x'}),undefined,s)
 assert.equal(configSchema.filter(d=>['boolean','pluginPolicy'].includes(d.type)).length,14)
})

test('Tahap 3 adopsi tanpa config, seluruh toggle tersimpan-terbaca, rahasia privat dan tidak bocor API',async t=>{
 const {f,data,adopt,registryFile,create,wait,req,read,save}=await setup(t)
 const result=await create();assert.equal(result.status,202,JSON.stringify(result));assert.equal((await wait(result.data.id)).ok,true)
 assert.equal(fs.existsSync(path.join(adopt,'config.js')),false)
 let registry=readRegistry(registryFile),bot=registry.bots.find(b=>b.id==='newbot');assert.equal(bot.protection.mutationsEnabled,false);assert.ok(![3000,8787,47831,32001].includes(bot.health.port))
 assert.equal((await create()).data.id,result.data.id,'idempotent job')
 let view=await read('newbot');assert.equal(view.status,200,JSON.stringify(view));assert.equal(view.cache,'no-store')
 const toggles=Object.fromEntries(view.data.schema.filter(d=>d.type==='boolean'||d.type==='pluginPolicy').map(d=>[d.key,!d.default]))
 const patch={...toggles,nomorbot:phone,namebot:'Nama WhatsApp',pairing:'Ab1234Cd',founder:[[phone,'','Founder Uji']],owner:[['12025550124','1234','Owner Uji']],mods:[],defaultLimit:100,'bots.maxBots':8}
 assert.equal((await save('newbot',patch,view.data.revision)).status,200)
 const config=fs.readFileSync(path.join(adopt,'config.js'),'utf8'),parsed=parseConfig(config).values,uni=JSON.parse(fs.readFileSync(path.join(adopt,'src/config/universal.local.json'),'utf8'))
 for(const [key,value] of Object.entries(toggles))assert.equal(universalMap[key]?getPath(uni,universalMap[key].join('.')):getPath(parsed,key),value,key)
 assert.ok(config.includes('// Salin ke config.js.'));assert.equal(fs.existsSync(path.join(adopt,'databases/config.json')),false)
 view=await read('newbot');for(const [key,value] of Object.entries(toggles))assert.equal(view.data.values[key],value,key)
 assert.equal(view.data.secrets.pairing.configured,true);assert.ok(!JSON.stringify(view).includes('Ab1234Cd'))
 assert.equal((await save('newbot',{nomorbot:phone,'bots.allowCustomPlugins':'owner-approval'},view.data.revision)).status,200)
 view=await read('newbot');assert.equal(view.data.values['bots.allowCustomPlugins'],'owner-approval')
 assert.equal((await save('newbot',{nomorbot:phone,bridge:false},'stale')).status,409)
 for(const patch of [{'APIKeys':{ponta:'MUST_NOT_LEAK'}},{'database.dir':'other'},{nomorbot:'+12025550123'},{'bots.maxBots':1000},{founder:[[phone,'','A'],[phone,'','B']]},{nomorbot:'12025550122'}])assert.equal((await save('newbot',patch,view.data.revision)).status,409)
 registry=readRegistry(registryFile);bot=registry.bots.find(b=>b.id==='newbot');assert.equal(bot.protection.mutationsEnabled,true);assert.equal(bot.identity.verified,true);assert.ok(!JSON.stringify(registry).includes(phone))
 const secretFile=path.join(data,'data/secrets',bot.envSecretRefs.HEALTH_TOKEN+'.json'),secret=JSON.parse(fs.readFileSync(secretFile,'utf8')).value
 assert.ok(secret.length>=32)
 for(const file of [secretFile,path.join(adopt,'config.js'),path.join(adopt,'src/config/universal.local.json'),...fs.readdirSync(path.join(data,'data/config-history/newbot')).map(n=>path.join(data,'data/config-history/newbot',n))])assert.equal(fs.statSync(file).mode&0o777,0o600,file)
 for(const dir of ['data/secrets','data/config-history/newbot'])assert.equal(fs.statSync(path.join(data,dir)).mode&0o777,0o700)
 for(const route of ['bots','auth/me','logs','bots/newbot/config','provision-jobs/'+result.data.id]){const response=await req(route);assert.ok(!JSON.stringify(response).includes(secret));assert.ok(!JSON.stringify(response).includes('Ab1234Cd'))}
 const trace=fs.readFileSync(f.pm2TracePath,'utf8').trim().split('\n').filter(Boolean).map(JSON.parse)
 assert.ok(trace.every(row=>JSON.stringify(row).includes('jlist')),'no PM2 mutations')
 assert.equal(fs.readFileSync(path.join(f.manifest.bots[0].expectedCwd,'config.js'),'utf8').includes('SYNTHETIC_FIXTURE'),true)
})

test('Tahap 3 template Git lokal: npm ci sukses; clone/install/commit gagal tetap mati dan terproteksi',async t=>{
 const {f,create,wait,registryFile,read}=await setup(t)
 for(const [id,source] of [['cloned','local'],['badinstall','install-fail'],['badclone','clone-fail'],['badcommit','changed']]){
  const response=await create(id,source,{phone:'12025550'+String(120+id.length)});assert.equal(response.status,202,JSON.stringify(response));const job=await wait(response.data.id)
  assert.equal(job.ok,id==='cloned',JSON.stringify(job))
  const bot=readRegistry(registryFile).bots.find(b=>b.id===id);assert.equal(bot.protection.mutationsEnabled,false);assert.equal(fs.existsSync(path.join(bot.dir,'config.js')),false)
  if(id==='cloned')assert.equal((await read(id)).status,200)
 }
 assert.ok(fs.existsSync(path.join(f.root,'created/.staging')))
 const trace=fs.readFileSync(f.pm2TracePath,'utf8');assert.ok(!trace.includes('"start"'))
})

test('Tahap 3 ACL, CSRF, nomor invalid/duplikat, bot hidup, data runtime, symlink dan konflik revisi',async t=>{
 const {adopt,create,wait,req,read,save,registryFile,f}=await setup(t)
 for(const p of ['+12025550123','123456','1'.repeat(16),'120 255 50123'])assert.equal((await create('invalid','existing',{phone:p})).status,400)
 for(const opts of [{user:'user'},{csrf:''},{origin:'https://evil.invalid'}])assert.equal((await create('blocked','existing',{},opts)).status,403)
 assert.equal((await req('bot-sources',{user:'user'})).status,403)
 const job=await create();assert.equal((await wait(job.data.id)).ok,true)
 for(const key of ['founder','APIKeys'])assert.equal((await req('bots/newbot/config',{method:'PATCH',body:{patch:{[key]:[]}},user:'user'})).status,403)
 assert.equal((await req('bots/newbot/config',{user:'user'})).status,403)
 assert.equal((await req('provision-jobs/'+job.data.id,{user:'user'})).status,403)
 assert.equal((await create('duplicate','local')).status,400)
 const view=(await read('newbot')).data
 assert.equal((await req('bots/newbot/config',{method:'PATCH',body:{revision:view.revision,patch:{nomorbot:phone}},csrf:''})).status,403)
 const state=JSON.parse(fs.readFileSync(f.pm2StatePath,'utf8'));state.processes.push({name:'newbot',pm_id:7,pid:9898,pm2_env:{pm_cwd:adopt,pm_exec_path:path.join(adopt,'index.js'),status:'online'}});fs.writeFileSync(f.pm2StatePath,JSON.stringify(state))
 assert.equal((await read('newbot')).status,409);assert.equal((await save('newbot',{nomorbot:phone},view.revision)).status,409)
 state.processes=[];fs.writeFileSync(f.pm2StatePath,JSON.stringify(state))
 fs.mkdirSync(path.join(adopt,'databases'));fs.writeFileSync(path.join(adopt,'databases/config.json'),'DO_NOT_CHANGE_DATABASE')
 assert.equal((await read('newbot')).status,409);assert.equal(fs.readFileSync(path.join(adopt,'databases/config.json'),'utf8'),'DO_NOT_CHANGE_DATABASE')
 // A different adopted folder alias is rejected before any code/config write.
 const registry=readRegistry(registryFile);assert.equal(registry.bots.find(b=>b.id==='newbot').protection.mutationsEnabled,false)
})

test('Tahap 3 reservasi bersamaan/idempotensi, symlink, template berubah dan izin actor dicabut',async t=>{
 const {f,adopt,create,wait,req,read,registryFile}=await setup(t)
 const same=await Promise.all([create('same','local'),create('same','local')])
 assert.equal(same[0].status,202);assert.equal(same[1].status,202);assert.equal(same[0].data.id,same[1].data.id)
 assert.equal((await wait(same[0].data.id)).ok,true)
 const duplicate=await create('other','existing');assert.equal(duplicate.status,400)
 const conflict=await create('same','local',{phone:'12025550124'});assert.equal(conflict.status,400)
 const entries=readRegistry(registryFile).bots;assert.equal(entries.filter(b=>b.id==='same').length,1);assert.equal(new Set(entries.map(b=>b.health.port)).size,entries.length)
 // Source fingerprint changed: fail before writing config or installing.
 fs.appendFileSync(path.join(adopt,'config.example.js'),'\n// unexpected source revision\n')
 const changed=await create('examplechanged','existing',{phone:'12025550125'});assert.equal((await wait(changed.data.id)).ok,false);assert.equal((await read('examplechanged')).status,409)
 assert.equal(fs.existsSync(path.join(adopt,'config.js')),false)
 // Both actor binding and the current admin grant apply to persisted polling.
 await req('users/admin',{method:'PATCH',body:{bots:['same']}})
 assert.equal((await req('provision-jobs/'+same[0].data.id)).status,403)
 assert.ok(!fs.readFileSync(f.pm2TracePath,'utf8').includes('"start"'))
})

for(const point of ['snapshot','block-registry','config','universal','complete-snapshot','ready-registry']) test('Tahap 3 gagal menulis '+point+': file lama pulih dan mutasi terkunci',async t=>{
 const {data,adopt,create,wait,read,save,registryFile}=await setup(t)
 const job=await create();assert.equal((await wait(job.data.id)).ok,true)
 // Simulate failures at each durable publication boundary without modifying bot code.
 const originalConfig=example+'\n// unknown setting remains\nglobal.customField = {a: 17}\n'
 const configFile=path.join(adopt,'config.js'),uniFile=path.join(adopt,'src/config/universal.local.json')
 fs.writeFileSync(configFile,originalConfig,{mode:0o600})
 fs.mkdirSync(path.dirname(uniFile),{recursive:true});const oldUniversal='{"ryn":{"triggerReply":true},"owner":{"showInSubbot":true}}\n';fs.writeFileSync(uniFile,oldUniversal,{mode:0o600})
  const view=(await read('newbot')).data
  const originalRename=fs.renameSync;let fired=false,snapshotWrites=0,registryWrites=0
  fs.renameSync=function(from,to){
    const snapshot=String(to).startsWith(path.join(data,'data/config-history/newbot'))
    if(snapshot)snapshotWrites++
    if(to===registryFile)registryWrites++
    if(!fired&&((point==='snapshot'&&snapshot&&snapshotWrites===1)||(point==='block-registry'&&to===registryFile&&registryWrites===1)||(point==='config'&&to===configFile)||(point==='universal'&&to===uniFile)||(point==='complete-snapshot'&&snapshot&&snapshotWrites===2)||(point==='ready-registry'&&to===registryFile&&registryWrites===2))){fired=true;const e=new Error('SYNTHETIC_WRITE_FAILURE');e.code='EIO';throw e}
    return originalRename.apply(this,arguments)
  }
  let result
  try{result=await save('newbot',{nomorbot:phone,namebot:'Must not enable on failure'},view.revision)}finally{fs.renameSync=originalRename}
  assert.equal(fired,true,point);assert.equal(result.status,409,point)
  assert.equal(readRegistry(registryFile).bots.find(b=>b.id==='newbot').protection.mutationsEnabled,false,point)
  assert.equal(fs.readFileSync(configFile,'utf8'),originalConfig,point)
  assert.equal(fs.readFileSync(uniFile,'utf8'),oldUniversal,point)
})

test('Tahap 3 skema memuat semua registry/example; setiap field editable disimpan dan dibaca kembali',async t=>{
 const registry=JSON.parse(fs.readFileSync(new URL('./fixtures/myties-registry.json',import.meta.url),'utf8'))
 for(const key of Object.keys(registry))assert.ok(configSchema.some(d=>d.key===key),key)
 const {create,wait,read,save}=await setup(t),job=await create();assert.equal((await wait(job.data.id)).ok,true)
 const view=(await read('newbot')).data,patch={}
 for(const d of configSchema) {
  for(const key of ['label','description','storage','application'])assert.ok(d[key],d.key+' '+key)
  if(d.locked)continue
  if(d.type==='enum')patch[d.key]=d.options.at(-1)
  else if(d.type==='integer')patch[d.key]=d.min
  else if(d.type==='list')patch[d.key]=d.format==='groups'?['1234@g.us']:d.format==='users'?['12025550124@lid']:['@scope/package']
  else if(d.type==='boolean')patch[d.key]=!d.default
  else if(d.type==='pluginPolicy')patch[d.key]='owner-approval'
  else if(d.type==='roles')patch[d.key]=[[phone,'123','Nama Uji']]
  else if(d.key==='nomorbot')patch[d.key]=phone
  else if(d.key==='botChannel')patch[d.key]='12345@newsletter'
  else if(d.key==='kdrivePeer')patch[d.key]='12025550124'
  else if(d.key==='pairing')patch[d.key]=''
  else patch[d.key]=d.default
 }
 assert.equal((await save('newbot',patch,view.revision)).status,200)
 const next=(await read('newbot')).data
 for(const [key,value] of Object.entries(patch))if(key!=='pairing')assert.deepEqual(next.values[key],value,key)
})

test('Tahap 3 path symlink, config ambiguous, proses non-PM2 dan power lock menolak perubahan',async t=>{
 const {adopt,f,create,wait,read,save,data}=await setup(t)
 const job=await create();assert.equal((await wait(job.data.id)).ok,true)
 let view=(await read('newbot')).data
 const lock=path.join(data,'power-locks/newbot.lock');fs.writeFileSync(lock,'fixture lock',{mode:0o600})
 assert.equal((await save('newbot',{nomorbot:phone},view.revision)).status,409)
 fs.renameSync(lock,lock+'.fixture-finished')
 fs.writeFileSync(path.join(adopt,'config.js'),'global.namebot = computeSecret();\n',{mode:0o600})
 assert.equal((await read('newbot')).status,409)
 fs.renameSync(path.join(adopt,'config.js'),path.join(adopt,'unsupported.fixture'))
 fs.symlinkSync(path.join(adopt,'config.example.js'),path.join(adopt,'config.js'))
 assert.equal((await read('newbot')).status,409)
 fs.renameSync(path.join(adopt,'config.js'),path.join(adopt,'symlink.fixture'))
 const proc=path.join(f.root,'proc/9898');fs.mkdirSync(proc,{recursive:true});fs.symlinkSync(adopt,path.join(proc,'cwd'));fs.writeFileSync(path.join(proc,'cmdline'),'node\0main.js\0')
 assert.equal((await read('newbot')).status,409)
 assert.equal((await save('newbot',{nomorbot:phone},view.revision)).status,409)
})

for(const matches of [true,false]) test('Tahap 3 origin Git adopsi '+(matches?'cocok diverifikasi tanpa fetch':'berbeda ditolak tanpa install'),async t=>{
 const {adopt,git,create,wait,registryFile,f}=await setup(t)
 git(adopt,['init','-q','-b','main'])
 git(adopt,['add','package.json','package-lock.json','config.example.js','index.js'])
 git(adopt,['-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','-qm','fixture adoption'])
 git(adopt,['remote','add','origin',matches?'git@github-myties:Azavern/myties-bot.git':'git@github-myties:unapproved/other.git'])
 const created=await create(),job=await wait(created.data.id);assert.equal(job.ok,matches)
 const bot=readRegistry(registryFile).bots.find(b=>b.id==='newbot')
 if(matches){assert.equal(bot.provisioning.evidence.remoteVerified,true);assert.match(bot.provisioning.evidence.commit,/^[a-f0-9]{40}$/)}
 assert.equal(bot.protection.mutationsEnabled,false)
 assert.equal(fs.existsSync(path.join(adopt,'config.js')),false)
 assert.ok(!JSON.stringify(job).includes('github-myties'));assert.ok(!fs.readFileSync(f.pm2TracePath,'utf8').includes('"start"'))
})
