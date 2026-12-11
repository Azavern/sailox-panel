// Audited against the supplied Myties example, config.js validator, CONFIG_REGISTRY,
// and universalConfig. These are boot values; runtime overrides belong to stage 5.
export const universalMap = {
  kdriveMode:['kdrive','mode'], kdrivePeer:['kdrive','peer'], kdriveRelayToken:['kdrive','relayToken'],
  rynScope:['ryn','scope'], rynUsers:['ryn','users'], rynGroups:['ryn','groups'],
  rynTriggerReply:['ryn','triggerReply'], rynTriggerMention:['ryn','triggerMention'],
  gdriveFolderId:['gdrive','folderId'], showMainOwnerInSubbot:['owner','showInSubbot'],
}
const fields = []
function field(key,type,label,description,defaultValue,extra={}) {
  fields.push({key,type,label,description,default:defaultValue,storage:universalMap[key]?'universal.local.json':'config.js',application:'Boot berikutnya; simpan tidak menyalakan bot.',...extra})
}
const bool = (key,label,description,value,extra) => field(key,'boolean',label,description,value,extra)
const str = (key,label,description,value,min=0,max=200,extra={}) => field(key,'string',label,description,value,{minLength:min,maxLength:max,...extra})
const integer = (key,label,description,value,min,max) => field(key,'integer',label,description,value,{min,max})
const choice = (key,label,description,value,options) => field(key,'enum',label,description,value,{options})
str('nomorbot','Nomor WhatsApp bot','Wajib 7–15 digit internasional tanpa +. Nomor lokal tidak dikonversi otomatis. Pemeriksaan negara/provider tetap dilakukan validator Myties saat boot.','',7,15,{format:'phone'})
str('namebot','Nama bot di WhatsApp','Terpisah dari nama di panel.','Sailox',1,50)
str('timezone','Zona waktu','Nama zona IANA; tidak mengubah jam WITA pada pengumuman boot.','Asia/Jakarta',1,100,{format:'timezone'})
str('countryCode','Kode negara bawaan','Tidak dipakai untuk menebak nomor lokal.','62',1,3,{format:'digits'})
str('prefix','Awalan perintah','String 1–32 karakter, tanpa baris baru. Bentuk RegExp tidak didukung editor aman.','.!/#$',1,32,{format:'prefix'})
integer('defaultLimit','Jatah harian bawaan','Jatah awal; tidak mengubah semua akun lama.',50,0,100000)
integer('cooldownMs','Jeda antarperintah (ms)','1000 ms = 1 detik.',1000,0,60000)
integer('maxMessageAgeSec','Batas usia pesan (detik)','Arti khusus nilai 0 belum diverifikasi.',120,0,86400)
choice('logPrivacy','Isi log','Mode lengkap dapat membuka isi percakapan.','masked',['masked','full'])
str('wait','Pesan saat menunggu','Teks tanggapan bawaan.','Tunggu sebentar…')
str('eror','Pesan saat terjadi kesalahan','Teks tanggapan bawaan.','Terjadi kesalahan. Coba lagi nanti.')
for (const [key,label] of [['founder','Pemilik dengan hak tertinggi'],['owner','Pengelola WhatsApp'],['mods','Moderator WhatsApp']]) field(key,'roles',label,'Satu baris per orang: nomor, LID digit atau kosong, nama. Akun panel tidak otomatis menjadi pemilik WhatsApp.',[],{maxItems:50})
str('pairing','Kode tautan pilihan sendiri','Rahasia. Kosong = acak. Tepat 8 huruf/angka; kosongkan input untuk mempertahankan nilai tersimpan.','',0,8,{secret:true,format:'pairing'})
bool('markOnline','Tampilkan bot sedang online','Dipakai saat koneksi dibuka.',false)
bool('hotReloadCore','Muat ulang handler inti otomatis','Hanya handler inti; watcher dipasang pada boot berikutnya.',false)
bool('bootAnnounce','Kirim kabar saat bot menyala','Mengirim kabar ke founder saat boot; menyimpan tidak mengirim pesan.',true)
bool('identity.validate','Periksa identitas pengguna','Sebaiknya tetap nyala. Efek rinci konsumen belum diverifikasi.',true)
bool('identity.aliasMigration','Sesuaikan alias identitas lama','Perilaku migrasi rinci belum diverifikasi.',true)
bool('identity.actionFallback','Gunakan cara cadangan untuk identitas','Tindakan rinci konsumen belum diverifikasi.',true)
bool('legacyAliases','Aktifkan nama perintah lama','Daftar alias rinci belum tersedia pada bahan.',true)
bool('bots.enabled','Aktifkan kemampuan jadibot','Mengatur sub-bot di dalam bot ini, bukan bot utama panel. Masih memerlukan .setting jadibot.',false)
field('bots.allowCustomPlugins','pluginPolicy','Izinkan plugin buatan pemilik sub-bot','Kode plugin membawa hak eksekusi. Tetap mati secara bawaan.',false,{options:[false,true,'owner-approval'],optionLabels:['Mati','Nyala','Harus disetujui pemilik']})
bool('baileysLog','Nyalakan log teknis koneksi','Dapat memuat pesan mentah. Mati eksplisit adalah kebijakan bot baru panel.',false)
bool('bridge','Izinkan perintah dari jembatan lokal','Hak owner. Mati eksplisit adalah kebijakan bot baru panel.',false)
bool('rynTriggerReply','Panggil Ryn saat membalas pesan bot','Pesan bebas yang membalas bot dapat memanggil Ryn.',true)
bool('rynTriggerMention','Panggil Ryn saat bot disebut','Mention dapat memanggil Ryn.',true)
bool('showMainOwnerInSubbot','Tampilkan pemilik bot utama di sub-bot','Dapat membuka identitas pemilik kepada pengguna sub-bot.',true)
for (const [key,label,value,min,max] of [
 ['maxBots','Jumlah maksimum sub-bot tercatat',5,0,50],['maxPerUser','Maksimum sub-bot per pengguna',1,0,10],
 ['pairingTimeoutSec','Batas waktu tautan sub-bot (detik)',120,10,600],['heapMB','Batas heap sub-bot (MB)',256,64,4096],
 ['spawnStaggerSec','Jeda pemulihan sub-bot (detik)',4,0,60],['maxPlugins','Maksimum plugin per sub-bot',30,0,500],
 ['maxPluginKB','Ukuran maksimum satu plugin (KB)',64,1,1024],['maxDiskMB','Batas penyimpanan sub-bot (MB)',100,10,10000],
]) integer('bots.'+key,label,'Tidak menghapus sesi atau memulai worker secara otomatis.',value,min,max)
field('bots.allowedPackages','list','Paket tambahan plugin','Maksimum 50 paket. Tidak otomatis memasang paket.',[],{format:'packages'})
field('anime.users','list','Pengguna fitur anime','Kosong = pengguna biasa tidak diizinkan; founder/owner mengikuti hak bot.',[],{format:'users'})
field('anime.groups','list','Grup fitur anime','Kosong = fitur tertutup di semua grup.',[],{format:'groups'})
choice('rynScope','Tempat Ryn boleh digunakan','DM tetap founder saja.','private',['private','group','both'])
choice('rynUsers','Pemanggil Ryn di grup','Tetap mengikuti daftar grup yang diizinkan.','anyone',['founder','anyone'])
field('rynGroups','list','Grup yang boleh memakai Ryn','Kosong = semua grup yang lolos aturan lain.',[],{format:'groups'})
str('botChannel','Saluran tujuan broadcast','Default runtime belum diketahui. Bila belum diset, biarkan tidak diatur; nilai baru wajib digit@newsletter.',null,1,100,{format:'newsletter'})
choice('kdriveMode','Cara akses kDrive','Langsung atau melalui pasangan resolver.','direct',['direct','stranger'])
str('kdrivePeer','Nomor bot pasangan kDrive','Digit saja, boleh kosong.','',0,25,{format:'digitsOptional'})
choice('bigsend.mode','Siapa boleh mengirim file besar','Default dari deskripsi registry; konsumennya belum tersedia. Biarkan tidak diset untuk memakai default bot.',null,['off','founder','all'])
for (const [key,label,value,min,max] of [
 ['founderCapMB','Ukuran maksimum file founder (MB)',1024,150,1024],['userCapMB','Ukuran maksimum file pengguna (MB)',500,150,500],
 ['founderWaitMin','Lama antre maksimum founder (menit)',3,0,10],['userWaitMin','Lama antre maksimum pengguna (menit)',10,0,30],
 ['commitCapMB','Batas komitmen memori pengiriman (MB)',3500,512,8192],['osReserveMB','Sisa memori minimum sistem (MB)',128,32,2048],['pressureMaxPct','Batas tekanan memori sistem (%)',5,1,50],
]) { integer('bigsend.'+key,label,'Default hanya dari deskripsi registry; nilai awal konsumen belum terverifikasi.',null,min,max); fields.at(-1).documentedDefault=value }
for (const [key,type,label,value,secret=false] of [
 ['database.dir','string','Folder data aplikasi','databases'],['database.autosaveSec','integer','Jarak penyimpanan data otomatis (detik)',30],
 ['identity.mentionForm','string','Bentuk identitas mention','pn'],['bots.outbound.perChatMs','integer','Jeda kirim ke chat yang sama (ms)',1200],
 ['bots.outbound.perSecond','integer','Batas kiriman per detik',3],['bots.logRelay','string','Isi log relay sub-bot','masked'],
 ['gdriveAuthDir','string','Lokasi kredensial Google Drive',''],['gdriveFolderId','string','Folder tujuan Google Drive',''],
 ['kdriveRelayToken','string','Kunci penghubung relay kDrive','',true],['APIs','object','Alamat layanan API',{},true],['APIKeys','object','Kunci layanan API',{},true],
]) field(key,type,label,'Terkunci: validator/konsumen lengkap belum terverifikasi. Nilai yang ada dipertahankan.',value,{locked:true,secret})
export const configSchema = Object.freeze(fields)
export const getPath = (obj,key) => key.split('.').reduce((o,k)=>o?.[k],obj)
export function validatePatch(patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch) || Object.keys(patch).length > 100) throw new Error('Patch konfigurasi tidak valid.')
  const result = Object.create(null)
  for (const [key,value] of Object.entries(patch)) {
    const d = fields.find(f=>f.key===key)
    const fail = () => { throw new Error(`${d?.label || 'Field'}: nilai tidak valid atau field terkunci.`) }
    if (!d || d.locked) fail()
    switch(d.type) {
      case 'boolean': if(typeof value !== 'boolean') fail(); break
      case 'pluginPolicy': if(![false,true,'owner-approval'].includes(value)) fail(); break
      case 'enum': if(!d.options.includes(value)) fail(); break
      case 'integer': if(!Number.isInteger(value)||value<d.min||value>d.max) fail(); break
      case 'string':
        if(typeof value !== 'string'||value.length<d.minLength||value.length>d.maxLength||value.includes('\0')) fail()
        if(d.format==='phone'&&!/^\d{7,15}$/.test(value)) fail()
        if(d.format==='digits'&&!/^\d+$/.test(value)) fail()
        if(d.format==='digitsOptional'&&!/^\d*$/.test(value)) fail()
        if(d.format==='pairing'&&value!==''&&!/^[A-Za-z0-9]{8}$/.test(value)) fail()
        if(d.format==='newsletter'&&!/^\d+@newsletter$/.test(value)) fail()
        if(d.format==='prefix'&&/[\r\n]/.test(value)) fail()
        if(d.format==='timezone') { try {new Intl.DateTimeFormat('en-US',{timeZone:value})}catch{fail()} }
        break
      case 'roles': {
        if(!Array.isArray(value)||value.length>50) fail()
        const seen = new Set()
        for(const row of value) {
          if(!Array.isArray(row)||row.length!==3||typeof row[0]!=='string'||!/^\d{7,15}$/.test(row[0])||typeof row[1]!=='string'||!/^\d{0,30}$/.test(row[1])||typeof row[2]!=='string'||!row[2].trim()||row[2].length>100||seen.has(row[0])) fail()
          seen.add(row[0])
        }
        break
      }
      case 'list': {
        if(!Array.isArray(value)||value.length>50) fail()
        const patterns={packages:/^@?[a-z0-9][a-z0-9._/-]*$/i,users:/^\d{7,15}(@s\.whatsapp\.net|@lid)?$/,groups:/^[0-9]+(-[0-9]+)?@g\.us$/}
        if(value.some(v=>typeof v!=='string'||v.length>214||!patterns[d.format].test(v))) fail()
        break
      }
      default: fail()
    }
    result[key]=structuredClone(value)
  }
  return result
}
