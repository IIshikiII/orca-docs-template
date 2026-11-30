import { compositionBreakdown, decode, time } from './ledger-schema.mjs'
import {providerFamily} from './provider-identity.mjs'

const zero = () => ({ total:null,subagents:0,input:0,cached:0,output:0,unallocated:0,
  measuredTokens:0,partial:false,estimated:false })
const finite = (at,from,to) => at != null && (from == null || at >= from) && (to == null || at < to)
const sqlRange = ' AND (? IS NULL OR at>=?) AND (? IS NULL OR at<?)'
const sqlSum = `sum(total) AS total,sum(bare) AS input,sum(cached) AS cached,sum(output) AS output,
  sum(unallocated) AS unallocated,max(partial) AS partial,max(estimated) AS estimated,
  sum(CASE WHEN estimated=0 THEN total ELSE 0 END) AS measuredTokens,count(*) AS n,max(at) AS lastCall`

function add(target,value,child = false) {
  if (!value) return target
  if (value.total != null) target.total = (target.total ?? 0) + value.total
  for (const field of ['input','cached','output','unallocated','measuredTokens']) target[field] += value[field] ?? 0
  if (target.subagents != null) {
    if (child && value.total != null) target.subagents += value.total
    else if (value.subagents != null) target.subagents += value.subagents
    else if (Object.hasOwn(value,'subagents')) target.subagents = null
  }
  target.partial ||= !!value.partial
  target.estimated ||= !!value.estimated
  return target
}

function measuredResidual(amount) {
  return { ...zero(),total:amount,unallocated:amount,measuredTokens:amount,partial:amount !== 0 }
}

