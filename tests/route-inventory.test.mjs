import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const source = fs.readFileSync(path.join(repoRoot, 'panel.js'), 'utf8')
const inventory = JSON.parse(fs.readFileSync(path.join(repoRoot, 'tests/route-inventory.json'), 'utf8'))

test('inventaris API mencakup tepat seluruh route panel.js', () => {
  const direct = [...source.matchAll(/url\.pathname === '([^']+)' && req\.method === '([A-Z]+)'/g)]
    .map(([, route, method]) => `${method} ${route}`)
  const dynamic = [...source.matchAll(/if \(seg\[0\] === 'api' && seg\[1\] === '([^']+)' && seg\.length === (\d+)(?: && seg\[3\] === '([^']+)')? && req\.method === '([A-Z]+)'\)/g)]
    .map(([, resource, length, suffix, method]) => ({
      method,
      path: length === '3' ? `/api/${resource}/:id` : `/api/${resource}/:id/${suffix}`,
    }))

  const expected = inventory.map(({ method, path: route }) => `${method} ${route}`).sort()
  const actual = direct.concat(dynamic.map(({ method, path: route }) => `${method} ${route}`)).sort()
  assert.deepEqual(actual, expected)
  assert.equal(new Set(expected).size, expected.length, 'inventaris tidak boleh berisi route duplikat')
})

test('inventaris mendokumentasikan seluruh halaman statis dan fallback aset', () => {
  const pages = ['/', '/login.html', '/index.html', '/console.html', '/files.html', '/backups.html', '/settings.html', '/users.html', '/create.html', '/config.html']
  for (const page of pages) {
    if (page === '/') continue
    assert.ok(fs.existsSync(path.join(repoRoot, 'public', page.slice(1))), `halaman tidak ditemukan: ${page}`)
  }
  const actualPages = fs.readdirSync(path.join(repoRoot, 'public')).filter((name) => name.endsWith('.html')).sort()
  assert.deepEqual(actualPages, pages.filter((page) => page.endsWith('.html')).map((page) => page.slice(1)).sort())
  assert.match(source, /const name = url\.pathname === '\/' \? 'login\.html' : url\.pathname\.slice\(1\)/)
  assert.match(source, /const file = path\.join\(PUBLIC_DIR, name\)/)
})
