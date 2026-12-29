// Per-provider / per-model proxy routing for Magpie.
//
// Magpie v0.1.7810 already understands both levels natively:
//   - providers.json: each provider's `proxy` field ("" follows the global
//     proxy, "direct" goes direct, a URL or "@saved" goes through that proxy);
//   - settings.json: `modelProxies["<provider id>/<model id>"]` ("direct",
//     "global", "@saved" or a URL; absent follows the provider).
// Magpie reads both files on demand (filememo checks mtime/size), so an atomic
// rewrite here takes effect on the next request without restarting Magpie.
//
// Choices, per entry (group is the first level, node the second level):
//   default -> the plugin does not touch the entry; if the plugin had changed
//              it, the value recorded before the first change is restored.
//   direct  -> "direct"
//   global  -> provider: "" (follow the global proxy); model: "global"
//   group   -> http://127.0.0.1:<port>, loopback listener proxying the chosen
//              group so the core picks the group's current node automatically.
//   node    -> http://127.0.0.1:<port>, loopback listener proxying an explicit
//              node (or a group's node specified as "<group> > <node>").
//
// Every non-default choice is recorded in routing.json together with the value
// the file had before the plugin touched it. Entries changed by hand in
// Magpie's own UI are re-baselined instead of overwritten. Node-routed entries
// are suspended (restored to their original value) while the core is not
// running so Magpie never points at a dead loopback port.
import crypto from 'node:crypto'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

const PORT_START = 18300
const PORT_END = 18800
const LOCK_TIMEOUT_MS = 5000
const LOCK_STALE_MS = 20000
const CHOICES = new Set(['default', 'direct', 'global', 'group', 'node'])
const GROUP_NODE_SEP = ' > '

/** Split a second-level "group > node" target; a plain name returns ['', name]. */
export function routingGroupNode(target) {
  if (typeof target !== 'string') return { group: '', node: '' }
  const idx = target.indexOf(GROUP_NODE_SEP)
  if (idx < 0) return { group: '', node: target.trim() }
  return { group: target.slice(0, idx).trim(), node: target.slice(idx + GROUP_NODE_SEP.length).trim() }
}

function describeRecord(kind, target, pending, pendingReason, groups) {
  const parsed = routingGroupNode(target)
  const group = parsed.group || (groups?.includes(parsed.node) ? parsed.node : '')
  // A first-level group-only target has no second-level node.
  const node = kind === 'group' && !parsed.group ? null : (parsed.node || null)
  return { kind, group: group || null, node, pending, pendingReason }
}

/** Canonical listener target for a first-level group + optional second-level node. */
export function routingTarget(group, node) {
  const g = typeof group === 'string' ? group.trim() : ''
  const n = typeof node === 'string' ? node.trim() : ''
  return g ? (n ? `${g}${GROUP_NODE_SEP}${n}` : g) : n
}

export class MagpieRouting {
  constructor(options = {}) {
    const base = options.configDir || process.env.MAGPIE_CONFIG_DIR || path.join(os.homedir(), '.config', 'magpie')
    this.configDir = base
    this.providersPath = path.join(base, 'providers.json')
    this.settingsPath = path.join(base, 'settings.json')
    this.dataDir = options.dataDir || path.join(base, 'flclash-plugin')
    this.statePath = path.join(this.dataDir, 'routing.json')
    this.lockPath = path.join(this.dataDir, 'routing.lock')
  }

  // ---------------------------------------------------------------- state

  readState() {
    let raw
    try { raw = fs.readFileSync(this.statePath, 'utf8') } catch { raw = '' }
    let value = null
    try { value = raw ? JSON.parse(raw.replace(/^\uFEFF/, '')) : null } catch { value = null }
    const state = value && typeof value === 'object' && !Array.isArray(value) ? value : {}
    if (!state.providers || typeof state.providers !== 'object' || Array.isArray(state.providers)) state.providers = {}
    if (!state.models || typeof state.models !== 'object' || Array.isArray(state.models)) state.models = {}
    if (!state.ports || typeof state.ports !== 'object' || Array.isArray(state.ports)) state.ports = {}
    if (!Number.isInteger(state.nextPort)) state.nextPort = PORT_START
    state.version = 1
    return state
  }

  writeState(state) {
    fs.mkdirSync(this.dataDir, { recursive: true })
    writeJsonAtomic(this.statePath, state, { mode: 0o600, bom: false })
  }

  // ---------------------------------------------------------------- files

  readJsonFile(file, options = {}) {
    let raw
    try {
      raw = fs.readFileSync(file, 'utf8')
    } catch (error) {
      if (options.allowMissing && error?.code === 'ENOENT') {
        return { value: {}, bom: false, mode: 0o600, exists: false, trailingNewline: false }
      }
      const wrapped = new Error(`读取 ${path.basename(file)} 失败：${String(error?.message ?? error)}`)
      wrapped.code = error?.code
      throw wrapped
    }
    const bom = raw.charCodeAt(0) === 0xfeff
    let value
    try { value = JSON.parse(bom ? raw.slice(1) : raw) } catch (error) {
      throw new Error(`${path.basename(file)} 不是有效的 JSON：${String(error?.message ?? error)}`)
    }
    let mode = 0o600
    try { mode = fs.statSync(file).mode & 0o777 } catch {}
    return { value, bom, mode, exists: true, trailingNewline: /\r?\n$/.test(raw) }
  }

