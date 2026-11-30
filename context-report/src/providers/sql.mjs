import { DatabaseSync } from 'node:sqlite';
import { stat } from 'node:fs/promises';
import { digest, fieldValue, renderValue, toolInfo } from './decode.mjs';
import { fileId, pageText } from './jsonl.mjs';
import { instructionBody, instructionReader } from './opencode-instructions.mjs';
import { changedMessages } from './sql-updates.mjs';
import { measure } from './tokens.mjs';

const decoderVersion = 4;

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
  return {sessions:modern?'session_v2':'session',messages:modern?'session_message':'message',parts:modern?'session_part':'part',modern,
    instructions:modern && tables.has('instruction_state') && tables.has('instruction_blob')};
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

function messageEvents(source, generation, row, message, parts, session, instructions) {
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
    if (role === 'assistant' && instructions?.forCall) events.push(...instructions.forCall(row, model));
    const usage = accounting(message.tokens);
    if (usage) events.push({type:'usage',id:'usage:'+row.id+':'+row.time_updated,callId:row.id,turnId,
      at:message.time?.completed ?? row.time_updated,...usage});
  }
  if (role === 'compaction' && message.status === 'completed' && !inherited) {
    events.push({type:'compact',id:'compact:' + row.id,at:row.time_updated,automatic:message.reason === 'auto'});
  }
  function add(data, ref, field, origin, info = {}, slot, inner = field) {
    const value = fieldValue(data,field);
    const eventId = 'item:' + row.id + ':' + (slot ?? ref.partId ?? 'message') + ':' + inner.join('.');
    events.push({type:'item',id:eventId,itemId:eventId,origin,at:role==='user' ? row.time_created : row.time_updated,...info,
      ...measure(typeof value === 'string' ? value : undefined,model),
      locator:typeof value === 'string' ? {...locator,...ref,field,contentHash:digest(value)} : undefined});
  }
  function content(data, ref, field, block, slot) {
    if (!block || typeof block !== 'object') return;
    const fragment = (inner,origin,info) => add(data,ref,[...field,...inner],origin,info,slot,slot==null ? [...field,...inner] : inner);
    if (block.type === 'tool') {
      const info = toolInfo(block.name || block.tool,block.state?.input,source);
      if (Array.isArray(block.state?.content)) {
        block.state.content.forEach((v,i)=>fragment(['state','content',i,...(typeof v?.text==='string'?['text']:[])],info.origin,info));
      } else if (block.state?.status === 'completed') fragment(['state','output'],info.origin,info);
      return;
    }
    const origin = block.type === 'reasoning' ? 'reasoning' : ['assistant','user','system'].includes(role) ? role : 'unknown';
    if (typeof block.text === 'string') fragment(['text'],origin);
    else if (['file','image','media'].includes(block.type)) fragment([],origin);
  }
  const ref = {hash:digest(row.data)};
  // The live assistant may move its pending inline blocks to the permanent
  // part table as they stream. Publish its outgoing history on completion.
  if (role === 'assistant' && message.time?.created != null && message.time?.completed == null && !message.finish && !message.error) {
    return {events,bytes:0,skipped:0};
  }
  if (typeof message.text === 'string') add(message,ref,['text'],role==='user'?'user':role==='system'?'system':'unknown');
  if (role === 'compaction' && typeof message.summary === 'string') add(message,ref,['summary'],'summary');
  let bytes = 0, skipped = 0, nextSlot = 0;
  const durableIds = new Set();
  for (const p of parts) {
    if (row.seq != null) nextSlot = Math.max(nextSlot, Number(p.partId)+1);
    if (!p.data) { skipped++; continue; }
    try {
      const v = JSON.parse(p.data);
      bytes += p.bytes;
      if (identity(v.id)) durableIds.add(v.id);
      if (identity(v.callID)) durableIds.add('tool:'+v.callID);
      content(v,{hash:digest(p.data),partId:p.partId},[],v,p.partId);
    } catch { skipped++; }
  }
  let inlineSlot = nextSlot;
  if (Array.isArray(message.content)) message.content.forEach((v,i)=>{
    if (v && (identity(v.id) && durableIds.has(v.id) || identity(v.callID) && durableIds.has('tool:'+v.callID))) return;
    // OpenCode 2 assembles permanent parts first, followed by pending inline
    // blocks. An inline block keeps its logical position when externalized.
    content(message,ref,['content',i],v,row.seq != null ? inlineSlot++ : undefined);
  });
  return {events,bytes,skipped};
}

