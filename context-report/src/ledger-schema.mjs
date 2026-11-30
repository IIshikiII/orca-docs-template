import { createHash } from 'node:crypto'

export const schemaVersion = 8
export const basisRank = { unknown: 0, coarse: 1, tokenizer: 2, measured: 3 }
export const origins = new Set(['system', 'instructions', 'file', 'tools', 'user', 'assistant',
  'reasoning', 'command', 'external', 'summary', 'unknown'])

export function key(type, ...parts) {
  return type + '_' + createHash('sha256').update(JSON.stringify(parts)).digest('base64url').slice(0, 30)
}

export function tokens(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null
}

export function time(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.trunc(value)
  if (typeof value !== 'string' || !value) return null
  // A range chosen in a calendar is relative to the user's local midnight.
  const parsed = Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(value) ? value + 'T00:00:00' : value)
  return Number.isFinite(parsed) ? parsed : null
}

export function label(value, limit = 500) {
  return typeof value === 'string' && value && !/[\r\n\x00-\x08]/.test(value)
    ? value.slice(0, limit) : null
}

export function decode(value, fallback = null) {
  return value == null ? fallback : JSON.parse(value)
}

export function basis(value, size) {
  return size == null ? 'unknown' : Object.hasOwn(basisRank, value) ? value : 'measured'
}

export function emptyBreakdown() {
  return { counts: {}, grades:{}, unknown: 0, known: 0, measured: 0, tokenizer: 0, coarse: 0, size: 0 }
}

export function addItem(b, row, weight = 1) {
  const origin = row.origin
  b.counts[origin] ??= 0
  b.grades ??= {}
  const byOrigin = b.grades[origin] ??= { measured:0,tokenizer:0,coarse:0,unknown:0 }
  byOrigin[row.size == null ? 'unknown':row.basis] += weight
  if (row.size == null) b.unknown += weight
  else {
    b.counts[origin] += row.size * weight
    b.size += row.size * weight
    b.known += weight
    if (Object.hasOwn(basisRank, row.basis)) b[row.basis] += weight
  }
  if (weight < 0 && b.counts[origin] === 0 && Object.values(byOrigin).every(n=>n<=0)) {
    delete b.counts[origin]
    delete b.grades[origin]
  }
  return b
}

// A provider may store its instructions separately from conversational history.
// Calls share both prefixes, while each breakdown remains independently updatable.
export function compositionBreakdown(row) {
  const base = decode(row.breakdown)
  if (!row.supplementBreakdown) return base
  const supplement = decode(row.supplementBreakdown)
  for (const field of ['known','unknown','measured','tokenizer','coarse','size']) base[field] += supplement[field]
  base.grades ??= {}
  for (const [origin,size] of Object.entries(supplement.counts)) {
    base.counts[origin] = (base.counts[origin] ?? 0) + size
    const grades = base.grades[origin] ??= {measured:0,tokenizer:0,coarse:0,unknown:0}
    for (const [basis,count] of Object.entries(supplement.grades[origin])) grades[basis] += count
  }
  return base
}

export const memberSchema = `CREATE TABLE members(grp TEXT NOT NULL, pos INTEGER NOT NULL,
  item TEXT NOT NULL, at INTEGER, PRIMARY KEY(grp,pos)) WITHOUT ROWID;
  CREATE INDEX itemGroups ON members(item,grp,pos);`
export const boundarySchema = `CREATE TABLE boundaries(stream TEXT NOT NULL, operation TEXT NOT NULL,
  previous TEXT NOT NULL, successor TEXT, nextNative TEXT, at INTEGER,
  PRIMARY KEY(stream,operation)) WITHOUT ROWID;`
const fragmentSchema = `CREATE TABLE history_parts(call TEXT NOT NULL,part TEXT NOT NULL,total INTEGER NOT NULL,
  PRIMARY KEY(call,part)) WITHOUT ROWID;`
const supplementSchema = `CREATE TABLE call_context(call TEXT PRIMARY KEY,grp TEXT NOT NULL) WITHOUT ROWID;
  CREATE INDEX contextGroup ON call_context(grp,call);`
export const migrateFromSix = `ALTER TABLE streams ADD COLUMN agentKind TEXT;
  ${supplementSchema}`
export const migrateFromThree = `ALTER TABLE streams ADD COLUMN broadSource TEXT DEFAULT 'history';
  ${fragmentSchema}`
// Older projections could improve token counts but left an early generic command
// attribution in place. Replay only affected Codex journals in normal bounded batches.
export const migrateFromFour = `UPDATE sources SET checkpoint=json_remove(checkpoint,'$.decoderVersion')
  WHERE json_extract(checkpoint,'$.source.provider')='codex' AND stream IN
  (SELECT DISTINCT i.stream FROM items i JOIN streams n ON n.id=i.stream
   WHERE n.provider='codex' AND i.origin IN ('command','unknown'));`
export const migrateFromFive = `ALTER TABLE sessions ADD COLUMN afterClear INTEGER NOT NULL DEFAULT 0;
  UPDATE sessions SET afterClear=1 WHERE ordinal>1 OR id IN (SELECT successor FROM boundaries);`
export const migrateFromOne = `ALTER TABLE members RENAME TO members_v1;
  DROP INDEX itemGroups;
  ${memberSchema}
  INSERT INTO members(grp,pos,item) SELECT grp,pos,item FROM members_v1;
  DROP TABLE members_v1;
  ${boundarySchema}`