  writeJsonFile(file, value, meta) {
    writeJsonAtomic(file, value, {
      mode: meta?.mode || 0o600,
      bom: Boolean(meta?.bom),
      trailingNewline: Boolean(meta?.trailingNewline),
    })
  }

  // ---------------------------------------------------------------- lock

  async withLock(fn) {
    fs.mkdirSync(this.dataDir, { recursive: true })
    const token = `${process.pid}-${crypto.randomBytes(6).toString('hex')}`
    const deadline = Date.now() + LOCK_TIMEOUT_MS
    for (;;) {
      try {
        const fd = fs.openSync(this.lockPath, 'wx', 0o600)
        try { fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, token, at: Date.now() })) } finally { fs.closeSync(fd) }
        break
      } catch (error) {
        if (error?.code !== 'EEXIST') throw error
        let info = null
        let mtime = 0
        try { info = JSON.parse(fs.readFileSync(this.lockPath, 'utf8')) } catch {}
        try { mtime = fs.statSync(this.lockPath).mtimeMs } catch {}
        const at = info?.at || mtime
        const stale = Boolean((info?.pid && !pidAlive(info.pid)) || (at && Date.now() - at > LOCK_STALE_MS))
        if (stale) { try { fs.unlinkSync(this.lockPath) } catch {} ; continue }
        if (Date.now() > deadline) throw new Error('配置写入锁被占用，请稍后重试')
        await delay(25)
      }
    }
    try { return await fn() } finally {
      try {
        const info = JSON.parse(fs.readFileSync(this.lockPath, 'utf8'))
        if (info?.token === token) fs.unlinkSync(this.lockPath)
      } catch {}
    }
  }

  // ---------------------------------------------------------------- ports

  async portAvailable(port) {
    return await new Promise((resolve) => {
      const server = net.createServer()
      server.unref()
      server.once('error', () => resolve(false))
      server.listen({ port, host: '127.0.0.1' }, () => server.close(() => resolve(true)))
    })
  }

  desiredNodesFrom(state) {
    const names = []
    const seen = new Set()
    const add = (entry) => {
      if (entry?.choice?.kind !== 'node' && entry?.choice?.kind !== 'group') return
      const node = entry.choice.node
      if (typeof node !== 'string' || !node || seen.has(node)) return
      seen.add(node)
      names.push(node)
    }
    for (const entry of Object.values(state.providers)) add(entry)
    for (const entry of Object.values(state.models)) add(entry)
    return names
  }

  desiredNodes() {
    return this.desiredNodesFrom(this.readState())
  }

  buildListeners(state, desiredNodes) {
    const out = []
    for (const node of desiredNodes) {
      const port = Number(state.ports?.[node])
      if (!Number.isInteger(port) || port <= 0) continue
      out.push({
        name: `flclash-node-${port}`,
        type: 'mixed',
        listen: '127.0.0.1',
        port,
        proxy: routingGroupNode(node).node || node,
        udp: true,
      })
    }
    return out
  }

  listenersFor(desiredNodes) {
    return this.buildListeners(this.readState(), desiredNodes)
  }

  /** Keep a port for every desired node, release ports nobody references. */
  async allocatePorts(state, desiredNodes, options = {}) {
    const ports = state.ports && typeof state.ports === 'object' ? state.ports : {}
    const desired = new Set(desiredNodes)
    for (const node of Object.keys(ports)) if (!desired.has(node)) delete ports[node]
    const used = new Set(Object.values(ports).map((port) => Number(port)).filter((port) => Number.isInteger(port) && port > 0))
    const reserved = new Set()
    for (const port of options.reservedPorts || []) { const n = Number(port); if (Number.isInteger(n) && n > 0) reserved.add(n) }
    let next = Number(state.nextPort) || PORT_START
    if (next < PORT_START || next > PORT_END) next = PORT_START
    const span = PORT_END - PORT_START + 1
    for (const node of desiredNodes) {
      if (ports[node]) continue
      let found = 0
      for (let i = 0; i < span; i += 1) {
        const port = PORT_START + (((next - PORT_START) + i) % span)
        if (used.has(port) || reserved.has(port)) continue
        if (!(await this.portAvailable(port))) continue
        found = port
        break
      }
      if (!found) throw new Error(`没有可用的本地端口（${PORT_START}-${PORT_END}）用于节点监听`)
      ports[node] = found
      used.add(found)
      next = found + 1
    }
    state.ports = ports
    state.nextPort = next > PORT_END ? PORT_START : next
    // Keep recorded node URLs aligned with the port table in case a port was
    // reallocated (e.g. routing.json lost its port map while entries survived).
    for (const entry of [...Object.values(state.providers), ...Object.values(state.models)]) {
      if (entry?.choice?.kind !== 'node' && entry?.choice?.kind !== 'group') continue
      const port = Number(ports[entry.choice.node])
      if (Number.isInteger(port) && port > 0) entry.written = `http://127.0.0.1:${port}`
    }
    return ports
  }

  async syncPorts(desiredNodes, options = {}) {
    return await this.withLock(async () => {
      const state = this.readState()
      const before = JSON.stringify(state)
      const ports = await this.allocatePorts(state, desiredNodes, options)
      const after = JSON.stringify(state)
      if (before !== after) this.writeState(state)
      return { ports: { ...ports }, listeners: this.buildListeners(state, desiredNodes) }
    })
  }

  // ---------------------------------------------------------------- choices

  async setProvider(input = {}) {
    const id = typeof input.id === 'string' ? input.id : ''
    const choice = typeof input.choice === 'string' ? input.choice : ''
    const group = typeof input.group === 'string' ? input.group.trim() : ''
    const node = typeof input.node === 'string' ? input.node.trim() : ''
    if (!id) throw new Error('缺少供应商标识')
    if (!CHOICES.has(choice)) throw new Error(`不支持的代理选项：${choice}`)
    const target = routingTarget(group, node)
    if (/[\u0000-\u001f]/.test(id) || /[\u0000-\u001f]/.test(target)) throw new Error('供应商、分组或节点标识包含控制字符')
    return await this.withLock(async () => {
      const state = this.readState()
      const doc = this.readJsonFile(this.providersPath)
      const list = Array.isArray(doc.value?.providers) ? doc.value.providers : null
      if (!list) throw new Error('providers.json 格式无法识别（缺少 providers 数组）')
      const provider = list.find((item) => item && item.id === id)
      if (!provider) throw new Error(`供应商不存在：${id}`)
      const entry = state.providers[id]
      let dirtyProviders = false
      let dirtyState = false

      if (choice === 'default') {
        if (entry) {
          applyProviderValue(provider, entry.original)
          delete state.providers[id]
          dirtyProviders = true
          dirtyState = true
        }
        // Not managed by the plugin: "default" leaves the entry untouched.
        const ports = await this.allocatePorts(state, this.desiredNodesFrom(state), input)
        if (dirtyProviders) this.writeJsonFile(this.providersPath, doc.value, doc)
        this.writeState(state)
        return { id, choice, suspended: false, desiredNodes: this.desiredNodesFrom(state), ports: { ...ports } }
      }

      const had = Object.prototype.hasOwnProperty.call(provider, 'proxy')
      const current = typeof provider.proxy === 'string' ? provider.proxy : ''
      const original = baselineOriginal(entry, { had, value: current })
      const coreRunning = Boolean(input.coreRunning)
      let suspended = false
      let pendingReason = null
      let newValue
      if (choice === 'direct') newValue = 'direct'
      else if (choice === 'global') newValue = ''
      else {
        if (!group) throw new Error('请选择要绑定的分组')
        if (choice === 'node' && !node) throw new Error('请选择要绑定的节点')
        if (choice === 'group' && node) throw new Error('仅绑定分组时不需要二级节点')
        if (!coreRunning) { suspended = true; pendingReason = 'stopped' }
        // The port is allocated below once the state carries the new entry.
        newValue = ''
      }
      if (choice === 'node' || choice === 'group') {
        // Temporarily record the entry so its node joins the desired set.
        const keyName = target
        state.providers[id] = { original, written: '', choice: { kind: choice, node: keyName }, suspended, pendingReason }
        const ports = await this.allocatePorts(state, this.desiredNodesFrom(state), input)
        newValue = `http://127.0.0.1:${ports[keyName]}`
      } else {
        state.providers[id] = { original, written: newValue, choice: { kind: choice }, suspended: false, pendingReason: null }
      }
      const record = state.providers[id]
      record.written = newValue
      if (suspended) applyProviderValue(provider, original)
      else provider.proxy = newValue
      const ports = await this.allocatePorts(state, this.desiredNodesFrom(state), input)
      this.writeJsonFile(this.providersPath, doc.value, doc)
      this.writeState(state)
      return {
        id, choice, group: choice === 'group' || choice === 'node' ? group : null,
        node: choice === 'node' ? node : null,
        suspended, pendingReason,
        written: newValue, desiredNodes: this.desiredNodesFrom(state), ports: { ...ports },
      }
    })
  }

  async setModel(input = {}) {
    const providerId = typeof input.providerId === 'string' ? input.providerId : ''
    const model = typeof input.model === 'string' ? input.model : ''
    const choice = typeof input.choice === 'string' ? input.choice : ''
    const group = typeof input.group === 'string' ? input.group.trim() : ''
    const node = typeof input.node === 'string' ? input.node.trim() : ''
    if (!providerId || !model) throw new Error('缺少供应商或模型标识')
    if (/[\u0000-\u001f]/.test(providerId) || /[\u0000-\u001f]/.test(model)) throw new Error('供应商标识或模型标识包含控制字符')
    if (!CHOICES.has(choice)) throw new Error(`不支持的代理选项：${choice}`)
    const target = routingTarget(group, node)
    if (/[\u0000-\u001f]/.test(target)) throw new Error('分组或节点标识包含控制字符')
    const key = `${providerId}/${model}`
    return await this.withLock(async () => {
      const state = this.readState()
      const providersDoc = this.readJsonFile(this.providersPath)
      const providerList = Array.isArray(providersDoc.value?.providers) ? providersDoc.value.providers : []
      if (!providerList.some((item) => item && item.id === providerId)) throw new Error(`供应商不存在：${providerId}`)
      const doc = this.readJsonFile(this.settingsPath, { allowMissing: true })
      if (!isPlainObject(doc.value)) throw new Error('settings.json 格式无法识别')
      const settings = doc.value
      const settingsExists = Boolean(doc.exists)
      const map = isPlainObject(settings.modelProxies) ? settings.modelProxies : {}
      const entry = state.models[key]
      let dirtySettings = false

      if (choice === 'default') {
        if (entry) {
          applyModelValue(settings, key, entry.original)
          delete state.models[key]
          dirtySettings = true
        }
        // Not managed by the plugin: "default" leaves the entry untouched.
        const ports = await this.allocatePorts(state, this.desiredNodesFrom(state), input)
        if (dirtySettings) this.writeJsonFile(this.settingsPath, settings, doc)
        this.writeState(state)
        return { key, choice, suspended: false, desiredNodes: this.desiredNodesFrom(state), ports: { ...ports } }
      }

      const had = Object.prototype.hasOwnProperty.call(map, key)
      const current = typeof map[key] === 'string' ? map[key] : ''
      const original = baselineOriginal(entry, { had, value: current })
      if ((choice === 'node' || choice === 'group') && !settingsExists) {
        // No settings.json means Magpie has no model proxy configuration at
        // all. Do not create one just to store a loopback URL that cannot be
        // used until settings exists; keep the choice suspended instead.
        const keyName = target
        const choiceRecord = { kind: choice, node: keyName }
        const ports = await this.allocatePorts(state, this.desiredNodesFrom({ ...state, models: { ...state.models, [key]: { choice: choiceRecord } } }), input)
        const written = `http://127.0.0.1:${ports[keyName]}`
        state.models[key] = { original, written, choice: choiceRecord, suspended: true, pendingReason: 'unavailable' }
        await this.allocatePorts(state, this.desiredNodesFrom(state), input)
        this.writeState(state)
        return {
          key, choice, group: choice === 'group' || choice === 'node' ? group : null,
          node: choice === 'node' ? node : null,
          suspended: true, pendingReason: 'unavailable',
          written, desiredNodes: this.desiredNodesFrom(state), ports: { ...ports },
        }
      }
      const coreRunning = Boolean(input.coreRunning)
      let suspended = false
      let pendingReason = null
      let newValue
      if (choice === 'direct') newValue = 'direct'
      else if (choice === 'global') newValue = 'global'
      else {
        if (!group) throw new Error('请选择要绑定的分组')
        if (choice === 'node' && !node) throw new Error('请选择要绑定的节点')
        if (choice === 'group' && node) throw new Error('仅绑定分组时不需要二级节点')
        if (!coreRunning) { suspended = true; pendingReason = 'stopped' }
        newValue = ''
      }
      if (choice === 'node' || choice === 'group') {
        const keyName = target
        state.models[key] = { original, written: '', choice: { kind: choice, node: keyName }, suspended, pendingReason }
        const ports = await this.allocatePorts(state, this.desiredNodesFrom(state), input)
        newValue = `http://127.0.0.1:${ports[keyName]}`
      } else {
        state.models[key] = { original, written: newValue, choice: { kind: choice }, suspended: false, pendingReason: null }
      }
      const record = state.models[key]
      record.written = newValue
      if (suspended) applyModelValue(settings, key, original)
      else {
        if (!isPlainObject(settings.modelProxies)) settings.modelProxies = {}
        settings.modelProxies[key] = newValue
      }
      const ports = await this.allocatePorts(state, this.desiredNodesFrom(state), input)
      this.writeJsonFile(this.settingsPath, settings, doc)
      this.writeState(state)
      return {
        key, choice, group: choice === 'group' || choice === 'node' ? group : null,
        node: choice === 'node' ? node : null,
        suspended, pendingReason,
        written: newValue, desiredNodes: this.desiredNodesFrom(state), ports: { ...ports },
      }
    })
  }

  // ------------------------------------------------- suspend / resume / reset

  /**
   * The core is going away: put node-routed entries back to their original
   * values so Magpie does not keep sending requests to a dead loopback port.
   * The recorded choices stay, marked suspended, and resumeNodeBindings()
   * re-applies them once a core is ready again.
   */
  async suspendNodeBindings(options = {}) {
    const reason = typeof options === 'string' ? options : (options.reason || 'stopped')
    const includeSuspended = Boolean(options.includeSuspended)
    return await this.withLock(async () => {
      const state = this.readState()
      const wants = (entry) => (entry?.choice?.kind === 'node' || entry?.choice?.kind === 'group') &&
        (!entry.suspended || (includeSuspended && entry.pendingReason !== reason))
      const providerEntries = Object.entries(state.providers).filter(([, entry]) => wants(entry))
      const modelEntries = Object.entries(state.models).filter(([, entry]) => wants(entry))
      if (providerEntries.length === 0 && modelEntries.length === 0) return { changed: false, providers: 0, models: 0 }
      let changedProviders = 0
      let changedModels = 0
      let stateChanged = false
      if (providerEntries.length > 0) {
        try {
          const doc = this.readJsonFile(this.providersPath)
          const list = Array.isArray(doc.value?.providers) ? doc.value.providers : []
          let dirty = false
          for (const [id, entry] of providerEntries) {
            if (entry.suspended) {
              if (entry.pendingReason !== reason) {
                entry.pendingReason = reason
                stateChanged = true
                changedProviders += 1
              }
              continue
            }
            const provider = list.find((item) => item && item.id === id)
            if (!provider) continue
            const current = typeof provider.proxy === 'string' ? provider.proxy : ''
            if (current !== entry.written) continue // changed by hand in Magpie: leave it alone
            applyProviderValue(provider, entry.original)
            entry.suspended = true
            entry.pendingReason = reason
            dirty = true
            stateChanged = true
            changedProviders += 1
          }
          if (dirty) this.writeJsonFile(this.providersPath, doc.value, doc)
        } catch (error) {
          if (!/ENOENT/.test(String(error?.message ?? ''))) throw error
        }
      }
      if (modelEntries.length > 0) {
        let doc = null
        try { doc = this.readJsonFile(this.settingsPath) } catch (error) { if (error?.code !== 'ENOENT') throw error }
        if (doc && isPlainObject(doc.value)) {
          const settings = doc.value
          const map = isPlainObject(settings.modelProxies) ? settings.modelProxies : {}
          let dirty = false
          for (const [key, entry] of modelEntries) {
            if (entry.suspended) {
              if (entry.pendingReason !== reason) {
                entry.pendingReason = reason
                stateChanged = true
                changedModels += 1
              }
              continue
            }
            const current = typeof map[key] === 'string' ? map[key] : ''
            if (current !== entry.written) continue
            applyModelValue(settings, key, entry.original)
            entry.suspended = true
            entry.pendingReason = reason
            dirty = true
            stateChanged = true
            changedModels += 1
          }
          if (dirty) this.writeJsonFile(this.settingsPath, settings, doc)
        } else {
          for (const [, entry] of modelEntries) {
            if (!entry.suspended) {
              entry.suspended = true
              stateChanged = true
              changedModels += 1
            }
            if (entry.pendingReason !== reason) {
              entry.pendingReason = reason
              stateChanged = true
              changedModels += 1
            }
          }
        }
      }
      if (stateChanged) this.writeState(state)
      return { changed: changedProviders + changedModels > 0, providers: changedProviders, models: changedModels }
    })
  }

  /**
   * Pause node-routed entries whose node is no longer in the current profile,
   * so Magpie falls back to their original value instead of a dead port.
   */
  async reconcileNodes(presentNodes, options = {}) {
    const unknown = presentNodes === null || presentNodes === undefined
    if (!Array.isArray(presentNodes) && !unknown) return { changed: false, missing: [] }
    const unavailable = unknown && options.unknownUnavailable !== false
    if (unknown && !unavailable) return { changed: false, missing: [] }
    const present = new Set(presentNodes)
    const groups = Array.isArray(options.groups) ? new Set(options.groups) : null
    const groupNodes = options.groupNodes && typeof options.groupNodes === 'object' ? options.groupNodes : null
    return await this.withLock(async () => {
      const state = this.readState()
      const missingEntries = []
      const reason = unavailable ? 'unavailable' : 'missing'
      const isPresent = (name) => {
        const { group, node } = routingGroupNode(name)
        if (group) {
          if (groups && !groups.has(group)) return false
          const allowed = groupNodes?.[group]
          return Array.isArray(allowed) ? allowed.includes(node) : true
        }
        if (groups && groups.has(node)) return true
        return present.has(node)
      }
      if (unknown) {
        // The active profile resolves its nodes at runtime (proxy-providers):
        // we cannot tell whether a recorded node still exists. Suspend every
        // node binding so Magpie falls back to the original value instead of
        // sending traffic to a loopback port the new profile cannot serve.
        for (const [id, entry] of Object.entries(state.providers)) {
          if (entry?.choice?.kind === 'node' || entry?.choice?.kind === 'group') missingEntries.push(['provider', id, entry])
        }
        for (const [key, entry] of Object.entries(state.models)) {
          if (entry?.choice?.kind === 'node' || entry?.choice?.kind === 'group') missingEntries.push(['model', key, entry])
        }
      } else {
        for (const [id, entry] of Object.entries(state.providers)) {
          if ((entry?.choice?.kind === 'node' || entry?.choice?.kind === 'group') && !isPresent(entry.choice.node)) missingEntries.push(['provider', id, entry])
        }
        for (const [key, entry] of Object.entries(state.models)) {
          if ((entry?.choice?.kind === 'node' || entry?.choice?.kind === 'group') && !isPresent(entry.choice.node)) missingEntries.push(['model', key, entry])
        }
      }
      const missing = unknown ? [] : [...new Set(missingEntries.map(([, , entry]) => routingGroupNode(entry.choice.node).node || entry.choice.node))]
      if (missingEntries.length === 0) return { changed: false, missing: [] }
      let changed = false
      let providerDirty = false
      let modelDirty = false
      for (const [, , entry] of missingEntries) {
        if (entry.suspended) {
          if (entry.pendingReason !== reason) { entry.pendingReason = reason; changed = true }
        }
      }
      const providerEntries = missingEntries.filter(([kind, , entry]) => kind === 'provider' && !entry.suspended)
      const modelEntries = missingEntries.filter(([kind, , entry]) => kind === 'model' && !entry.suspended)
      if (providerEntries.length > 0) {
        try {
          const doc = this.readJsonFile(this.providersPath)
          const list = Array.isArray(doc.value?.providers) ? doc.value.providers : []
          for (const [, id, entry] of providerEntries) {
            const provider = list.find((item) => item && item.id === id)
            if (provider) {
              const current = typeof provider.proxy === 'string' ? provider.proxy : ''
              if (current === entry.written) {
                applyProviderValue(provider, entry.original)
                providerDirty = true
              }
            }
            if (!entry.suspended) {
              entry.suspended = true
              changed = true
            }
            if (entry.pendingReason !== reason) { entry.pendingReason = reason; changed = true }
          }
          if (providerDirty) this.writeJsonFile(this.providersPath, doc.value, doc)
        } catch (error) {
          if (!/ENOENT/.test(String(error?.message ?? ''))) throw error
        }
      }
      if (modelEntries.length > 0) {
        let doc = null
        try { doc = this.readJsonFile(this.settingsPath) } catch (error) { if (error?.code !== 'ENOENT') throw error }
        if (doc && isPlainObject(doc.value)) {
          const settings = doc.value
          const map = isPlainObject(settings.modelProxies) ? settings.modelProxies : {}
          for (const [, key, entry] of modelEntries) {
            const current = typeof map[key] === 'string' ? map[key] : ''
            if (current === entry.written) {
              applyModelValue(settings, key, entry.original)
              modelDirty = true
            }
            if (!entry.suspended) {
              entry.suspended = true
              changed = true
            }
            if (entry.pendingReason !== reason) { entry.pendingReason = reason; changed = true }
          }
          if (modelDirty) this.writeJsonFile(this.settingsPath, settings, doc)
        } else {
          for (const [, entry] of modelEntries) {
            if (!entry.suspended) { entry.suspended = true; changed = true }
            if (entry.pendingReason !== reason) { entry.pendingReason = reason; changed = true }
          }
        }
      }
      if (changed) this.writeState(state)
      return { changed, missing }
    })
  }

  /**
   * A core is ready: re-apply node-routed choices that were suspended while
   * the core was down or the node was missing. presentNodes === null means the
   * node list could not be determined, in which case bindings are applied as
   * recorded.
   */
  async resumeNodeBindings(presentNodes, options = {}) {
    const present = Array.isArray(presentNodes) ? new Set(presentNodes) : null
    const groups = Array.isArray(options.groups) ? new Set(options.groups) : null
    const groupNodes = options.groupNodes && typeof options.groupNodes === 'object' ? options.groupNodes : null
    return await this.withLock(async () => {
      const state = this.readState()
      const eligible = (entry) => (entry?.choice?.kind === 'node' || entry?.choice?.kind === 'group') && entry.suspended &&
        (present ? (() => {
          const { group, node } = routingGroupNode(entry.choice.node)
          if (group) {
            if (groups && !groups.has(group)) return false
            const allowed = groupNodes?.[group]
            return Array.isArray(allowed) ? allowed.includes(node) : true
          }
          if (groups && groups.has(node)) return true
          return present.has(node)
        })()
          : (entry.pendingReason !== 'missing' && entry.pendingReason !== 'unavailable'))
      const providerEntries = Object.entries(state.providers).filter(([, entry]) => eligible(entry))
      const modelEntries = Object.entries(state.models).filter(([, entry]) => eligible(entry))
      if (providerEntries.length === 0 && modelEntries.length === 0) return { changed: false, providers: 0, models: 0 }
      let changedProviders = 0
      let changedModels = 0
      if (providerEntries.length > 0) {
        try {
          const doc = this.readJsonFile(this.providersPath)
          const list = Array.isArray(doc.value?.providers) ? doc.value.providers : []
          let dirty = false
          for (const [id, entry] of providerEntries) {
            const provider = list.find((item) => item && item.id === id)
            if (!provider) continue
            const had = Object.prototype.hasOwnProperty.call(provider, 'proxy')
            const current = typeof provider.proxy === 'string' ? provider.proxy : ''
            if (current !== originalString(entry.original)) entry.original = { had, value: current }
            provider.proxy = entry.written
            entry.suspended = false
            entry.pendingReason = null
            dirty = true
            changedProviders += 1
          }
          if (dirty) this.writeJsonFile(this.providersPath, doc.value, doc)
        } catch (error) {
          if (!/ENOENT/.test(String(error?.message ?? ''))) throw error
        }
      }
      if (modelEntries.length > 0) {
        let doc = null
        try { doc = this.readJsonFile(this.settingsPath) } catch (error) { if (error?.code !== 'ENOENT') throw error }
        if (doc && isPlainObject(doc.value)) {
          const settings = doc.value
          if (!isPlainObject(settings.modelProxies)) settings.modelProxies = {}
          const map = settings.modelProxies
          let dirty = false
          for (const [key, entry] of modelEntries) {
            const had = Object.prototype.hasOwnProperty.call(map, key)
            const current = typeof map[key] === 'string' ? map[key] : ''
            if (current !== originalString(entry.original)) entry.original = { had, value: current }
            map[key] = entry.written
            entry.suspended = false
            entry.pendingReason = null
            dirty = true
            changedModels += 1
          }
          if (dirty) this.writeJsonFile(this.settingsPath, settings, doc)
        } else {
          // settings.json does not exist (or is not an object): there is no
          // model proxy value to point anywhere. Do not create a settings file
          // just to write a binding; resume later once settings is present.
          for (const [, entry] of modelEntries) {
            entry.suspended = true
            entry.pendingReason = 'unavailable'
          }
        }
      }
      if (changedProviders + changedModels > 0) this.writeState(state)
      return { changed: changedProviders + changedModels > 0, providers: changedProviders, models: changedModels }
    })
  }

  /**
   * Restore every entry the plugin manages. force=true (the user asked to reset
   * everything) restores the recorded original value even if Magpie's own UI
   * changed it since; force=false only touches entries still holding the value
   * this plugin wrote.
   */
  async restoreAll(options = {}) {
    const force = options.force !== false
    return await this.withLock(async () => {
      const state = this.readState()
      const providerIds = Object.keys(state.providers)
      const modelKeys = Object.keys(state.models)
      let restored = 0
      let skipped = 0
      if (providerIds.length > 0) {
        try {
          const doc = this.readJsonFile(this.providersPath)
          const list = Array.isArray(doc.value?.providers) ? doc.value.providers : []
          let dirty = false
          for (const id of providerIds) {
            const entry = state.providers[id]
            const provider = list.find((item) => item && item.id === id)
            if (provider) {
              const current = typeof provider.proxy === 'string' ? provider.proxy : ''
              const active = current === entry.written
              const suspended = entry.suspended && current === originalString(entry.original)
              if (force || active || suspended) {
                applyProviderValue(provider, entry.original)
                dirty = true
                restored += 1
              } else skipped += 1
            }
            delete state.providers[id]
          }
          if (dirty) this.writeJsonFile(this.providersPath, doc.value, doc)
        } catch (error) {
          if (!/ENOENT/.test(String(error?.message ?? ''))) throw error
          for (const id of providerIds) delete state.providers[id]
        }
      }
      if (modelKeys.length > 0) {
        try {
          const doc = this.readJsonFile(this.settingsPath, { allowMissing: true })
          if (isPlainObject(doc.value)) {
            const settings = doc.value
            const map = isPlainObject(settings.modelProxies) ? settings.modelProxies : {}
            let dirty = false
            for (const key of modelKeys) {
              const entry = state.models[key]
              const current = typeof map[key] === 'string' ? map[key] : ''
              const active = current === entry.written
              const suspended = entry.suspended && current === originalString(entry.original)
              if (force || active || suspended) {
                applyModelValue(settings, key, entry.original)
                dirty = true
                restored += 1
              } else skipped += 1
            }
            if (dirty) this.writeJsonFile(this.settingsPath, settings, doc)
          }
        } catch (error) {
          if (!/ENOENT/.test(String(error?.message ?? ''))) throw error
        }
        for (const key of modelKeys) delete state.models[key]
      }
      state.ports = {}
      this.writeState(state)
      return { restored, skipped }
    })
  }

  // ---------------------------------------------------------------- snapshot

  snapshot(options = {}) {
    const nodes = Array.isArray(options.nodes) ? options.nodes.filter((name) => typeof name === 'string' && name) : null
    const groups = Array.isArray(options.groups) ? options.groups.filter((name) => typeof name === 'string' && name) : null
    const groupNodes = options.groupNodes && typeof options.groupNodes === 'object' ? options.groupNodes : null
    const state = this.readState()
    let providers = []
    let providersError = ''
    try {
      const doc = this.readJsonFile(this.providersPath)
      const list = Array.isArray(doc.value?.providers) ? doc.value.providers : []
      providers = list
        .filter((item) => item && typeof item === 'object' && typeof item.id === 'string')
        .map((item) => ({
          id: item.id,
          name: typeof item.name === 'string' ? item.name : '',
          off: Boolean(item.off),
          models: Array.isArray(item.models) ? item.models.filter((model) => typeof model === 'string' && model) : [],
          rawProxy: typeof item.proxy === 'string' ? item.proxy : '',
        }))
    } catch (error) {
      providersError = String(error?.message ?? error)
    }
    let modelProxies = {}
    let settingsError = ''
    try {
      const doc = this.readJsonFile(this.settingsPath, { allowMissing: true })
      if (isPlainObject(doc.value) && isPlainObject(doc.value.modelProxies)) modelProxies = doc.value.modelProxies
    } catch (error) {
      settingsError = String(error?.message ?? error)
    }
    const ports = {}
    for (const [node, port] of Object.entries(state.ports || {})) {
      const numeric = Number(port)
      if (Number.isInteger(numeric) && numeric > 0) ports[node] = numeric
    }
    const portToNode = new Map(Object.entries(ports).map(([node, port]) => [port, node]))

    const describe = (raw, entry) => describeChoice(raw, entry, portToNode, groups)
    const describedProviders = providers.map((provider) => {
      const info = describe(provider.rawProxy, state.providers[provider.id])
      const extra = new Set()
      for (const key of Object.keys(modelProxies)) {
        if (key.startsWith(provider.id + '/')) extra.add(key.slice(provider.id.length + 1))
      }
      for (const key of Object.keys(state.models)) {
        if (key.startsWith(provider.id + '/')) extra.add(key.slice(provider.id.length + 1))
      }
      const modelNames = [...new Set([...provider.models, ...extra])]
      const models = modelNames.map((model) => {
        const key = `${provider.id}/${model}`
        const raw = typeof modelProxies[key] === 'string' ? modelProxies[key] : ''
        const entry = state.models[key]
        const modelInfo = describe(raw, entry)
        return {
          key,
          model,
          value: redactValue(raw),
          ...publicInfo(modelInfo),
          managed: Boolean(entry),
          original: publicOriginal(entry),
        }
      })
      const entry = state.providers[provider.id]
      return {
        id: provider.id,
        name: provider.name,
        off: provider.off,
        proxy: redactValue(provider.rawProxy),
        ...publicInfo(info),
        managed: Boolean(entry),
        original: publicOriginal(entry),
        models,
      }
    })

    const desired = this.desiredNodesFrom(state)
    const present = (name) => {
      const { group, node } = routingGroupNode(name)
      if (group) {
        if (groups && !groups.includes(group)) return false
        const allowed = groupNodes?.[group]
        return Array.isArray(allowed) ? allowed.includes(node) : true
      }
      // Plain target: first-level group-only binding, or a legacy node target.
      if (groups && groups.includes(node)) return true
      return nodes ? nodes.includes(node) : false
    }
    const missing = (nodes || groups) ? desired.filter((name) => !present(name)).map((name) => {
      const { group, node } = routingGroupNode(name)
      return group ? name : node
    }) : []
    return {
      providers: describedProviders,
      ports,
      desiredNodes: desired,
      listeners: this.buildListeners(state, desired),
      nodes: nodes && groups ? nodes.filter((name) => !groups.includes(name)) : nodes || [],
      groups,
      nodesKnown: Boolean(nodes),
      missing,
      providersError,
      settingsError,
    }
  }
}

