// Magpie plugin host for the FlClash-style page.
//
// The page is sandboxed and can only talk to us via magpie.options.set({cmd,cmdId}),
// which restarts this host. We dedupe commands by cmdId, persist all mutable
// state on disk, publish fresh state to page/state.js, and use a single shared
// core (core-info.json + PID liveness) so multiple Magpie host instances never
// spawn duplicate mihomo processes. mihomo is spawned detached on POSIX.
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { fileURLToPath } from 'node:url'
import { MagpieFlClashHost } from './lib/app.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const BASE = process.env.MAGPIE_CONFIG_DIR || path.join(os.homedir(), '.config', 'magpie')
const DIR = path.join(BASE, 'flclash-plugin')
const STATE_FILE = path.join(HERE, 'page', 'state.js')
const LAST_CMD = path.join(DIR, 'plugin-last-cmd.json')
const CORE_INFO = path.join(DIR, 'core-info.json')
const WATCHDOG_LOCK = path.join(DIR, 'watchdog.lock')

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return fallback }
}
function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const temp = `${file}.tmp`
  fs.writeFileSync(temp, JSON.stringify(value, null, 2))
  fs.renameSync(temp, file)
}
function writeStateJs(state) {
  fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true })
  fs.writeFileSync(STATE_FILE, `window.__MAGPIE_FLCLASH_STATE__ = ${JSON.stringify(state)};\n`)
}
function pidAlive(pid) {
  if (!pid || !Number.isInteger(pid)) return false
  try { process.kill(pid, 0); return true } catch (error) { return error?.code === 'EPERM' }
}

let host = null
let initPromise = null
let watchdog = null

async function getHost(options) {
  if (!host) {
    host = new MagpieFlClashHost({
      mixedPort: Number(options.mixedPort) || 18090,
      controllerPort: Number(options.controllerPort) || 18091,
      autoStart: options.autoStart !== false,
      mode: options.mode || 'rule',
      delayTestUrl: options.delayTestUrl || 'https://www.gstatic.com/generate_204',
    })
    initPromise = host.init().catch((error) => { host.lastError = String(error?.message ?? error) })
  }
  await initPromise
  return host
}

/** Build a full state snapshot (same shape run() publishes). */
async function snapshot(app, last, error) {
  return {
    generatedAt: new Date().toISOString(),
    status: await app.status().catch(() => ({})),
    profiles: await app.dispatch('profiles.list').catch(() => ({ activeId: null, profiles: [] })),
    proxies: await app.dispatch('proxies.list').catch(() => ({ running: false, groups: [] })),
    last: last ?? null,
    error: error ?? '',
  }
}

/**
 * Test nodes one by one and republish state after each one, so the page can
 * show delays lighting up progressively instead of one big jump at the end.
 */
async function liveTestAll(app, args) {
  const groupName = args.group
  const px = await app.dispatch('proxies.list')
  const groups = px.groups || []
  const targets = groupName
    ? groups.filter((g) => g.name === groupName)
    : groups.filter((g) => g.name !== 'GLOBAL' && g.testable !== false)
  const unique = []
  for (const g of targets) for (const n of (g.nodes || [])) if (!unique.includes(n.name)) unique.push(n.name)
  const total = unique.length
  let done = 0
  let cursor = 0
  const worker = async () => {
    for (;;) {
      const i = cursor++
      if (i >= unique.length) return
      const name = unique[i]
      try { await app.core.testNode(name, 4000) } catch {}
      done++
      // testNode caches the delay, so the next snapshot reflects it.
      writeStateJs(await snapshot(app, { testProgress: { group: groupName || 'all', done, total, node: name } }, ''))
    }
  }
  await Promise.all(Array.from({ length: Math.min(3, Math.max(1, total)) }, () => worker()))
  // Publish a final state with no progress marker so the UI leaves test mode.
  writeStateJs(await snapshot(app, { testDone: { group: groupName || 'all', total } }, ''))
  return { tested: total }
}

async function run(options = {}) {
  const app = await getHost(options)
  let last = null
  let error = ''
  const cmd = options.cmd
  const cmdId = options.cmdId
  const done = readJson(LAST_CMD, {})
  if (cmd && cmdId && done.id !== cmdId) {
    try {
      if (cmd === 'proxies.testAllLive') last = await liveTestAll(app, options.args || {})
      else last = await app.handleRpc({ action: cmd, ...(options.args || {}) })
    } catch (e) { error = String(e?.message ?? e); last = { ok: false, error: { message: error } } }
    writeJson(LAST_CMD, { id: cmdId, at: Date.now() })
  }

  const state = await snapshot(app, last, error)
  writeStateJs(state)
  return state
}

/** Only one host in a process runs the watchdog; lock by PID file. */
function startWatchdog() {
  if (watchdog) return
  try {
    const info = readJson(WATCHDOG_LOCK, {})
    if (info.pid && pidAlive(info.pid) && info.pid !== process.pid) return
  } catch {}
  writeJson(WATCHDOG_LOCK, { pid: process.pid, at: Date.now() })
  watchdog = setInterval(async () => {
    try {
      const info = readJson(CORE_INFO, {})
      const app = await getHost({})
      const status = await app.status().catch(() => null)
      if (status?.autoStart !== false && !pidAlive(info.pid)) {
        await app.reload()
      }
    } catch {}
  }, 15000)
  if (typeof watchdog.unref === 'function') watchdog.unref()
}

/** Magpie calls every exported function as a plugin. Export exactly one. */
export const MagpieFlClashPlugin = async (_input, options = {}) => {
  try { await run(options || {}) } catch (error) {
    try { writeStateJs({ generatedAt: new Date().toISOString(), error: String(error?.message ?? error) }) } catch {}
  }
  try { startWatchdog() } catch {}
  return {}
}