function sessionIndex(db,project,from,to) {
  // Skeletons and period totals are cached independently of the selected turn. In
  // particular, navigation between calls does not rescan project usage or item bodies.
  const cacheKey = JSON.stringify([project,from,to])
  if (db.cache.has(cacheKey)) return db.cache.get(cacheKey)
  const streams = new Map(db.all('SELECT * FROM streams WHERE project=?',project).map(s=>[s.id,s]))
  // Some Orca history counters for Claude sum every assistant fragment, even when
  // multiple journal UUIDs carry the same final counter for one request. Correct it
  // only when every call and every fragment reconciles to the reported value exactly.
  const historyProof = new Map(db.all(`WITH fragments AS (
    SELECT c.stream,c.id,c.total,c.partial,c.estimated,count(p.part) AS parts,
      sum(p.total) AS reported,min(p.total) AS low,max(p.total) AS high FROM calls c
    JOIN streams n ON n.id=c.stream LEFT JOIN history_parts p ON p.call=c.id
    WHERE n.project=? AND n.provider IN ('claude','claude-code','claude-agent-teams')
      AND n.broadSource='history' AND n.broad IS NOT NULL AND coalesce(n.inclusive,0)=0 GROUP BY c.id)
    SELECT stream,sum(reported) AS reported,sum(total) AS uniqueTokens,sum(parts-1) AS duplicateFragments
    FROM fragments GROUP BY stream HAVING sum(CASE WHEN parts>0 AND partial=0 AND estimated=0
      AND low=total AND high=total THEN 0 ELSE 1 END)=0 AND sum(parts-1)>0`,project)
    .map(p=>[p.stream,p]))
  const sourceRows = db.all(`SELECT stream,max(available) AS available,min(available) AS allAvailable
    FROM sources WHERE project=? GROUP BY stream`,project)
  const sources = new Map(sourceRows.map(s=>[s.stream,s]))
  const sessions = new Map()
  const byStream = new Map()
  for (const row of db.all(`SELECT s.* FROM sessions s JOIN streams n ON n.id=s.stream
    WHERE n.project=? ORDER BY s.ordinal`,project)) {
    const stream = streams.get(row.stream)
    const entry = { id:row.id,stream:row.stream,nativeId:stream.native,provider:stream.agentKind ?? stream.provider,
      hostId:stream.host,workspaceId:stream.workspace,workspaceName:stream.workspaceName,
      surface:stream.surface,startedAt:row.born,updatedAt:row.updated ?? stream.updated,
      endedAt:row.ended,ordinal:row.ordinal,afterClear:!!row.afterClear,parentId:null,unresolvedParent:false,
      available:sources.has(stream.id) ? !!sources.get(stream.id).available : null,
      missingSources:sources.has(stream.id) && !sources.get(stream.id).allAvailable,
      children:[],childCoverage:[],direct:zero(),range:zero(),undated:zero(),totals:zero(),lifetime:zero(),hasRange:false }
    sessions.set(row.id,entry)
    if (!byStream.has(row.stream)) byStream.set(row.stream,[])
    byStream.get(row.stream).push(entry)
  }
  const filtered = from != null || to != null
  function collect(fragment,args,key) {
    const query = 'SELECT sid,'+sqlSum+' FROM calls WHERE project=?'+fragment+' GROUP BY sid'
    for (const r of db.all(query,project,...args)) {
      const s = sessions.get(r.sid)
      if (!s) continue
      add(s[key],r)
      if (key === 'direct') s.lastCall = r.lastCall
      if (key === 'range') s.hasRange = true
    }
  }
  collect('',[],'direct')
  collect(' AND at IS NULL',[],'undated')
  if (filtered) collect(sqlRange,[from,from,to,to],'range')
  else for (const s of sessions.values()) s.range = { ...s.direct }

  const edges = db.all(`SELECT e.* FROM edges e JOIN streams n ON n.id=e.child WHERE n.project=?`,project)
  for (const edge of edges) {
    let parent = sessions.get(edge.sid)
    let turn = edge.turn
    let stage = edge.stage
    if (edge.nativeCall) {
      const call = db.one(`SELECT c.sid,c.turn,c.stage FROM aliases a JOIN calls c ON c.id=a.call
        WHERE a.stream=? AND a.native=?`,edge.parent,edge.nativeCall)
      if (call) { parent = sessions.get(call.sid); turn = call.turn; stage = call.stage }
    }
    if (( !parent || !turn ) && edge.nativeTurn) {
      const matches = db.all(`SELECT t.id,t.sid FROM turns t JOIN sessions s ON s.id=t.sid
        WHERE s.stream=? AND t.native=? AND (? IS NULL OR s.id=?) LIMIT 2`,
        edge.parent,edge.nativeTurn,parent?.id ?? null,parent?.id ?? null)
      if (matches.length === 1) { parent = sessions.get(matches[0].sid); turn = matches[0].id }
    }
    if (!parent && byStream.get(edge.parent)?.length === 1) parent = byStream.get(edge.parent)[0]
    for (const child of byStream.get(edge.child) || []) {
      if (!parent || parent.id === child.id) { child.unresolvedParent = true; continue }
      let ancestor = parent
      while (ancestor && ancestor.id !== child.id) ancestor = sessions.get(ancestor.parentId)
      if (ancestor) { child.unresolvedParent = true; continue }
      child.parentId = parent.id
      child.parentTurn = turn
      child.parentStage = stage
      parent.children.push(child.id)
    }
  }

  const extra = zero(), rootExtra = zero()
  const conflicts = [], coveredEstimates = new Set()
  const handled = new Set()
  const handling = new Set()
  function finish(streamId) {
    if (handled.has(streamId) || handling.has(streamId)) return
    handling.add(streamId)
    const stream = streams.get(streamId)
    const entries = byStream.get(streamId) || []
    const own = zero(), family = zero()
    let latest = null
    for (const s of entries) {
      s.lifetime = { ...s.direct }
      s.totals = { ...s.range }
      for (const cid of s.children) {
        const c = sessions.get(cid)
        finish(c.stream)
        add(s.lifetime,c.lifetime,true)
        add(s.totals,c.totals,true)
        s.hasRange ||= c.hasRange
      }
      for (const c of s.childCoverage) {
        add(s.lifetime,c.totals,true)
        if (!filtered) add(s.totals,c.totals,true)
      }
      add(own,s.direct)
      add(family,s.lifetime)
      if (s.lastCall != null) latest = Math.max(latest ?? s.lastCall,s.lastCall)
    }
    if (stream.broad != null) {
      const proof = historyProof.get(streamId)
      const corrected = proof && proof.reported === stream.broad
      const authority = corrected ? proof.uniqueTokens : stream.broad
      const ambiguous = !corrected && stream.inclusive == null && family.subagents>0 && authority>(own.total ?? 0)
      // An unspecified provider lifetime might already include child usage. Only the
      // excess over the known family is safely additive until its coverage is resolved.
      const inclusive = stream.inclusive === 1 || ambiguous
      const comparison = inclusive ? family : own
      if (ambiguous) for (const s of entries) {
        s.ambiguousLifetime = {reported:authority,knownDirect:own.total,knownFamily:family.total}
        s.lifetime.partial = true
        s.totals.partial = true
      }
      if (corrected) for (const entry of entries) entry.historyReconciliation = {
        reported:stream.broad,uniqueTokens:proof.uniqueTokens,duplicateFragments:proof.duplicateFragments,
        duplicateTokens:stream.broad-proof.uniqueTokens }
      const residual = Math.max(0,authority - (comparison.total ?? 0))
      const fresh = latest == null || stream.broadAt == null || stream.broadAt >= latest
      const overridesEstimates = !ambiguous && fresh && comparison.estimated && authority >= comparison.measuredTokens &&
        authority >= (inclusive ? family.subagents || 0 : 0)
      if (entries.length === 1) {
        const s = entries[0]
        if (residual > 0 || comparison.total == null) {
          const charge = measuredResidual(residual)
          add(s.direct,charge)
          add(s.undated,charge)
          add(s.lifetime,charge)
          if (!filtered) add(s.totals,charge)
        }
        if (overridesEstimates) {
          // A measured lifetime applies at its reported scope only. The turns and their
          // estimated buckets retain the independent evidence even if the sums disagree.
          const adjustment = authority - (comparison.total ?? 0)
          if (adjustment < 0) {
            const children = s.lifetime.subagents
            const corrected = authority + (inclusive ? 0 : children ?? 0)
            s.lifetime = { ...measuredResidual(corrected),subagents:children }
            s.discrepancy = -adjustment
          }
          s.lifetime.estimated = !inclusive && s.children.some(id => sessions.get(id).lifetime.estimated)
          coveredEstimates.add(streamId)
          if (!filtered) s.totals = { ...s.lifetime }
        }
      } else if (residual > 0 || overridesEstimates) {
        let charge = measuredResidual(residual)
        if (overridesEstimates) coveredEstimates.add(streamId)
        if (authority < comparison.total) {
          // Keep estimates inspectable either side of clear. Replace their combined
          // charge only at its proven physical-session scope; it has no date or turn.
          conflicts.push({provider:stream.agentKind ?? stream.provider,nativeId:stream.native,reported:authority,details:comparison.total})
          charge = { ...zero(),total:authority-comparison.total,input:-comparison.input,cached:-comparison.cached,
            output:-comparison.output,unallocated:authority-comparison.unallocated,partial:true,
            measuredTokens:authority-comparison.measuredTokens }
        } else if (residual>0) add(extra,charge,entries.every(s=>s.parentId))
        const parent = sessions.get(entries[0]?.parentId)
        if (parent && entries.every(s=>s.parentId === parent.id)) {
          parent.childCoverage.push({streamId,turn:entries[0].parentTurn,stage:entries[0].parentStage,totals:charge})
        } else add(rootExtra,charge,entries.every(s=>s.parentId))
      }
    }
    for (const s of entries) {
      if (s.lifetime.total == null) s.lifetime.partial = true
      if (s.totals.total == null) s.totals.partial = true
      if (s.unresolvedParent) { s.totals.partial = true; s.lifetime.partial = true }
    }
    handling.delete(streamId)
    handled.add(streamId)
  }
  for (const id of streams.keys()) finish(id)
  const totals = zero(), undated = zero()
  for (const s of sessions.values()) {
    add(undated,s.undated,!!s.parentId)
    if (!s.parentId && (!filtered || s.hasRange || finite(s.startedAt,from,to))) {
      add(totals,s.totals)
      if (s.unresolvedParent) totals.subagentPartial = true
    }
  }
  add(undated,extra)
  if (!filtered) add(totals,rootExtra)
  if (!filtered && totals.estimated && conflicts.length && [...sessions.values()].every(s=>
    !s.direct.estimated || coveredEstimates.has(s.stream))) totals.estimated = false
  if (totals.subagentPartial && !totals.subagents) totals.subagents = null
  const visible = [...sessions.values()].filter(s => !filtered || s.hasRange || finite(s.startedAt,from,to))
    .sort((a,b) => (b.updatedAt ?? 0)-(a.updatedAt ?? 0) || b.ordinal-a.ordinal || a.id.localeCompare(b.id))
  const result = { sessions,visible,totals,undated,extra,filtered,conflicts }
  if (db.cache.size >= 8) db.cache.delete(db.cache.keys().next().value)
  db.cache.set(cacheKey,result)
  return result
}