// ------------------------------------------------------------------ helpers

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function pidAlive(pid) {
  if (!pid || !Number.isInteger(pid)) return false
  try { process.kill(pid, 0); return true } catch (error) { return error?.code === 'EPERM' }
}

function writeJsonAtomic(file, value, meta = {}) {
  const dir = path.dirname(file)
  fs.mkdirSync(dir, { recursive: true })
  const temp = path.join(dir, `.${path.basename(file)}.magpie-flclash.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`)
  const text = (meta.bom ? '\uFEFF' : '') + JSON.stringify(value, null, 2) + (meta.trailingNewline ? '\n' : '')
  const mode = meta.mode || 0o600
  const fd = fs.openSync(temp, 'wx', mode)
  try {
    fs.writeSync(fd, text, null, 'utf8')
    try { fs.fsyncSync(fd) } catch {}
  } finally {
    fs.closeSync(fd)
  }
  try { fs.chmodSync(temp, mode) } catch {}
  fs.renameSync(temp, file)
}

function originalString(original) {
  return original && original.had && typeof original.value === 'string' ? original.value : ''
}

function baselineOriginal(entry, current) {
  if (entry && entry.original) {
    const orig = originalString(entry.original)
    if (entry.suspended) {
      if (current.value === orig) return entry.original
    } else if (typeof entry.written === 'string' && current.value === entry.written) {
      return entry.original
    }
  }
  return { had: Boolean(current.had), value: typeof current.value === 'string' ? current.value : '' }
}

