import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'
import { configSchema, validatePatch } from '../lib/config-schema.mjs'

// Small DOM fixture to exercise render/review/write-only form behavior. This is
// deliberately not a browser/layout test; real browser QA is reported separately.
class Element {
 constructor(tag,attrs={}){this.tag=tag;this.children=[];this.value='';this.text='';this.hidden=false;Object.assign(this,attrs)}
 append(...items){for(const x of items.flat())if(x!==null&&x!==undefined&&x!==false){this.children.push(x);if(typeof x==='object')x.parent=this}}
 replaceChildren(...items){this.children=[];this.append(...items)}
 get textContent(){return this.text+this.children.map(c=>typeof c==='object'?c.textContent:String(c)).join('')}
 set textContent(v){this.text=v;this.children=[]}
 querySelectorAll(selector){const all=[];const match=n=>selector==='input'?n.tag==='input':selector.startsWith('.')?(n.class||'').split(' ').includes(selector.slice(1)):false;for(const c of this.children)if(typeof c==='object'){if(match(c))all.push(c);all.push(...c.querySelectorAll(selector))}return all}
 remove(){this.parent.children=this.parent.children.filter(c=>c!==this)}
}
const h=(tag,attrs,...children)=>{const e=new Element(tag,attrs);e.append(...children);return e}
async function gui(admin=true){
 const nodes=Object.fromEntries(['config-area','error','progress'].map(id=>[id,new Element('section')])),events=new Map(),calls=[]
 const model={botId:'fixture',port:32123,revision:'fixture-revision',note:'Boot berikutnya.',schema:configSchema,values:Object.fromEntries(configSchema.filter(d=>!d.secret).map(d=>[d.key,d.key==='nomorbot'?'12025550123':d.default])),secrets:{pairing:{configured:true}}}
 const context={sessionStorage:{removeItem(){}},SX:{api:{me:async()=>{},isAdmin:()=>admin,initialConfig:async id=>{calls.push(['read',id]);return structuredClone(model)},saveInitialConfig:async(id,body)=>{calls.push(['save',id,body]);return {message:'Tersimpan. Bot tetap mati.'}}},ui:{h}},document:{getElementById:id=>nodes[id]||null},location:{hash:'#fixture'},window:{addEventListener:(event,fn)=>events.set(event,fn)}}
 await vm.runInNewContext(fs.readFileSync(new URL('../public/js/config.js',import.meta.url),'utf8'),context)
 return {nodes,calls,events,model}
}
function descendants(node){return node.children.flatMap(c=>typeof c==='object'?[c,...descendants(c)]:[])}
test('Tahap 3 GUI: 14 saklar, policy persetujuan, baris peran, field terkunci, tinjau dan rahasia write-only',async()=>{
 const {nodes,calls,events}=await gui(),area=nodes['config-area'],all=descendants(area),form=area.children[0]
 assert.equal(all.filter(n=>n.role==='switch').length,14)
 assert.equal(all.filter(n=>n.role==='switch').every(n=>n.type==='checkbox'),true)
 assert.ok(all.some(n=>n.tag==='option'&&n.textContent==='Harus disetujui pemilik'))
 assert.ok(all.filter(n=>n.class?.includes('locked')).every(n=>descendants(n).some(c=>c.disabled)))
 const pairing=all.find(n=>n.tag==='input'&&n.type==='password'&&!n.disabled);assert.equal(pairing.value,'')
 const fields=all.filter(n=>n.class?.split(' ').includes('config-field'))
 const bridge=fields.find(n=>n.textContent.startsWith('Izinkan perintah dari jembatan lokal'));bridge.querySelectorAll('input')[0].checked=true
 const founder=fields.find(n=>n.textContent.startsWith('Pemilik dengan hak tertinggi')),add=descendants(founder).find(n=>n.tag==='button'&&n.textContent==='Tambah baris');add.onclick()
 founder.querySelectorAll('input').forEach((el,i)=>{el.value=['12025550123','','Nama Uji'][i]})
 pairing.value='Ab1234Cd';form.onsubmit({preventDefault(){}})
 const review=descendants(area).find(n=>n.tag==='section');assert.equal(review.hidden,false)
 assert.ok(!review.textContent.includes('Ab1234Cd'));assert.ok(review.textContent.includes('Akan diganti'))
 const button=descendants(review).find(n=>n.tag==='button');await button.onclick()
 const saved=calls.find(c=>c[0]==='save');assert.equal(saved[1],'fixture');assert.equal(saved[2].patch.pairing,'Ab1234Cd');assert.equal(saved[2].patch.bridge,true);assert.equal(saved[2].patch.botChannel,undefined);assert.doesNotThrow(()=>validatePatch(JSON.parse(JSON.stringify(saved[2].patch))))
 assert.equal(saved[2].patch.founder[0][2],'Nama Uji');assert.equal(saved[2].revision,'fixture-revision')
 assert.equal(nodes.progress.textContent,'Tersimpan. Bot tetap mati.')
 assert.equal(descendants(area).find(n=>n.tag==='input'&&n.type==='password'&&!n.disabled).value,'')
 events.get('pagehide')();assert.equal(area.children.length,0)
})
test('Tahap 3 GUI: pengguna biasa tidak membaca/mengisi config admin',async()=>{
 const {nodes,calls}=await gui(false);assert.equal(calls.length,0);assert.match(nodes.error.textContent,/Hanya admin/);assert.equal(nodes['config-area'].children.length,0)
})
