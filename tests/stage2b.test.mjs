import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { createPanel } from '../panel.js'
import { writeRegistry } from '../lib/registry.mjs'
import { createFixture, setPm2Scenario } from './fixtures/create-fixture.mjs'
import { removeFixtureTree } from './helpers/sandbox.mjs'

async function setup(t) {
  const f = await createFixture(); t.after(() => removeFixtureTree(f.root))
  const bots = f.manifest.bots.map((b,i)=>({id:i?'B':'sailox-bot', label:b.label, dir:b.expectedCwd, process:{manager:'pm2',pm2Name:b.pm2Name,entrypoint:'index.js',adopted:true}, health:{host:'127.0.0.1',port:32001+i}, protection:{liveProtected:false,mutationsEnabled:true}}))
  writeRegistry(path.join(f.root,'panel-data/data/bots.json'),{schemaVersion:1,revision:1,bots})
  const users=[{id:'admin',role:'admin',bots:[]},{id:'b',role:'user',bots:['B']},{id:'other',role:'user',bots:['B']},{id:'a',role:'user',bots:['sailox-bot']}]
  fs.writeFileSync(path.join(f.root,'panel-data/users.json'),JSON.stringify({users}))
  fs.writeFileSync(path.join(f.root,'panel-data/sessions.json'),JSON.stringify({sessions:users.map(u=>({id:u.id,userId:u.id,csrf:'fixture',expiresAt:Date.now()+60000}))}))
  const panel=createPanel({PATH:process.env.PATH,PANEL_PORT:'0',PANEL_DATA_DIR:path.join(f.root,'panel-data'),PANEL_BOT_ROOT:bots[0].dir,PANEL_PM2_COMMAND:f.mockPm2Path,FIXTURE_ROOT:f.root,PANEL_PROC_ROOT:path.join(f.root,'proc'),PANEL_BACKUPS_DIR:path.join(f.root,'backups')})
  const address=await panel.listen(); t.after(()=>panel.close())
  const req=async(route,{user='admin',method='GET',body,csrf='fixture',origin}={})=>{
    const r=await fetch(`http://127.0.0.1:${address.port}/api/${route}`,{method,headers:{cookie:`panel_session=${user}`,'Content-Type':'application/json','X-CSRF-Token':csrf,...(origin?{Origin:origin}:{})},body:body===undefined?undefined:JSON.stringify(body)})
    return {status:r.status,data:r.headers.get('content-type')?.includes('application/json')?await r.json():Buffer.from(await r.arrayBuffer())}
  }
  const post=(route,extra={},options={})=>req(route,{method:'POST',body:{botId:'B',...extra},...options})
  return {f,bots,req,post}
}

test('2B file policy: semua operasi, traversal, symlink, subtree induk dan isolasi bot',async t=>{
 const {bots,post,req}=await setup(t); const root=bots[1].dir
 fs.mkdirSync(path.join(root,'parent/nested'),{recursive:true}); fs.writeFileSync(path.join(root,'parent/nested/config.js'),'SYNTHETIC_SECRET')
 fs.symlinkSync(bots[0].dir,path.join(root,'alias'));fs.symlinkSync(path.join(root,'README.fixture'),path.join(root,'local-alias'))
 const blocked=['/../README.fixture','/alias/README.fixture','/local-alias','/config.js','/.envTEST','/auth/creds.json','/src/private/bridge/inbox/x','/database/config.json','/universal.json','/credentials.json','/store.sqlite-wal','/parent','/']
 for(const p of blocked) {
  for(const action of ['write','upload','rename','delete']) {
   const r=await post('files/'+action,{path:p,content:'changed',base64:'eA==',newName:'new-file'})
   assert.equal(r.status,400,action+' '+p)
  }
 }
 for(const p of blocked.filter(p=>!['/parent','/'].includes(p))) assert.equal((await req('files/content?bot=B&path='+encodeURIComponent(p))).status,400,p)
 assert.equal((await post('files/write',{path:'/new.txt',content:'B ONLY'})).data.ok,true)
 assert.equal(fs.existsSync(path.join(bots[0].dir,'new.txt')),false)
 assert.equal((await post('files/rename',{path:'/new.txt',newName:'.envXYZ'})).status,400)
 assert.equal((await post('files/rename',{path:'/new.txt',newName:'ok.txt'})).data.ok,true)
 assert.equal((await post('files/delete',{path:'/ok.txt'})).data.ok,true)
 assert.equal((await req('files?bot=B',{user:'a'})).status,403)
 for(const action of ['write','upload','rename','delete']) {
  assert.equal((await post('files/'+action,{path:'/README.fixture'},{csrf:''})).status,403)
  assert.equal((await post('files/'+action,{path:'/README.fixture'},{user:'a'})).status,403)
  assert.equal((await post('files/'+action,{path:'/README.fixture'},{user:'b'})).status,403)
 }
 assert.equal((await post('files/write',{path:'/x',content:'x'},{origin:'https://evil.invalid'})).status,403)
})

