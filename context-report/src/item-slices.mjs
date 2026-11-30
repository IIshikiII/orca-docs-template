import {addItem,decode,key} from './ledger-schema.mjs'

// A decoder can identify exact, non-overlapping pieces inside an input a
// previous version stored whole. Replace that occurrence at its original
// position in every frozen prefix, including calls in archived stages.
export function splitItem(db,stream,event) {
  const original = db.one('SELECT * FROM items WHERE id=?',key('i',stream.id,event.originalItemId))
  const pieces = event.itemIds.map(id=>db.one('SELECT * FROM items WHERE id=?',key('i',stream.id,id)))
  if (!pieces.length || pieces.some(row=>!row)) return
  if (!original) {
    for (const row of pieces) db.append(stream.grp,row.id,event.at)
    return
  }
  const prior = decode(original.locator)
  if (!prior || pieces.some(row=>decode(row.locator)?.hash !== prior.hash)) return
  const delta = pieces.length-1
  const replace = value => {
    const next = addItem(decode(value),original,-1)
    for (const row of pieces) addItem(next,row)
    return JSON.stringify(next)
  }
  for (const {grp,pos,at} of db.all('SELECT grp,pos,at FROM members WHERE item=? ORDER BY grp,pos DESC',original.id)) {
    db.run('DELETE FROM members WHERE grp=? AND pos=?',grp,pos)
    if (delta) {
      // Move later rows out of the unique-key space before shifting them.
      db.run('UPDATE members SET pos=-pos WHERE grp=? AND pos>?',grp,pos)
      db.run('UPDATE members SET pos=?-pos WHERE grp=? AND pos<0',delta,grp)
    }
    pieces.forEach((row,i)=>db.run('INSERT INTO members VALUES(?,?,?,?)',grp,pos+i,row.id,at))
    const group = db.one('SELECT breakdown FROM groups WHERE id=?',grp)
    db.run('UPDATE groups SET count=count+?,breakdown=? WHERE id=?',delta,replace(group.breakdown),grp)
    for (const call of db.all('SELECT * FROM calls WHERE grp=? AND cutoff>=?',grp,pos)) {
      call.breakdown = replace(call.breakdown)
      db.run('UPDATE calls SET cutoff=cutoff+?,breakdown=? WHERE id=?',delta,call.breakdown,call.id)
      db.saveUsage(call,decode(call.usage,{}),call.at)
    }
  }
}
