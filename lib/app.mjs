// Magpie-hosted FlClash-style controller. Adapted from dsh-flclash host/app.js
// (GPL-3.0; see LICENSE / THIRD-PARTY-NOTICES.md shipped alongside).
import crypto from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { load as parseYaml } from './js-yaml.mjs'
import { MihomoCore } from './mihomo.js'
import { activateProxy, restoreProxy, currentProxy } from './magpie-proxy.mjs'
import { MagpieRouting } from './magpie-routing.mjs'
import { routingGroupNode } from './magpie-routing.mjs'

const PACKAGE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const DEFAULT_SETTINGS = {
  autoStart: true,
  takeOverMagpie: true,
  mode: 'rule',
  delayTestUrl: 'https://www.gstatic.com/generate_204',
}
const PROFILE_NAME_LIMIT = 80

export class MagpieFlClashHost {
  constructor(options = {}) {
    this.config = options && typeof options === 'object' ? { ...options } : {}
    this.packageDir = PACKAGE_DIR
    const base = process.env.MAGPIE_CONFIG_DIR || path.join(os.homedir(), '.config', 'magpie')
    this.configDir = base
    this.dataDir = this.config.dataDir
      ? path.resolve(String(this.config.dataDir))
      : path.join(base, 'flclash-plugin')
    this.routing = new MagpieRouting({ configDir: base, dataDir: this.dataDir })
    this.routingError = null
    this.statePath = path.join(this.dataDir, 'state.json')
    this.proxyBackupPath = path.join(this.dataDir, 'proxy-backup.json')
    this.state = this.defaultState()
    this.proxyBackup = this.readProxyBackup()
    this.core = null
    this.ready = null
    this.disposed = false
    this.loaded = false
    this.starting = false
    this.lastError = null
    this.startedAt = 0
    this.proxyInfo = { mixedPort: null, controllerPort: null, version: null }
    this.reloadChain = Promise.resolve()
    this.logLines = []
  }

  defaultState() {
    return {
      version: 1,
      settings: { ...DEFAULT_SETTINGS, ...pickSettings(this.config) },
      activeProfileId: null,
      profiles: [],
    }
  }

  readProxyBackup() {
    try { return JSON.parse(fs.readFileSync(this.proxyBackupPath, 'utf8')) || {} } catch { return {} }
  }

  saveProxyBackup() {
    fs.mkdirSync(this.dataDir, { recursive: true })
    const temp = `${this.proxyBackupPath}.tmp`
    fs.writeFileSync(temp, JSON.stringify(this.proxyBackup, null, 2), 'utf8')
    fs.renameSync(temp, this.proxyBackupPath)
  }

  log(message) {
    const line = `[magpie-flclash] ${message}`
    try { console.log(line) } catch {}
    this.logLines.push(`${new Date().toISOString()} ${line}`)
    if (this.logLines.length > 200) this.logLines.splice(0, this.logLines.length - 200)
  }

  async init() {
    await this.loadState()
    this.loaded = true
    // One-time migration: import the existing DSH-flclash subscription so the
    // user doesn't have to copy any URL by hand.
    await this.maybeImportFromDsh()
    if (this.state.settings.autoStart && this.state.activeProfileId) {
      try { await this.ensureRunning() }
      catch (error) {
        this.lastError = errorText(error)
        this.log(`auto start failed: ${this.lastError}`)
      }
    }
  }

  async maybeImportFromDsh() {
    if (this.state.profiles.length > 0) return
    const dshStatePath = path.join(os.homedir(), '.dsh', 'flclash-plugin', 'state.json')
    let dsh
    try { dsh = JSON.parse(await fsp.readFile(dshStatePath, 'utf8')) } catch { return }
    if (!Array.isArray(dsh?.profiles) || dsh.profiles.length === 0) return
    const source = dsh.profiles.find((p) => p.id === dsh.activeProfileId) || dsh.profiles[0]
    if (!source?.url) return
    try {
      const text = await this.fetchSubscription(source.url)
      const parsed = this.parseProfile(text)
      const profile = {
        id: source.id || crypto.randomUUID(),
        name: source.name || 'Imported profile',
        type: 'url',
        url: source.url,
        createdAt: source.createdAt || Date.now(),
        updatedAt: Date.now(),
        proxyCount: parsed.proxyCount,
        groupCount: parsed.groupCount,
      }
      await fsp.writeFile(this.profilePath(profile), text, 'utf8')
      this.state.profiles.push(profile)
      this.state.activeProfileId = profile.id
      await this.saveState()
      this.log(`imported DSH profile "${profile.name}" (${profile.proxyCount} proxies)`)
    } catch (error) {
      this.log(`DSH profile import skipped: ${errorText(error)}`)
    }
  }

