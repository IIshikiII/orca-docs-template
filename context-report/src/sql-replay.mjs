import { decode, key } from './ledger-schema.mjs';

// Decoder v4 replays an intact v2/v3 SQL journal in provider order. Build a
// separate prefix for each original stage; other sources, archived scopes and
// already-recorded charges keep their original records and IDs.
export function repairSqlProjection(db, stream, event) {
  if (!['opencode','kilo'].includes(stream.provider)) return;
  const callId = event.callId && db.alias(stream.id, event.callId);
  const call = callId && db.one('SELECT * FROM calls WHERE id=? AND stream=?', callId, stream.id);
  if (call && call.started !== event.at) return;
  const sid = call?.sid ?? db.one(`SELECT id FROM sessions WHERE stream=? AND
    (born IS NULL OR born<=?) AND (ended IS NULL OR ended>=?) ORDER BY ordinal DESC LIMIT 1`,
    stream.id,event.at,event.at)?.id ?? db.one('SELECT id FROM sessions WHERE stream=? ORDER BY ordinal LIMIT 1',stream.id)?.id;
  if (!sid) return;
  const stage = call?.stage ?? db.one(`SELECT id FROM stages WHERE sid=? AND (at IS NULL OR at<=?)
    ORDER BY ordinal DESC LIMIT 1`,sid,event.at)?.id ?? key('g',sid,1);
  let group = db.newGroup(key('sql-prefix-v4',stage));
  if (call) {
    // Retain an old membership the remaining journal no longer explains.
    // A row produced by this very assistant cannot have supplied its input.
    // Keep this exception local to that historic call.
    let callGroup = group;
    const archived = db.all(`SELECT m.item,m.at,i.locator FROM members m JOIN items i ON i.id=m.item
      WHERE m.grp=? AND m.pos<=? AND NOT EXISTS
        (SELECT 1 FROM members present WHERE present.grp=? AND present.item=m.item) ORDER BY m.pos`,
      call.grp,call.cutoff,group).filter(item=>decode(item.locator)?.messageId !== event.callId);
    if (archived.length) {
      callGroup = db.newGroup(key('sql-prefix-v4-archive',call.id));
      db.run('INSERT OR IGNORE INTO members SELECT ?,pos,item,at FROM members WHERE grp=?',callGroup,group);
      db.run('UPDATE groups SET (count,breakdown)=(SELECT count,breakdown FROM groups WHERE id=?) WHERE id=?',group,callGroup);
      for (const item of archived) db.append(callGroup,item.item,item.at);
    }
    const {count, breakdown} = db.one('SELECT count,breakdown FROM groups WHERE id=?', callGroup);
    const turn = event.turnId && db.one('SELECT id FROM turns WHERE sid=? AND native=?',sid,event.turnId)?.id;
    db.run('UPDATE calls SET grp=?,cutoff=?,breakdown=?,mode=?,turn=? WHERE id=?',
      callGroup,count,breakdown,'partial',turn || call.turn,call.id);
    db.saveUsage({...call,breakdown,mode:'partial'},decode(call.usage),call.at);
  }
  if (event.submitted) {
    db.run('UPDATE turns SET at=min(coalesce(at,?),?) WHERE sid=? AND native=?',event.at,event.at,sid,event.submitted);
  }
  if (event.compactId) group = db.newGroup(key('sql-prefix-v4',key('g',stream.id,'compact',event.compactId)));
  for (const item of event.itemIds) db.append(group,key('i',stream.id,item),event.at);
}
