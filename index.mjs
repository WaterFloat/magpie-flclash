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
const CMD_LOCK = path.join(DIR, 'command.lock')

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

function acquireCmdLock(cmdId) {
  fs.mkdirSync(DIR, { recursive: true })
  const write = () => {
    const fd = fs.openSync(CMD_LOCK, 'wx')
    fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, cmdId, at: Date.now() }))
    fs.closeSync(fd)
    return true
  }
  try { return write() }
  catch (error) {
    if (error?.code !== 'EEXIST') return false
    let info = {}
    try { info = JSON.parse(fs.readFileSync(CMD_LOCK, 'utf8')) } catch {}
    // Reclaim a lock whose owner process is gone or whose lock is very old.
    // Magpie restarts the host on every options.set, so a runner can be killed
    // mid-test; without this check a new command would be blocked for minutes.
    if ((info.pid && !pidAlive(info.pid)) || (info.at && Date.now() - info.at > 5 * 60 * 1000)) {
      try { fs.unlinkSync(CMD_LOCK) } catch {}
      try { return write() } catch { return false }
    }
    return false
  }
}
function releaseCmdLock() {
  try { fs.unlinkSync(CMD_LOCK) } catch {}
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
async function snapshot(app, last, error, cmdId) {
  return {
    generatedAt: new Date().toISOString(),
    // Echo the command id so the page can match a completion marker to its own
    // request; stale markers from a previous test must never end a new wait.
    ...(cmdId ? { cmdId } : {}),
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
async function liveTestAll(app, args, cmdId) {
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
      writeStateJs(await snapshot(app, { testProgress: { group: groupName || 'all', done, total, node: name } }, '', cmdId))
    }
  }
  await Promise.all(Array.from({ length: Math.min(3, Math.max(1, total)) }, () => worker()))
  return { tested: total }
}

async function run(options = {}) {
  const app = await getHost(options)
  let last = null
  let error = ''
  const cmd = options.cmd
  const cmdId = options.cmdId
  const done = readJson(LAST_CMD, {})
  // Multiple host processes can receive the same options.set command. Use an
  // exclusive lock so exactly one of them executes it; the others just publish
  // state. Without this, concurrent live tests overwrite each other's progress
  // snapshots and the page appears to test forever.
  const hasCommand = cmd && cmdId && done.id !== cmdId
  const locked = hasCommand && acquireCmdLock(cmdId)
  // A command is pending but another host is running it. Do not touch state.js
  // at all: writing a null `last` here would erase the runner's testDone marker.
  if (cmd && cmdId && !locked && done.id !== cmdId) return {}
  if (locked) {
    try {
      // Re-check inside the lock: another host may have completed this cmdId
      // between our earlier read and acquiring the lock.
      if (readJson(LAST_CMD, {}).id === cmdId) {
        // nothing to do; another host already handled it
      } else if (cmd === 'proxies.testAllLive') {
        const group = String(options.args?.group || 'all')
        last = await liveTestAll(app, options.args || {}, cmdId)
        // Write a single stable completion snapshot carrying this cmdId. The
        // page matches it against its own request, so a stale marker from a
        // previous test can never end a new wait, and a missed transient state
        // can no longer leave the button spinning until the 180s deadline.
        last = { testDone: { group, total: last?.tested || 0 } }
      }
      else last = await app.handleRpc({ action: cmd, ...(options.args || {}) })
    } catch (e) {
      error = String(e?.message ?? e)
      last = cmd === 'proxies.testAllLive'
        ? { ok: false, error: { message: error }, testDone: { group: 'all', total: 0, failed: true } }
        : { ok: false, error: { message: error } }
    }
    // Mark the command done while still holding the lock, so a concurrent host
    // that acquires the lock next sees this cmdId and skips execution.
    writeJson(LAST_CMD, { id: cmdId, at: Date.now() })
    releaseCmdLock()
  }

  const state = await snapshot(app, last, error, cmdId)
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
