const pageSize = 32;
const pair = row => [row.position, row.tie];
const after = (row, boundary) => row.position > boundary[0] || row.position === boundary[0] && row.tie > boundary[1];

// Creation order defines context. Updates to messages and result parts have
// independent write cursors and can arrive after another row has been saved.
// Read just their identifiers before fetching a bounded set of affected rows.
export function changedMessages(db, schema, sessionId, previous, repair) {
  const {messages, parts, modern} = schema;
  const order = modern ? 'seq' : 'time_created';
  const hasPartTime = db.prepare('PRAGMA table_info('+parts+')').all().some(col => col.name === 'time_updated');
  const state = {...previous};
  const published = state.created ?? [-1,''];
  const maxPair = (table, position, tie, fallback) => {
    const row = db.prepare(`SELECT ${position} AS position,${tie} AS tie FROM ${table}
      WHERE session_id=? ORDER BY ${position} DESC,${tie} DESC LIMIT 1`).get(sessionId);
    return row ? pair(row) : fallback;
  };
  if (!state.created) {
    state.updated = maxPair(messages,'time_updated','id',[-1,'']);
    state.parts = maxPair(parts,'rowid','rowid',[-1,-1]);
    if (hasPartTime) state.partUpdates = maxPair(parts,'time_updated','rowid',[-1,-1]);
    if (repair) state.repairThrough = maxPair(messages,order,'id',[-1,'']);
  }
  let more = false;
  function changed(table, position, tie, field, from, column) {
    const rows = db.prepare(`SELECT ${position} AS position,${tie} AS tie,${column} AS id FROM ${table}
      WHERE session_id=? AND (${position},${tie})>(?,?) ORDER BY ${position},${tie} LIMIT ?`).all(sessionId,...from,pageSize+1);
    if (rows.length > pageSize) { more = true; rows.pop(); }
    state[field] = rows.length ? pair(rows.at(-1)) : from;
    return rows;
  }
  const fresh = changed(messages,order,'id','created',published,'id');
  const updates = changed(messages,'time_updated','id','updated',state.updated,'id');
  const inserts = changed(parts,'rowid','rowid','parts',state.parts,'message_id');
  const partUpdates = hasPartTime ? changed(parts,'time_updated','rowid','partUpdates',state.partUpdates,'message_id') : [];
  const ids = new Set([...fresh,...updates,...inserts,...partUpdates].map(row=>row.id));
  if (!ids.size) return {rows:[],state,more};
  const placeholders = [...ids].map(()=>'?').join(',');
  const rows = db.prepare(`SELECT id,${order} AS position,id AS tie,time_created,time_updated${modern?',type AS role,seq':''}
    FROM ${messages}
    WHERE session_id=? AND id IN (${placeholders}) AND (${order},id)<=(?,?) ORDER BY ${order},id`).all(sessionId,...ids,...state.created);
  for (const row of rows) row.repair = !!state.repairThrough && after(row,published) && !after(row,state.repairThrough);
  if (state.repairThrough && fresh.length < pageSize) delete state.repairThrough;
  return {rows,state,more};
}
