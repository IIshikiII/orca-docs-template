import {key} from './ledger-schema.mjs'

// These Orca launchers use the same provider-issued identifiers and journal
// namespace. Independent providers can issue identical IDs in the same project.
const families = [
  ['opencode', 'opencode2'], ['claude', 'claude-agent-teams', 'claude-code'],
  ['omp', 'oh-my-pi'], ['copilot', 'github-copilot'], ['kilo', 'kilocode']
]
const byKind = new Map(families.flatMap(family => family.map(kind => [kind, family])))
export const providerFamily = kind => byKind.get(kind)?.[0] ?? kind
export const nativeKey = (kind, native) => JSON.stringify([providerFamily(kind), native])

function rank(surface) {
  return surface === 'native' ? 3 : surface === 'terminal' ? 2 : surface === 'history' ? 1 : 0
}

// History can expose every session to both launchers for a shared store. Keep
// Orca's observed launch surface and agent name together when combining hints.
export function launchIdentity(known, incoming) {
  const owner = !known || rank(incoming.surface) > rank(known.surface) ? incoming : known
  return {provider:owner.agentKind ?? owner.provider, surface:owner.surface ?? null}
}

export function resolveParentAliases(db, stream) {
  const family = byKind.get(stream.provider)
  if (!family) return
  // A lineage event can precede discovery of its parent. An old index used the
  // launch kind when hashing that absent parent, including across restarts.
  for (const kind of family) {
    const previous = key('n', stream.project, kind, stream.native)
    if (previous !== stream.id) db.run('UPDATE edges SET parent=? WHERE parent=?', stream.id, previous)
  }
}

function redirect(db, column, from, to, tables = ['calls','observations','edges']) {
  if (from === to) return
  for (const table of tables) db.run(`UPDATE ${table} SET ${column}=? WHERE ${column}=?`, to, from)
}

function nextOrdinal(db, table, parent, id) {
  return db.one(`SELECT coalesce(max(ordinal),0)+1 AS n FROM ${table} WHERE ${parent}=?`,id).n
}

function mergeStructure(db, keep, other) {
  const ids = new Map()
  const compact = new Map(db.all("SELECT native FROM seen WHERE stream=? AND kind='compact'",other.id)
    .map(e => [key('g',other.id,'compact',e.native), key('g',keep.id,'compact',e.native)]))
  const sessions = db.all('SELECT * FROM sessions WHERE stream=? ORDER BY ordinal',other.id)
  for (const old of sessions) {
    // Initial sessions are equivalent. A subsequent segment can be matched
    // only by the executed clear that created it, even if an event was missed.
    const same = old.ordinal === 1 ? db.one('SELECT id FROM sessions WHERE stream=? AND ordinal=1',keep.id) :
      db.one(`SELECT s.id FROM boundaries a JOIN boundaries b ON b.stream=? AND b.operation=a.operation
        JOIN sessions s ON s.id=b.successor AND s.stream=? WHERE a.stream=? AND a.successor=?`,keep.id,keep.id,other.id,old.id)
    if (!same) {
      db.run('UPDATE sessions SET stream=?,ordinal=? WHERE id=?',keep.id,nextOrdinal(db,'sessions','stream',keep.id),old.id)
      continue
    }
    ids.set(old.id,same.id)
    for (const stage of db.all('SELECT * FROM stages WHERE sid=? ORDER BY ordinal',old.id)) {
      const target = stage.kind === 'initial' ? db.one('SELECT id FROM stages WHERE sid=? AND ordinal=1',same.id) :
        db.one('SELECT id FROM stages WHERE id=? AND sid=?',compact.get(stage.id) ?? '',same.id)
      if (target) {
        ids.set(stage.id,target.id)
        redirect(db,'stage',stage.id,target.id)
        db.run('DELETE FROM stages WHERE id=?',stage.id)
      } else {
        db.run('UPDATE stages SET sid=?,ordinal=? WHERE id=?',same.id,nextOrdinal(db,'stages','sid',same.id),stage.id)
      }
    }
    for (const turn of db.all('SELECT * FROM turns WHERE sid=? ORDER BY ordinal',old.id)) {
      const native = turn.unassigned && turn.native === 'unassigned/'+old.id ? 'unassigned/'+same.id : turn.native
      const target = db.one('SELECT id FROM turns WHERE sid=? AND native=?',same.id,native)
      if (target) {
        ids.set(turn.id,target.id)
        redirect(db,'turn',turn.id,target.id)
        db.run('DELETE FROM turns WHERE id=?',turn.id)
      } else {
        db.run('UPDATE turns SET sid=?,ordinal=?,native=? WHERE id=?',same.id,nextOrdinal(db,'turns','sid',same.id),native,turn.id)
      }
    }
    redirect(db,'sid',old.id,same.id)
    for (const field of ['previous','successor']) redirect(db,field,old.id,same.id,['boundaries'])
    db.run(`UPDATE sessions SET born=min(coalesce(born,?),coalesce(?,born)),
      updated=max(coalesce(updated,?),coalesce(?,updated)),ended=coalesce(ended,?),afterClear=max(afterClear,?) WHERE id=?`,
      old.born,old.born,old.updated,old.updated,old.ended,old.afterClear,same.id)
    db.run('DELETE FROM sessions WHERE id=?',old.id)
  }
  return ids
}