export async function readSqlBatch(source, previous, {signal} = {}) {
  let db;
  try {
    const st = await stat(source.path), generation = fileId(st);
    const wal = await stat(source.watchFile || source.path+'-wal').catch(()=>null);
    const watching = {mtime:st.mtimeMs,watchMtime:wal?.mtimeMs ?? -1,watchSize:wal?.size ?? -1,seenSize:st.size};
    if (previous?.generation === generation && previous.decoderVersion === decoderVersion && !previous.more && previous.available !== false &&
      Object.entries(watching).every(([k,v])=>previous[k]===v)) {
      return {events:[],checkpoint:previous,bytesRead:0,skipped:0,more:false,available:true};
    }
    signal?.throwIfAborted();
    db = readOnly(source.path);
    // A provider can advance a compaction epoch or append result parts while
    // we read. Pin the journal and its instruction state to one bounded batch.
    db.exec('BEGIN');
    const sch = schema(db);
    if (!sch) throw Error();
    const session = sessionMetadata(db,sch.sessions,source.nativeId);
    if (!session || source.cwd && session.directory !== source.cwd) throw Error();
    const sameFile = previous?.generation === generation && (!previous.path || previous.path === source.path) &&
      (!previous.source || previous.source.nativeId === source.nativeId);
    const cp = sameFile && previous.decoderVersion === decoderVersion ?
      {...previous} : {generation,decoderVersion,line:0,state:{}};
    const payload = 'length(CAST(data AS BLOB)) AS bytes,CASE WHEN length(CAST(data AS BLOB))<=2097152 THEN data END AS data';
    const batch = changedMessages(db,sch,source.nativeId,cp.state,sameFile && previous.decoderVersion < decoderVersion);
    cp.state = batch.state;
    const rows = batch.rows;
    const instructions = sch.instructions && rows.some(row => row.role === 'assistant') ?
      instructionReader(db, source, generation, cp) : null;
    const events = [];
    if (identity(session.parent_id)) events.push({type:'lineage',id:'parent:' + source.nativeId,parentNativeId:session.parent_id});
    const lifetime = accounting({input:session.tokens_input,output:session.tokens_output,reasoning:session.tokens_reasoning,
      cache:{read:session.tokens_cache_read,write:session.tokens_cache_write}});
    if (lifetime?.input != null && lifetime.output != null && lifetime.input + lifetime.output > 0) {
      const total = lifetime.input + lifetime.output;
      events.push({type:'lifetime',id:'provider-total:' + total,total});
    }
    const partKey = sch.modern ? 'ordinal' : 'id';
    const messageRow = db.prepare('SELECT ' + payload + ' FROM ' + sch.messages + ' WHERE id=? AND session_id=?');
    const parts = db.prepare('SELECT ' + partKey + ' AS partId,' + payload + ' FROM ' + sch.parts +
      ' WHERE session_id=? AND message_id=? ORDER BY ' + (sch.modern?'ordinal':'time_created,id') + ' LIMIT 513');
    let bytesRead = 0, skipped = 0;
    for (const row of rows) {
      cp.line++;
      const record = messageRow.get(row.id,source.nativeId);
      if (!record?.data) { skipped++; continue; }
      try {
        bytesRead += record.bytes;
        const result = messageEvents(source,generation,{...row,data:record.data},JSON.parse(record.data),
          parts.iterate(source.nativeId,row.id),session,instructions);
        events.push(...result.events); bytesRead += result.bytes; skipped += result.skipped;
        if (row.repair) {
          const call = result.events.find(e=>e.type==='call'), turn = result.events.find(e=>e.type==='turn');
          const compact = result.events.find(e=>e.type==='compact');
          if (turn) cp.state.replayTurn = turn.turnId;
          events.push({type:'sql-replay',id:'sql4:'+row.id,at:row.time_created,callId:call?.callId,turnId:call?.turnId ?? cp.state.replayTurn,
            submitted:turn?.turnId,compactId:compact?.id,
            itemIds:result.events.filter(e=>e.type==='item' && !e.detached).map(e=>e.itemId)});
        }
      } catch { skipped++; }
    }
    Object.assign(cp,watching,{offset:st.size,more:batch.more});
    return {events,checkpoint:cp,bytesRead:bytesRead+(instructions?.bytes ?? 0),skipped:skipped+(instructions?.skipped ?? 0),more:cp.more,available:true};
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
    if (loc.instructionBlob) return pageText(instructionBody(db, loc), page);
    const sch = schema(db), isPart = loc.partId != null;
    const where = isPart ? 'message_id=? AND ' + (sch.modern?'ordinal':'id') + '=?' : 'id=?';
    const query = db.prepare('SELECT data FROM ' + (isPart?sch.parts:sch.messages) + ' WHERE session_id=? AND ' + where + ' AND length(data)<=2097152');
    const row = isPart ? query.get(loc.sessionId,loc.messageId,loc.partId) : query.get(loc.sessionId,loc.messageId);
    if (!row || digest(row.data) !== loc.hash) return {available:false};
    return pageText(renderValue(fieldValue(JSON.parse(row.data),loc.field)),page);
  } catch { return {available:false}; }
  finally { db?.close(); }
}
