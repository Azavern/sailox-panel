import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import net from 'node:net'
import { execFile } from 'node:child_process'
import { writeRegistry, readRegistry } from './registry.mjs'
import { parseConfig, patchConfig, privateDir, atomicPrivate, safePath } from './config-files.mjs'
import { configSchema, universalMap, validatePatch, getPath } from './config-schema.mjs'
import { processEnvironment } from './process-manager.mjs'

const fail = message => { throw new Error(message) }
const hash = text => crypto.createHash('sha256').update(text).digest('hex')
const overlaps = (a,b) => a===b||a.startsWith(b+path.sep)||b.startsWith(a+path.sep)
export function createProvisioner({ env, dataDir, registryFile, getRegistry, setRegistry, secretStore, stopped, authorized }) {
  const jobDir=path.join(dataDir,'data/provision-jobs'), history=path.join(dataDir,'data/config-history')
  const sourceList = env.PANEL_SOURCES_FILE ? JSON.parse(fs.readFileSync(env.PANEL_SOURCES_FILE,'utf8')) : [
    {id:'myties-existing',label:'Myties — folder yang sudah disiapkan',kind:'adopt',dir:'/home/dailox/apps/bots/WA/myties-bot',repo:'Azavern/myties-bot'},
  ]
  const botRoot=env.PANEL_CREATE_ROOT ? path.resolve(env.PANEL_CREATE_ROOT) : null
  for(const s of sourceList) {
    if(!/^[a-z0-9-]+$/.test(s.id)||!['adopt','template'].includes(s.kind)) fail('Daftar sumber tidak valid.')
    if(s.kind==='adopt'&&(!path.isAbsolute(s.dir)||!s.repo))fail('Profil adopsi tidak valid.')
    if(s.kind==='template'&&(!s.remote||!s.branch||s.branch.startsWith('-')||!/^[-\w/.]+$/.test(s.branch)||! /^[a-f0-9]{40}$/.test(s.commit)||!botRoot))fail('Template memerlukan remote, branch, commit penuh yang disetujui, dan root pembuatan.')
  }
  if(new Set(sourceList.map(s=>s.id)).size!==sourceList.length)fail('Sumber duplikat.')
  const clientEnv=processEnvironment(env)
  function run(command,args,cwd) {
    const runEnv={...clientEnv,GIT_TERMINAL_PROMPT:'0',GIT_CONFIG_NOSYSTEM:'1'}
    if(env.FIXTURE_ROOT && cwd.startsWith(env.FIXTURE_ROOT+path.sep)) {
      runEnv.npm_config_offline='true'
      runEnv.npm_config_userconfig=path.join(env.FIXTURE_ROOT,'empty-npmrc')
      runEnv.npm_config_globalconfig=path.join(env.FIXTURE_ROOT,'empty-global-npmrc')
      runEnv.npm_config_cache=path.join(env.FIXTURE_ROOT,'npm-cache')
      runEnv.GIT_CONFIG_GLOBAL=path.join(env.FIXTURE_ROOT,'empty-gitconfig')
    }
    return new Promise((resolve,reject)=>execFile(command==='git' ? (env.PANEL_GIT_COMMAND || command) : command,args,{cwd,env:runEnv,timeout:300000,maxBuffer:1024*1024},(error,stdout)=>error?reject(new Error('Pemeriksaan sumber atau pemasangan gagal. Tidak ada bot dijalankan.')):resolve(stdout.trim())))
  }
  function verifyRegistry() { if(JSON.stringify(readRegistry(registryFile))!==JSON.stringify(getRegistry()))fail('Registry berubah; muat ulang panel.') }
  function persist(next) { verifyRegistry(); setRegistry(writeRegistry(registryFile,{...next,revision:getRegistry().revision+1})) }
  function update(id,fn) { const next=structuredClone(getRegistry()); const bot=next.bots.find(b=>b.id===id); if(!bot)fail('Bot tidak dikenal.'); fn(bot); bot.updatedAt=Date.now(); persist(next) }
  let lockTail=Promise.resolve()
  async function locked(fn,id) {
    const previous=lockTail
    let release
    lockTail=new Promise(resolve=>{release=resolve})
    await previous
    try{return await exclusive(fn,id)}finally{release()}
  }
  async function exclusive(fn,id) {
    const dir=path.dirname(registryFile); privateDir(dir)
    let fd,botFd; const lock=registryFile+'.provision.lock'; const powerDir=path.join(dataDir,'power-locks'),powerFile=id&&path.join(powerDir,id+'.lock')
    try {
      try {fd=fs.openSync(lock,'wx',0o600)}catch{fail('Persiapan/config terkunci. Periksa pekerjaan aktif atau lock sisa crash.')}
      if(id) { privateDir(powerDir);try{botFd=fs.openSync(powerFile,'wx',0o600)}catch{fail('Bot sedang menjalankan operasi lain.')} }
      verifyRegistry(); return await fn()
    }finally{ if(botFd!==undefined){fs.closeSync(botFd);fs.unlinkSync(powerFile)} if(fd!==undefined){fs.closeSync(fd);fs.unlinkSync(lock)} }
  }
  async function allocatePort() {
    for(let n=0;n<100;n++) {
      const port=await new Promise((resolve,reject)=>{const s=net.createServer();s.once('error',reject);s.listen({host:'127.0.0.1',port:0,exclusive:true},()=>{const p=s.address().port;s.close(()=>resolve(p))})})
      if(![3000,8787,47831,Number(env.PANEL_PORT)].includes(port)&&!getRegistry().bots.some(b=>b.health.port===port))return port
    }
    fail('Tidak ada port bebas.')
  }
  function noRuntime(root,values) {
    const db=values.database?.dir ?? 'databases'
    if(db!=='databases')fail('Lokasi database berbeda; konfigurasi awal terkunci sampai adapter diverifikasi.')
    for(const relative of ['databases','sessions','bots']) {
      const file=safePath(root,relative,{missing:true})
      try { if(!fs.statSync(file).isDirectory()||fs.readdirSync(file).length)fail('Data runtime atau sesi sudah ada. Konfigurasi awal terkunci; gunakan alur Tahap 5.') }catch(e){if(e.code!=='ENOENT')throw e}
    }
  }
  function inputConfig(root) {
    const file=safePath(root,'config.js',{missing:true})
    return fs.existsSync(file)?fs.readFileSync(file,'utf8'):fs.readFileSync(safePath(root,'config.example.js'),'utf8')
  }
  function universal(root) {
    const tree={}
    for(const name of ['universal.json','universal.local.json']) {
      const file=safePath(root,'src/config/'+name,{missing:true})
      if(!fs.existsSync(file))continue
      const obj=JSON.parse(fs.readFileSync(file,'utf8'))
      if(!obj||typeof obj!=='object'||Array.isArray(obj))fail('Universal bukan objek JSON.')
      for(const [section,values] of Object.entries(obj)) {
        if(['__proto__','constructor','prototype'].includes(section)||!values||typeof values!=='object'||Array.isArray(values))fail('Universal tidak didukung.')
        tree[section]={...tree[section],...values}
      }
    }
    return tree
  }
  async function verifySource(root,source,adopt) {
    const pkg=JSON.parse(fs.readFileSync(safePath(root,'package.json'),'utf8'))
    if(pkg.type!=='module'||typeof pkg.name!=='string'||!pkg.engines?.node)fail('Package atau kebutuhan Node tidak dikenali.')
    const minimum=pkg.engines.node.match(/^>=(\d+)(?:\.(\d+))?(?:\.(\d+))?$/)
    if(!minimum)fail('Rentang Node belum didukung pemeriksa. Gunakan profil yang telah ditinjau.')
    const required=minimum.slice(1).map(v=>Number(v||0)),actual=process.versions.node.split('.').map(Number)
    for(let i=0;i<3;i++){if(actual[i]>required[i])break;if(actual[i]<required[i])fail('Versi Node belum memenuhi kebutuhan sumber.')}
    safePath(root,'index.js'); const lock=JSON.parse(fs.readFileSync(safePath(root,'package-lock.json'),'utf8'))
    if(![2,3].includes(lock.lockfileVersion)||lock.name!==pkg.name)fail('Lockfile tidak sesuai package.')
    const example=fs.readFileSync(safePath(root,'config.example.js'),'utf8')
    if(hash(example)!==(source.exampleHash||EXAMPLE_HASH))fail('Example berubah; adapter perlu ditinjau sebelum dipakai.')
    parseConfig(example)
    if(adopt&&!fs.statSync(safePath(root,'node_modules')).isDirectory())fail('Dependensi folder adopsi belum tersedia.')
    let commit=null,remoteVerified=false
    if(fs.existsSync(path.join(root,'.git'))) {
      safePath(root,'.git'); commit=await run('git',['rev-parse','HEAD'],root)
      if(!/^[a-f0-9]{40}$/.test(commit))fail('Commit sumber tidak valid.')
      const remote=await run('git',['remote','get-url','origin'],root)
      if(source.kind==='template') {if(remote!==source.remote||commit!==source.commit)fail('Template atau commit berubah.');remoteVerified=true}
      else {
        const normalized=remote.replace(/\.git$/,'').replace(/\/$/,'')
        const approved = source.remote ? [source.remote.replace(/\.git$/,'')] : [
          'git@github-myties:'+source.repo, 'git@github.com:'+source.repo, 'https://github.com/'+source.repo, 'ssh://git@github.com/'+source.repo,
        ]
        if(!approved.includes(normalized))fail('Remote folder tidak cocok dengan sumber disetujui.')
        remoteVerified=true
      }
    }else if(!adopt)fail('Metadata Git template tidak tersedia.')
    return {commit,remoteVerified,packageVerified:true,exampleVerified:true}
  }
  function jobFile(id) { if(!/^[a-f0-9]{32}$/.test(id))fail('Job tidak dikenal.');return path.join(jobDir,id+'.json') }
  function saveJob(job){privateDir(jobDir);atomicPrivate(jobFile(job.id),JSON.stringify(job))}
  function readJob(id,actor){const job=JSON.parse(fs.readFileSync(jobFile(id),'utf8'));if(job.actorId!==actor.id||job.actorRevision!==(actor.accessRevision||0))fail('Akses pekerjaan ditolak.');return job}
  function publicJob(job){return {id:job.id,botId:job.botId,step:job.step,done:job.done,ok:job.ok,error:job.error||null}}
  async function prepare(job,source) {
    try {
      const bot=getRegistry().bots.find(b=>b.id===job.botId)
      let work=bot.dir
      if(source.kind==='template') {
        const staging=path.join(botRoot,'.staging');privateDir(staging);work=path.join(staging,job.id)
        job.step='Mengambil kode';saveJob(job)
        await run('git',['clone','--no-checkout','--single-branch','--branch',source.branch,'--',source.remote,work],botRoot)
        await run('git',['checkout','--detach',source.commit],work)
      }
      const evidence=await verifySource(work,source,source.kind==='adopt')
      if(source.kind==='template') {job.step='Memasang dependensi';saveJob(job);await run('npm',['ci','--no-audit','--no-fund'],work)}
      await locked(async()=>{
        if(!authorized(job))fail('Izin pembuat berubah.')
        await stopped({...bot,dir:work})
        const values=parseConfig(inputConfig(work)).values;noRuntime(work,values)
        if(source.kind==='template') {
          if(fs.readdirSync(bot.dir).length)fail('Folder tujuan sudah berisi data.')
          // Keep the reserved directory until the verified staging tree is ready.
          fs.renameSync(work,bot.dir)
        }
        update(bot.id,b=>{b.provisioning={state:'configured-pending',jobId:job.id,evidence};b.protection.mutationsEnabled=false})
      },bot.id)
      job.step='Siap dikonfigurasi';job.done=true;job.ok=true;saveJob(job)
    }catch {
      try{await locked(()=>update(job.botId,b=>{b.protection.mutationsEnabled=false;b.provisioning.state='failed'}),job.botId)}catch{}
      job.step='Persiapan gagal';job.done=true;job.ok=false;job.error='Persiapan gagal. Tidak ada bot dijalankan; lokasi persiapan dipertahankan untuk pemeriksaan admin.';saveJob(job)
    }
  }
  const active = new Set()
  let preparationTail=Promise.resolve()
  if (fs.existsSync(jobDir)) for (const name of fs.readdirSync(jobDir)) {
    if (!/^[a-f0-9]{32}\.json$/.test(name)) continue
    const job = JSON.parse(fs.readFileSync(path.join(jobDir,name),'utf8'))
    if (!job.done) { job.done=true; job.ok=false; job.step='Persiapan terputus'; job.error='Panel berhenti saat persiapan. Bot tetap terkunci; admin perlu memeriksa lokasi persiapan.'; saveJob(job) }
  }
  return {
    sources(){return sourceList.map(s=>({id:s.id,label:s.label,kind:s.kind,branch:s.branch||null,commit:s.commit||null,location:s.kind==='adopt'?'Folder yang disetujui admin':'Folder baru ditentukan server'}))},
    schema:configSchema,
    async create(body,actor) {
      if(!/^[a-z0-9][a-z0-9-]{0,47}$/.test(body.id)||typeof body.label!=='string'||!body.label.trim()||body.label.length>50||! /^[\w-]{8,80}$/.test(body.idempotencyKey))fail('ID, nama panel, atau kunci pengulangan tidak valid.')
      const source=sourceList.find(s=>s.id===body.sourceId);if(!source)fail('Sumber bot belum diizinkan.')
      validatePatch({nomorbot:body.phone})
      return locked(async()=>{
        const key=hash(actor.id+':'+body.idempotencyKey),fingerprint=secretStore.fingerprint(body.phone)
        const signature=hash(JSON.stringify([body.id,body.label,body.sourceId,fingerprint,body.ownerUserId||actor.id]))
        privateDir(jobDir)
        const idem=path.join(jobDir,'key-'+key+'.json')
        if(fs.existsSync(idem)) {const saved=JSON.parse(fs.readFileSync(idem,'utf8'));if(saved.signature!==signature)fail('Kunci pengulangan dipakai untuk data berbeda.');return publicJob(readJob(saved.id,actor))}
        const dir=source.kind==='adopt'?path.resolve(source.dir):path.join(botRoot,body.id)
        if(getRegistry().bots.some(b=>b.id===body.id||b.label===body.label.trim()||overlaps(b.dir,dir)||b.identity.phoneFingerprint===fingerprint))fail('ID, nama, folder, atau nomor sudah dipakai bot lain.')
        // Refuse aliases through any existing path component, including the adopted root.
        let parent=path.parse(dir).root
        for(const p of dir.slice(parent.length).split(path.sep)){parent=path.join(parent,p);if(fs.existsSync(parent)&&fs.lstatSync(parent).isSymbolicLink())fail('Sumber atau root berupa symlink.')}
        if(source.kind==='template') {privateDir(botRoot);fs.mkdirSync(dir,{mode:0o700})}
        else if(fs.realpathSync(dir)!==dir)fail('Folder adopsi tidak valid.')
        const job={id:crypto.randomBytes(16).toString('hex'),actorId:actor.id,actorRevision:actor.accessRevision||0,botId:body.id,step:'Memeriksa sumber',done:false,ok:false}
        const bot={
          id:body.id,label:body.label.trim(),dir,adapter:{kind:'myties',version:1},
          source:{kind:source.kind,sourceId:source.id},
          process:{manager:'pm2',pm2Name:body.id,entrypoint:'index.js',adopted:source.kind==='adopt',desiredState:'stopped'},
          health:{host:'127.0.0.1',port:await allocatePort()},
          envSecretRefs:{HEALTH_TOKEN:secretStore.create(body.id)},
          identity:{phoneFingerprint:fingerprint,phoneMasked:'••••'+body.phone.slice(-3),verified:false},
          access:{ownerUserId:body.ownerUserId||actor.id},
          provisioning:{state:'preparing',jobId:job.id},
          protection:{liveProtected:false,mutationsEnabled:false},
          createdAt:Date.now(),updatedAt:Date.now(),
        }
        await stopped(bot)
        persist({...getRegistry(),bots:[...getRegistry().bots,bot]});saveJob(job);atomicPrivate(idem,JSON.stringify({id:job.id,signature}))
        // Phone is retained only as fingerprint until the explicit config save.
        const task=preparationTail.catch(()=>{}).then(()=>new Promise(resolve=>setImmediate(resolve))).then(()=>prepare(job,source))
        preparationTail=task
        active.add(task);task.then(()=>active.delete(task),()=>active.delete(task))
        return publicJob(job)
      })
    },
    job(id,actor){return publicJob(readJob(id,actor))},
    async read(id,actor) {
      const grant=actor&&{actorId:actor.id,actorRevision:actor.accessRevision||0}
      return locked(async()=>{
        if(!grant||!authorized(grant))fail('Izin konfigurasi berubah.')
        const bot=getRegistry().bots.find(b=>b.id===id); if(!bot||bot.adapter.kind!=='myties'||bot.protection.liveProtected||!['configured-pending','ready'].includes(bot.provisioning.state))fail('Konfigurasi awal bot ini belum tersedia.')
        await stopped(bot)
        const source=inputConfig(bot.dir),parsed=parseConfig(source);noRuntime(bot.dir,parsed.values)
        const tree=universal(bot.dir),values={},secrets={}
        for(const d of configSchema){const v=universalMap[d.key]?getPath(tree,universalMap[d.key].join('.')):getPath(parsed.values,d.key);if(d.secret)secrets[d.key]={configured:v!==undefined&&v!==''&&(typeof v!=='object'||Object.keys(v).length>0)};else values[d.key]=v??d.default}
        return {ok:true,botId:id,schema:configSchema,values,secrets,revision:hash(source+JSON.stringify(tree)),port:bot.health.port,phoneMasked:bot.identity.phoneMasked,note:'Nilai awal untuk boot berikutnya. Override runtime .config ditangani pada Tahap 5. Identitas bot lama yang belum diverifikasi membuat cek nomor lintas bot belum lengkap.'}
      },id)
    },
    async save(id,body,actor) {
      const grant=actor&&{actorId:actor.id,actorRevision:actor.accessRevision||0}
      return locked(async()=>{
        if(!grant||!authorized(grant))fail('Izin konfigurasi berubah.')
        const bot=getRegistry().bots.find(b=>b.id===id);if(!bot||bot.adapter.kind!=='myties'||bot.protection.liveProtected||!['configured-pending','ready'].includes(bot.provisioning.state))fail('Konfigurasi awal terkunci.')
        await stopped(bot)
        const source=inputConfig(bot.dir),parsed=parseConfig(source),tree=universal(bot.dir);noRuntime(bot.dir,parsed.values)
        if(body.revision!==hash(source+JSON.stringify(tree)))fail('Pengaturan berubah. Muat nilai terbaru sebelum menyimpan.')
        const patch=validatePatch(body.patch),phone=patch.nomorbot??parsed.values.nomorbot;validatePatch({nomorbot:phone})
        const fingerprint=secretStore.fingerprint(phone)
        if(bot.identity.phoneFingerprint!==fingerprint||getRegistry().bots.some(b=>b.id!==id&&b.identity.phoneFingerprint===fingerprint))fail('Nomor berbeda dari reservasi atau sudah dipakai bot lain.')
        const base={}
        // Materialize every verified default for a new bot, without guessing unknown defaults.
        for(const d of configSchema)if(!d.locked&&d.default!==null&&getPath(parsed.values,d.key)===undefined&&!universalMap[d.key])base[d.key]=d.default
        for(const [key,value] of Object.entries(patch)) {const p=universalMap[key];if(p){tree[p[0]]??={};tree[p[0]][p[1]]=value}else base[key]=value}
        const output=patchConfig(source,base)
        const complete=parseConfig(output).values, checked={}
        for(const d of configSchema) {
          const v=universalMap[d.key]?getPath(tree,universalMap[d.key].join('.')):getPath(complete,d.key)
          if(!d.locked&&v!==undefined)checked[d.key]=v
        }
        validatePatch(checked)
        const dir=path.join(history,id);privateDir(dir)
        const configFile=safePath(bot.dir,'config.js',{missing:true}),uniFile=safePath(bot.dir,'src/config/universal.local.json',{missing:true})
        // Check/create only known config parents, never arbitrary paths.
        for(const relative of ['src','src/config']){const p=safePath(bot.dir,relative,{missing:true});if(!fs.existsSync(p))fs.mkdirSync(p,{mode:0o700})}
        const originals={config:fs.existsSync(configFile)?fs.readFileSync(configFile,'utf8'):null,universal:fs.existsSync(uniFile)?fs.readFileSync(uniFile,'utf8'):null}
        const stamp=crypto.randomBytes(12).toString('hex'),snapshot=path.join(dir,stamp+'.json')
        atomicPrivate(snapshot,JSON.stringify({state:'pending',...originals}))
        update(id,b=>{b.protection.mutationsEnabled=false;b.provisioning.state='saving'})
        try {
          await stopped(bot);atomicPrivate(configFile,output);atomicPrivate(uniFile,JSON.stringify(tree,null,2)+'\n')
          await stopped(bot)
          atomicPrivate(snapshot,JSON.stringify({state:'complete',...originals}))
          update(id,b=>{b.protection.mutationsEnabled=true;b.identity.verified=true;b.provisioning.state='ready'})
        }catch(e){
          // No automatic removal of newly created files; blocked registry makes partial writes inert.
          if(originals.config!==null)atomicPrivate(configFile,originals.config)
          if(originals.universal!==null)atomicPrivate(uniFile,originals.universal)
          throw e
        }
        return {ok:true,botId:id,message:'Konfigurasi awal tersimpan. Bot tetap mati; nilai dipakai pada boot berikutnya.'}
      },id)
    },
    async preflight(target, before) {
      if (target.adapter.kind !== 'myties') return
      const bot = getRegistry().bots.find(b=>b.id===target.id)
      if (bot.provisioning?.state && bot.provisioning.state !== 'ready') fail('Konfigurasi belum selesai disimpan.')
      try {
        const values = parseConfig(fs.readFileSync(safePath(bot.dir,'config.js'),'utf8')).values
        validatePatch({nomorbot:values.nomorbot})
        const checked = {}, tree = universal(bot.dir)
        for (const d of configSchema) {
          const v=universalMap[d.key]?getPath(tree,universalMap[d.key].join('.')):getPath(values,d.key)
          if (!d.locked && v!==undefined) checked[d.key]=v
        }
        validatePatch(checked)
        if (!fs.statSync(safePath(bot.dir,'node_modules')).isDirectory()) fail('deps')
        safePath(bot.dir,'index.js')
        if (bot.identity.phoneFingerprint) {
          const fingerprint=secretStore.fingerprint(values.nomorbot)
          if (!bot.identity.verified || bot.identity.phoneFingerprint!==fingerprint || getRegistry().bots.some(b=>b.id!==bot.id&&b.identity.phoneFingerprint===fingerprint)) fail('phone')
        }
        if (bot.source?.sourceId) {
          const source=sourceList.find(s=>s.id===bot.source.sourceId)
          if (!source) fail('source')
          const evidence=await verifySource(bot.dir,source,source.kind==='adopt')
          if (source.kind!=='adopt' && bot.provisioning.evidence?.commit!==evidence.commit) fail('revision') // folder adopsi boleh di-update operator; remote+example tetap diverifikasi
        }
        if (before && bot.source?.sourceId) {
          const stored=before.pm2_env.env || before.pm2_env
          if (stored.BOT_LOGIN_METHOD!=='pairing' || String(stored.PORT)!==String(bot.health.port) || stored.HEALTH_HOST!=='127.0.0.1' || stored.HEALTH_TOKEN!==secretStore.read(bot.envSecretRefs.HEALTH_TOKEN,bot.id)) fail('environment')
        }
        // Runtime terisi hanya mengunci Start PERTAMA. Bot yang penanda
        // firstStartedAt-nya ada sudah terbukti pernah online dari panel,
        // jadi registrasi PM2 yang hilang (mis. resurrect dump lama)
        // tidak boleh menguncinya permanen.
        if (!before && !bot.provisioning?.firstStartedAt) noRuntime(bot.dir,values)
      } catch { fail('Start ditolak: periksa config.js valid, nomor terisi sesuai reservasi, kode/dependensi siap, dan tidak ada sesi bentrok. Tidak ada sesi dihapus.') }
    },
    // Dipanggil process-manager hanya sesudah PM2 mengonfirmasi online.
    // Tidak ada jalur HTTP untuk menyetel penanda ini; pemulihan bot lama
    // yang registrasinya hilang adalah tindakan operator satu kali di
    // registry, sesudah bukti pernah jalan diperiksa di luar panel.
    markStarted(target) {
      if (target.adapter.kind !== 'myties') return
      const bot = getRegistry().bots.find(b=>b.id===target.id)
      if (!bot || bot.provisioning?.firstStartedAt) return
      update(target.id,b=>{b.provisioning={...b.provisioning,firstStartedAt:Date.now()}})
    },
    async close(){await Promise.allSettled([...active])},
  }
}
const EXAMPLE_HASH = '9e197d5f5bf9bf40b5d01cb69c32caabb035a576aaa85c338e5a371db76094b2'