function applyProviderValue(provider, original) {
  if (original && original.had) provider.proxy = typeof original.value === 'string' ? original.value : ''
  else delete provider.proxy
}

function applyModelValue(settings, key, original) {
  if (original && original.had) {
    if (!isPlainObject(settings.modelProxies)) settings.modelProxies = {}
    settings.modelProxies[key] = typeof original.value === 'string' ? original.value : ''
  } else if (isPlainObject(settings.modelProxies)) {
    delete settings.modelProxies[key]
    if (Object.keys(settings.modelProxies).length === 0) delete settings.modelProxies
  }
}

function parseNodePort(value) {
  const match = /^http:\/\/127\.0\.0\.1:(\d+)\/?$/.exec(typeof value === 'string' ? value.trim() : '')
  if (!match) return null
  const port = Number(match[1])
  return Number.isInteger(port) && port > 0 ? port : null
}

function describeChoice(raw, entry, portToNode, groups) {
  const value = typeof raw === 'string' ? raw : ''
  if (entry && entry.choice && typeof entry.choice === 'object') {
    const kind = entry.choice.kind
    if (kind === 'node' || kind === 'group') {
      if (entry.suspended) {
        if (value === originalString(entry.original) || value === entry.written) {
          return describeRecord(kind, entry.choice.node, true, entry.pendingReason || 'stopped', groups)
        }
        return { kind: 'custom', custom: value, pending: false }
      }
      if (value === entry.written) return describeRecord(kind, entry.choice.node, false, null, groups)
      return { kind: 'custom', custom: value, pending: false }
    }
    if (kind === 'direct' || kind === 'global') {
      if (value === entry.written) return { kind, node: null, pending: false }
      return { kind: 'custom', custom: value, pending: false }
    }
  }
  if (value === '') return { kind: 'default', node: null, pending: false }
  if (value === 'direct') return { kind: 'direct', node: null, pending: false }
  if (value === 'global') return { kind: 'global', node: null, pending: false }
  const port = parseNodePort(value)
  if (port && portToNode.has(port)) {
    const target = portToNode.get(port)
    const parsed = routingGroupNode(target)
    const kind = !parsed.group && groups?.includes(parsed.node) ? 'group' : 'node'
    return describeRecord(kind, target, false, null, groups)
  }
  return { kind: 'custom', custom: value, pending: false }
}


/** Never hand proxy URLs with embedded credentials to the page. */
function redactValue(value) {
  if (typeof value !== 'string' || !value) return value
  if (value === 'direct' || value === 'global') return value
  try {
    const url = new URL(value)
    let changed = false
    if (url.username || url.password) {
      url.username = url.username ? '***' : ''
      url.password = ''
      changed = true
    }
    for (const key of [...url.searchParams.keys()]) {
      const lower = key.toLowerCase()
      if (/token|secret|pass|key|auth|signature|sig$|credential/.test(lower)) {
        url.searchParams.set(key, '***')
        changed = true
      }
    }
    if (changed) return url.toString()
  } catch {}
  return value
}

function publicInfo(info) {
  const out = { kind: info.kind, group: info.group || null, node: info.node || null, pending: Boolean(info.pending) }
  if (info.custom !== undefined) out.custom = redactValue(info.custom)
  if (info.pending && info.pendingReason) out.pendingReason = info.pendingReason
  return out
}

function publicOriginal(entry) {
  if (!entry || !entry.original) return null
  return { had: Boolean(entry.original.had), value: redactValue(entry.original.had ? entry.original.value : '') }
}
