#!/usr/bin/env node
import fs from 'node:fs'
import path from 'node:path'

const root = process.env.FIXTURE_ROOT
if (!root || !path.isAbsolute(root)) {
  process.stderr.write('FIXTURE_ROOT absolut wajib.\n')
  process.exit(2)
}
const statePath = path.join(root, 'pm2-state.json')
const tracePath = path.join(root, 'pm2-args.jsonl')
const argv = process.argv.slice(2)
const state = JSON.parse(fs.readFileSync(statePath, 'utf8'))
fs.appendFileSync(tracePath, JSON.stringify({ argv, cwd: process.cwd(), at: Date.now(), env: Object.fromEntries(Object.entries(process.env).filter(([key]) => !['PATH','HOME'].includes(key))) }) + '\n', { mode: 0o600 })

if (argv[0] === 'jlist') {
  if (state.changePidOnRead) { state.reads = (state.reads || 0) + 1; if (state.reads === 2) state.processes[0].pid += 1; fs.writeFileSync(statePath, JSON.stringify(state)) }
  process.stdout.write(JSON.stringify(state.processes))
  process.exit(0)
}

if (state.failStart && argv[0] === 'start') { process.stderr.write('SYNTHETIC_SECRET_ERROR'); process.exit(17) }
if (state.startDelay && argv[0] === 'start') await new Promise(resolve => setTimeout(resolve, state.startDelay))
const action = argv[0]
let definition = null
if (action === 'start' && argv[1]?.endsWith('ecosystem.json')) {
  definition = JSON.parse(fs.readFileSync(argv[1], 'utf8')).apps[0]
  fs.appendFileSync(tracePath, JSON.stringify({ definition }) + '\n')
}
const name = definition?.name || (action === 'sendSignal' ? argv[2] : argv[1])
if (!['start', 'restart', 'stop', 'delete', 'describe', 'sendSignal'].includes(action) || !name) {
  process.stderr.write('Aksi mock pm2 tidak dikenal.\n')
  process.exit(2)
}

let app = state.processes.find((item) => (item.name === name || String(item.pm_id) === name))
if (action === 'describe') {
  process.stdout.write(JSON.stringify(app ? [app] : []))
  process.exit(app ? 0 : 1)
}
if (action === 'delete') {
  state.processes = state.processes.filter((item) => item.name !== name)
} else {
  if (!app) {
    app = {
      name,
      pm_id: Math.max(-1, ...state.processes.map(p => p.pm_id ?? -1)) + 1,
      pid: 4100 + state.processes.length,
      pm2_env: { pm_cwd: definition?.cwd || process.cwd(), pm_exec_path: definition?.script || path.join(process.cwd(), 'index.js'), env: definition?.env, pm_out_log_path: definition?.out_file, pm_err_log_path: definition?.error_file, pm_uptime: Date.now(), restart_time: 0, autorestart: definition?.autorestart, kill_timeout: definition?.kill_timeout || 20000, status: 'stopped' },
    }
    state.processes.push(app)
  }
  if (action === 'start' || action === 'restart') {
    state.nextPid = Math.max(state.nextPid || 6000, app.pid || 0) + 1
    app.pid = state.nextPid
    app.pm2_env.status = 'online'
    app.pm2_env.pm_uptime = Date.now()
  }
  if (action === 'stop') {
    if (state.stopDelay) await new Promise(resolve => setTimeout(resolve, state.stopDelay))
    app.pm2_env.status = 'stopped'; app.pid = 0
  }
  if (action === 'sendSignal') app.pid += 1
}
fs.writeFileSync(statePath, JSON.stringify(state, null, 2), { mode: 0o600 })
process.stdout.write('[mock-pm2] ' + action + ' ' + name + '\n')