  async loadState() {
    await fsp.mkdir(this.dataDir, { recursive: true })
    await fsp.mkdir(path.join(this.dataDir, 'profiles'), { recursive: true })
    try {
      const raw = await fsp.readFile(this.statePath, 'utf8')
      const parsed = JSON.parse(raw.replace(/^\uFEFF/, ''))
      if (parsed && typeof parsed === 'object') {
        this.state = {
          version: 1,
          settings: { ...DEFAULT_SETTINGS, ...(parsed.settings && typeof parsed.settings === 'object' ? parsed.settings : {}) },
          activeProfileId: typeof parsed.activeProfileId === 'string' ? parsed.activeProfileId : null,
          profiles: Array.isArray(parsed.profiles) ? parsed.profiles.filter(isProfileRecord) : [],
          secret: typeof parsed.secret === 'string' ? parsed.secret : undefined,
        }
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') this.log(`state read failed: ${errorText(error)}`)
    }
    const settings = this.state.settings
    if (!['rule', 'global', 'direct'].includes(settings.mode)) settings.mode = 'rule'
    if (!this.state.profiles.some((profile) => profile.id === this.state.activeProfileId)) {
      this.state.activeProfileId = null
    }
    this.secret = this.state.secret || crypto.randomBytes(18).toString('hex')
    this.state.secret = this.secret
    await this.saveState()
    this.coreInfoPath = path.join(this.dataDir, 'core-info.json')
    this.core = new MihomoCore({
      rootDir: this.packageDir,
      dataDir: this.dataDir,
      config: {
        ...this.config,
        delayTestUrl: settings.delayTestUrl,
      },
      secret: this.secret,
      onExit: () => this.handleCoreExit(),
      onLog: (line) => { if (/error|fatal|failed/i.test(line)) this.log(line) },
    })
    this.routingError = null
  }

  async saveState() {
    await fsp.mkdir(this.dataDir, { recursive: true })
    const temp = `${this.statePath}.tmp`
    await fsp.writeFile(temp, JSON.stringify(this.state, null, 2), 'utf8')
    await fsp.rename(temp, this.statePath)
  }

  readCoreInfo() {
    try {
      const info = JSON.parse(fs.readFileSync(this.coreInfoPath, 'utf8'))
      if (info && Number.isInteger(info.pid) && Number.isInteger(info.mixedPort)) return info
    } catch {}
    return null
  }

  writeCoreInfo() {
    try {
      fs.writeFileSync(this.coreInfoPath, JSON.stringify({
        pid: this.core.child?.pid ?? null,
        mixedPort: this.core.mixedPort,
        controllerPort: this.core.controllerPort,
        configPath: this.core.configPath ?? null,
        secret: this.secret,
        startedAt: this.startedAt,
      }, null, 2))
    } catch (error) { this.log(`core-info write failed: ${errorText(error)}`) }
  }

  clearCoreInfo() {
    try { fs.writeFileSync(this.coreInfoPath, JSON.stringify({})) } catch {}
  }

  settings() { return { ...DEFAULT_SETTINGS, ...this.state.settings } }

  activeProfile() {
    return this.state.profiles.find((profile) => profile.id === this.state.activeProfileId) ?? null
  }

  profilePath(profile) { return path.join(this.dataDir, 'profiles', `${profile.id}.yaml`) }

  async readProfileText(profile = this.activeProfile()) {
    if (!profile) throw new Error('尚未选择配置')
    try { return await fsp.readFile(this.profilePath(profile), 'utf8') } catch (error) { throw new Error(`读取配置失败：${errorText(error)}`) }
  }

  // ------------------------------------------------------- per-provider routing

  reservedRoutingPorts(extra = []) {
    const out = new Set()
    const add = (value) => { const n = Number(value); if (Number.isInteger(n) && n > 0) out.add(n) }
    add(this.config.mixedPort)
    add(this.config.controllerPort)
    for (const value of extra || []) add(value)
    return [...out]
  }

  /**
   * Bring the persisted routing choices in line with the given profile:
   * suspend bindings whose node is gone, keep a loopback port for every
   * remaining node and install the resulting listeners on the core object.
   * Nothing is written to the core's runtime config here.
   */
  async prepareRouting(parsed, options = {}) {
    const { nodes, groups } = routingProfileTargets(parsed?.data)
    const groupNodes = routingGroupNodes(parsed?.data)
    try {
      const rec = await this.routing.reconcileNodes(nodes, { groups, groupNodes })
      if (rec.changed && rec.missing.length > 0) this.log(`routing: suspended bindings for missing nodes (${rec.missing.join(', ')})`)
      else if (rec.changed && nodes === null) this.log('routing: active profile resolves nodes at runtime; node bindings suspended')
    } catch (error) {
      this.log(`routing reconcile skipped: ${errorText(error)}`)
    }
    const desired = this.routing.desiredNodes()
    // nodes === null means the profile uses proxy-providers: the listener's
    // `proxy` name cannot be validated ahead of time, so do not open any.
    // Group-only targets resolve to a proxy-group name; group + node targets
    // resolve to the explicit second-level node name.
    const groupSet = new Set(groups || [])
    const nodeSet = new Set(nodes || [])
    const groupNodeMap = groupNodes || {}
    const present = nodes === null ? [] : desired.filter((name) => {
      const { group, node } = routingGroupNode(name)
      if (group) {
        if (!groupSet.has(group)) return false
        const allowed = groupNodeMap[group]
        return Array.isArray(allowed) ? allowed.includes(node) : true
      }
      // Plain target: first-level group-only binding, or a legacy node target.
      if (groupSet.has(node)) return true
      return nodeSet.has(node)
    })
    const reservedPorts = this.reservedRoutingPorts(options.reservedPorts)
    const { listeners } = await this.routing.syncPorts(present, { reservedPorts })
    this.core.listeners = listeners
    return { nodes, groups, groupNodes, desired: present, listeners }
  }

  /**
   * Recompute listeners from the active profile and the persisted choices.
   * When the core is ready, hot-reload the runtime config so only the changed
   * loopback listeners are (re)bound; a failed reload falls back to a full
   * core restart unless allowRestart === false.
   */
  async applyRouting(options = {}) {
    if (!this.core) return { changed: false, applied: false, listeners: [], error: '核心尚未初始化' }
    const profile = this.activeProfile()
    if (!profile) {
      this.core.listeners = []
      return { changed: false, applied: false, listeners: [], error: '尚未选择配置' }
    }
    let parsed
    try {
      parsed = this.parseProfile(await this.readProfileText(profile))
    } catch (error) {
      const message = `分流配置读取失败：${errorText(error)}`
      this.routingError = message
      return { changed: false, applied: false, listeners: this.core.listeners || [], error: message }
    }
    const ready = Boolean(this.core.running && this.core.ready)
    const before = JSON.stringify(this.core.listeners || [])
    let prep
    try {
      prep = await this.prepareRouting(parsed, { reservedPorts: [this.core.mixedPort, this.core.controllerPort] })
    } catch (error) {
      const message = `分流端口分配失败：${errorText(error)}`
      this.routingError = message
      throw new Error(message)
    }
    const changed = before !== JSON.stringify(prep.listeners)
    this.routingError = null
    let reloaded = false
    if (ready && (changed || options.forceReload)) {
      try {
        await this.core.writeConfig(parsed.data, this.core.mode)
        await this.core.reloadConfig()
        reloaded = true
      } catch (error) {
        this.log(`routing hot reload failed: ${errorText(error)}`)
        if (options.allowRestart === false) {
          const message = `分流配置热加载失败：${errorText(error)}`
          this.routingError = message
          throw new Error(message)
        }
        try {
          await this.reload()
          this.routingError = null
          return { changed: true, applied: true, reloaded: true, restarted: true, listeners: this.core.listeners || [], nodes: prep.nodes, groups: prep.groups, groupNodes: prep.groupNodes, desired: prep.desired }
        } catch (fallbackError) {
          const message = `分流配置应用失败：${errorText(fallbackError)}`
          this.routingError = message
          throw new Error(message)
        }
      }
    }
    return { changed, applied: true, reloaded, listeners: prep.listeners, nodes: prep.nodes, groups: prep.groups, groupNodes: prep.groupNodes, desired: prep.desired }
  }

  async routingSnapshot() {
    const profile = this.activeProfile()
    let nodes = null
    let groups = null
    let groupNodes = {}
    let profileError = ''
    if (profile) {
      try {
        const parsed = this.parseProfile(await this.readProfileText(profile))
        const targets = routingProfileTargets(parsed.data)
        nodes = targets.nodes
        groups = targets.groups
        groupNodes = routingGroupNodes(parsed.data)
      } catch (error) { profileError = errorText(error) }
    }
    let snap
    try {
      snap = this.routing.snapshot({ nodes: nodes ?? undefined, groups: groups ?? undefined, groupNodes: profile ? groupNodes : undefined })
    } catch (error) {
      snap = {
        providers: [], ports: {}, desiredNodes: [], listeners: [], nodes: [], groups: [], groupNodes: {}, nodesKnown: false,
        missing: [], providersError: '', settingsError: '',
      }
      profileError = profileError || errorText(error)
    }
    return {
      ...snap,
      groupNodes,
      coreRunning: Boolean(this.core?.running),
      coreReady: Boolean(this.core?.running && this.core.ready),
      profileError,
      error: this.routingError || '',
      activeProfileId: this.state.activeProfileId,
      activeProfileName: profile?.name ?? null,
    }
  }

  /**
   * Called once a core is ready (fresh start or attach): make sure the core
   * carries the listeners for the recorded node choices, then re-apply the
   * node bindings that were suspended while no core was available. Never
   * throws: a routing problem must not abort the core itself.
   */
  async resumeRouting() {
    if (!this.core?.running || !this.core.ready) return { resumed: false }
    try {
      const applied = await this.applyRouting({ forceReload: true, allowRestart: false })
      if (applied.applied === false) {
        this.routingError = applied.error || '分流配置不可用'
        return { resumed: false }
      }
      const resumed = await this.routing.resumeNodeBindings(applied.nodes ?? null, { groups: applied.groups ?? null, groupNodes: applied.groupNodes ?? null })
      if (resumed.changed) this.log(`routing resumed providers=${resumed.providers} models=${resumed.models}`)
      if (!this.routingError) this.routingError = null
      return { resumed: resumed.changed, ...resumed }
    } catch (error) {
      this.routingError = `分流绑定应用失败：${errorText(error)}`
      this.log(this.routingError)
      return { resumed: false, error: this.routingError }
    }
  }

  async setRoutingChoice(kind, input = {}) {
    const choice = typeof input.choice === 'string' ? input.choice : ''
    const payload = {
      id: typeof input.id === 'string' ? input.id : undefined,
      providerId: typeof input.providerId === 'string' ? input.providerId : undefined,
      model: typeof input.model === 'string' ? input.model : undefined,
      choice,
      group: typeof input.group === 'string' ? input.group : '',
      node: typeof input.node === 'string' ? input.node : '',
    }
    if (choice === 'node' || choice === 'group') {
      const profile = this.activeProfile()
      if (!profile) throw new Error('尚未选择配置')
      let parsedData
      try { parsedData = this.parseProfile(await this.readProfileText(profile)).data }
      catch (error) { throw new Error(`分流配置读取失败：${errorText(error)}`) }
      const { nodes, groups } = routingProfileTargets(parsedData)
      if (nodes === null) throw new Error('当前配置的节点来自 proxy-providers，无法按分组或节点名绑定；请改用直连/全局或内联节点配置')
      if (!payload.group) throw new Error('请先选择一级分组')
      if (!groups.includes(payload.group)) throw new Error(`分组不在当前配置中：${payload.group}`)
      const groupObj = Array.isArray(parsedData?.['proxy-groups'])
        ? parsedData['proxy-groups'].find((item) => item && item.name === payload.group)
        : null
      if (choice === 'group' && payload.node) throw new Error('仅绑定分组时不需要二级节点')
      if (choice === 'node') {
        if (!payload.node) throw new Error('请选择要绑定的节点')
        const allowed = groupObj ? (Array.isArray(groupObj.proxies) ? groupObj.proxies : []) : null
        if (allowed && !allowed.includes(payload.node)) throw new Error(`节点不在分组 ${payload.group} 中：${payload.node}`)
        else if (!allowed && !nodes.includes(payload.node)) throw new Error(`节点不在当前配置中：${payload.node}`)
      }
    }
    const ready = Boolean(this.core?.running && this.core.ready)
    const reservedPorts = this.reservedRoutingPorts([this.core?.mixedPort, this.core?.controllerPort])
    const set = () => kind === 'provider' ? this.routing.setProvider(payload) : this.routing.setModel(payload)
    const currentEntry = () => {
      const state = this.routing.readState()
      return kind === 'provider' ? state.providers[payload.id] : state.models[`${payload.providerId}/${payload.model}`]
    }
    if ((choice === 'node' || choice === 'group') && ready) {
      // Two phases: first record the choice without touching Magpie's value,
      // open the loopback listener, and only then point Magpie at the port.
      payload.coreRunning = false
      payload.reservedPorts = reservedPorts
      const pending = await set()
      try {
        const applied = await this.applyRouting({ forceReload: true })
        if (applied.applied === false) throw new Error(applied.error || '分流配置读取失败')
        const resumed = await this.routing.resumeNodeBindings(applied.nodes ?? null, { groups: applied.groups ?? null, groupNodes: applied.groupNodes ?? null })
        this.routingError = null
        const entry = currentEntry()
        return {
          ...pending,
          suspended: Boolean(entry?.suspended),
          pendingReason: entry?.pendingReason ?? null,
          resumed: resumed.changed,
          listeners: applied.listeners,
        }
      } catch (error) {
        // Listener could not be opened: drop the pending choice so Magpie
        // keeps its original value instead of a dead loopback port.
        try {
          const revert = { ...payload, choice: 'default', node: '', group: '' }
          if (kind === 'provider') await this.routing.setProvider(revert)
          else await this.routing.setModel(revert)
        } catch (revertError) { this.log(`routing rollback failed: ${errorText(revertError)}`) }
        try { await this.applyRouting({ forceReload: true, allowRestart: false }) } catch (cleanupError) {
          this.log(`routing cleanup failed: ${errorText(cleanupError)}`)
        }
        this.routingError = `分流配置应用失败：${errorText(error)}`
        throw error
      }
    }
    payload.coreRunning = ready
    payload.reservedPorts = reservedPorts
    const result = await set()
    if (ready) {
      try {
        await this.applyRouting()
      } catch (error) {
        this.routingError = `分流配置应用失败：${errorText(error)}`
        throw error
      }
    } else {
      try { await this.applyRouting() } catch (error) { this.log(`routing cache update failed: ${errorText(error)}`) }
    }
    return result
  }

  async ensureRunning() {
    if (this.disposed) throw new Error('插件已卸载')
    if (this.starting) return await this.ready
    if (this.core?.running) {
      if (!this.core.ready) await this.core.waitForApi(30000)
      await this.syncMagpieProxy()
      await this.resumeRouting()
      return this.status()
    }
    // Attach to a core already started by another Magpie plugin host instance
    // instead of spawning a second mihomo on the next free port.
    const shared = this.readCoreInfo()
    if (shared && pidAlive(shared.pid)) {
      try {
        const info = await this.core.attach(shared.mixedPort, shared.controllerPort, shared.secret, shared.configPath || null)
        this.proxyInfo = info
        this.startedAt = shared.startedAt || Date.now()
        await this.syncMagpieProxy()
        this.log(`attached to existing core pid=${shared.pid} mixed=${info.mixedPort}`)
        await this.resumeRouting()
        return this.status()
      } catch (error) {
        this.log(`attach failed: ${errorText(error)}`)
      }
    }
    const profile = this.activeProfile()
    if (!profile) throw new Error('尚未导入配置，请先在"配置"中添加订阅或粘贴 YAML')
    this.starting = true
    this.lastError = null
    this.ready = (async () => {
      try {
        const text = await this.readProfileText(profile)
        const parsed = this.parseProfile(text)
        const settings = this.settings()
        try {
          await this.prepareRouting(parsed)
        } catch (error) {
          this.routingError = `分流端口分配失败：${errorText(error)}`
          throw error
        }
        const info = await this.core.start(parsed.data, {
          mode: settings.mode,
          delayTestUrl: settings.delayTestUrl,
        })
        this.proxyInfo = info
        this.startedAt = Date.now()
        try { fs.writeFileSync(path.join(this.dataDir, 'core.pid'), String(this.core.child?.pid ?? '')) } catch {}
        this.writeCoreInfo()
        await this.syncMagpieProxy()
        this.log(`core running mixed=${info.mixedPort} controller=${info.controllerPort}`)
        await this.resumeRouting()
        return this.status()
      } catch (error) {
        this.lastError = errorText(error)
        this.log(`start failed: ${this.lastError}`)
        await this.stopCore({ keepError: true })
        throw error
      } finally {
        this.starting = false
      }
    })()
    return await this.ready
  }

  async stopCore(options = {}) {
    try {
      const suspended = await this.routing.suspendNodeBindings()
      if (suspended.changed) this.log(`routing suspended providers=${suspended.providers} models=${suspended.models}`)
    } catch (error) {
      this.log(`routing suspend failed: ${errorText(error)}`)
    }
    if (this.settings().takeOverMagpie) {
      try { restoreProxy(this.proxyBackup); this.saveProxyBackup() } catch {}
    }
    // Kill whichever process owns the shared core (this host may have attached
    // to it rather than spawned it).
    const shared = this.readCoreInfo()
    if (shared && pidAlive(shared.pid)) {
      try { process.kill(shared.pid, 'SIGKILL') } catch {}
    }
    if (this.core?.child) {
      try { await this.core.stop() } catch (error) { this.log(`stop failed: ${errorText(error)}`) }
    } else if (this.core) {
      this.core.running = false
      this.core.ready = false
      this.core.child = null
      this.core._stopTraffic?.()
    }
    try { fs.writeFileSync(path.join(this.dataDir, 'core.pid'), '') } catch {}
    this.clearCoreInfo()
    this.proxyInfo = { mixedPort: null, controllerPort: null, version: null }
    this.startedAt = 0
    if (this.core) this.core.listeners = []
    if (!options.keepError) this.lastError = null
  }

  async handleCoreExit() {
    try {
      const suspended = await this.routing.suspendNodeBindings()
      if (suspended.changed) this.log(`routing suspended after core exit providers=${suspended.providers} models=${suspended.models}`)
    } catch (error) {
      this.log(`routing suspend failed: ${errorText(error)}`)
    }
    if (this.core) this.core.listeners = []
    const shared = this.readCoreInfo()
    if (shared && (!this.core?.child || shared.pid === this.core.child.pid)) {
      try { fs.writeFileSync(path.join(this.dataDir, 'core.pid'), '') } catch {}
      this.clearCoreInfo()
    }
    this.proxyInfo = { mixedPort: null, controllerPort: null, version: null }
    this.startedAt = 0
    try { restoreProxy(this.proxyBackup); this.saveProxyBackup() } catch {}
    if (!this.disposed) this.lastError = 'mihomo 核心已退出'
  }

  async syncMagpieProxy() {
    const settings = this.settings()
    const should = Boolean(this.core?.running && this.core.ready && settings.takeOverMagpie)
    if (!should) return
    try {
      const url = `http://127.0.0.1:${this.core.mixedPort}`
      const result = activateProxy(url, this.proxyBackup)
      this.saveProxyBackup()
      this.log(`Magpie proxy -> ${url} (saved previous: ${result.saved || '<empty>'})`)
    } catch (error) {
      this.lastError = `Magpie 代理设置失败：${errorText(error)}`
      this.log(this.lastError)
    }
  }

  async dispose() {
    this.disposed = true
    try {
      const restored = await this.routing.restoreAll({ force: false })
      if (restored.restored > 0) this.log(`routing restored on dispose: ${restored.restored}`)
    } catch (error) { this.log(`routing restore failed: ${errorText(error)}`) }
    try { restoreProxy(this.proxyBackup); this.saveProxyBackup() } catch {}
    try { await this.core?.dispose() } catch {}
    if (this.loaded) { try { await this.saveState() } catch {} }
  }

  parseProfile(text) {
    let data
    try { data = parseYaml(text) } catch (error) { throw new Error(`YAML 解析失败：${errorText(error)}`) }
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('配置必须是一个 YAML 对象')
    const proxies = Array.isArray(data.proxies) ? data.proxies : []
    const providers = data['proxy-providers'] && typeof data['proxy-providers'] === 'object' ? data['proxy-providers'] : null
    const groups = Array.isArray(data['proxy-groups']) ? data['proxy-groups'] : []
    if (proxies.length === 0 && !providers && groups.length === 0) throw new Error('配置中没有 proxies / proxy-providers / proxy-groups')
    const names = new Set()
    for (const proxy of proxies) {
      if (!proxy || typeof proxy !== 'object' || typeof proxy.name !== 'string' || !proxy.name.trim()) throw new Error('proxies 中存在缺少 name 的节点')
      if (names.has(proxy.name)) throw new Error(`节点名称重复：${proxy.name}`)
      names.add(proxy.name)
    }
    return { data, proxyCount: proxies.length, providerCount: providers ? Object.keys(providers).length : 0, groupCount: groups.length }
  }

  async fetchSubscription(url) {
    let parsed
    try { parsed = new URL(url) } catch { throw new Error('订阅链接格式不正确') }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('订阅链接必须是 http(s)')
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 30000)
    try {
      const response = await fetch(parsed, {
        signal: controller.signal,
        redirect: 'follow',
        headers: {
          'user-agent': 'Magpie-FlClash/1.0',
          'accept': 'text/yaml, application/yaml, text/plain, */*',
        },
      })
      if (!response.ok) throw new Error(`订阅下载失败：HTTP ${response.status}`)
      const text = await response.text()
      if (!text.trim()) throw new Error('订阅返回了空内容')
      if (/^\s*</.test(text)) throw new Error('订阅返回了 HTML 页面，请检查链接是否需要登录或已失效')
      return maybeDecodeBase64(text) ?? text
    } catch (error) {
      if (error?.name === 'AbortError') throw new Error('订阅下载超时（30 秒）')
      throw error
    } finally { clearTimeout(timer) }
  }

