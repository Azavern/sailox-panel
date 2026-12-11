import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { privateDir, atomicPrivate } from './config-files.mjs'
export function createSecretStore(dataDir) {
  const dir=path.join(dataDir,'data/secrets')
  function ensure() { privateDir(dir) }
  function read(ref,botId) {
    if(!/^[a-f0-9]{48}$/.test(ref)) throw new Error('Referensi rahasia tidak valid.')
    ensure(); const file=path.join(dir,ref+'.json')
    if(fs.lstatSync(file).isSymbolicLink() || (fs.statSync(file).mode & 0o777)!==0o600) throw new Error('Penyimpanan rahasia tidak aman.')
    const data=JSON.parse(fs.readFileSync(file,'utf8'))
    if(data.botId!==botId || typeof data.value!=='string') throw new Error('Referensi rahasia tidak cocok.')
    return data.value
  }
  return {
    read,
    create(botId) { ensure(); const ref=crypto.randomBytes(24).toString('hex'); atomicPrivate(path.join(dir,ref+'.json'),JSON.stringify({botId,value:crypto.randomBytes(32).toString('hex')})); return ref },
    fingerprint(phone) {
      ensure(); const file=path.join(dir,'phone-hmac.key')
      try { const fd=fs.openSync(file,'wx',0o600); try{fs.writeFileSync(fd,crypto.randomBytes(32));fs.fsyncSync(fd)}finally{fs.closeSync(fd)} }catch(e){if(e.code!=='EEXIST')throw e}
      if(fs.lstatSync(file).isSymbolicLink()||(fs.statSync(file).mode&0o777)!==0o600)throw new Error('Kunci fingerprint tidak aman.')
      return crypto.createHmac('sha256',fs.readFileSync(file)).update(phone).digest('hex')
    },
  }
}
