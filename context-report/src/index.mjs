import { DatabaseSync } from 'node:sqlite'
import { closeSync, mkdirSync, openSync } from 'node:fs'
import { dirname } from 'node:path'
import { addItem, basis, basisRank, compositionBreakdown, decode, emptyBreakdown, key, label, migrateFromOne, migrateFromTwo,
  migrateFromThree, migrateFromFour, migrateFromFive, migrateFromSix, origins, schema,
  schemaVersion, time, tokens } from './ledger-schema.mjs'
import { projectReport } from './ledger-report.mjs'
import { splitItem } from './item-slices.mjs'
import { repairSqlProjection } from './sql-replay.mjs'
import { launchIdentity, migrateProviderIdentities, providerFamily, resolveParentAliases } from './provider-identity.mjs'
import { repairJournalProjection, splitIndexedHistory } from './ledger-boundaries.mjs'

const quantities = ['input', 'cached', 'output', 'reasoning', 'total']

// Decoders pass observation metadata only. Explicit columns keep input text, tool payloads
// and transcript-derived titles out of SQLite and its write-ahead log.
export class ReportIndex {
  constructor(filename) {
    if (filename !== ':memory:') {
      mkdirSync(dirname(filename), { recursive: true, mode: 0o700 })
      closeSync(openSync(filename, 'a', 0o600))
    }
    this.db = new DatabaseSync(filename)
    this.stmts = new Map()
    this.cache = new Map()
    this.db.exec('PRAGMA busy_timeout=4000; PRAGMA trusted_schema=OFF; PRAGMA journal_mode=WAL')
    const version = this.one('PRAGMA user_version').user_version
    if (version > schemaVersion) {
      this.close()
      throw new Error('База статистики создана более новой версией плагина')
    }
    if (version < schemaVersion) {
      this.transaction(() => {
        const current = this.one('PRAGMA user_version').user_version
        if (!current) this.db.exec(schema)
        else {
          if (current < 2) this.db.exec(migrateFromOne)
          if (current < 3) this.db.exec(migrateFromTwo)
          if (current < 4) this.db.exec(migrateFromThree)
          if (current < 5) this.db.exec(migrateFromFour)
          // Development workers can hot-reload between v6/v7 changes. Verify
          // those additive migrations against the actual private database.
          if (!this.one("SELECT 1 FROM pragma_table_info('sessions') WHERE name='afterClear'")) this.db.exec(migrateFromFive)
          if (!this.one("SELECT 1 FROM pragma_table_info('streams') WHERE name='agentKind'")) this.db.exec(migrateFromSix)
          if (current < 8) migrateProviderIdentities(this)
        }
        this.db.exec('PRAGMA user_version=' + schemaVersion)
      })
    }
  }
  stmt(sql) {
    if (!this.stmts.has(sql)) this.stmts.set(sql, this.db.prepare(sql))
    return this.stmts.get(sql)
  }
  run(sql, ...args) { return this.stmt(sql).run(...args) }
  one(sql, ...args) { return this.stmt(sql).get(...args) }
  all(sql, ...args) { return this.stmt(sql).all(...args) }
  transaction(body) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = body()
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }
  close() { this.db.close() }

  newGroup(id) {
    this.run('INSERT OR IGNORE INTO groups VALUES (?,0,?)', id, JSON.stringify(emptyBreakdown()))
    return id
  }
  newSession(stream, ordinal, at, operation = null) {
    const sid = operation ? key('s',stream,'clear',operation) : key('s', stream, ordinal)
    const stage = key('g', sid, 1)
    const grp = this.newGroup(key('x', stage))
    this.run('INSERT OR IGNORE INTO sessions(id,stream,ordinal,born,updated) VALUES(?,?,?,?,?)',
      sid, stream, ordinal, at, at)
    this.run("INSERT OR IGNORE INTO stages(id,sid,ordinal,kind,at) VALUES(?,?,1,'initial',?)",
      stage, sid, at)
    this.run('UPDATE streams SET sid=?,stage=?,grp=?,turn=NULL WHERE id=?', sid, stage, grp, stream)
    return this.one('SELECT * FROM streams WHERE id=?', stream)
  }
  ensure(scope, inheritedWorkspace = false) {
    const { projectId, workspaceId, provider, nativeId } = scope
    if (![projectId, workspaceId, provider, nativeId].every(v => typeof v === 'string' && v.length)) {
      throw new Error('Не хватает идентификаторов проекта, рабочего пространства или агента')
    }
    const family = providerFamily(provider)
    const current = this.one('SELECT * FROM streams WHERE project=? AND provider=? AND native=?', projectId, family, nativeId)
    if (current) {
      const actual = launchIdentity(current,scope)
      const confirmed = !inheritedWorkspace && (current.inferred ||
        current.workspace !== workspaceId && actual.surface !== current.surface)
      if (confirmed || actual.provider !== (current.agentKind ?? current.provider) || actual.surface !== current.surface) {
        this.run('UPDATE streams SET agentKind=?,surface=?,workspace=?,workspaceName=?,host=?,inferred=? WHERE id=?',
          actual.provider,actual.surface,confirmed ? workspaceId : current.workspace,
          confirmed ? label(scope.workspaceName) ?? current.workspaceName : current.workspaceName,
          confirmed ? label(scope.hostId) ?? current.host : current.host,confirmed ? 0 : current.inferred,current.id)
        return this.one('SELECT * FROM streams WHERE id=?',current.id)
      }
      return current
    }
    const id = key('n', projectId, family, nativeId)
    const born = time(scope.startedAt)
    this.run(`INSERT INTO streams(id,project,host,workspace,workspaceName,provider,native,surface,born,updated,inferred,agentKind)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`, id, projectId, label(scope.hostId), workspaceId, label(scope.workspaceName),
      family, nativeId, label(scope.surface), born, time(scope.updatedAt) ?? born,Number(inheritedWorkspace),provider)
    resolveParentAliases(this,{id,provider:family,native:nativeId,project:projectId})
    return this.newSession(id, 1, born)
  }
  recordSession(scope) {
    const changed = this.transaction(() => {
      const exists = this.one('SELECT inferred,agentKind,surface FROM streams WHERE project=? AND provider=? AND native=?',
        scope.projectId,providerFamily(scope.provider),scope.nativeId)
      const stream = this.ensure(scope)
      const updated = time(scope.updatedAt)
      const started = time(scope.startedAt)
      const host = label(scope.hostId) ?? stream.host
      const workspace = scope.workspaceId === stream.workspace ? label(scope.workspaceName) ?? stream.workspaceName : stream.workspaceName
      const born = minTime(started, stream.born)
      const last = maxTime(updated, stream.updated)
      const dirty = stream.workspaceName !== workspace || stream.host !== host ||
        born !== stream.born || last !== stream.updated
      if (dirty) {
        this.run('UPDATE streams SET host=?,workspaceName=?,born=?,updated=? WHERE id=?',
          host, workspace, born, last, stream.id)
        this.run('UPDATE sessions SET born=coalesce(born,?) WHERE stream=? AND ordinal=1', born, stream.id)
      }
      return this.setBroad(stream.id, scope.totalTokens, updated, scope.includesChildren) || dirty || !exists ||
        !!exists.inferred || exists.surface !== stream.surface || exists.agentKind !== stream.agentKind
    })
    if (changed) this.cache.clear()
    return changed
  }
  forgetEmptySession(project, provider, native) {
    const deleted = this.transaction(() => {
      const stream = this.one('SELECT * FROM streams WHERE project=? AND provider=? AND native=?', project, providerFamily(provider), native)
      if (!stream || stream.broad > 0) return false
      if (this.one('SELECT 1 FROM calls WHERE stream=? LIMIT 1',stream.id) ||
        this.one('SELECT 1 FROM items WHERE stream=? LIMIT 1',stream.id) ||
        this.one('SELECT 1 FROM observations WHERE stream=? LIMIT 1',stream.id)) return false
      const nativePrefix = 'orca-native:'+native+':'
      if (this.all('SELECT id FROM sources WHERE stream=?',stream.id).some(s=>!s.id.startsWith(nativePrefix))) return false
      // The host UUID may receive native-only turns before a provider ID exists. The
      // caller invokes this only after Orca explicitly confirms adoption; those turns
      // and native clear boundaries are replayable under the confirmed handle.
      if (this.one("SELECT 1 FROM seen WHERE stream=? AND kind NOT IN ('turn','clear') LIMIT 1",stream.id)) return false
      if (this.one('SELECT 1 FROM edges WHERE child=? OR parent=? LIMIT 1', stream.id, stream.id)) return false
      for (const t of this.all('SELECT g.id FROM stages g JOIN sessions s ON s.id=g.sid WHERE s.stream=?',stream.id)) {
        this.run('DELETE FROM groups WHERE id=?',key('x',t.id))
      }
      for (const table of ['turns','stages']) {
        this.run('DELETE FROM '+table+' WHERE sid IN (SELECT id FROM sessions WHERE stream=?)',stream.id)
      }
      for (const table of ['boundaries','sources','seen']) this.run('DELETE FROM '+table+' WHERE stream=?',stream.id)
      this.run('DELETE FROM sessions WHERE stream=?', stream.id)
      this.run('DELETE FROM streams WHERE id=?', stream.id)
      return true
    })
    if (deleted) this.cache.clear()
    return deleted
  }
  setBroad(id, value, at, inclusive, source = 'history') {
    const total = tokens(value)
    if (total == null) return false
    const row = this.one('SELECT broad,broadAt,inclusive,broadSource FROM streams WHERE id=?', id)
    // A stale history page may arrive after the more recent provider counter.
    if (row.broad != null && total < row.broad) return false
    const combined = inclusive == null ? (row.broad == null ? null : row.inclusive) : Number(Boolean(inclusive))
    const updated = maxTime(at, row.broadAt)
    const owner = total === row.broad && row.broadSource !== 'history' ? row.broadSource : source
    if (total === row.broad && updated === row.broadAt && combined === row.inclusive && owner === row.broadSource) return false
    this.run('UPDATE streams SET broad=?,broadAt=?,inclusive=?,broadSource=? WHERE id=?', total, updated, combined, owner, id)
    return true
  }
  ingest(scope, events = [], checkpoint = null, expected) {
    const count = this.transaction(() => {
      const sourceKey = checkpoint?.key ?? checkpoint?.source?.key ?? checkpoint?.path
      if (checkpoint && typeof sourceKey !== 'string') throw new Error('Некорректная точка чтения журнала')
      if (checkpoint && expected !== undefined) {
        const actual = this.checkpoint(scope.projectId,sourceKey)
        const fields = ['generation','offset','line','scanned','sequence','decoderVersion','lastHook']
        if (!!actual !== !!expected || (actual && fields.some(k=>actual[k] !== expected[k]))) return 0
      }
      let s = this.ensure(scope)
      let changed = 0
      let latest = null
      let earliest = null
      for (const event of events) {
        if (!event || !label(event.type) || !label(event.id, 2048)) continue
        if (event.inherited || (event.ownerNativeId && event.ownerNativeId !== scope.nativeId)) continue
        // Both are metadata about a known call, possibly in an earlier session.
        // Replaying them must not advance the open session's timestamps or cursor.
        if (event.type === 'call-context') {
          changed += Number(this.setCallContext(s,event))
          continue
        }
        if (event.type === 'call-alias') {
          const call = this.alias(s.id,event.callId)
          if (call && event.alias) changed += Number(this.bindCallAlias(s.id,call,event.alias))
          continue
        }
        if (event.type === 'turn-alias') {
          changed += Number(this.bindTurnAlias(s.id,event.turnId,event.alias))
          continue
        }
        // Absolute usage can improve without changing its provider record ID. Structural
        // records and cumulative deltas are applied exactly once, even across rotations.
        if (event.type !== 'usage' || event.cumulative) {
          const occurrence = event.type === 'item' && event.locator?.hash
            ? key('o',event.id,event.locator.hash,event.locator.field) : event.id
          const seen = this.run('INSERT OR IGNORE INTO seen VALUES(?,?,?)', s.id, event.type, occurrence)
          if (!seen.changes) {
            if (event.type === 'item') changed += Number(this.upgradeItem(s,event))
            if (event.type === 'compact' && (event.automatic || event.before != null || event.after != null)) {
              changed += Number(this.run(`UPDATE stages SET kind=CASE WHEN ? THEN 'automatic' ELSE kind END,
                beforeSize=coalesce(?,beforeSize),afterSize=coalesce(?,afterSize) WHERE id=?`,
                Number(!!event.automatic),tokens(event.before),tokens(event.after),key('g',s.id,'compact',event.id)).changes)
            }
            if (event.type !== 'clear' || (!event.nextNativeId && !event.opensSession)) continue
          }
        }
        if (event.type === 'sql-replay') {
          repairSqlProjection(this,s,event)
          changed++
          continue
        }
        const at = time(event.at)
        const priorSession = s.sid
        this.apply(s, event, at, scope)
        if (event.type === 'decoderRepair') { changed++; continue }
        if (['clear','compact','turn','usage','call'].includes(event.type)) {
          s = this.one('SELECT * FROM streams WHERE id=?', s.id)
        }
        if (at != null) {
          latest = maxTime(latest, at)
          earliest = minTime(earliest, at)
          let owner = priorSession
          if (event.type === 'usage' || event.type === 'call') {
            // A hook can finalize a prior call after clear. Replaying a rotated source
            // also visits old calls while the stream cursor is in its latest session.
            const call = this.alias(s.id,event.callId || event.id)
            owner = call ? this.one('SELECT sid FROM calls WHERE id=?',call)?.sid ?? owner : owner
          }
          if (event.type !== 'clear') this.run(`UPDATE sessions SET updated=max(coalesce(updated,?),?),
            born=min(coalesce(born,?),?) WHERE id=?`, at, at, at, at, owner)
        }
        changed++
      }
      if (latest != null) this.run(`UPDATE streams SET updated=max(coalesce(updated,?),?),
        born=min(coalesce(born,?),?) WHERE id=?`, latest, latest, earliest, earliest, s.id)
      if (checkpoint) {
        const path = checkpoint.path ?? checkpoint.source?.path
        if (typeof path !== 'string') throw new Error('Некорректная точка чтения журнала')
        // Reader state contains only identifiers, counters and source generations.
        this.run(`INSERT INTO sources VALUES(?,?,?,?,1,?) ON CONFLICT(project,id) DO UPDATE SET
          path=excluded.path,stream=excluded.stream,available=1,checkpoint=excluded.checkpoint`,
          scope.projectId, sourceKey, path, s.id, JSON.stringify(checkpoint))
      }
      return changed
    })
    if (count || checkpoint) this.cache.clear()
    return count
  }
  checkpoint(project, id) {
    const row = this.one('SELECT checkpoint,available FROM sources WHERE project=? AND id=?', project, id)
    return row ? { ...decode(row.checkpoint), available: !!row.available } : null
  }
  listCheckpoints(project) {
    return this.all('SELECT checkpoint,available FROM sources WHERE project=?', project)
      .map(row => ({ ...decode(row.checkpoint), available: !!row.available }))
  }
  setSourceAvailable(project, id, available) {
    const change = this.run('UPDATE sources SET available=? WHERE project=? AND (id=? OR path=?) AND available<>?',
      Number(!!available), project, id, id, Number(!!available))
    if (change.changes) this.cache.clear()
  }
  itemLocator(project, id) {
    return decode(this.one('SELECT locator FROM items WHERE project=? AND id=?', project, id)?.locator)
  }
  providerCoverage(project) {
    return this.all(`WITH measured AS (
      SELECT sid,count(*) AS calls,sum(CASE WHEN json_extract(usage,'$.total.basis')='measured' OR
        (json_extract(usage,'$.input.basis')='measured' AND json_extract(usage,'$.output.basis')='measured')
        THEN 1 ELSE 0 END) AS metered FROM calls WHERE project=? GROUP BY sid
      ), journals AS (
      SELECT DISTINCT stream FROM sources WHERE project=? AND json_extract(checkpoint,'$.source.path') IS NOT NULL
      ) SELECT coalesce(n.agentKind,n.provider) AS agent,
        CASE WHEN n.surface IN ('terminal','native') THEN n.surface ELSE 'history' END AS mode,
        count(*) AS sessions,count(j.stream) AS withJournal,
        sum(coalesce(m.calls,0)) AS calls,sum(coalesce(m.metered,0)) AS metered
      FROM streams n JOIN sessions s ON s.stream=n.id LEFT JOIN measured m ON m.sid=s.id
      LEFT JOIN journals j ON j.stream=n.id WHERE n.project=? GROUP BY agent,mode ORDER BY agent,mode`,
      project,project,project)
  }
  report(project, options = {}) {
    const revision = this.one('PRAGMA data_version').data_version
    if (revision !== this.externalRevision) {
      this.cache.clear()
      this.externalRevision = revision
    }
    return projectReport(this,project,options)
  }

  apply(s, e, at, scope) {
    switch (e.type) {
      case 'decoderRepair': return repairJournalProjection(this,s,e,at)
      case 'item': return this.add(s, e)
      case 'item-split': return splitItem(this,s,e)
      case 'turn': return this.setTurn(s, e.turnId || e.id, at, e.task)
      case 'call': return this.call(s, e, at, true)
      case 'usage': return this.usage(s, e, at)
      case 'lifetime': return this.setBroad(s.id,e.total,at,e.includesChildren,'provider')
      case 'clear': return this.clear(s,e,at,scope)
      case 'compact': {
        const id = key('g', s.id, 'compact', e.id)
        const ordinal = this.one('SELECT ordinal FROM stages WHERE id=?', s.stage).ordinal + 1
        this.run('INSERT INTO stages VALUES(?,?,?,?,?,?,?)', id, s.sid, ordinal,
          e.automatic || e.kind === 'automatic' ? 'automatic' : 'compact', at, tokens(e.before), tokens(e.after))
        const grp = this.newGroup(key('x', id))
        for (const raw of e.retainedItemIds || []) this.append(grp, key('i', s.id, raw),at,true)
        this.run('UPDATE streams SET stage=?,grp=? WHERE id=?', id, grp, s.id)
        return
      }
      case 'spawn': {
        if (!e.childNativeId || (e.childNativeId === s.native && (!e.childProvider || providerFamily(e.childProvider) === s.provider))) return
        const child = this.ensure({ ...scope, nativeId:e.childNativeId, provider:e.childProvider || s.agentKind || s.provider, surface:null,
          workspaceId:e.childWorkspaceId || scope.workspaceId, startedAt:at, updatedAt:at },!e.childWorkspaceId)
        const nativeTurn = e.parentTurnId || e.turnId
        const turn = this.findTurn(s,nativeTurn) || (!nativeTurn ? s.turn : null)
        // A late spawn result can name an earlier request in a previous logical session.
        // Retain that reference for lookup instead of assigning the child to the current stage.
        this.link(child.id,s.id,{sid:!nativeTurn || turn ? s.sid:null,
          stage:!nativeTurn || turn && turn === s.turn ? s.stage:null,turn,nativeTurn,nativeCall:e.parentCallId})
        return
      }
      case 'lineage': {
        if (!e.parentNativeId) return
        const family = providerFamily(e.parentProvider || s.provider)
        const parent = this.one('SELECT id FROM streams WHERE project=? AND provider=? AND native=?',
          s.project,family,e.parentNativeId)?.id ?? key('n', s.project, family, e.parentNativeId)
        this.link(s.id, parent, { nativeTurn:e.parentTurnId, nativeCall:e.parentCallId })
        return
      }
      case 'observation': case 'tool': case 'end': {
        const call = e.callId && this.alias(s.id, e.callId)
        this.run('INSERT INTO observations VALUES(?,?,?,?,?,?,?,?)', s.id, s.sid, s.stage,
          this.findTurn(s, e.turnId) || s.turn, call || null, at, label(e.operation), label(e.source))
        return
      }
    }
  }
  link(child, parent, edge) {
    if (child === parent) return
    this.run(`INSERT INTO edges(child,parent,sid,turn,stage,nativeTurn,nativeCall) VALUES(?,?,?,?,?,?,?)
      ON CONFLICT(child) DO UPDATE SET sid=coalesce(excluded.sid,sid),turn=coalesce(excluded.turn,turn),
      stage=coalesce(excluded.stage,stage),nativeTurn=coalesce(excluded.nativeTurn,nativeTurn),
      nativeCall=coalesce(excluded.nativeCall,nativeCall) WHERE parent=excluded.parent`,
      child,parent,edge.sid || null,edge.turn || null,edge.stage || null,edge.nativeTurn || null,edge.nativeCall || null)
  }
  clear(s, e, at, scope) {
    const operation = e.operationId || e.id.replace(/^clear:/,'')
    const existing = this.one('SELECT * FROM boundaries WHERE stream=? AND operation=?',s.id,operation)
    if (e.opensSession && !e.nextNativeId) {
      // Claude's CLI writes the completed command into the new provider file.
      // Its first logical session already represents the post-clear context.
      const first = this.one('SELECT id FROM sessions WHERE stream=? ORDER BY ordinal LIMIT 1',s.id)
      this.run('UPDATE sessions SET afterClear=1 WHERE id=?',existing?.successor ?? first.id)
      return
    }
    const nextNative = e.nextNativeId && e.nextNativeId !== s.native ? e.nextNativeId : null
    if (existing) {
      if (!nextNative || existing.nextNative) return
      const next = this.ensure({...scope,nativeId:nextNative,startedAt:at,updatedAt:at},true)
      const first = this.one('SELECT id FROM sessions WHERE stream=? ORDER BY ordinal LIMIT 1',next.id).id
      this.run('UPDATE sessions SET afterClear=1 WHERE id=?',first)
      // The native host can learn the successor ID after reporting the completed clear.
      // Safely retire the interim empty logical shell as soon as both observations agree.
      const temp = existing.successor
      if (temp && !this.one('SELECT 1 FROM turns WHERE sid=? LIMIT 1',temp) &&
        !this.one('SELECT 1 FROM calls WHERE sid=? LIMIT 1',temp) &&
        !this.one('SELECT 1 FROM observations WHERE sid=? LIMIT 1',temp) &&
        !this.one('SELECT 1 FROM edges WHERE sid=? LIMIT 1',temp)) {
        const stage = this.one('SELECT id FROM stages WHERE sid=? ORDER BY ordinal DESC LIMIT 1',existing.previous)
        this.run('UPDATE streams SET sid=?,stage=?,turn=NULL,grp=? WHERE id=? AND sid=?',existing.previous,
          stage.id,key('x',stage.id),s.id,temp)
        this.run('DELETE FROM stages WHERE sid=?',temp)
        this.run('DELETE FROM sessions WHERE id=?',temp)
      }
      this.run('UPDATE boundaries SET nextNative=?,successor=? WHERE stream=? AND operation=?',
        nextNative,first,s.id,operation)
      return
    }
    let previous = this.one('SELECT * FROM sessions WHERE id=?',s.sid)
    if (at != null && previous.born != null && at < previous.born) {
      previous = this.one(`SELECT * FROM sessions WHERE stream=? AND (born IS NULL OR born<=?) AND
        (ended IS NULL OR ended>=?) ORDER BY ordinal DESC LIMIT 1`,s.id,at,at) ?? previous
    }
    this.run('UPDATE sessions SET ended=?,updated=coalesce(?,updated) WHERE id=?',at,at,previous.id)
    let next
    if (nextNative) next = this.ensure({...scope,nativeId:nextNative,startedAt:at,updatedAt:at},true)
    else {
      const history = previous.id !== s.sid
      if (history) {
        // Negative temporary values avoid collisions with the per-stream unique ordinal.
        this.run('UPDATE sessions SET ordinal=-ordinal WHERE stream=? AND ordinal>?',s.id,previous.ordinal)
        this.run('UPDATE sessions SET ordinal=1-ordinal WHERE stream=? AND ordinal<0',s.id)
      }
      next = this.newSession(s.id,previous.ordinal+1,at,operation)
      splitIndexedHistory(this,s,previous,next,at)
      if (history) this.run('UPDATE streams SET sid=?,stage=?,turn=?,grp=? WHERE id=?',s.sid,s.stage,s.turn,s.grp,s.id)
    }
    const successor = nextNative ? this.one('SELECT id FROM sessions WHERE stream=? ORDER BY ordinal LIMIT 1',next.id).id : next.sid
    this.run('UPDATE sessions SET afterClear=1 WHERE id=?',successor)
    this.run('INSERT INTO boundaries VALUES(?,?,?,?,?,?)',s.id,operation,previous.id,successor,nextNative,at)
  }
  findTurn(s, native) {
    if (!native) return null
    return this.one('SELECT id FROM turns WHERE sid=? AND native=?', s.sid, native)?.id ?? null
  }
  bindTurnAlias(stream, native, alias) {
    if (!native || !alias || native === alias) return false
    const match = this.one(`SELECT a.id AS old,b.id AS current,a.sid,a.ordinal FROM turns a
      JOIN turns b ON b.sid=a.sid JOIN sessions s ON s.id=a.sid WHERE s.stream=? AND a.native=? AND b.native=?`,
      stream,alias,native)
    if (!match) return false
    for (const table of ['calls','observations','edges','streams']) {
      this.run('UPDATE '+table+' SET turn=? WHERE turn=?',match.current,match.old)
    }
    this.run('UPDATE edges SET nativeTurn=? WHERE parent=? AND nativeTurn=?',native,stream,alias)
    this.run('DELETE FROM turns WHERE id=?',match.old)
    this.run('UPDATE turns SET ordinal=-ordinal WHERE sid=? AND ordinal>?',match.sid,match.ordinal)
    this.run('UPDATE turns SET ordinal=-ordinal-1 WHERE sid=? AND ordinal<0',match.sid)
    return true
  }
  setTurn(s, native, at, task = null, unassigned = false) {
    const id = key('t', s.sid, native)
    const sequence = this.one('SELECT coalesce(max(ordinal),0)+1 AS n FROM turns WHERE sid=?', s.sid).n
    this.run('INSERT OR IGNORE INTO turns VALUES(?,?,?,?,?,?,?)', id,s.sid,native,sequence,at,
      label(typeof task === 'string' ? task : task?.id),Number(unassigned))
    this.run('UPDATE streams SET turn=? WHERE id=?', id,s.id)
    return id
  }
  add(s, e) {
    const id = key('i', s.id, e.itemId || e.id)
    const size = tokens(e.size)
    const grade = basis(e.basis, size)
    const inserted = this.run(`INSERT OR IGNORE INTO items VALUES(?,?,?,?,?,?,?,?,?,?)`, id,s.project,s.id,
      origins.has(e.origin) ? e.origin : 'unknown',label(e.operation),label(e.source),size,grade,
      label(e.method) ?? (grade === 'coarse' ? 'utf8-bytes/4-v1' : null),
      e.locator ? JSON.stringify(e.locator) : null)
    if (!inserted.changes) this.upgradeItem(s,e)
    if (!e.detached) this.append(s.grp,id,time(e.at))
  }
  upgradeItem(s,e) {
    const id = key('i',s.id,e.itemId || e.id)
    const old = this.one('SELECT * FROM items WHERE id=?',id)
    if (!old) return false
    const size = tokens(e.size), grade = basis(e.basis,size)
    const locator = decode(old.locator)
    const emptyPlaceholder = e.locator?.opaque && !locator?.opaque && old.size === 0 &&
      old.basis !== 'measured' && e.locator.hash === locator?.hash
    const betterMeasurement = basisRank[grade] > basisRank[old.basis] || emptyPlaceholder
    const next = origins.has(e.origin) ? e.origin : 'unknown'
    const betterOrigin = old.origin !== next && next !== 'unknown' && (old.origin === 'unknown' ||
      old.origin === 'command' && ['file','instructions','external'].includes(next) ||
      old.origin === 'system' && ['instructions','tools'].includes(next) ||
      old.origin === 'file' && next === 'instructions' ||
      s.provider === 'kimi' && old.origin === 'user' && next === 'system' && e.operation === 'injection')
    const relocatedSqlPart = e.locator?.format === 'sql' && locator?.format === 'sql' && e.locator.contentHash &&
      e.locator.messageId === locator.messageId && (!locator.contentHash && locator.hash === e.locator.hash ||
        e.locator.contentHash === locator.contentHash && (e.locator.hash !== locator.hash || e.locator.partId !== locator.partId))
    const refreshLocation = e.locator && (relocatedSqlPart || emptyPlaceholder || !locator || (e.locator.hash && e.locator.hash === locator.hash &&
      (e.locator.generation !== locator.generation || e.locator.path !== locator.path || e.locator.offset !== locator.offset)))
    if (refreshLocation) this.run('UPDATE items SET locator=? WHERE id=?',JSON.stringify(e.locator),id)
    if (!betterMeasurement && !betterOrigin) return !!refreshLocation
    const updated = { ...old,size:betterMeasurement ? size : old.size,
      basis:betterMeasurement ? grade : old.basis,origin:betterOrigin ? next : old.origin }
    this.run('UPDATE items SET size=?,basis=?,method=?,origin=?,source=?,operation=? WHERE id=?',
      updated.size,updated.basis,betterMeasurement ? label(e.method) : old.method,updated.origin,
      betterOrigin ? label(e.source) ?? old.source : old.source,
      betterOrigin ? label(e.operation) ?? old.operation : old.operation,id)
    // Metadata is shared by calls. Upgrade each containing prefix, including repeated
    // occurrences in provider snapshots, without reading or tokenizing a transcript.
    for (const position of this.all('SELECT grp,pos FROM members WHERE item=?',id)) {
      const {grp,pos} = position
      const revise = value => JSON.stringify(addItem(addItem(decode(value),old,-1),updated))
      this.run('UPDATE groups SET breakdown=? WHERE id=?',
        revise(this.one('SELECT breakdown FROM groups WHERE id=?',grp).breakdown),grp)
      for (const call of this.all('SELECT * FROM calls WHERE grp=? AND cutoff>=?',grp,pos)) {
        call.breakdown = revise(call.breakdown)
        this.run('UPDATE calls SET breakdown=? WHERE id=?',call.breakdown,call.id)
        this.saveUsage(call,decode(call.usage),call.at)
      }
      for (const call of this.all('SELECT c.* FROM call_context x JOIN calls c ON c.id=x.call WHERE x.grp=?',grp)) {
        this.saveUsage(call,decode(call.usage),call.at)
      }
    }
    return true
  }
  append(grp, id, at, allowRepeat = false) {
    const row = this.one('SELECT origin,size,basis FROM items WHERE id=?', id)
    if (!row) return false
    if (!allowRepeat && this.one('SELECT 1 FROM members WHERE item=? AND grp=? LIMIT 1',id,grp)) return true
    const group = this.one('SELECT * FROM groups WHERE id=?', grp)
    this.run('INSERT INTO members VALUES(?,?,?,?)',grp,group.count+1,id,at)
    this.run('UPDATE groups SET count=count+1,breakdown=? WHERE id=?',
      JSON.stringify(addItem(decode(group.breakdown),row)),grp)
    return true
  }
  alias(stream, native) {
    return this.one('SELECT call FROM aliases WHERE stream=? AND native=?', stream,native)?.call
  }
  bindCallAlias(stream, call, native) {
    const prior = this.alias(stream,native)
    if (call === prior) return false
    if (prior) {
      const first = this.one('SELECT * FROM calls WHERE id=?',call)
      const other = this.one('SELECT * FROM calls WHERE id=?',prior)
      // Keep the verified input snapshot and fold in any independent measurements.
      this.run('INSERT OR IGNORE INTO call_context SELECT ?,grp FROM call_context WHERE call=?',call,prior)
      this.run('DELETE FROM call_context WHERE call=?',prior)
      const extra = decode(other.usage,{})
      this.saveUsage(first,mergeUsage(decode(first.usage,{}),extra),Object.keys(extra).length ? maxTime(first.at,other.at) : first.at)
      this.run('UPDATE aliases SET call=? WHERE call=?',call,prior)
      this.run('UPDATE observations SET call=? WHERE call=?',call,prior)
      this.run('UPDATE OR IGNORE history_parts SET call=? WHERE call=?',call,prior)
      this.run('DELETE FROM history_parts WHERE call=?',prior)
      this.run('DELETE FROM calls WHERE id=?',prior)
    } else {
      this.run('INSERT INTO aliases VALUES(?,?,?)',stream,native,call)
    }
    return true
  }
  setCallContext(stream,event) {
    if (!Array.isArray(event.itemIds) || !event.callId) return false
    const callId = this.alias(stream.id,event.callId)
    if (!callId) return false
    const group = event.itemIds.length ? key('extra',stream.id,event.itemIds) : null
    const prior = this.one('SELECT grp FROM call_context WHERE call=?',callId)?.grp ?? null
    if (prior && event.partial) return false
    if (group === prior) return false
    if (group) {
      if (!this.one('SELECT 1 FROM groups WHERE id=?',group)) {
        const items = event.itemIds.map(raw => key('i',stream.id,raw))
        if (items.some(id=>!this.one('SELECT 1 FROM items WHERE id=?',id))) return false
        this.newGroup(group)
        for (const id of items) this.append(group,id,null,true)
      }
      this.run('INSERT INTO call_context VALUES(?,?) ON CONFLICT(call) DO UPDATE SET grp=excluded.grp',callId,group)
    } else this.run('DELETE FROM call_context WHERE call=?',callId)
    const row = this.one('SELECT * FROM calls WHERE id=?',callId)
    this.saveUsage(row,decode(row.usage,{}),row.at)
    return true
  }
  call(s, e, at, frozen) {
    const raw = e.callId || e.id
    const id = this.alias(s.id,raw) || key('c',s.id,raw)
    let row = this.one('SELECT * FROM calls WHERE id=?', id)
    const explicit = Array.isArray(e.itemIds)
    if (row && (!frozen || (row.frozen && (!explicit || row.mode === 'snapshot')))) return row
    let grp = s.grp
    let complete = true
    if (explicit) {
      grp = this.newGroup(key('x',id,'snapshot'))
      this.run('DELETE FROM members WHERE grp=?',grp)
      this.run('UPDATE groups SET count=0,breakdown=? WHERE id=?',JSON.stringify(emptyBreakdown()),grp)
      for (const item of e.itemIds) if (!this.append(grp,key('i',s.id,item),at,true)) complete = false
    }
    const mode = !complete || e.composition === 'partial' || e.mode === 'partial' ? 'partial' : explicit ? 'snapshot'
      : e.mode === 'reconstructed' || e.composition === 'reconstructed' ? 'reconstructed' : 'partial'
    const group = this.one('SELECT * FROM groups WHERE id=?', grp)
    const turn = e.turnId ? this.findTurn(s,e.turnId) || this.setTurn(s,e.turnId,at)
      : s.turn || this.setTurn(s,'unassigned/'+s.sid,at,null,true)
    if (row) {
      this.run('UPDATE calls SET grp=?,cutoff=?,mode=?,breakdown=?,frozen=?,started=?,sid=?,stage=?,turn=? WHERE id=?',
        grp,group.count,mode,group.breakdown,Number(frozen),at,s.sid,s.stage,turn,id)
    } else {
      this.run(`INSERT INTO calls(id,project,stream,sid,stage,turn,started,at,grp,cutoff,mode,breakdown,frozen)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`, id,s.project,s.id,s.sid,s.stage,turn,at,at,grp,group.count,
        mode,group.breakdown,Number(frozen))
      this.run('INSERT INTO aliases VALUES(?,?,?)',s.id,raw,id)
    }
    row = this.one('SELECT * FROM calls WHERE id=?', id)
    this.saveUsage(row,decode(row.usage),row.at)
    return row
  }
  usage(s, e, at) {
    if (e.cumulative) {
      const previous = decode(s.cumulative)
      const baseline = e.baseline === true ? Object.fromEntries(quantities.map(k => [k,0]))
        : e.baseline && typeof e.baseline === 'object' ? e.baseline : previous?.last
      const last = Object.fromEntries(quantities.map(k => [k,tokens(e[k])]))
      last.total ??= last.input != null && last.output != null ? last.input + last.output : null
      const reset = quantities.some(k => last[k] != null && tokens(baseline?.[k]) != null && last[k] < baseline[k])
      const delta = Object.fromEntries(quantities.map(k => [k,!reset && last[k] != null &&
        tokens(baseline?.[k]) != null ? last[k]-baseline[k] : null]))
      const covered = previous ? previous.covered + (delta.total ?? 0) : last.total ?? 0
      this.run('UPDATE streams SET cumulative=? WHERE id=?',JSON.stringify({last,covered}),s.id)
      if (last.total != null) this.setBroad(s.id,covered,at,false,'cumulative')
      if (!baseline || reset || quantities.every(k => delta[k] == null)) return
      e = { ...e,...delta,cumulative:false }
    }
    const native = e.callId || e.id
    const started = e.startedCallId && this.alias(s.id,e.startedCallId)
    let id = this.alias(s.id,native)
    if (started && started !== id) {
      this.bindCallAlias(s.id,started,native)
      id = started
    }
    const row = id ? this.one('SELECT * FROM calls WHERE id=?',id) : this.call(s,e,at,false)
    if (label(e.historyPartId) && tokens(e.historyPartTotal) != null) {
      this.run('INSERT INTO history_parts VALUES(?,?,?) ON CONFLICT(call,part) DO UPDATE SET total=excluded.total',
        row.id,e.historyPartId,e.historyPartTotal)
    }
    const update = {}
    for (const k of quantities) {
      const size = tokens(e[k])
      if (size != null) update[k] = { size,basis:basis(e[k+'Basis'] ?? e.basis,size),final:e.final !== false,
        at,method:label(e[k+'Method'] ?? e.method) }
    }
    if (e.fields && typeof e.fields === 'object') {
      update.fields = {}
      for (const [name,value] of Object.entries(e.fields)) {
        if (/^[a-zA-Z0-9_.-]{1,80}$/.test(name) && tokens(value) != null) update.fields[name] = value
      }
    }
    this.saveUsage(row,mergeUsage(decode(row.usage),update),maxTime(row.at,at))
  }
  saveUsage(row, usage, at) {
    const extra = this.one('SELECT g.breakdown FROM call_context x JOIN groups g ON g.id=x.grp WHERE x.call=?',row.id)
    const a = computeUsage(usage,compositionBreakdown({...row,supplementBreakdown:extra?.breakdown}),row.mode)
    this.run(`UPDATE calls SET usage=?,at=?,total=?,bare=?,cached=?,output=?,unallocated=?,partial=?,estimated=?
      WHERE id=?`, JSON.stringify(usage),at,a.total,a.input,a.cached,a.output,a.unallocated,
      Number(a.partial),Number(a.estimated),row.id)
  }
}