  async addProfile(input = {}) {
    const name = cleanName(input.name)
    const content = typeof input.content === 'string' ? input.content.trim() : ''
    const url = typeof input.url === 'string' ? input.url.trim() : ''
    if (!content && !url) throw new Error('请填写订阅链接或粘贴 YAML 配置')
    let text = content
    let type = 'file'
    let sourceUrl = null
    if (url) { text = await this.fetchSubscription(url); type = 'url'; sourceUrl = url }
    const parsed = this.parseProfile(text)
    const profile = {
      id: crypto.randomUUID(),
      name: name || (sourceUrl ? new URL(sourceUrl).hostname : `配置 ${this.state.profiles.length + 1}`),
      type, url: sourceUrl, createdAt: Date.now(), updatedAt: Date.now(),
      proxyCount: parsed.proxyCount, groupCount: parsed.groupCount,
    }
    await fsp.writeFile(this.profilePath(profile), text, 'utf8')
    this.state.profiles.push(profile)
    this.state.activeProfileId = profile.id
    await this.saveState()
    if (this.core?.running || this.starting) await this.reload()
    else if (this.settings().autoStart) this.ensureRunning().catch((error) => { this.lastError = errorText(error) })
    return { profile: publicProfile(profile), activeId: this.state.activeProfileId }
  }

