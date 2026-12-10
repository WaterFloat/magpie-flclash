// Manage Magpie's own global proxy setting (proxy / pluginProxy / updateProxy)
// by surgically editing ~/.config/magpie/settings.json. Magpie reads that file
// on demand, so a change is effective without restarting the app (verified
// against the installed magpie CLI docs). Loopback addresses always go direct
// in Magpie, so our own 127.0.0.1 controller is never proxied.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const CONFIG_DIR = process.env.MAGPIE_CONFIG_DIR || path.join(os.homedir(), '.config', 'magpie')
const SETTINGS_PATH = path.join(CONFIG_DIR, 'settings.json')

export function readSettings() {
  try {
    const raw = fs.readFileSync(SETTINGS_PATH, 'utf8').replace(/^\uFEFF/, '')
    const value = JSON.parse(raw)
    return value && typeof value === 'object' ? value : {}
  } catch {
    return {}
  }
}

function writeSettings(settings) {
  fs.mkdirSync(CONFIG_DIR, { recursive: true })
  const temp = `${SETTINGS_PATH}.magpie-flclash.tmp`
  fs.writeFileSync(temp, JSON.stringify(settings, null, 2), 'utf8')
  fs.renameSync(temp, SETTINGS_PATH)
}

/**
 * Point Magpie's global proxy at the local mihomo mixed-port. The previous
 * value is stored in `backup` (a plain object we persist in plugin state) the
 * first time we take over, so it can be restored verbatim later.
 */
export function activateProxy(proxyUrl, backup) {
  const settings = readSettings()
  if (!Object.prototype.hasOwnProperty.call(backup, 'saved')) {
    backup.saved = typeof settings.proxy === 'string' ? settings.proxy : ''
    backup.takenAt = Date.now()
  }
  settings.proxy = proxyUrl
  writeSettings(settings)
  return { active: true, proxyUrl, saved: backup.saved }
}

export function restoreProxy(backup) {
  if (!backup || !Object.prototype.hasOwnProperty.call(backup, 'saved')) {
    return { active: false, proxyUrl: '' }
  }
  const settings = readSettings()
  settings.proxy = backup.saved || ''
  writeSettings(settings)
  const saved = backup.saved
  delete backup.saved
  delete backup.takenAt
  return { active: false, proxyUrl: saved }
}

export function currentProxy() {
  const value = readSettings().proxy
  return typeof value === 'string' ? value : ''
}