export const migrateFromTwo = `ALTER TABLE streams ADD COLUMN inferred INTEGER NOT NULL DEFAULT 0;
  UPDATE streams SET inferred=1 WHERE id IN (SELECT child FROM edges);
  UPDATE streams AS n SET workspace=(
    SELECT json_extract(checkpoint,'$.source.workspaceId') FROM sources WHERE stream=n.id AND
      json_extract(checkpoint,'$.source.workspaceId') IS NOT NULL LIMIT 1),inferred=0
    WHERE inferred=1 AND (SELECT count(DISTINCT json_extract(checkpoint,'$.source.workspaceId'))
      FROM sources WHERE stream=n.id)=1;
  UPDATE streams AS n SET workspaceName=coalesce((SELECT candidate.workspaceName FROM streams candidate
    WHERE candidate.project=n.project AND candidate.workspace=n.workspace AND candidate.id<>n.id
    AND candidate.workspaceName IS NOT NULL AND candidate.id NOT IN(SELECT child FROM edges) LIMIT 1),workspaceName)
    WHERE id IN(SELECT child FROM edges);`

export const schema = `
  CREATE TABLE streams(
    id TEXT PRIMARY KEY, project TEXT NOT NULL, host TEXT, workspace TEXT NOT NULL, workspaceName TEXT,
    provider TEXT NOT NULL, native TEXT NOT NULL, surface TEXT, born INTEGER, updated INTEGER,
    sid TEXT, stage TEXT, turn TEXT, grp TEXT, broad INTEGER, broadAt INTEGER, inclusive INTEGER DEFAULT 0,
    cumulative TEXT, inferred INTEGER NOT NULL DEFAULT 0, broadSource TEXT DEFAULT 'history', agentKind TEXT, UNIQUE(project,provider,native)
  );
  CREATE TABLE sessions(
    id TEXT PRIMARY KEY, stream TEXT NOT NULL, ordinal INTEGER NOT NULL, born INTEGER, updated INTEGER,
    ended INTEGER, afterClear INTEGER NOT NULL DEFAULT 0, UNIQUE(stream,ordinal)
  );
  CREATE TABLE stages(
    id TEXT PRIMARY KEY, sid TEXT NOT NULL, ordinal INTEGER NOT NULL, kind TEXT NOT NULL, at INTEGER,
    beforeSize INTEGER, afterSize INTEGER, UNIQUE(sid,ordinal)
  );
  CREATE TABLE turns(
    id TEXT PRIMARY KEY, sid TEXT NOT NULL, native TEXT, ordinal INTEGER NOT NULL, at INTEGER, task TEXT,
    unassigned INTEGER NOT NULL DEFAULT 0, UNIQUE(sid,ordinal)
  );
  CREATE INDEX turnNative ON turns(native,sid);
  CREATE TABLE groups(id TEXT PRIMARY KEY, count INTEGER NOT NULL, breakdown TEXT NOT NULL);
  CREATE TABLE items(
    id TEXT PRIMARY KEY, project TEXT NOT NULL, stream TEXT NOT NULL, origin TEXT NOT NULL, operation TEXT,
    source TEXT, size INTEGER, basis TEXT NOT NULL, method TEXT, locator TEXT
  );
  ${memberSchema}
  ${boundarySchema}
  ${fragmentSchema}
  ${supplementSchema}
  CREATE TABLE calls(
    id TEXT PRIMARY KEY, project TEXT NOT NULL, stream TEXT NOT NULL, sid TEXT NOT NULL, stage TEXT NOT NULL,
    turn TEXT NOT NULL, started INTEGER, at INTEGER, grp TEXT NOT NULL, cutoff INTEGER NOT NULL,
    mode TEXT NOT NULL, breakdown TEXT NOT NULL, frozen INTEGER NOT NULL,
    usage TEXT NOT NULL DEFAULT '{}', total INTEGER, bare INTEGER, cached INTEGER, output INTEGER,
    unallocated INTEGER, partial INTEGER NOT NULL DEFAULT 1, estimated INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX projectCalls ON calls(project,sid,turn,stage);
  CREATE INDEX turnCalls ON calls(turn,at);
  CREATE INDEX callGroup ON calls(grp,cutoff);
  CREATE TABLE aliases(stream TEXT NOT NULL, native TEXT NOT NULL, call TEXT NOT NULL,
    PRIMARY KEY(stream,native)) WITHOUT ROWID;
  CREATE TABLE edges(
    child TEXT PRIMARY KEY, parent TEXT NOT NULL, sid TEXT, turn TEXT, stage TEXT,
    nativeTurn TEXT, nativeCall TEXT
  );
  CREATE INDEX parentEdges ON edges(parent);
  CREATE TABLE observations(
    stream TEXT NOT NULL, sid TEXT NOT NULL, stage TEXT, turn TEXT, call TEXT, at INTEGER, operation TEXT, source TEXT
  );
  CREATE INDEX observedSession ON observations(sid);
  CREATE TABLE seen(stream TEXT NOT NULL, kind TEXT NOT NULL, native TEXT NOT NULL,
    PRIMARY KEY(stream,kind,native)) WITHOUT ROWID;
  CREATE TABLE sources(
    project TEXT NOT NULL, id TEXT NOT NULL, path TEXT NOT NULL, stream TEXT NOT NULL,
    available INTEGER NOT NULL, checkpoint TEXT NOT NULL, PRIMARY KEY(project,id)
  ) WITHOUT ROWID;
  CREATE INDEX sourceStream ON sources(stream);
  CREATE TABLE settings(key TEXT PRIMARY KEY, value TEXT NOT NULL);
  INSERT INTO settings VALUES ('accounting-method','inclusive-v1'),('coarse-method','utf8-bytes/4-v1');
`
