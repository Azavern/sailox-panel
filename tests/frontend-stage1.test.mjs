import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'

const source = fs.readFileSync(new URL('../public/js/api.js',import.meta.url),'utf8')
function frontend() {
  const events = new Map(), storage = new Map(), pending = []
  const app = { dataset: { page: 'login' }, replaceChildren() { this.cleared = true } }
  let grants = [{id:'sailox-bot',name:'A'},{id:'B',name:'B'}]
  const context = { window: { addEventListener: (event, fn)=>events.set(event,fn) }, document: { getElementById:()=>app }, navigator:{}, location:{pathname:'/login.html',hash:'#sailox-bot'}, localStorage:{getItem:k=>storage.get(k),setItem:(k,v)=>storage.set(k,v)}, setTimeout, setInterval:()=>{}, console,
    fetch: async url => {
      if (url === '/api/auth/me') return {ok:true,status:200,json:async()=>({ok:true,user:{id:'user-a',username:'fixture',role:'admin'},bots:grants,csrf:'fixture'})}
      if (url === '/api/auth/logout') return {ok:true,status:200,json:async()=>({ok:true})}
      return new Promise(resolve=>pending.push({url,resolve:data=>resolve({ok:true,status:200,json:async()=>data})}))
    }
  }
  context.SX=context.window.SX={}; vm.runInNewContext(source,context)
  return {api:context.SX.api, context, app, pending, events, storage, grants:b=>{grants=b}}
}
const response=(id,ram)=>({botId:id,running:true,bots:[{id:'sailox-bot',name:'A'},{id:'B',name:'B'}],server:{botRssTotalBytes:ram*1048576}})
test('Tahap 1 frontend: selection server-valid, state/log/file cache per ID; mismatch dan hasil tertunda tidak dipasang',async()=>{
  const f=frontend(); await f.api.me()
  assert.equal(f.api.server().id,'sailox-bot');assert.equal(f.api.server('unknown'),null)
  const a=f.api.refreshStatus('sailox-bot');f.pending.shift().resolve(response('sailox-bot',11));await a
  assert.equal(f.api.server('sailox-bot').ram,11)
  const files=f.api.refreshFiles('/');f.pending.shift().resolve({botId:'sailox-bot',files:[{name:'only-a'}]});await files
  const log=f.api.refreshLogs();f.pending.shift().resolve({botId:'sailox-bot',lines:[{text:'only-a'}]});await log
  const delayed=f.api.refreshStatus('sailox-bot'), delayedResponse=f.pending.shift()
  f.context.location.hash='#B';f.events.get('hashchange')()
  assert.equal(f.app.cleared,true); assert.equal(f.api.server().id,'B')
  assert.equal(f.api.server().logs.length,0);assert.equal(f.api.listFiles('B','/').length,0)
  delayedResponse.resolve(response('sailox-bot',99));await delayed
  assert.equal(f.api.server('sailox-bot').ram,11);assert.equal(f.api.server('B').ram,0)
  const wrong=f.api.refreshStatus('B');f.pending.shift().resolve(response('sailox-bot',77));await wrong
  assert.equal(f.api.server('B').ram,0)
  const wrongLog=f.api.refreshLogs();f.pending.shift().resolve({botId:'sailox-bot',lines:[{text:'leak'}]});await wrongLog
  assert.equal(f.api.server('B').logs.length,0)
  const bfiles=f.api.refreshFiles('/');f.pending.shift().resolve({botId:'B',files:[{name:'only-b'}]});await bfiles
  assert.equal(f.api.listFiles('B','/')[0].name,'only-b');assert.equal(f.api.listFiles('sailox-bot','/')[0].name,'only-a')
  assert.equal(f.api.selectBot('unknown'),null)
  await assert.rejects(f.api.power('unknown','start'),/tidak dipilih|diizinkan/)
  f.grants([{id:'B',name:'B'}]);await f.api.me(true)
  assert.equal(f.api.server('sailox-bot'),null)
  f.context.location.hash='#unknown';f.events.get('hashchange')();assert.equal(f.api.server(),null)
})

test('Tahap 1 frontend: nama dan preferensi per bot, logout membersihkan cache, settings tidak memilih bot pertama',async()=>{
 const f=frontend();await f.api.me(); await f.api.saveServer('sailox-bot',{name:'Label A'});await f.api.savePrefs({ramLimit:2048})
 f.api.selectBot('B');await f.api.saveServer('B',{name:'Label B'});assert.equal(f.api.prefs().ramLimit,1024)
 assert.equal(f.api.server('sailox-bot').name,'Label A');assert.equal(f.api.server('B').name,'Label B')
 assert.ok([...f.storage.keys()].every(k=>k.includes('user-a') && (k.endsWith(':B')||k.endsWith(':sailox-bot'))))
 await f.api.logout();assert.equal(f.api.servers().length,0);assert.equal(f.api.server('B'),null)
 const settings=fs.readFileSync(new URL('../public/js/settings.js',import.meta.url),'utf8')
 assert.ok(!settings.includes('api.servers()[0]'));assert.match(settings,/api\.server\(id\)/)
})

test('Tahap 1 settings: inisialisasi setelah me memakai bot B terpilih dan startup B', async()=>{
 const nodes=new Map()
 const node=id=>{if(!nodes.has(id)) nodes.set(id,{value:'',dataset:{},append(){},replaceChildren(){},addEventListener(){},querySelectorAll(){return[]}});return nodes.get(id)}
 const bot={id:'B',name:'Fixture B',startup:{file:'index.js',args:'',node:'24',autoRestart:null}}
 const context={SX:{api:{me:async()=>{},server:id=>id==='B'?bot:null,selectedBotId:()=> 'B',prefs:()=>({ramLimit:2048,swapLimit:100}),onChange(){},host:()=>({}),sftp:()=>({}),isAdmin:()=>false},ui:{currentServer:()=>bot,shell(){},h:()=>({}),icon:()=>({})}},document:{getElementById:node},Option:function(label,value){this.value=value;this.setAttribute=()=>{}}}
 vm.runInNewContext(fs.readFileSync(new URL('../public/js/settings.js',import.meta.url),'utf8'),context)
 await new Promise(resolve=>setImmediate(resolve))
 assert.equal(node('name').value,'Fixture B');assert.equal(node('node').value,'24');assert.equal(node('ramLimit').value,'2048')
 assert.equal(node('auto').indeterminate,true)
})