function sessionRow(s) {
  return { id:s.id,nativeId:s.nativeId,provider:s.provider,hostId:s.hostId,workspaceId:s.workspaceId,
    workspaceName:s.workspaceName,surface:s.surface,startedAt:s.startedAt,updatedAt:s.updatedAt,
    endedAt:s.endedAt,ordinal:s.ordinal,afterClear:s.afterClear,parentId:s.parentId,unresolvedParent:s.unresolvedParent,
    totals:s.totals,lifetime:s.lifetime,discrepancy:s.discrepancy ?? 0,available:s.available,
    missingSources:s.missingSources,childCount:s.children.length,historyReconciliation:s.historyReconciliation ?? null,
    ambiguousLifetime:s.ambiguousLifetime ?? null }
}

function callRow(c,ordinal) {
  const d = compositionBreakdown(c)
  const usage = decode(c.usage,{})
  const input = usage.input?.size ?? (d.known || (c.mode === 'snapshot' && !d.unknown) ? d.size : null)
  const counts = { ...d.counts }
  const measured = usage.input?.basis === 'measured' ? input : null
  const unattributed = measured == null ? 0 : Math.max(0,measured-d.size)
  if (unattributed) counts.unattributed = unattributed
  const total = { total:c.total,subagents:0,input:c.bare ?? 0,cached:c.cached ?? 0,output:c.output ?? 0,
    unallocated:c.unallocated ?? 0,estimated:!!c.estimated,partial:!!c.partial }
  return { id:c.id,ordinal,stageId:c.stage,turnId:c.turn,at:c.at,startedAt:c.started,totals:total,
    input,cached:usage.cached?.size ?? null,output:usage.output?.size ?? null,reasoning:usage.reasoning?.size ?? null,
    inputBasis:usage.input?.basis ?? (d.coarse ? 'coarse' : d.tokenizer ? 'tokenizer' : d.known ? 'measured':'unknown'),
    outputBasis:usage.output?.basis ?? 'unknown',fields:usage.fields || {},usage,
    composition:{ counts,scale:Math.max(d.size,measured ?? 0),mode:c.mode,unattributed,
      excess:measured == null ? 0 : Math.max(0,d.size-measured),knownSize:d.size,
      measuredInput:measured,unknownItems:d.unknown,basisByOrigin:d.grades ?? {},
      basis:{ measured:d.measured,tokenizer:d.tokenizer,coarse:d.coarse } } }
}