test('2B backup: allowlist/manifest bersih, karantina lama, silang 403, actor dan pencabutan grant',async t=>{
 const {f,bots,post,req}=await setup(t); const marker='SYNTHETIC_SECRET_DO_NOT_ARCHIVE'
 for(const name of ['config.js','.env','session.sqlite','universal.local.json','override.json','token.json','README.fixture','index.js']) fs.writeFileSync(path.join(bots[1].dir,name),marker)
 for(const dir of ['node_modules','auth','databases','src/private/bridge','logs','secret-store']) {fs.mkdirSync(path.join(bots[1].dir,dir),{recursive:true});fs.writeFileSync(path.join(bots[1].dir,dir,'payload.json'),marker)}
 fs.mkdirSync(path.join(f.root,'backups'),{recursive:true});fs.writeFileSync(path.join(f.root,'backups/old.tar.gz'),marker)
 const job=(await post('jobs',{kind:'backup'},{user:'b'})).data
 assert.ok(job.jobId)
 let result
 for(let i=0;i<100;i++){result=await req('jobs/'+job.jobId+'?bot=B',{user:'b'});if(result.data.done)break;await new Promise(r=>setTimeout(r,20))}
 assert.equal(result.data.ok,true,JSON.stringify(result)); const id=result.data.result.backup.id
 const archive=path.join(f.root,'backups/B',id)
 const entries=execFileSync('tar',['-tzf',archive],{encoding:'utf8'}).trim().split('\n').sort()
 assert.deepEqual(entries,['manifest.json','metadata.json'])
 for(const entry of entries) assert.ok(!execFileSync('tar',['-xOzf',archive,entry],{encoding:'utf8'}).includes(marker))
 const manifest=JSON.parse(execFileSync('tar',['-xOzf',archive,'manifest.json'],{encoding:'utf8'}));assert.equal(manifest.botId,'B');assert.equal(manifest.files[0].path,'metadata.json')
 assert.equal((await req('backups/'+id+'/download?bot=B',{user:'b'})).status,200)
 assert.equal((await req('backups/'+id+'/download?bot=sailox-bot',{user:'a'})).status,403)
 const aRoot=path.join(f.root,'backups/sailox-bot');fs.mkdirSync(aRoot,{recursive:true})
 fs.copyFileSync(archive,path.join(aRoot,id));fs.copyFileSync(archive+'.manifest.json',path.join(aRoot,id+'.manifest.json'))
 assert.equal((await req('backups/'+id+'/download?bot=sailox-bot',{user:'a'})).status,403)
 fs.symlinkSync(archive,path.join(aRoot,'linked.tar.gz'))
 assert.equal((await req('backups/linked.tar.gz/download?bot=sailox-bot')).status,403)
 assert.equal((await req('backups/'+id+'/download?bot=B',{user:'a'})).status,403)
 assert.equal((await req('jobs/'+job.jobId+'?bot=B',{user:'other'})).status,403)
 assert.equal((await req('jobs/'+job.jobId+'?bot=sailox-bot',{user:'b'})).status,403)
 const old=(await req('backups?bot=sailox-bot')).data.backups.find(x=>x.quarantined);assert.ok(old)
 assert.equal((await req('backups?bot=sailox-bot',{user:'a'})).data.backups.length,0)
 assert.equal((await req('backups/'+old.id+'/download?bot=sailox-bot',{user:'a'})).status,403)
 assert.equal((await req('backups/'+old.id+'/download?bot=sailox-bot')).status,200)
 await req('users/b',{method:'PATCH',body:{bots:[]}})
 assert.equal((await req('jobs/'+job.jobId+'?bot=B',{user:'b'})).status,403)
 assert.equal((await req('backups/'+id+'/download?bot=B',{user:'b'})).status,403)
 await req('users/b',{method:'PATCH',body:{bots:['B']}})
 assert.equal((await req('jobs/'+job.jobId+'?bot=B',{user:'b'})).status,403)
 assert.ok(fs.existsSync(path.join(f.root,'backups/old.tar.gz')))
})

