import fs from 'node:fs'
import path from 'node:path'

// Shared fail-closed policy: raw runtime/config/private stores never enter file APIs.
export function protectedPath(rel) {
  return rel.split(/[\\/]/).some(part => {
    const n = part.toLowerCase()
    return n.startsWith('.env') || n.startsWith('.') ||
      /config|universal|credential|secret|token|apikey|api-key|auth|session|pairing|bridge|override|private|database/.test(n) ||
      ['bots', 'node_modules', 'logs', 'log', 'keys', 'key'].includes(n) ||
      /\.(db|sqlite\d*|pem|key|lockfile)(-|\.|$)/.test(n) || ['users.json','blocked.json'].includes(n)
  })
}
export function containedPath(root, rel, { write = false, subtree = false, policy = true } = {}) {
  root = fs.realpathSync(root)
  if (typeof rel !== 'string' || rel.includes('\0')) throw new Error('Path tidak valid.')
  const parts = rel.replaceAll('\\', '/').split('/').filter(Boolean)
  if (parts.some(p => p === '..' || p === '.')) throw new Error('Traversal ditolak.')
  const logical = parts.join('/')
  if (policy && protectedPath(logical)) throw new Error('Path terlindungi tidak tersedia di panel.')
  let current = root
  for (let i = 0; i < parts.length; i++) {
    current = path.join(current, parts[i])
    try {
      const st = fs.lstatSync(current)
      if (st.isSymbolicLink()) throw new Error('Symlink ditolak.')
      if (fs.realpathSync(current) !== current) throw new Error('Realpath berubah.')
    } catch (e) {
      if (e.code !== 'ENOENT' || !write || i !== parts.length - 1) throw e
    }
  }
  if (write && current === root) throw new Error('Root bot dilindungi.')
  if (subtree && fs.existsSync(current) && fs.statSync(current).isDirectory()) {
    const scan = dir => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name)
        if (e.isSymbolicLink() || protectedPath(path.relative(root, p))) throw new Error('Direktori mencakup subtree terlindungi.')
        if (e.isDirectory()) scan(p)
      }
    }
    scan(current)
  }
  return current
}
