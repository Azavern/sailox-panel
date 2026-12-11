(async function () {
  const {api,ui}=SX, {h}=ui;
  const error=document.getElementById('error'),progress=document.getElementById('progress'),area=document.getElementById('config-area');
  let botId=location.hash.slice(1),reservedPhone='',model,controls=new Map(),reviewPatch;
  const tell=e=>{error.textContent=e.message;};
  try {
    await api.me(); if(!api.isAdmin())throw new Error('Hanya admin yang dapat membuat bot dan mengubah konfigurasi awal.');
    const create=document.getElementById('create-form');
    if(create) {
      const data=await api.botSources(),users=await api.listUsers();
      const source=create.elements.sourceId;
      source.replaceChildren(...data.sources.map(s=>h('option',{value:s.id},(s.kind==='adopt'?'Adopsi folder — ':'Template — ')+s.label)));
      create.elements.ownerUserId.replaceChildren(...users.map(u=>h('option',{value:u.id},u.username||u.id)));
      const sourceNote=()=>{const s=data.sources.find(s=>s.id===source.value);document.getElementById('source-note').textContent=s?(s.kind==='adopt'?'Folder sudah disiapkan admin; tidak memasang ulang dependensi.':`Branch ${s.branch}, commit ${s.commit}.`):'Belum ada sumber yang disetujui.';};
      source.onchange=sourceNote;sourceNote();
      create.elements.label.oninput=()=>{if(!create.elements.id.dataset.manual)create.elements.id.value=create.elements.label.value.toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/^-|-$/g,'').slice(0,48);};
      create.elements.id.oninput=()=>{create.elements.id.dataset.manual='yes';};
      const idempotencyKey=crypto.randomUUID();
      create.onsubmit=async e=>{
        e.preventDefault();error.textContent=''; const button=create.querySelector('button');button.disabled=true;
        try {
          const body=Object.fromEntries(new FormData(create));body.idempotencyKey=idempotencyKey;reservedPhone=body.phone;
          const job=await api.createBot(body);botId=job.botId;
          // Persist only a nonsecret job ID. Phone/pairing never enter browser storage.
          sessionStorage.setItem('panel-create-job',job.id);
          await poll(job.id);create.hidden=true;await configure();
        }catch(e){tell(e);button.disabled=false;}
      };
      const pending=sessionStorage.getItem('panel-create-job');
      if(pending){const job=await api.provisionJob(pending);botId=job.botId;await poll(pending);create.hidden=true;await configure();}
    }else {if(!botId)throw new Error('Pilih bot dari daftar terlebih dahulu.');await configure();}
  }catch(e){tell(e);}
  async function poll(id){
    for(;;){const job=await api.provisionJob(id);progress.textContent=job.step;if(job.done){if(!job.ok){sessionStorage.removeItem('panel-create-job');throw new Error(job.error);}return;}await new Promise(r=>setTimeout(r,1000));}
  }
  async function configure(){
    model=await api.initialConfig(botId);controls=new Map();area.hidden=false;error.textContent='';
    const form=h('form',{class:'panel stack'}),grid=h('div',{class:'config-fields'}),advanced=h('details',{},h('summary',{},'Lanjutan dan akses sensitif')),advancedGrid=h('div',{class:'config-fields'});
    const search=h('input',{class:'input',type:'search',placeholder:'Cari pengaturan','aria-label':'Cari pengaturan'});
    search.oninput=()=>{if(search.value)advanced.open=true;area.querySelectorAll('.config-field').forEach(el=>{el.hidden=!el.textContent.toLowerCase().includes(search.value.toLowerCase());});};
    for(const d of model.schema){
      let value=model.values[d.key],control,get;
      if(d.key==='nomorbot'&&!value)value=reservedPhone;
      const label=h('label',{class:'field'}),box=h('div',{class:'config-field'+(d.locked?' locked':'')},label);
      if(d.type==='boolean'||d.type==='pluginPolicy') {
        control=h('input',{type:'checkbox',role:'switch',checked:value===true,disabled:d.locked});
        label.append(h('span',{class:'toggle-line'},control,h('span',{},d.label)));
        if(d.type==='pluginPolicy'){
          const approval=h('select',{class:'input','aria-label':'Kebijakan persetujuan plugin'},h('option',{value:'direct'},'Ikuti saklar'),h('option',{value:'owner-approval',selected:value==='owner-approval'},'Harus disetujui pemilik'));
          label.append(approval);approval.onchange=()=>{control.disabled=approval.value==='owner-approval';};approval.onchange();
          get=()=>approval.value==='owner-approval'?'owner-approval':control.checked;
        }else get=()=>control.checked;
      }else if(d.type==='roles') {
        label.append(h('span',{},d.label));const rows=h('div',{});label.append(rows);
        const add=row=>{
          const inputs=['Nomor (7–15 digit)','LID atau kosong','Nama'].map((name,i)=>h('input',{class:'input',placeholder:name,'aria-label':d.label+' — '+name,value:row[i]||'',required:i!==1}));
          const element=h('div',{class:'role-row'},...inputs,h('button',{class:'btn',type:'button',onclick:()=>element.remove()},'Hapus baris'));rows.append(element);
        };
        (value||[]).forEach(add);label.append(h('button',{class:'btn',type:'button',onclick:()=>add(['','',''])},'Tambah baris'));
        get=()=>[...rows.children].map(row=>[...row.querySelectorAll('input')].map(i=>i.value));
      }else if(d.type==='enum'){
        control=h('select',{class:'input',disabled:d.locked},value===null?h('option',{value:'',selected:true},'Belum diset — gunakan bawaan bot'):null,...d.options.map(v=>h('option',{value:v,selected:v===value},v)));get=()=>control.value===''?null:control.value;
        label.append(d.label,control);
      }else{
        control=h('input',{class:'input',type:d.secret?'password':d.type==='integer'?'number':'text',value:d.secret||value===null?'':Array.isArray(value)?value.join(', '):typeof value==='object'?JSON.stringify(value):value??'',disabled:d.locked,autocomplete:d.secret?'new-password':'off'});
        if(d.min!==undefined)control.min=d.min;if(d.max!==undefined)control.max=d.max;if(d.maxLength)control.maxLength=d.maxLength;
        label.append(d.label,control);
        get=()=>d.type==='integer'?(control.value===''?null:Number(control.value)):d.type==='list'?control.value.split(',').map(x=>x.trim()).filter(Boolean):control.value;
      }
      box.append(h('small',{class:'muted'},d.description),h('small',{class:'muted'},'Bawaan: '+(d.secret?'rahasia tidak ditampilkan':JSON.stringify(d.default))+' · Penyimpanan: '+d.storage+' · '+d.application));
      if(d.secret)box.append(h('small',{class:'muted'},model.secrets[d.key]?.configured?'Sudah dikonfigurasi. Nilai tidak ditampilkan.':'Belum dikonfigurasi.'));
      if(d.key==='pairing') {const clear=h('input',{type:'checkbox'});box.append(h('label',{},clear,' Hapus kode tersimpan (pakai acak)'));const previous=get;get=()=>clear.checked?'':previous()===''?undefined:previous();}
      controls.set(d.key,{d,get,original:value});
      (d.locked||d.type==='roles'||d.secret||d.key.startsWith('identity.')||['bridge','baileysLog','hotReloadCore','bots.allowCustomPlugins'].includes(d.key)?advancedGrid:grid).append(box);
    }
    advanced.append(advancedGrid);
    const review=h('section',{hidden:true,class:'stack'},h('h2',{},'Tinjau perubahan')),list=h('ul',{id:'review-list'});review.append(list);
    const save=h('button',{class:'btn primary',type:'button',onclick:async()=>{
      save.disabled=true;error.textContent='';
      try{const result=await api.saveInitialConfig(botId,{revision:model.revision,patch:reviewPatch});progress.textContent=result.message;reservedPhone='';sessionStorage.removeItem('panel-create-job');await configure();area.append(h('a',{class:'btn primary',href:'console.html#'+encodeURIComponent(botId)},'Buka console untuk Start dan lihat kode pairing'));}
      catch(e){tell(e);save.disabled=false;}
    }},'Simpan konfigurasi awal');review.append(save);
    form.append(h('h2',{},'Atur fitur — '+botId),h('p',{class:'muted'},model.note+' Port health: '+model.port+'.'),search,grid,advanced,h('button',{class:'btn',type:'submit'},'Tinjau sebelum simpan'),review);
    form.onsubmit=e=>{
      e.preventDefault();reviewPatch={};list.replaceChildren();
      for(const [key,{d,get,original}] of controls){if(d.locked)continue;const v=get();if(v===undefined||v===null||(v===''&&original===null))continue;if(!d.secret&&JSON.stringify(v)===JSON.stringify(original)&&!(key==='nomorbot'&&reservedPhone))continue;reviewPatch[key]=v;list.append(h('li',{},d.label+': '+(d.secret?(v===''?'Akan dihapus':model.secrets[key]?.configured?'Akan diganti':'Akan ditambahkan'):JSON.stringify(original)+' → '+JSON.stringify(v))));}
      if(!Object.hasOwn(reviewPatch,'nomorbot'))reviewPatch.nomorbot=controls.get('nomorbot').get();
      if(!list.children.length)list.append(h('li',{},'Simpan nilai awal yang ditampilkan.'));review.hidden=false;save.disabled=false;
    };
    area.replaceChildren(form);
  }
  window.addEventListener('pagehide',()=>{area.replaceChildren();reservedPhone='';});
})();
