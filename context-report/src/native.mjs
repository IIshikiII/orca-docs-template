// Orca's native-chat journal supplements the public history API. Only read the
// versioned fields we recognize. SQLite is opened read-only and never created.
import {DatabaseSync} from 'node:sqlite'
import {existsSync} from 'node:fs'
import {homedir} from 'node:os'
import {join} from 'node:path'

export function nativeDatabasePath(env = process.env) {
  const config = process.platform === 'darwin' ? join(homedir(), 'Library', 'Application Support') :
    process.platform === 'win32' ? env.APPDATA : env.XDG_CONFIG_HOME || join(homedir(), '.config')
  return join(config || homedir(), 'orca', 'agent-session-domain.db')
}

export class NativeJournal {
  constructor(path = nativeDatabasePath()) {
    this.path = path
    this.cache = new Map()
  }
  reset() {
    this.db?.close()
    this.db = null
    this.cache.clear()
    this.unavailable = false
  }
  snapshot(workspaces) {
    if (!workspaces.length || !existsSync(this.path)) return []
    try {
      this.db ??= new DatabaseSync(this.path, {readOnly: true, timeout: 50})
      // Public host API 1.10 returns identity:wt2:… while the native journal
      // persists <repository-id>::<worktree-path>. Bind both through the
      // *same* local Orca workspace row, never by a name or prefix.
      const aliases = new Map()
      for (const w of workspaces) {
        aliases.set(w.id,w.id)
        if (w.kind === 'worktree' && w.projectId && w.path) aliases.set(w.projectId+'::'+w.path,w.id)
      }
      const ids = [...aliases.keys()]
      const query = this.db.prepare(`SELECT j.session_id AS hostSessionId,j.workspace_id AS workspaceId,
        j.epoch, j.last_sequence AS sequence, j.last_activity_at AS updatedAt,
        json_extract(a.record_json,'$.createdAt') AS startedAt, json_extract(a.record_json,'$.provider') AS provider,
        json_extract(a.record_json,'$.location.executionHostId') AS hostId,
        json_extract(a.record_json,'$.location.wslDistro') AS wsl, a.adopted_native_id AS adopted,
        json_extract(a.record_json,'$.accountHome.path') AS accountHome,
        json_extract(a.record_json,'$.providerContextBoundary.clearedAt') AS lastClear
        FROM journal_chat_state j JOIN agent_session_records a ON a.session_id=j.session_id
        WHERE j.workspace_id IN (${ids.map(() => '?').join(',')})`)
      const results = []
      for (const record of query.all(...ids)) {
        if (record.hostId !== 'local' || record.wsl || !record.provider) continue
        record.workspaceId = aliases.get(record.workspaceId)
        const key = record.hostSessionId
        const cached = this.cache.get(key)
        if (cached && record.epoch === cached.epoch && record.adopted === cached.adopted &&
            record.lastClear === cached.lastClear && (record.sequence === cached.sequence ||
              cached.entries.every(e => !e.placeholder || e.provider !== 'codex'))) {
          for (const e of cached.entries) {
            e.sequence=record.sequence
            e.updatedAt=record.updatedAt
          }
          cached.sequence=record.sequence
          results.push(...cached.entries)
          continue
        }
        const entries = this.identities(record)
        this.cache.set(key, {sequence: record.sequence, epoch:record.epoch, adopted:record.adopted,lastClear:record.lastClear, entries})
        results.push(...entries)
      }
      this.unavailable = false
      return results
    } catch {
      // Unrecognized host schemas and a busy journal leave provider history usable.
      this.unavailable = true
      return []
    }
  }
  identities(record) {
    const args = [record.hostSessionId, record.epoch]
    const threads = record.provider !== 'codex' ? [] : this.db.prepare(`SELECT codex_thread_id AS id, min(ordinal) AS first, max(ordinal) AS last
      FROM journal_items WHERE session_id=? AND epoch=? AND codex_thread_id IS NOT NULL
      GROUP BY codex_thread_id ORDER BY first`).all(...args)
    // A Codex response carries an explicit thread id, even on Orca versions which
    // drop the previous handle from the chain after a native /clear.
    const identityAt = ordinal => threads.findLast(t => t.first <= ordinal)?.id ?? threads[0]?.id ?? record.adopted ?? record.hostSessionId
    const ids = new Set(threads.map(t => t.id))
    if (record.adopted) ids.add(record.adopted)
    if (!ids.size) ids.add(record.hostSessionId)
    const events = new Map(Array.from(ids, id => [id, []]))
    const boundaries = this.db.prepare(`SELECT ordinal, json_extract(payload_json,'$.body.contextClear.operationId') AS id,
      json_extract(payload_json,'$.body.contextClear.clearedAt') AS at FROM journal_items
      WHERE session_id=? AND epoch=? AND context_clear=1 AND hidden=0 ORDER BY ordinal`).all(...args)
    const starts = new Map(), ends = new Map()
    for (const [i,b] of boundaries.entries()) {
      if (!b.id || !Number.isSafeInteger(b.at)) continue
      const owner = identityAt(b.ordinal)
      const following = boundaries[i+1]?.ordinal ?? Infinity
      const next = threads.find(t => t.first > b.ordinal && t.first < following)?.id ??
        (i === boundaries.length-1 ? record.adopted : null)
      if (next && next !== owner) {
        ends.set(owner,b.ordinal)
        starts.set(next,b.ordinal)
      }
      events.get(owner)?.push({type:'clear', id:b.id, at:b.at, ...(next && next !== owner ? {nextNativeId:next} : {})})
    }
    return [...ids].map(id => ({...record, nativeId:id, id, provider:record.provider, surface:'native',
      placeholder: id === record.hostSessionId && !record.adopted, events: events.get(id),
      journalStart:starts.get(id) ?? 0,journalEnd:ends.get(id) ?? Number.MAX_SAFE_INTEGER,
      current: id === (record.adopted || threads.at(-1)?.id || record.hostSessionId)}))
  }
  // Use only submitted, structured native turns if there is no provider transcript.
  // Orca messages and tool calls do not establish model-call or token boundaries.
  turns(entry, after = 0) {
    if (!this.db) return []
    try {
      return this.db.prepare(`SELECT ordinal, turn_id AS id,
        json_extract(payload_json,'$.body.startedAt') AS at FROM journal_items
        WHERE session_id=? AND epoch=? AND ordinal>? AND ordinal<? AND kind='turn' AND hidden=0 AND turn_id IS NOT NULL
        ORDER BY ordinal LIMIT 128`).all(entry.hostSessionId, entry.epoch, Math.max(after,entry.journalStart ?? 0),
          entry.journalEnd ?? Number.MAX_SAFE_INTEGER)
    } catch { return [] }
  }
}