  async updateProfile(input = {}) {
    const profile = this.state.profiles.find((item) => item.id === input.id)
    if (!profile) throw new Error('配置不存在')
    let text
    if (typeof input.content === 'string' && input.content.trim()) text = input.content.trim()
    else if (profile.type === 'url' && profile.url) text = await this.fetchSubscription(profile.url)
    else throw new Error('没有可更新的内容')
    const parsed = this.parseProfile(text)
    await fsp.writeFile(this.profilePath(profile), text, 'utf8')
    profile.updatedAt = Date.now()
    profile.proxyCount = parsed.proxyCount
    profile.groupCount = parsed.groupCount
    if (typeof input.name === 'string' && input.name.trim()) profile.name = cleanName(input.name)
    await this.saveState()
    if (profile.id === this.state.activeProfileId && this.core?.running) await this.reload()
    return { profile: publicProfile(profile) }
  }

  async deleteProfile(input = {}) {
    const index = this.state.profiles.findIndex((item) => item.id === input.id)
    if (index < 0) throw new Error('配置不存在')
    const [profile] = this.state.profiles.splice(index, 1)
    try { await fsp.unlink(this.profilePath(profile)) } catch {}
    if (this.state.activeProfileId === profile.id) { await this.stopCore(); this.state.activeProfileId = null }
    await this.saveState()
    return { activeId: this.state.activeProfileId }
  }