function membership(call) {
  const prefix = 'SELECT item,pos FROM members WHERE grp=? AND pos<=?'
  if (!call.supplement) return {sql:prefix,args:[call.grp,call.cutoff]}
  return {sql:prefix+' UNION ALL SELECT item,pos+? FROM members WHERE grp=?',
    args:[call.grp,call.cutoff,call.cutoff,call.supplement]}
}

function itemsFor(db,call,limit,offset) {
  const rows = membership(call)
  return db.all(`WITH m AS (${rows.sql}) SELECT i.*,m.pos FROM m JOIN items i ON i.id=m.item
    ORDER BY i.size IS NULL,i.size DESC,m.pos LIMIT ? OFFSET ?`,...rows.args,limit,offset)
}

function compareItems(db,items,source,previous) {
  if (source.grp === previous.grp && source.supplement === previous.supplement && source.cutoff >= previous.cutoff) {
    for (const item of items) item.delta = item.size == null ? null
      : item.order > previous.cutoff && item.order <= source.cutoff ? item.size : 0
    return []
  }
  const now = membership(source), before = membership(previous)
  const count = rows => `SELECT count(*) AS n FROM (${rows.sql}) WHERE item=? AND pos<=?`
  const prior = new Map()
  for (const item of items) {
    if (!prior.has(item.id)) prior.set(item.id,db.one(count(before),...before.args,item.id,previous.cutoff+(previous.supplementSize ?? 0)).n)
    const position = db.one(count(now),...now.args,item.id,item.order).n
    item.delta = item.size == null ? null : position > prior.get(item.id) ? item.size : 0
  }
  // Counts retain repeated blobs in prefix-sharing provider snapshots. Unchanged
  // append-only histories take the fast path above without reading the earlier list.
  const missing = db.all(`WITH old AS (
    SELECT item,pos,row_number() OVER(PARTITION BY item ORDER BY pos) AS occurrence FROM (${before.sql})),
    current AS (SELECT item,count(*) AS occurrences FROM (${now.sql}) GROUP BY item)
    SELECT i.*,old.pos FROM old JOIN items i ON i.id=old.item LEFT JOIN current ON current.item=old.item
      WHERE old.occurrence>coalesce(current.occurrences,0) ORDER BY i.size IS NULL,i.size DESC,old.pos`,
    ...before.args,...now.args)
  return missing.map(old=>({...itemRow(old),delta:old.size == null ? null:-old.size}))
}

