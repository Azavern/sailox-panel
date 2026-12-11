import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import fs from 'node:fs'

test('Tahap 4 console: kode terbaru, petunjuk, hapus saat gagal/pagehide dan respons salah bot ditolak', async () => {
 const nodes=new Map(),events={},timers=[]
 const h=(tag,attrs,...children)=>({tag,...attrs,children,textContent:children.filter(Boolean).map(c=>typeof c==='object'?c.textContent:c).join('')})
 const node=id=>{if(!nodes.has(id))nodes.set(id,{textContent:'',children:[],append(...c){this.children.push(...c)},replaceChildren(...c){this.children=c.filter(Boolean)},addEventListener(){},matches(){return false}});return nodes.get(id)}
 let selected='target',response={botId:'target',code:'AAAA-BBBB',message:'Masa berlaku belum dapat dipastikan.'},reject=false
 const server={id:'target',name:'Bot target',type:'Myties',status:'running',logs:[],history:[],startup:{},panelLogs:[]}
 const context={SX:{api:{me:async()=>{},selectedBotId:()=>selected,server:()=>server,onChange(){},pairing:async()=>{if(reject)throw Error('Izin ditolak');return response},prefs:()=>({}),host:()=>({})},ui:{h,button:()=>null,shell(){},currentServer:()=>server,latest:()=>({}),gauge:()=>null,uptime:()=>'',dec:()=>'',mb:()=>'',time:()=>'',ansi:()=>[]}},document:{getElementById:node},window:{addEventListener:(k,v)=>events[k]=v},setInterval:fn=>timers.push(fn)}
 vm.runInNewContext(fs.readFileSync(new URL('../public/js/console.js',import.meta.url),'utf8'),context)
 const flush=()=>new Promise(r=>setImmediate(r));await flush()
 const text=()=>node('pairing').children.map(c=>c.textContent).join(' ')
 assert.match(text(),/AAAA-BBBB/);assert.match(text(),/Perangkat tertaut/);assert.match(text(),/belum dapat dipastikan/)
 response={...response,code:'CCCC-DDDD'};await timers[0]();assert.match(text(),/CCCC-DDDD/);assert.ok(!text().includes('AAAA-BBBB'))
 response={...response,active:false};await timers[0]();assert.equal(node('pairing').hidden,true)
 reject=true;await timers[0]();assert.equal(node('pairing').hidden,false);assert.ok(!text().includes('CCCC-DDDD'));assert.match(text(),/Izin ditolak/)
 reject=false;response={...response,botId:'other'};await timers[0]();assert.ok(!text().includes('CCCC-DDDD'))
 response.botId='target';await timers[0]();events.pagehide();assert.equal(text(),'')
 selected='other';events.pageshow();await flush();assert.equal(text(),'')
})
