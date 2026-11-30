import { DatabaseSync } from 'node:sqlite';
import { stat } from 'node:fs/promises';
import { digest, fieldValue, renderValue, toolInfo } from './decode.mjs';
import { fileId, pageText } from './jsonl.mjs';
import { measure } from './tokens.mjs';

function readOnly(path) {
  const db = new DatabaseSync(path,{readOnly:true,timeout:100});
  db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON');
  return db;
}
export function* codexRows(path, cwds, ids) {
  let db;
  try {
    db = readOnly(path);
    const byCwd = db.prepare('SELECT rowid AS cursor, id, cwd, rollout_path FROM threads WHERE cwd=? AND rowid>? ORDER BY rowid LIMIT 64');
    const byId = db.prepare('SELECT id, cwd, rollout_path FROM threads WHERE id=?');
    for (const id of ids) { const row=byId.get(id); if (row) yield row; }
    for (const cwd of cwds) yield* pages(byCwd,cwd);
  } catch { /* An older index can always be discovered from JSONL headers. */ }
  finally { db?.close(); }
}
function* pages(query, cwd) {
  let cursor = -1;
  for (;;) {
    // End the read transaction before yielding to the host scheduler. A slow
    // historical backfill must not pin the provider's WAL.
    const rows = query.all(cwd,cursor);
    yield* rows;
    if (rows.length < 64) return;
    cursor = rows.at(-1).cursor;
  }
}
function schema(db) {
  const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(t=>t.name));
  const modern = tables.has('session_v2');
  if (!modern && !tables.has('session')) return null;
  return {sessions:modern?'session_v2':'session',messages:modern?'session_message':'message',parts:modern?'session_part':'part',modern};
}
export function* sqlSessions(path,cwds) {
  let db;
  try {
    db=readOnly(path);
    const s=schema(db); if (!s) return;
    const q=db.prepare('SELECT rowid AS cursor,id,directory,parent_id FROM '+s.sessions+' WHERE directory=? AND rowid>? ORDER BY rowid LIMIT 64');
    for (const cwd of cwds) yield* pages(q,cwd);
  } catch { /* Generic Orca session metadata remains usable for an unknown schema. */ }
  finally { db?.close(); }
}
const identity = id => typeof id==='string' && id.length<200 && id.length>0 && !/[\u0000-\u001f]/.test(id);
const size = n => Number.isSafeInteger(n) && n>=0 ? n : undefined;

function accounting(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const input = size(raw.input), output = size(raw.output), reasoning = size(raw.reasoning);
  const cached = size(raw.cache?.read), write = size(raw.cache?.write), total = size(raw.total);
  if (input == null && output == null && total == null) return null;
  // OpenCode stores non-cached input and visible output. Some older model
  // SDKs supplied inclusive output; an explicit total resolves that case.
  const fullInput = input == null ? undefined : input + (cached || 0) + (write || 0);
  const fullOutput = output == null ? undefined :
    fullInput != null && total === fullInput + output ? output : output + (reasoning || 0);
  return {input:fullInput,cached,output:fullOutput,reasoning,total,
    fields:{input,output,cache_read:cached,cache_write:write,reasoning}};
}

function sessionMetadata(db, table, id) {
  const columns = new Set(db.prepare('PRAGMA table_info(' + table + ')').all().map(c=>c.name));
  const desired = ['id','directory','parent_id','fork_session_id','time_created','tokens_input',
    'tokens_output','tokens_reasoning','tokens_cache_read','tokens_cache_write'];
  return db.prepare('SELECT ' + desired.filter(c=>columns.has(c)).join(',') + ' FROM ' + table + ' WHERE id=?').get(id);
}

function messageEvents(source, generation, row, message, parts, session) {
  const events = [];
  const role = row.role || message.role || message.type;
  const model = message.modelID || message.model?.modelID || message.model?.id;
  const locator = {path:source.path,provider:source.provider,generation,format:'sql',sessionId:source.nativeId,messageId:row.id};
  const inherited = session.fork_session_id && row.seq != null &&
    row.id.endsWith('_' + row.seq) && row.time_created <= session.time_created;
  // OpenCode v2 copies the parent's completed rows with IDs ending in the
  // original seq, preserving timestamps. Their content survives in the child.
  if (role === 'user' && !inherited) events.push({type:'turn',id:'turn:' + row.id,turnId:row.id,at:row.time_created});
  if ((role === 'assistant' || role === 'compaction' && message.tokens) && !inherited) {
    const turnId = identity(message.parentID) ? message.parentID : undefined;
    events.push({type:'call',id:'start:' + row.id,callId:row.id,turnId,at:row.time_created});
    const usage = accounting(message.tokens);
    if (usage) events.push({type:'usage',id:'usage:'+row.id+':'+row.time_updated,callId:row.id,turnId,
      at:message.time?.completed ?? row.time_updated,...usage});
  }
  if (role === 'compaction' && message.status === 'completed' && !inherited) {
    events.push({type:'compact',id:'compact:' + row.id,at:row.time_updated,automatic:message.reason === 'auto'});
  }
  function add(data, ref, field, origin, info = {}) {
    const value = fieldValue(data,field);
    const eventId = 'item:' + row.id + ':' + (ref.partId ?? 'message') + ':' + field.join('.');
    events.push({type:'item',id:eventId,itemId:eventId,origin,at:row.time_updated,...info,
      ...measure(typeof value === 'string' ? value : undefined,model),
      locator:typeof value === 'string' ? {...locator,...ref,field} : undefined});
  }
  function content(data, ref, field, block) {
    if (!block || typeof block !== 'object') return;
    if (block.type === 'tool') {
      const info = toolInfo(block.name || block.tool,block.state?.input,source);
      if (Array.isArray(block.state?.content)) {
        block.state.content.forEach((v,i)=>add(data,ref,[...field,'state','content',i,...(typeof v?.text==='string'?['text']:[])],info.origin,info));
      } else if (block.state?.status === 'completed') add(data,ref,[...field,'state','output'],info.origin,info);
      return;
    }
    const origin = block.type === 'reasoning' ? 'reasoning' : ['assistant','user','system'].includes(role) ? role : 'unknown';
    if (typeof block.text === 'string') add(data,ref,[...field,'text'],origin);
    else if (['file','image','media'].includes(block.type)) add(data,ref,field,origin);
  }
  const ref = {hash:digest(row.data)};
  if (typeof message.text === 'string') add(message,ref,['text'],role==='user'?'user':role==='system'?'system':'unknown');
  if (role === 'compaction' && typeof message.summary === 'string') add(message,ref,['summary'],'summary');
  if (Array.isArray(message.content)) message.content.forEach((v,i)=>content(message,ref,['content',i],v));
  let bytes = 0, skipped = 0;
  for (const p of parts) {
    if (!p.data) { skipped++; continue; }
    try {
      const v = JSON.parse(p.data);
      bytes += p.bytes;
      content(v,{hash:digest(p.data),partId:p.partId},[],v);
    } catch { skipped++; }
  }
  return {events,bytes,skipped};
}

