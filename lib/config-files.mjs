import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawnSync } from 'node:child_process'

const unsafe = key => ['__proto__', 'constructor', 'prototype'].includes(key)
const bad = () => { throw new Error('Struktur config tidak didukung atau ambigu. Edit otomatis ditolak.') }
// This grammar accepts data only: global.<identifier> = literal. Never executes source.
export function parseConfig(source) {
  if (typeof source !== 'string' || source.length > 262144) bad()
  let i = 0, count = 0
  const ws = () => {
    while (i < source.length) {
      if (/\s/.test(source[i])) { i++; continue }
      if (source.startsWith('//', i)) { while (i < source.length && source[i] !== '\n') i++; continue }
      if (source.startsWith('/*', i)) { const end = source.indexOf('*/', i + 2); if (end < 0) bad(); i = end + 2; continue }
      break
    }
  }
  const id = () => { ws(); const start = i; if (!/[A-Za-z_$]/.test(source[i] || '')) bad(); i++; while (/[A-Za-z0-9_$]/.test(source[i] || '')) i++; const key = source.slice(start, i); if (unsafe(key)) bad(); return key }
  const eat = c => { ws(); if (source[i++] !== c) bad() }
  function literal(depth = 0) {
    if (depth > 30 || ++count > 20000) bad()
    ws(); const start = i, c = source[i]; let value, children, close, trailing = false
    if (c === '"' || c === "'") {
      i++; value = ''; let ended = false
      while (i < source.length) {
        let ch = source[i++]
        if (ch === c) { ended = true; break }
        if (ch === '\n' || ch === '\r' || ch.charCodeAt(0) < 32) bad()
        if (ch === '\\') {
          ch = source[i++]; const simple = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', v: '\v', '0': '\0', '\\': '\\', "'": "'", '"': '"' }
          if (ch === 'u' || ch === 'x') { const size = ch === 'u' ? 4 : 2; const hex = source.slice(i, i + size); if (hex.length !== size || !/^[0-9a-f]+$/i.test(hex)) bad(); value += String.fromCharCode(parseInt(hex,16)); i += size }
          else { if (!Object.hasOwn(simple, ch) || (ch === '0' && /[0-9]/.test(source[i] || ''))) bad(); value += simple[ch] }
        } else value += ch
      }
      if (!ended) bad()
    } else if (c === '{' || c === '[') {
      const object = c === '{', end = object ? '}' : ']'; i++; children = new Map(); value = object ? Object.create(null) : []; ws()
      while (source[i] !== end) {
        let key
        if (object) { ws(); key = source[i] === '"' || source[i] === "'" ? literal(depth + 1).value : id(); if (typeof key !== 'string' || unsafe(key) || children.has(key)) bad(); eat(':') }
        else key = String(value.length)
        const child = literal(depth + 1); children.set(key, child); value[key] = child.value; ws(); trailing = false
        if (source[i] === ',') { i++; trailing = true; ws(); if (source[i] === end) break }
        else if (source[i] !== end) bad()
      }
      close = i; eat(end)
    } else {
      for (const [text, v] of [['true',true],['false',false],['null',null]]) if (source.startsWith(text,i)) { value = v; i += text.length; break }
      if (i === start) {
        const number = source.slice(i).match(/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/)
        if (!number) bad(); i += number[0].length; value = Number(number[0]); if (!Number.isFinite(value)) bad()
      }
    }
    return { start, end:i, value, children, close, trailing }
  }
  const assignments = new Map(), values = Object.create(null)
  ws()
  while (i < source.length) {
    if (id() !== 'global') bad(); eat('.'); const parts = [id()]; ws()
    while (source[i] === '.') { i++; parts.push(id()); ws() }
    eat('='); const node = literal(); const key = parts.join('.')
    for (const old of assignments.keys()) if (key === old || key.startsWith(old + '.') || old.startsWith(key + '.')) bad()
    assignments.set(key,node)
    let target = values
    for (const p of parts.slice(0,-1)) { if (!Object.hasOwn(target,p)) target[p] = Object.create(null); target = target[p]; if (!target || typeof target !== 'object' || Array.isArray(target)) bad() }
    target[parts.at(-1)] = node.value
    const after = i; ws(); if (source[i] === ';') { i++; ws() } else if (i < source.length && !source.slice(after,i).includes('\n')) bad()
  }
  return { assignments, values }
}
export function patchConfig(source, patch) {
  const parsed = parseConfig(source), edits = [], additions = []
  // Apply sequentially so additions of siblings are parsed again and preserve comments.
  for (const [key,value] of Object.entries(patch)) {
    const parts = key.split('.'); if (parts.some(unsafe)) bad()
    let found = false
    for (let n = parts.length; n > 0; n--) {
      const root = parts.slice(0,n).join('.'), node = parsed.assignments.get(root)
      if (!node) continue
      let current = node
      for (let k = n; k < parts.length; k++) {
        if (!current.children || Array.isArray(current.value)) bad()
        const child = current.children.get(parts[k])
        if (!child) {
          let nested = value
          for (let j = parts.length - 1; j > k; j--) nested = { [parts[j]]: nested }
          edits.push({ start:current.close,end:current.close,text:`${current.children.size && !current.trailing ? ',' : ''}\n${JSON.stringify(parts[k])}: ${JSON.stringify(nested)},\n` }); current = null; break
        }
        current = child
      }
      if (current) edits.push({start:current.start,end:current.end,text:JSON.stringify(value)})
      found = true; break
    }
    if (!found) {
      // A missing object must be initialized before its leaf can be read by the bot.
      if ([...parsed.assignments.keys()].some(k=>k.startsWith(parts[0]+'.'))) bad()
      let nested=value; for(let j=parts.length-1;j>0;j--) nested={ [parts[j]]:nested }
      additions.push(`global.${parts[0]} = ${JSON.stringify(nested)};\n`)
    }
    if (edits.length || additions.length) {
      const edit = edits.pop(); if (edit) source = source.slice(0,edit.start)+edit.text+source.slice(edit.end)
      if (additions.length) source += '\n' + additions.splice(0).join(''); const next = parseConfig(source); parsed.assignments = next.assignments
    }
  }
  parseConfig(source)
  const checked = spawnSync(process.execPath, ['--input-type=module','--check'], {input:source,encoding:'utf8',timeout:5000,env:{}})
  if (checked.status !== 0) bad()
  return source
}
export function privateDir(dir) {
  dir=path.resolve(dir)
  let current=path.parse(dir).root
  for(const part of dir.slice(current.length).split(path.sep)) {
    current=path.join(current,part)
    try { const st=fs.lstatSync(current); if(st.isSymbolicLink()||!st.isDirectory())throw new Error('Direktori privat tidak aman.') }
    catch(e){if(e.code!=='ENOENT')throw e;fs.mkdirSync(current,{mode:0o700})}
  }
  fs.chmodSync(dir,0o700)
}
export function atomicPrivate(file, text) {
  const temp = file + '.tmp-' + crypto.randomBytes(8).toString('hex')
  const fd = fs.openSync(temp,'wx',0o600)
  try { fs.writeFileSync(fd,text); fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
  fs.renameSync(temp,file); fs.chmodSync(file,0o600)
  const dir = fs.openSync(path.dirname(file),'r'); try { fs.fsyncSync(dir) } finally { fs.closeSync(dir) }
  if (fs.readFileSync(file,'utf8') !== text) throw new Error('Verifikasi penulisan gagal.')
}
export function safePath(root, relative, { missing = false } = {}) {
  if (!relative || path.isAbsolute(relative) || relative.split('/').some(x => !x || x === '.' || x === '..')) throw new Error('Lokasi tidak aman.')
  let current = root
  if (fs.realpathSync(root) !== root || fs.lstatSync(root).isSymbolicLink()) throw new Error('Root berubah atau berupa symlink.')
  const parts = relative.split('/')
  for (let i=0;i<parts.length;i++) {
    current = path.join(current,parts[i])
    try { if (fs.lstatSync(current).isSymbolicLink()) throw new Error('Symlink tidak diizinkan.') }
    catch(e) { if (e.code === 'ENOENT' && missing) return path.join(root,relative); throw e }
  }
  return current
}
