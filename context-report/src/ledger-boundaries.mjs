import { addItem, decode, emptyBreakdown, key } from './ledger-schema.mjs'

// Provider usage and executed command events can arrive through independent journals.
// The authoritative command timestamp can split an already-indexed interval. Keep
// the calls, stable locators and counters, but discard unsupported input before clear.
export function splitIndexedHistory(db,stream,previous,next,at) {
  if (at == null || previous.updated == null || previous.updated <= at) return
  const stages = db.all('SELECT * FROM stages WHERE sid=? ORDER BY ordinal',previous.id)
  const oldStage = stages.findLast(s=>s.at == null || s.at<=at)
  const stageAfter = new Set(stages.filter(s=>s.at != null && s.at>at).map(s=>s.id))
  let n = 1
  for (const id of stageAfter) db.run('UPDATE stages SET sid=?,ordinal=? WHERE id=?',next.sid,++n,id)
  const turnAfter = new Set(db.all('SELECT id FROM turns WHERE sid=? AND at>? ORDER BY ordinal',previous.id,at).map(t=>t.id))
  n = 0
  for (const id of turnAfter) db.run('UPDATE turns SET sid=?,ordinal=? WHERE id=?',next.sid,++n,id)
  const calls = db.all('SELECT * FROM calls WHERE sid=? AND coalesce(started,at)>? ORDER BY cutoff',previous.id,at)
  const oldGroup = oldStage && key('x',oldStage.id)
  const additions = oldGroup ? db.all(`SELECT m.item,m.pos,m.at,i.origin,i.size,i.basis FROM members m
    JOIN items i ON i.id=m.item WHERE m.grp=? AND m.at>? ORDER BY m.pos`,oldGroup,at) : []
  let count = 0, unassigned = null
  const breakdown = emptyBreakdown()
  function extend(cutoff) {
    while (count<additions.length && additions[count].pos<=cutoff) {
      const item = additions[count++]
      db.run('INSERT INTO members VALUES(?,?,?,?)',next.grp,count,item.item,item.at)
      addItem(breakdown,item)
    }
  }
  for (const call of calls) {
    const stage = stageAfter.has(call.stage) ? call.stage : next.stage
    if (!turnAfter.has(call.turn) && !unassigned) unassigned = db.setTurn(next,'unassigned/'+next.sid,call.started ?? call.at,null,true)
    const turn = turnAfter.has(call.turn) ? call.turn : unassigned
    db.run('UPDATE calls SET sid=?,stage=?,turn=? WHERE id=?',next.sid,stage,turn,call.id)
    // Explicit request snapshots have their own group. Their membership is
    // evidence for that invocation regardless of when the host delivered clear.
    if (call.grp === oldGroup) {
      extend(call.cutoff)
      call.mode = 'partial'
      call.breakdown = JSON.stringify(breakdown)
      db.run('UPDATE calls SET grp=?,cutoff=?,mode=?,breakdown=? WHERE id=?',
        next.grp,count,call.mode,call.breakdown,call.id)
      db.saveUsage(call,decode(call.usage),call.at)
    }
  }
  extend(Infinity)
  db.run('UPDATE groups SET count=?,breakdown=? WHERE id=?',count,JSON.stringify(breakdown),next.grp)
  for (const id of turnAfter) {
    db.run('UPDATE edges SET sid=?,stage=CASE WHEN stage=? THEN ? ELSE stage END WHERE sid=? AND turn=?',
      next.sid,oldStage?.id ?? null,next.stage,previous.id,id)
  }
  db.run(`UPDATE observations SET sid=?,stage=CASE WHEN stage=? THEN ? ELSE stage END,
    turn=CASE WHEN turn IN(SELECT id FROM turns WHERE sid=?) THEN turn ELSE ? END WHERE sid=? AND at>?`,
    next.sid,oldStage?.id ?? null,next.stage,next.sid,unassigned,previous.id,at)
  const lastStage = [...stageAfter].at(-1) ?? next.stage
  const lastTurn = turnAfter.has(stream.turn) ? stream.turn : unassigned
  db.run('UPDATE streams SET stage=?,turn=?,grp=? WHERE id=?',lastStage,lastTurn,key('x',lastStage),next.id)
  db.run('UPDATE sessions SET updated=?,ended=? WHERE id=?',previous.updated,previous.ended,next.sid)
}