export async function readSqlBatch(source, previous, {signal} = {}) {
  let db;
  try {
    const st = await stat(source.path), generation = fileId(st);
    const wal = await stat(source.watchFile || source.path+'-wal').catch(()=>null);
    const watching = {mtime:st.mtimeMs,watchMtime:wal?.mtimeMs ?? -1,watchSize:wal?.size ?? -1,seenSize:st.size};
    if (previous?.generation === generation && previous.decoderVersion === 2 && !previous.more && previous.available !== false &&
      Object.entries(watching).every(([k,v])=>previous[k]===v)) {
      return {events:[],checkpoint:previous,bytesRead:0,skipped:0,more:false,available:true};
    }
    signal?.throwIfAborted();
    db = readOnly(source.path);
    const sch = schema(db);
    if (!sch) throw Error();
    const session = sessionMetadata(db,sch.sessions,source.nativeId);
    if (!session || source.cwd && session.directory !== source.cwd) throw Error();
    const cp = previous?.generation === generation && previous.decoderVersion === 2 ?
      {...previous} : {generation,decoderVersion:2,line:0,state:{time:-1,id:''}};
    const {time,id} = cp.state;
    const payload = 'length(data) AS bytes,CASE WHEN length(data)<=2097152 THEN data END AS data';
    const query = 'SELECT id,time_created,time_updated,' + (sch.modern?'type AS role,seq,':'') + payload + ' FROM ' + sch.messages +
      ' WHERE session_id=? AND (time_updated>? OR (time_updated=? AND id>?)) ORDER BY time_updated,id LIMIT 33';
    const rows = db.prepare(query).all(source.nativeId,time,time,id);
    const events = [];
    if (identity(session.parent_id)) events.push({type:'lineage',id:'parent:' + source.nativeId,parentNativeId:session.parent_id});
    const lifetime = accounting({input:session.tokens_input,output:session.tokens_output,reasoning:session.tokens_reasoning,
      cache:{read:session.tokens_cache_read,write:session.tokens_cache_write}});
    if (lifetime?.input != null && lifetime.output != null && lifetime.input + lifetime.output > 0) {
      const total = lifetime.input + lifetime.output;
      events.push({type:'lifetime',id:'provider-total:' + total,total});
    }
    const partKey = sch.modern ? 'ordinal' : 'id';
    const parts = db.prepare('SELECT ' + partKey + ' AS partId,' + payload + ' FROM ' + sch.parts +
      ' WHERE session_id=? AND message_id=? ORDER BY ' + (sch.modern?'ordinal':'time_created,id') + ' LIMIT 513');
    let bytesRead = 0, skipped = 0;
    for (const row of rows.slice(0,32)) {
      cp.line++; cp.state = {time:row.time_updated,id:row.id};
      if (!row.data) { skipped++; continue; }
      try {
        bytesRead += row.bytes;
        const result = messageEvents(source,generation,row,JSON.parse(row.data),parts.iterate(source.nativeId,row.id),session);
        events.push(...result.events); bytesRead += result.bytes; skipped += result.skipped;
      } catch { skipped++; }
    }
    Object.assign(cp,watching,{offset:st.size,more:rows.length>32});
    return {events,checkpoint:cp,bytesRead,skipped,more:cp.more,available:true};
  } catch (error) {
    if (signal?.aborted) throw error;
    return {events:[],checkpoint:previous || {},bytesRead:0,skipped:0,more:false,available:false};
  }
  finally { db?.close(); }
}

export async function readSqlBody(loc,page) {
  let db;
  try {
    if (fileId(await stat(loc.path)) !== loc.generation) return {available:false};
    db = readOnly(loc.path);
    const sch = schema(db), isPart = loc.partId != null;
    const where = isPart ? 'message_id=? AND ' + (sch.modern?'ordinal':'id') + '=?' : 'id=?';
    const query = db.prepare('SELECT data FROM ' + (isPart?sch.parts:sch.messages) + ' WHERE session_id=? AND ' + where + ' AND length(data)<=2097152');
    const row = isPart ? query.get(loc.sessionId,loc.messageId,loc.partId) : query.get(loc.sessionId,loc.messageId);
    if (!row || digest(row.data) !== loc.hash) return {available:false};
    return pageText(renderValue(fieldValue(JSON.parse(row.data),loc.field)),page);
  } catch { return {available:false}; }
  finally { db?.close(); }
}