  async activateProfile(input = {}) {
    const profile = this.state.profiles.find((item) => item.id === input.id)
    if (!profile) throw new Error('配置不存在')
    this.state.activeProfileId = profile.id
    await this.saveState()
    if (this.core?.running) await this.reload()
    else if (this.settings().autoStart) this.ensureRunning().catch((error) => { this.lastError = errorText(error) })
    return { activeId: profile.id }
  }

  async reload() {
    if (this.starting && this.ready) { try { await this.ready } catch {} }
    const previous = this.reloadChain
    let release
    this.reloadChain = new Promise((resolve) => { release = resolve })
    await previous
    try {
      if (!this.core?.running && !this.starting) {
        if (this.settings().autoStart) await this.ensureRunning()
        return this.status()
      }
      await this.stopCore({ keepError: true })
      return await this.ensureRunning()
    } finally { release() }
  }

  async updateSettings(input = {}) {
    const next = { ...this.state.settings }
    if (typeof input.autoStart === 'boolean') next.autoStart = input.autoStart
    if (typeof input.takeOverMagpie === 'boolean') next.takeOverMagpie = input.takeOverMagpie
    if (typeof input.mode === 'string' && ['rule', 'global', 'direct'].includes(input.mode)) next.mode = input.mode
    if (typeof input.delayTestUrl === 'string' && /^https?:\/\//.test(input.delayTestUrl)) next.delayTestUrl = input.delayTestUrl
    this.state.settings = next
    this.core.delayTestUrl = next.delayTestUrl
    await this.saveState()
    if (this.core.running) {
      if (next.mode !== this.core.mode) await this.core.setMode(next.mode)
      if (next.takeOverMagpie) await this.syncMagpieProxy()
      else { restoreProxy(this.proxyBackup); this.saveProxyBackup() }
    } else if (next.autoStart && this.state.activeProfileId) {
      this.ensureRunning().catch((error) => { this.lastError = errorText(error) })
    }
    return this.status()
  }

  async status() {
    const settings = this.settings()
    const profile = this.activeProfile()
    const running = Boolean(this.core?.running)
    return {
      running,
      ready: Boolean(this.core?.ready),
      starting: Boolean(running ? !this.core?.ready : this.starting),
      coreVersion: this.proxyInfo.version,
      mixedPort: running ? this.core.mixedPort : null,
      controllerPort: running ? this.core.controllerPort : null,
      mode: this.core?.mode ?? settings.mode,
      autoStart: settings.autoStart,
      takeOverMagpie: settings.takeOverMagpie,
      magpieProxy: currentProxy(),
      delayTestUrl: settings.delayTestUrl,
      activeProfileId: this.state.activeProfileId,
      activeProfileName: profile?.name ?? null,
      profilesCount: this.state.profiles.length,
      uptimeMs: running && this.startedAt ? Date.now() - this.startedAt : 0,
      up: this.core?.stats.up ?? 0,
      down: this.core?.stats.down ?? 0,
      upTotal: this.core?.stats.upTotal ?? 0,
      downTotal: this.core?.stats.downTotal ?? 0,
      lastError: this.lastError,
      platform: process.platform,
      dataDir: this.dataDir,
      currentNode: running && this.core?.ready ? await this.core.currentNode().catch(() => null) : null,
      logs: this.core?.tail(30) ?? this.logLines.slice(-30),
    }
  }

  async dispatch(action, payload = {}) {
    switch (action) {
      case 'status': return await this.status()
      case 'profiles.list': return {
        activeId: this.state.activeProfileId,
        profiles: this.state.profiles.map((profile) => publicProfile(profile, this.state.activeProfileId)),
      }
      case 'profiles.read': {
        const profile = this.state.profiles.find((item) => item.id === payload.id)
        if (!profile) throw new Error('配置不存在')
        return { profile: publicProfile(profile, this.state.activeProfileId), content: await this.readProfileText(profile) }
      }
      case 'profiles.add': return await this.addProfile(payload)
      case 'profiles.update': return await this.updateProfile(payload)
      case 'profiles.delete': return await this.deleteProfile(payload)
      case 'profiles.activate': return await this.activateProfile(payload)
      case 'core.start': await this.ensureRunning(); return await this.status()
      case 'core.stop': await this.stopCore(); return await this.status()
      case 'core.restart': await this.reload(); return await this.status()
      case 'settings.update': return await this.updateSettings(payload)
      case 'routing.get': return await this.routingSnapshot()
      case 'routing.setProvider': return await this.setRoutingChoice('provider', payload)
      case 'routing.setModel': return await this.setRoutingChoice('model', payload)
      case 'routing.restore': {
        const result = await this.routing.restoreAll({ force: true })
        try {
          const applied = await this.applyRouting({ forceReload: true })
          if (applied.applied !== false) this.routingError = null
        } catch (error) { this.log(`routing reload after restore failed: ${errorText(error)}`) }
        return result
      }
      case 'proxies.list': {
        if (!this.core?.running) return { running: false, groups: [], mode: this.settings().mode, delayTestUrl: this.settings().delayTestUrl }
        if (!this.core.ready) return { running: true, starting: true, groups: [], mode: this.settings().mode, delayTestUrl: this.settings().delayTestUrl }
        try { return { running: true, ...(await this.core.snapshotProxies()) } }
        catch (error) { return { running: true, groups: [], mode: this.settings().mode, delayTestUrl: this.settings().delayTestUrl, error: errorText(error) } }
      }
      case 'proxies.select': {
        if (!this.core?.running || !this.core.ready) throw new Error('核心正在启动，请稍候')
        if (!payload.group || !payload.name) throw new Error('缺少分组或节点')
        await this.core.select(String(payload.group), String(payload.name))
        return { running: true, ...(await this.core.snapshotProxies()) }
      }
      case 'proxies.test': {
        if (!this.core?.running || !this.core.ready) throw new Error('核心正在启动，请稍候')
        const delay = await this.core.testNode(String(payload.name), Number(payload.timeout) || 5000)
        return { name: payload.name, delay }
      }
      case 'proxies.testAll': {
        if (!this.core?.running || !this.core.ready) throw new Error('核心正在启动，请稍候')
        const groups = Array.isArray(payload.groups) ? payload.groups.map(String)
          : typeof payload.group === 'string' && payload.group ? [payload.group] : undefined
        const result = await this.core.testAll(groups)
        return { running: true, ...(await this.core.snapshotProxies()), results: result.results, errors: result.errors }
      }
      case 'logs': return { logs: this.core?.tail(120) ?? this.logLines.slice(-120) }
      default: throw new Error(`未知操作：${action}`)
    }
  }

  async handleRpc(payload) {
    try {
      if (!payload || typeof payload.action !== 'string') throw new Error('缺少 action')
      return { ok: true, value: await this.dispatch(payload.action, payload) }
    } catch (error) {
      return { ok: false, error: { code: 'magpie-flclash/error', message: errorText(error) } }
    }
  }
}

function pidAlive(pid) {
  if (!pid || !Number.isInteger(pid)) return false
  try { process.kill(pid, 0); return true } catch (error) { return error?.code === 'EPERM' }
}

/**
 * First-level selectable groups and second-level node names from the active
 * profile. Inline `proxies` / `proxy-groups` only; when the profile relies
 * solely on `proxy-providers` the names are not known ahead of time, so null
 * is returned (unknown, not empty).
 */
function routingProfileTargets(data) {
  if (!data || typeof data !== 'object') return { nodes: null, groups: null }
  const proxies = Array.isArray(data.proxies) ? data.proxies : []
  const providerGroups = Array.isArray(data['proxy-groups']) ? data['proxy-groups'] : []
  const providers = data['proxy-providers']
  const hasProviders = Boolean(providers && typeof providers === 'object' && !Array.isArray(providers) && Object.keys(providers).length > 0)
  if (proxies.length === 0 && providerGroups.length === 0 && hasProviders) return { nodes: null, groups: null }
  const names = []
  const seen = new Set()
  for (const proxy of proxies) {
    if (!proxy || typeof proxy !== 'object' || typeof proxy.name !== 'string' || !proxy.name) continue
    if (seen.has(proxy.name)) continue
    seen.add(proxy.name)
    names.push(proxy.name)
  }
  const groups = []
  const seenGroups = new Set()
  for (const group of providerGroups) {
    if (!group || typeof group !== 'object' || typeof group.name !== 'string' || !group.name) continue
    if (seenGroups.has(group.name)) continue
    seenGroups.add(group.name)
    groups.push(group.name)
  }
  return { nodes: names, groups }
}

/** Second-level node choices under each first-level group. */
function routingGroupNodes(data) {
  const out = {}
  const groups = Array.isArray(data?.['proxy-groups']) ? data['proxy-groups'] : []
  for (const group of groups) {
    if (!group || typeof group !== 'object' || typeof group.name !== 'string' || !group.name) continue
    const proxies = Array.isArray(group.proxies) ? group.proxies : []
    out[group.name] = [...new Set(proxies.filter((name) => typeof name === 'string' && name))]
  }
  return out
}

function pickSettings(config) {
  const out = {}
  if (typeof config.autoStart === 'boolean') out.autoStart = config.autoStart
  if (typeof config.takeOverMagpie === 'boolean') out.takeOverMagpie = config.takeOverMagpie
  if (typeof config.mode === 'string' && ['rule', 'global', 'direct'].includes(config.mode)) out.mode = config.mode
  if (typeof config.delayTestUrl === 'string' && /^https?:\/\//.test(config.delayTestUrl)) out.delayTestUrl = config.delayTestUrl
  return out
}
function isProfileRecord(value) { return Boolean(value && typeof value === 'object' && typeof value.id === 'string' && typeof value.name === 'string') }
function publicProfile(profile, activeId) {
  return { id: profile.id, name: profile.name, type: profile.type === 'url' ? 'url' : 'file', url: profile.url ?? null, createdAt: profile.createdAt ?? null, updatedAt: profile.updatedAt ?? null, proxyCount: profile.proxyCount ?? 0, groupCount: profile.groupCount ?? 0, active: profile.id === activeId }
}
function cleanName(value) { return typeof value !== 'string' ? '' : value.replace(/[\u0000-\u001f]/g, '').trim().slice(0, PROFILE_NAME_LIMIT) }
function errorText(error) { return String(error?.message ?? error ?? 'unknown error') }
function maybeDecodeBase64(text) {
  const trimmed = text.trim()
  if (!/^[A-Za-z0-9+/=\s]+$/.test(trimmed) || trimmed.length < 40) return undefined
  try {
    const decoded = Buffer.from(trimmed.replace(/\s+/g, ''), 'base64').toString('utf8')
    if (!decoded.includes(':') || !/(proxies|proxy-groups|proxy-providers)\s*:/.test(decoded)) return undefined
    return decoded
  } catch { return undefined }
}