function mergeUsage(previous, next) {
  const out = { ...previous }
  for (const k of quantities) {
    const fresh = next[k], old = out[k]
    if (!fresh) continue
    const rank = basisRank[fresh.basis], oldRank = old && basisRank[old.basis]
    if (!old || rank > oldRank || (rank === oldRank && fresh.final >= old.final &&
      (fresh.final !== old.final || old.at == null || fresh.at == null || fresh.at >= old.at))) out[k] = fresh
  }
  if (next.fields) out.fields = { ...out.fields,...next.fields }
  return out
}

export function computeUsage(usage, breakdown, mode) {
  const fallback = breakdown.known > 0 || (mode === 'snapshot' && !breakdown.unknown)
  const input = usage.input?.size ?? (fallback ? breakdown.size : null)
  const output = usage.output?.size ?? null
  const override = usage.total?.size ?? null
  const sum = input == null && output == null ? null : (input ?? 0)+(output ?? 0)
  const total = override ?? sum
  const cached = Math.min(input ?? 0,usage.cached?.size ?? 0)
  const estimatedInput = !usage.input && fallback ? !!(breakdown.coarse || breakdown.tokenizer || mode !== 'snapshot')
    : !!usage.input && usage.input.basis !== 'measured'
  const estimated = override != null ? usage.total.basis !== 'measured'
    : estimatedInput || (!!usage.output && usage.output.basis !== 'measured')
  const inconsistent = override != null && sum != null && sum > override
  // A contradictory or unknown split is not a stack of negative or fabricated buckets.
  const partial = inconsistent || input == null || output == null ||
    (!usage.input && (breakdown.unknown > 0 || mode !== 'snapshot'))
  return { total,input:inconsistent ? 0 : (input ?? 0)-cached,cached:inconsistent ? 0 : cached,
    output:inconsistent ? 0 : output ?? 0,unallocated:inconsistent ? override : (total ?? 0)-(sum ?? 0),
    partial,estimated }
}

function minTime(a,b) { return a == null ? b : b == null ? a : Math.min(a,b) }
function maxTime(a,b) { return a == null ? b : b == null ? a : Math.max(a,b) }
