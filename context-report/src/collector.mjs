import {watch} from 'node:fs'
import {stat} from 'node:fs/promises'
import {dirname, basename} from 'node:path'
import {launchIdentity, nativeKey, providerFamily} from './provider-identity.mjs'
import {resolveProject} from './workspace.mjs'

const MAX_WATCHES = 64
const QUEUE_LIMIT = 96
const FALLBACK_MS = 45_000
const time = value => typeof value === 'string' ? Date.parse(value) : value
const keyOf = source => source.key ?? source.path
const boundarySignature = events => (events ?? []).map(e => [e.id,e.nextNativeId]).flat().join('|')
const checkpointFields = ['offset','line','generation','seenSize','mtime','scanned','lastHook','decoderVersion','watchSize','watchMtime','nativeBoundaries']
const descriptor = source => Object.fromEntries(Object.entries(source).filter(([k]) =>
  ['key','path','provider','nativeId','workspaceId','kind','format','watchFile','parentNativeId','surface','accountHome','cwd','schema'].includes(k)))

export class Collector {
  constructor({orca, index, providers, native, notify}) {
    Object.assign(this, {orca, index, providers, native, notify})
    this.version = 0
    this.watches = new Map()
    this.resetState()
  }
  resetState() {
    this.controller?.abort()
    for (const handle of this.watches.values()) handle.close()
    this.watches.clear()
    for (const timer of ['drainTimer','metaTimer','discoveryTimer','fallbackTimer','noticeTimer']) {
      clearTimeout(this[timer])
      this[timer] = null
    }
    this.scope = null
    this.controller = new AbortController()
    this.refreshAt = this.discoveryAt = 0
    this.inventory = ''
    this.backfill = null
    this.sources = new Map()
    this.queue = new Map()
    this.toCheck = 0
    this.hints = new Map()
    this.terminals = new Map()
    this.hostAliases = new Map()
    this.observed = new Set()
    this.available = new Set()
    this.missing = new Set()
    this.activeIds = new Set()
    this.problems = new Set()
    this.stats = {bytesRead:0, recordsSkipped:0, recordsRead:0, lastUpdate:null, indexing:false, queueDepth:0, sources:0}
    this.discoveryPending = false
    this.busy = false
    this.discovering = false
    this.partialHistory = false
    this.historySequence = 0
  }
  close() {
    this.version++
    this.closed = true
    this.resetState()
    this.native.reset()
  }
  changed() {
    if (this.noticeTimer) return
    this.noticeTimer = setTimeout(() => {
      this.noticeTimer = null
      if (!this.closed) this.notify(this.scope?.id ?? null)
    }, 220)
  }
  async refreshScope() {
    const ticket = this.scopeTicket = (this.scopeTicket ?? 0) + 1
    try {
      const [context, workspaces, projects] = await Promise.all([
        this.orca.host.call('workspace.readContext'), this.orca.host.call('workspace.list'), this.orca.host.call('project.list')
      ])
      if (this.closed || ticket !== this.scopeTicket) return
      const next = resolveProject(context, workspaces, projects)
      const different = next?.id !== this.scope?.id
      const membershipChanged = next?.workspaces.map(w => w.id).sort().join('\n') !==
        this.scope?.workspaces.map(w => w.id).sort().join('\n')
      if (different) {
        this.version++
        this.resetState()
        this.noticeTimer = null
        this.native.reset()
      }
      this.scope = next
      if (different || membershipChanged || !next) {
        await this.providers.setActiveWorkspaces(next?.workspaces ?? []).catch(() => {
          this.problems.add('Дополнительный наблюдатель агента недоступен.')
        })
      }
      if (ticket !== this.scopeTicket || this.closed) return
      if (!next) { this.changed(); return }
      if (different) {
        for (const cp of this.index.listCheckpoints(next.id)) {
          if (cp.source?.path && cp.source?.workspaceId) this.remember(cp.source, false)
        }
        this.fallback(this.version)
      }
      if (next.partial) this.problems.add('Список проектов или рабочих областей получен частично.')
      if (different || membershipChanged) await this.refreshMetadata()
      else this.scheduleMetadata()
      this.changed()
    } catch {
      if (ticket !== this.scopeTicket || this.closed) return
      this.version++
      this.resetState()
      this.noticeTimer = null
      this.native.reset()
      this.problems.add('Orca не передала рабочую область.')
      this.changed()
      this.metaTimer = setTimeout(() => void this.refreshScope(), 5_000)
    }
  }
  scheduleMetadata() {
    if (!this.scope || this.metaTimer) return
    this.metaTimer = setTimeout(() => {
      this.metaTimer = null
      void this.refreshMetadata().catch(() => {
        this.partialHistory = true
        this.changed()
      })
    }, Math.max(450, this.refreshAt + 8_000 - Date.now()))
  }
  async refreshMetadata() {
    if (!this.scope || this.closed) return
    const scope = this.scope, version = this.version, seq = ++this.historySequence
    const valid = () => this.version === version && this.historySequence === seq && !this.closed
    this.refreshAt = Date.now()
    const native = this.native.snapshot(scope.workspaces)
    if (this.native.unavailable) this.problems.add('Формат журнала встроенных чатов Orca недоступен.')
    this.hints.clear()
    this.hostAliases.clear()
    this.terminals.clear()
    this.activeIds.clear()
    this.partialHistory = false
    const byWorkspace = new Map(scope.workspaces.map(w => [w.id,w]))
    const save = row => {
      const workspace = byWorkspace.get(row.workspaceId)
      if (!workspace || !row.provider || !row.nativeId) return
      const key = nativeKey(row.provider,row.nativeId)
      const old = this.hints.get(key)
      const combined = {...old,...row, id:row.nativeId, projectId:scope.id,hostId:'local',workspaceName:workspace.name}
      Object.assign(combined,launchIdentity(old,row))
      if (old && old.surface === combined.surface && old.workspaceId !== row.workspaceId) {
        combined.workspaceId = old.workspaceId
        combined.workspaceName = old.workspaceName
      }
      combined.active = Boolean(old?.active || row.active)
      this.index.recordSession(combined)
      this.hints.set(key,combined)
      this.observed.add(row.provider)
      if (row.active) this.activeIds.add(key)
    }
    for (const r of native) {
      if (!r.placeholder) this.index.forgetEmptySession?.(scope.id,r.provider,r.hostSessionId)
      save(r)
      if (r.current) this.hostAliases.set(r.hostSessionId,r)
    }
    for (const w of [scope.workspace,...scope.workspaces.filter(s => s.id !== scope.workspace.id)]) {
      const [history,active] = await Promise.allSettled([
        this.orca.host.call('agent.listSessions',{workspaceId:w.id,limit:200}),
        this.orca.host.call('agents.list',{workspaceId:w.id})
      ])
      if (!valid()) return
      if (history.status === 'fulfilled') {
        this.partialHistory ||= Boolean(history.value.truncated)
        for (const h of history.value.sessions) {
          if (h.workspaceId !== w.id || (h.hostId && h.hostId !== 'local')) continue
          const hint = this.hostAliases.get(h.sessionId)
          const binding = providerFamily(hint?.provider) === providerFamily(h.agent) ? hint : null
          // Orca uses zero for history without a usage report. Keep the
          // number unknown until a provider actually reports a zero.
          save({provider:binding?.provider ?? h.agent, nativeId:binding?.nativeId ?? h.sessionId, workspaceId:w.id,
            startedAt:h.createdAt,updatedAt:h.updatedAt,totalTokens:h.totalTokens > 0 ? h.totalTokens : undefined,
            active:h.running,surface:binding ? 'native' : 'history'})
        }
      } else this.partialHistory = true
      if (active.status === 'fulfilled') for (const a of active.value.agents) {
        if (!a.sessionId || !a.agent) continue
        const hint = this.hostAliases.get(a.sessionId)
        const bound = providerFamily(hint?.provider) === providerFamily(a.agent) ? hint : null
        const r = {provider:bound?.provider ?? a.agent, nativeId:bound?.nativeId ?? a.sessionId,workspaceId:w.id,active:true,surface:bound ? 'native':'terminal'}
        save(r)
        if (a.terminalId) this.terminals.set(a.terminalId,r)
      }
    }
    if (!valid()) return
    const inventory = JSON.stringify([scope.workspaces.map(w => [w.id,w.path]),[...this.hints.keys()].sort()])
    if (this.inventory !== inventory) {
      this.inventory = inventory
      this.discoverSoon(true)
    } else {
      this.nativeOnly()
      for (const s of this.sources.values()) {
        if (this.activeIds.has(nativeKey(s.provider,s.nativeId))) this.enqueue(s,true)
      }
    }
    this.changed()
  }
  agentEvent(event) {
    if (!this.scope?.workspaces.some(w => w.id === (event.workspaceListId ?? event.workspaceId))) return
    if (event.sessionId) for (const source of this.sources.values()) {
      if (source.nativeId === event.sessionId || source.nativeId === this.hostAliases.get(event.sessionId)?.nativeId) this.enqueue(source, true)
    }
    this.scheduleMetadata()
  }
  observe(event) {
    const who = this.terminals.get(event.terminalId)
    if (!who || !this.scope || providerFamily(who.provider) !== providerFamily(event.agent) || !event.callId) return
    if (event.workspaceId && who.workspaceId !== event.workspaceId) return
    const tool = /^[\w.:-]{1,160}$/.test(event.tool ?? '') ? event.tool : 'tool'
    // Tool completion is evidence, not a model invocation. Raw input/output
    // are available only through verified provider locators.
    this.index.ingest({...who,projectId:this.scope.id,hostId:'local'}, [
      {type:'observation',id:'orca-tool:'+event.callId,at:Date.now(),operation:tool}
    ])
    this.changed()
  }
  discoverSoon(immediate = false) {
    if (!this.scope) return
    if (this.discovering) { this.discoveryPending = true; return }
    if (this.discoveryTimer && !immediate) return
    clearTimeout(this.discoveryTimer)
    this.discoveryTimer = setTimeout(() => {
      this.discoveryTimer = null
      void this.discover()
    }, immediate ? 10 : Math.max(250, this.discoveryAt + 12_000 - Date.now()))
  }
  watchDirectory(path, watchDiscovery = false) {
    if (!path || this.watches.has(path) || this.watches.size >= MAX_WATCHES) return
    const version = this.version
    try {
      const watcher = watch(path,{persistent:false}, (event,name) => {
        if (version !== this.version) return
        let matched = false
        for (const s of this.sources.values()) {
          const p = s.watchFile || s.path
          if ((p === path || dirname(p) === path && (!name || basename(p) === String(name))) ||
              (s.path === path || dirname(s.path) === path && (!name || basename(s.path) === String(name)))) {
            matched = true
            this.enqueue(s, this.activeIds.has(nativeKey(s.provider,s.nativeId)))
          }
        }
        if (!matched && (event === 'rename' || watchDiscovery)) this.discoverSoon()
      })
      watcher.on('error', () => { watcher.close(); this.watches.delete(path) })
      this.watches.set(path,watcher)
    } catch { /* bounded stat fallback covers missing/replaced directories */ }
  }
  async discover() {
    if (!this.scope || this.discovering) return
    const version = this.version, scope = this.scope
    this.discovering = true
    this.discoveryAt = Date.now()
    let complete = false
    try {
      const options = {workspaces:scope.workspaces, sessions:[...this.hints.values()], signal:this.controller.signal}
      for (const p of await this.providers.watchPaths(options)) {
        if (version !== this.version) return
        this.watchDirectory(p,true)
      }
      for await (const s of this.providers.discover(options)) {
        if (version !== this.version) return
        if (!scope.workspaces.some(w => w.id === s.workspaceId)) continue
        this.remember(s)
        while (version === this.version && this.queue.size >= QUEUE_LIMIT) await new Promise(resolve => setTimeout(resolve,32))
      }
      complete = true
    } catch {
      if (version === this.version) this.problems.add('Часть локальных источников недоступна.')
    } finally {
      if (version === this.version) {
        this.discovering = false
        if (complete) this.nativeOnly()
        if (this.discoveryPending) { this.discoveryPending = false; this.discoverSoon() }
        this.changed()
      }
    }
  }
  nativeOnly() {
    const located = new Map([...this.sources.values()].map(s => [nativeKey(s.provider,s.nativeId),s]))
    for (const hint of this.hints.values()) {
      if (!hint.hostSessionId) continue
      const source = located.get(nativeKey(hint.provider,hint.nativeId))
      const signature = boundarySignature(hint.events)
      if (source && !this.missing.has(keyOf(source))) {
        // On adoption the outgoing journal is idle and may never grow again.
        // Its existing checkpoint still needs the completed command's new ID.
        if (signature && this.index.checkpoint(this.scope.id,keyOf(source))?.nativeBoundaries !== signature) {
          this.enqueue(source,true)
        }
        continue
      }
      const key = 'orca-native:' + hint.hostSessionId + ':' + hint.nativeId
      const cp = this.index.checkpoint(this.scope.id,key)
      if (cp?.sequence === hint.sequence && cp.generation === String(hint.epoch) && cp.nativeBoundaries === signature) continue
      const after = cp?.generation === String(hint.epoch) ? cp.offset : 0
      const rows = source ? [] : this.native.turns(hint,after)
      if (!rows.length && !hint.events?.length && !cp) continue
      const events = rows.map(t => ({type:'turn', id:t.id,turnId:t.id,at:t.at})).concat(hint.events ?? [])
      events.sort((a,b) => time(a.at) - time(b.at))
      this.index.ingest(hint,events,{key,path:key,generation:String(hint.epoch),offset:rows.at(-1)?.ordinal ?? after,
        line:0,nativeBoundaries:signature,sequence:rows.length === 128 ? -1 : hint.sequence},cp)
      if (rows.length === 128) this.discoverSoon()
    }
  }
  remember(source, check = true) {
    const key = keyOf(source), known = this.sources.has(key)
    this.sources.set(key, source)
    this.watchDirectory(dirname(source.watchFile || source.path))
    if (!known || check && !this.available.has(key)) this.enqueue(source, this.activeIds.has(nativeKey(source.provider,source.nativeId)))
  }
  enqueue(source, priority = false) {
    if (!this.scope || this.closed) return
    const key = keyOf(source)
    if (!this.queue.has(key) && this.queue.size >= QUEUE_LIMIT) return
    this.queue.set(key, Boolean(this.queue.get(key) || priority))
    this.drainSoon()
  }
  drainSoon() {
    if (this.busy || this.drainTimer || !this.queue.size) return
    this.drainTimer = setTimeout(() => {
      this.drainTimer = null
      void this.drain()
    }, 12)
  }
  async drain() {
    if (!this.scope || this.busy || this.closed) return
    this.busy = true
    const version = this.version, project = this.scope
    const key = [...this.queue].find(([,priority]) => priority)?.[0] ?? this.queue.keys().next().value
    this.queue.delete(key)
    const s = this.sources.get(key)
    try {
      if (!s) return
      const cp = this.index.checkpoint(project.id,key)
      const result = await this.providers.readBatch(s,cp, {signal:this.controller.signal})
      if (this.version !== version || !result) return
      this.stats.bytesRead += result.bytesRead || 0
      this.stats.recordsSkipped += result.skipped || 0
      if (!result.available) {
        this.index.setSourceAvailable(project.id,key,false)
        this.available.delete(key)
        this.missing.add(key)
        return
      }
      const hint = this.hints.get(nativeKey(s.provider,s.nativeId))
      const workspace = project.workspaces.find(w => w.id === s.workspaceId)
      const scope = {hostId:'local',workspaceName:workspace?.name,...hint,...s,projectId:project.id}
      const next = {...result.checkpoint,key,path:s.path,source:descriptor(s)}
      const events = [...result.events]
      const completed = hint?.events ?? []
      const signature = boundarySignature(completed)
      if (!result.more) next.nativeBoundaries = signature
      const needsBoundaries = result.more || next.generation !== cp?.generation || signature !== cp?.nativeBoundaries
      const last = events.reduce((max,e) => Math.max(max,time(e.at) || 0),0)
      for (const boundary of needsBoundaries ? completed : []) {
        if (!result.more || boundary.at <= last) {
          const pos = events.findIndex(e => time(e.at) > boundary.at)
          if (pos < 0) events.push(boundary)
          else events.splice(pos,0,boundary)
        }
      }
      if (events.length || !cp || checkpointFields.some(k => cp[k] !== next[k]) || !this.available.has(key)) {
        this.index.ingest(scope,events,next,cp)
        this.index.setSourceAvailable(project.id,key,true)
        this.stats.recordsRead += Math.max(0,(next.line || 0) - (cp?.line || 0))
        this.stats.lastUpdate = Date.now()
      }
      this.available.add(key)
      this.missing.delete(key)
      if (result.more) this.enqueue(s,this.activeIds.has(nativeKey(s.provider,s.nativeId)))
    } catch {
      if (version === this.version) this.problems.add('Не удалось прочитать часть записей журнала.')
    } finally {
      if (version === this.version) {
        this.busy = false
        this.drainSoon()
        this.changed()
      }
    }
  }
  fallback(version) {
    this.fallbackTimer = setTimeout(async () => {
      if (this.version !== version || !this.scope) return
      const sources = [...this.sources.values()]
      for (let i=0; i < Math.min(24,sources.length); i++) {
        const s = sources[this.toCheck++ % sources.length]
        const cp = this.index.checkpoint(this.scope.id,keyOf(s))
        const [st,wal] = await Promise.all([stat(s.path).catch(() => null),
          s.watchFile ? stat(s.watchFile).catch(() => null) : null])
        if (version !== this.version) return
        const changed = st && (!cp || st.size !== (cp.seenSize ?? cp.offset) ||
          cp.mtime != null && cp.mtime !== st.mtimeMs ||
          cp.fileId && cp.fileId !== [st.dev,st.ino,st.birthtimeMs].join(':') ||
          s.watchFile && ((wal?.mtimeMs ?? null) !== (cp.watchMtime ?? null) || (wal?.size ?? null) !== (cp.watchSize ?? null)))
        if (st ? changed || !this.available.has(keyOf(s)) : this.available.has(keyOf(s))) this.enqueue(s)
      }
      if (version !== this.version) return
      // Re-read small host inventories after missed notifications, never the
      // body of a file whose checkpoint is current.
      if (Date.now() - this.refreshAt > 155_000) await this.refreshMetadata()
      if (version === this.version) this.fallback(version)
    }, FALLBACK_MS)
  }
  diagnostics() {
    return {...this.stats,indexing:this.busy || this.discovering || this.queue.size > 0,
      queueDepth:this.queue.size,sources:this.sources.size,unavailableSources:this.missing.size,
      partial:Boolean(this.partialHistory || this.scope?.partial || this.problems.size),
      issues:[...this.problems],workspaceCount:this.scope?.workspaces.length ?? 0,activeSources:this.activeIds.size}
  }
}