function itemRow(item) {
  const locator = decode(item.locator)
  const ref = locator?.line != null ? 'JSONL · '+locator.line
    : locator?.recordId || (locator?.messageId ? 'SQLite · '+locator.messageId+(locator.partId != null ? ' / '+locator.partId : '')
      : locator?.offset != null ? 'Байт · '+locator.offset:null)
  return { id:item.id,origin:item.origin,operation:item.operation,source:item.source,size:item.size,
    basis:item.basis,method:item.method,ref,hasLocator:!!locator,order:item.pos }
}

export function projectReport(db,project,options) {
  const from = time(options.from), to = time(options.to)
  const state = sessionIndex(db,project,from,to)
  const result = { totals:state.totals,sessions:state.visible.map(sessionRow),undated:state.undated,
    unassignedCoverage:state.extra,coverageConflicts:state.conflicts,selectedSession:null,selectedTurn:null,selectedCall:null }
  const selected = state.visible.find(s=>s.id === options.sessionId)
    || (options.nativeId && state.visible.find(s=>s.nativeId === options.nativeId && (!options.provider || providerFamily(options.provider) === providerFamily(s.provider))))
    || state.visible.find(s=>!s.parentId) || state.visible[0]
  if (!selected) return result
  const latest = db.one('SELECT id,at,turn,stage,total FROM calls WHERE sid=?'+sqlRange+' ORDER BY at DESC,rowid DESC LIMIT 1',
    selected.id,from,from,to,to)
  const latestChange = latest ? {at:latest.at,total:latest.total,callId:latest.id,turnId:latest.turn,stageId:latest.stage} : null
  result.selectedSession = { ...sessionRow(selected),latestChange,
    observations:db.one('SELECT count(*) AS n FROM observations WHERE sid=?',selected.id).n }
  if (options.summaryOnly) return result
  const stages = db.all('SELECT * FROM stages WHERE sid=? ORDER BY ordinal',selected.id)
    .map(s=>({ id:s.id,ordinal:s.ordinal,kind:s.kind,before:s.beforeSize,after:s.afterSize,at:s.at,totals:zero() }))
  const turns = db.all('SELECT * FROM turns WHERE sid=? ORDER BY ordinal',selected.id)
    .map(t=>({ id:t.id,ordinal:t.ordinal,at:t.at,task:t.task,unassigned:!!t.unassigned,totals:zero(),stageIds:[],childIds:[] }))
  const stageMap = new Map(stages.map(s=>[s.id,s]))
  const turnMap = new Map(turns.map(t=>[t.id,t]))
  const query = 'SELECT stage,turn,'+sqlSum+' FROM calls WHERE sid=?'+sqlRange+' GROUP BY stage,turn'
  for (const r of db.all(query,selected.id,from,from,to,to)) {
    const stage = stageMap.get(r.stage), turn = turnMap.get(r.turn)
    if (stage) add(stage.totals,r)
    if (turn) { add(turn.totals,r); turn.stageIds.push(r.stage) }
  }
  const children = selected.children.map(id=>state.sessions.get(id)).filter(s=>!state.filtered || s.hasRange)
    .map(c=>{
      const turn = turnMap.get(c.parentTurn), stage = stageMap.get(c.parentStage)
      if (turn) { add(turn.totals,c.totals,true); turn.childIds.push(c.id) }
      if (stage) {
        add(stage.totals,c.totals,true)
        if (turn && !turn.stageIds.includes(stage.id)) turn.stageIds.push(stage.id)
      }
      return { ...sessionRow(c),turnId:c.parentTurn ?? null,stageId:c.parentStage ?? null }
    })
  if (!state.filtered) for (const c of selected.childCoverage) {
    const turn = turnMap.get(c.turn), stage = stageMap.get(c.stage)
    if (turn) add(turn.totals,c.totals,true)
    if (stage) add(stage.totals,c.totals,true)
  }
  const shownTurns = turns.filter(t=>!state.filtered || t.totals.total != null || finite(t.at,from,to))
  Object.assign(result.selectedSession,{stages,turns:shownTurns,children})
  const turn = shownTurns.find(t=>t.id === options.turnId) || shownTurns[0]
  if (!turn) return result
  const rawCalls = db.all(`SELECT c.*,x.grp AS supplement,g.count AS supplementSize,g.breakdown AS supplementBreakdown
    FROM calls c LEFT JOIN call_context x ON x.call=c.id LEFT JOIN groups g ON g.id=x.grp
    WHERE c.turn=?`+sqlRange+' ORDER BY coalesce(c.started,c.at),c.rowid',
    turn.id,from,from,to,to)
  const calls = rawCalls.map((c,i)=>callRow(c,i+1))
  result.selectedTurn = { ...turn,calls }
  let idx = calls.findIndex(c=>c.id === options.callId)
  if (idx < 0) idx = 0
  if (!calls[idx]) return result
  const call = calls[idx], source = rawCalls[idx]
  const offset = Number.isSafeInteger(options.itemOffset) ? Math.max(0,options.itemOffset) : 0
  const limit = Number.isSafeInteger(options.itemLimit) ? Math.max(1,Math.min(options.itemLimit,128)) : 128
  const items = itemsFor(db,source,limit,offset).map(itemRow)
  const previous = idx > 0 ? rawCalls[idx-1] : null
  let removed = []
  let inputDelta = null
  if (previous && previous.stage === source.stage) {
    removed = compareItems(db,items,source,previous)
    if (call.input != null && calls[idx-1].input != null) inputDelta = call.input-calls[idx-1].input
  } else for (const item of items) item.delta = null
  result.selectedCall = { ...call,items,removed,inputDelta,
    itemPage:{offset,total:source.cutoff+(source.supplementSize ?? 0),more:offset+items.length<source.cutoff+(source.supplementSize ?? 0)},
    observations:db.all('SELECT at,operation,source FROM observations WHERE call=? ORDER BY at LIMIT 100',source.id) }
  return result
}