function mergeStream(db, keep, other) {
  // Each launcher may have observed a different clear. Partition already
  // archived calls using the same executed-boundary rule as live indexing.
  for (const [from,to] of [[other,keep],[keep,other]]) {
    for (const boundary of db.all(`SELECT operation,at FROM boundaries b WHERE stream=? AND nextNative IS NULL
      AND NOT EXISTS (SELECT 1 FROM boundaries t WHERE t.stream=? AND t.operation=b.operation)
      ORDER BY at`,from.id,to.id)) {
      db.clear(to,{id:boundary.operation,operationId:boundary.operation},boundary.at,{})
      Object.assign(to,db.one('SELECT * FROM streams WHERE id=?',to.id))
    }
  }
  const ids = mergeStructure(db,keep,other)
  // A reader can change launch kind between two tail reads. Preserve disjoint
  // calls and archived item locators, folding only matching native response IDs.
  for (const row of db.all(`SELECT a.native FROM aliases a JOIN aliases b
    ON b.stream=? AND b.native=a.native WHERE a.stream=?`,keep.id,other.id)) {
    const oldId = db.alias(other.id,row.native)
    const retained = db.alias(keep.id,row.native)
    if (oldId === retained) continue
    // Prefer an explicit snapshot over a partial reconstruction for the same call.
    db.run(`UPDATE calls SET (grp,cutoff,mode,breakdown,frozen)=(SELECT grp,cutoff,mode,breakdown,frozen
      FROM calls WHERE id=?) WHERE id=? AND mode<>'snapshot' AND (SELECT mode FROM calls WHERE id=?)='snapshot'`, oldId,retained,oldId)
    db.bindCallAlias(other.id,retained,row.native)
  }
  for (const table of ['aliases','seen','boundaries']) {
    db.run(`UPDATE OR IGNORE ${table} SET stream=? WHERE stream=?`,keep.id,other.id)
    db.run(`DELETE FROM ${table} WHERE stream=?`,other.id)
  }
  for (const table of ['sources','items','calls','observations']) {
    db.run(`UPDATE ${table} SET stream=? WHERE stream=?`,keep.id,other.id)
  }
  const edge = db.one('SELECT * FROM edges WHERE child=?',other.id)
  if (edge) {
    db.link(keep.id,edge.parent === other.id ? keep.id : edge.parent,edge)
    db.run('DELETE FROM edges WHERE child=?',other.id)
  }
  db.run('UPDATE edges SET parent=? WHERE parent=?',keep.id,other.id)
  const owner = launchIdentity(keep,other)
  const location = rank(other.surface)>rank(keep.surface) || keep.inferred && !other.inferred ? other : keep
  const cursor = other.callCount && (other.lastCall ?? 0) > (keep.lastCall ?? 0) ? other : keep
  db.run(`UPDATE streams SET agentKind=?, surface=?, workspace=?, workspaceName=?, host=?, inferred=?,
    sid=?,stage=?,turn=?,grp=?,cumulative=?,born=min(coalesce(born,?),coalesce(?,born)),
    updated=max(coalesce(updated,?),coalesce(?,updated)) WHERE id=?`,
    owner.provider,owner.surface,location.workspace,location.workspaceName,location.host,location.inferred,
    ids.get(cursor.sid) ?? cursor.sid,ids.get(cursor.stage) ?? cursor.stage,ids.get(cursor.turn) ?? cursor.turn,
    cursor.grp,cursor.cumulative,other.born,other.born,other.updated,other.updated,keep.id)
  db.setBroad(keep.id,other.broad,other.broadAt,other.inclusive == null ? undefined : !!other.inclusive,other.broadSource)
  db.run('DELETE FROM streams WHERE id=?',other.id)
}

function* migrationCandidates(db, aliases) {
  const query = `SELECT DISTINCT project,native FROM streams WHERE provider IN (${aliases.map(()=>'?')})
    AND (project,native)>(?,?) ORDER BY project,native LIMIT 128`
  let project = '', native = ''
  for (;;) {
    const rows = db.all(query,...aliases,project,native)
    yield* rows
    if (rows.length < 128) return
    project=rows.at(-1).project
    native=rows.at(-1).native
  }
}

// Called inside the schema-upgrade transaction. Retain the detailed stream's
// historical IDs even when that stream was created under a noncanonical kind.
export function migrateProviderIdentities(db) {
  for (const [family,...aliases] of families) {
    const kinds = [family,...aliases]
    for (const {project,native} of migrationCandidates(db,aliases)) {
      const streams = db.all(`SELECT * FROM streams WHERE project=? AND native=? AND provider IN (${kinds.map(()=>'?')})`,project,native,...kinds)
      if (streams.length > 1) {
        for (const s of streams) {
          Object.assign(s, db.one('SELECT count(*) AS callCount,max(at) AS lastCall FROM calls WHERE project=? AND stream=?',project,s.id))
          s.detailed = !!db.one('SELECT 1 FROM sources WHERE stream=? LIMIT 1',s.id)
        }
        streams.sort((a,b)=>b.callCount-a.callCount || Number(b.detailed)-Number(a.detailed) || rank(b.surface)-rank(a.surface) ||
          Number(b.provider === family)-Number(a.provider === family) || a.id.localeCompare(b.id))
      }
      let [keep,...others] = streams
      for (const other of others) {
        mergeStream(db,keep,other)
        Object.assign(keep, db.one('SELECT * FROM streams WHERE id=?',keep.id))
        keep.lastCall = Math.max(keep.lastCall ?? 0, other.lastCall ?? 0)
      }
      db.run('UPDATE streams SET agentKind=coalesce(agentKind,provider), provider=? WHERE id=?',family,keep.id)
      resolveParentAliases(db,{...keep,provider:family})
    }
  }
}