test('2B bridge izin khusus/folder target, cleanup aktif/baru terlindungi, update/reinstall dan CSRF',async t=>{
 const {f,bots,post,req}=await setup(t)
 for(const kind of ['update','reinstall']) {const r=await post('jobs',{kind});assert.equal(r.status,403);assert.match(r.data.error,/Tahap 6/)}
 assert.equal((await req('bot-logs?bot=B',{user:'b'})).status,403)
 assert.equal((await req('logs',{user:'b'})).status,403)
 assert.equal((await post('command',{text:'.ping'},{user:'b'})).status,403)
 await req('users/b',{method:'PATCH',body:{capabilities:{B:['bridge','logs']}}})
 assert.equal((await req('bot-logs?bot=B',{user:'b'})).status,200)
 const proc=path.join(f.root,'proc/8899');fs.mkdirSync(proc,{recursive:true});fs.symlinkSync(bots[1].dir,path.join(proc,'cwd'));fs.writeFileSync(path.join(proc,'cmdline'),'node\0index.js\0')
 const bridge=path.join(bots[1].dir,'src/private/bridge');fs.mkdirSync(bridge,{recursive:true})
 const wrong=path.join(bots[0].dir,'src/private/bridge/inbox');fs.mkdirSync(wrong,{recursive:true})
 fs.symlinkSync(wrong,path.join(bridge,'inbox'));fs.mkdirSync(path.join(bridge,'outbox'),{recursive:true})
 assert.equal((await post('command',{text:'.ping'},{user:'b'})).status,400)
 assert.deepEqual(fs.readdirSync(wrong),[])
 fs.unlinkSync(path.join(bridge,'inbox'));fs.mkdirSync(path.join(bridge,'inbox'))
 const responder=setInterval(()=>{for(const id of fs.readdirSync(path.join(bridge,'inbox'))) fs.writeFileSync(path.join(bridge,'outbox',id),JSON.stringify({ok:true,replies:[{kind:'text',text:'SYNTHETIC_SECRET'}]}))},20);t.after(()=>clearInterval(responder))
 const cmd=await post('command',{text:'.ping'},{user:'b'});assert.equal(cmd.data.ok,true);assert.ok(!JSON.stringify(cmd).includes('SYNTHETIC_SECRET'));assert.deepEqual(fs.readdirSync(wrong),[])
 const tmp=path.join(bots[1].dir,'tmp');fs.mkdirSync(tmp,{recursive:true});fs.writeFileSync(path.join(tmp,'active'),'keep');fs.writeFileSync(path.join(tmp,'old'),'old');fs.utimesSync(path.join(tmp,'old'),0,0)
 assert.equal((await post('cleanup')).data.ok,false);assert.ok(fs.existsSync(path.join(tmp,'old')))
 fs.rmSync(proc,{recursive:true});setPm2Scenario(f,'B','absent')
 assert.equal((await post('cleanup')).data.ok,true);assert.ok(fs.existsSync(path.join(tmp,'active')));assert.ok(!fs.existsSync(path.join(tmp,'old')))
 assert.equal((await post('cleanup',{dropCache:true})).data.ok,false)
 for(const route of ['command','cleanup','jobs','watchdog']) assert.equal((await post(route,{kind:'backup'},{csrf:''})).status,403)
 for(const route of ['command','cleanup','jobs']) assert.equal((await post(route,{kind:'backup'},{user:'a'})).status,403)
 assert.equal((await req('backups/no.tar.gz?bot=B',{method:'DELETE',csrf:''})).status,403)
 assert.equal((await post('watchdog',{enabled:true})).status,403)
 const trace=fs.readFileSync(f.pm2TracePath,'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);assert.ok(trace.every(r=>r.argv[0]==='jlist'))
})

test('2B audit terstruktur: handler tanpa konstanta bot lama, helper wajib konteks, runner lama dihapus',()=>{
 const source=fs.readFileSync(new URL('../panel.js',import.meta.url),'utf8')
 const handlers=source.slice(source.indexOf("if (url.pathname === '/api/status'"))
 assert.doesNotMatch(handlers,/\b(?:BOT_DIR|BOT_NAME|BRIDGE_DIR|BRIDGE_INBOX|BRIDGE_OUTBOX)\b/)
 assert.doesNotMatch(source,/function\s+\w+\([^)]*botCtx\s*=\s*botById|opts\.cwd\s*\|\||runUpdateJob|runReinstallJob|drop_caches/)
 assert.doesNotMatch(source,/findExternalBot\(\)|botProcesses\(\)|fmTarget\(body.path \|\| '\/', true\)/)
})
