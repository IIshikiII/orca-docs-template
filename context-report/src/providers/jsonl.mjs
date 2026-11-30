import { open, stat } from 'node:fs/promises';
import { decode, digest, fieldValue, renderValue } from './decode.mjs';

const BLOCK = 192 * 1024, MAX_RECORD = 8 * 1024 * 1024, MAX_LINES = 128, PROBE = 96;
const decoderVersion = provider => ({copilot:6,codex:4,claude:4,kimi:5})[provider] ?? 3;
export const fileId = s => [s.dev,s.ino,s.birthtimeMs].join(':');
export async function chunk(fd, start, length) {
  const buffer = Buffer.allocUnsafe(length);
  const {bytesRead} = await fd.read(buffer,0,length,start);
  return buffer.subarray(0,bytesRead);
}
export function identityIn(provider, records, path) {
  for (const record of records) {
    if (provider === 'codex' && record.type === 'session_meta') return {nativeId:record.payload?.id,cwd:record.payload?.cwd};
    if (provider === 'claude' && record.sessionId && record.cwd) return {nativeId:record.sessionId,cwd:record.cwd};
    if ((provider === 'pi' || provider === 'omp') && record.type === 'session') return {nativeId:record.id,cwd:record.cwd};
    if (provider === 'copilot' && record.type === 'session.start') return {nativeId:record.data?.sessionId,cwd:record.data?.context?.cwd ?? record.data?.workingDirectory};
  }
  return null;
}
export async function peek(file, provider, {signal, onRead} = {}) {
  const fd = await open(file,'r');
  try {
    let buf = Buffer.alloc(0);
    let length = 0;
    for (let scanned = 0; scanned < MAX_RECORD; scanned += BLOCK) {
      signal?.throwIfAborted();
      const block = await chunk(fd,scanned,BLOCK);
      onRead?.(block.length);
      if (!block.length) break;
      buf = Buffer.concat([buf,block]);
      let consumed = 0;
      for (let i; (i=buf.indexOf(10,consumed)) !== -1;) {
        try {
          const id = identityIn(provider,[JSON.parse(buf.toString('utf8',consumed,i))],file);
          if (id) return id;
        } catch { /* Other complete records can still identify the source. */ }
        consumed = i+1;
        if (++length === 24) return null;
      }
      buf = buf.subarray(consumed);
      if (block.length < BLOCK) break;
    }
    return null;
  } finally { await fd.close(); }
}

export function jsonReader(hookDir) {
  const markers = new Map();
  async function getMarkers(source) {
    if (source.provider !== 'claude' || source.parentNativeId) return [];
    const path = hookDir.sidecar(source.nativeId);
    const st = await stat(path).catch(()=>null);
    if (!st) return [];
    let cache = markers.get(path);
    if (!cache || cache.ino !== st.ino || cache.offset > st.size) cache = {ino:st.ino,offset:0,rows:[]};
    if (cache.offset < st.size) {
      const fd = await open(path,'r');
      try {
        // A clear marker is under 160 bytes. Read a tail-sized batch at a
        // time and retain only the most recent 4,096 markers per hot stream.
        while (cache.offset < st.size) {
          const buf = await chunk(fd,cache.offset,Math.min(BLOCK,st.size-cache.offset));
          const end = buf.lastIndexOf(10);
          if (end < 0) break;
          for (const line of buf.toString('utf8',0,end).split('\n')) {
            try {
              const e=JSON.parse(line);
              if (e.event==='clear' && Number.isSafeInteger(e.offset) && e.offset>0) cache.rows.push(e);
            } catch { /* A malformed advisory marker cannot affect the agent. */ }
          }
          cache.offset += end+1;
          if (cache.rows.length > 4096) cache.rows.splice(0,cache.rows.length-4096);
        }
      } finally { await fd.close(); }
      if (!markers.has(path) && markers.size >= 32) markers.delete(markers.keys().next().value);
      markers.set(path,cache);
    }
    return cache.rows;
  }
  async function readBatch(source, prior, {signal} = {}) {
    signal?.throwIfAborted();
    let fd;
    try { fd = await open(source.path,'r'); } catch (e) {
      if (['ENOENT','EACCES','ENOTDIR','ELOOP'].includes(e.code)) return {events:[],checkpoint:prior || {},bytesRead:0,skipped:0,more:false,available:false};
      throw e;
    }
    try {
      const st = await fd.stat();
      const physical = fileId(st);
      const old = prior || {};
      let cp = old;
      const upgraded = !!cp.generation && cp.decoderVersion !== decoderVersion(source.provider);
      let changed = !cp.generation || cp.fileId !== physical || cp.offset > st.size || upgraded;
      let bytesRead = 0;
      if (!changed && st.mtimeMs !== cp.mtime && cp.probe && cp.offset > 0) {
        const length = Math.min(PROBE,cp.offset);
        const proof = await chunk(fd,cp.offset-length,length); bytesRead += proof.length;
        changed = digest(proof) !== cp.probe;
      }
      if (changed) {
        const header = await peek(source.path,source.provider,{signal,onRead:n=>{bytesRead+=n;}}).catch(()=>null);
        signal?.throwIfAborted();
        if (header?.nativeId && header.nativeId !== (source.parentNativeId || source.nativeId))
          return {events:[],checkpoint:prior || {},bytesRead,skipped:1,more:false,available:false};
        const generation = upgraded && prior.fileId === physical && prior.offset <= st.size ? prior.generation
          : physical + (prior?.fileId === physical ? '/' + st.mtimeMs : '');
        cp = {offset:0,line:0,state:{},fileId:physical,decoderVersion:decoderVersion(source.provider),generation};
        if (upgraded && generation === prior.generation && ['codex','claude','kimi'].includes(source.provider)) {
          cp.state.reconcileThrough = prior.offset;
        }
      } else {
        cp = {...cp,state:structuredClone(cp.state || {})};
      }
      const streamMarkers = (await getMarkers(source)).filter(m => m.dev === String(st.dev) && m.ino === String(st.ino) && m.offset >= cp.offset && m.offset > (cp.lastHook || 0)).sort((a,b)=>a.offset-b.offset);
      let markerIndex = 0;
      const events = [];
      const addMarkers = offset => {
        while (markerIndex < streamMarkers.length && streamMarkers[markerIndex].offset <= offset) {
          const m = streamMarkers[markerIndex++];
          // If the journal already ended with the command marker, use the
          // same source-specific event ID; the ledger handles replay.
          if (cp.state.lastClearEnd !== m.offset) events.push({type:'clear',id:'clear:at:' + m.offset,at:m.at,
            opensSession:!cp.state.claudeHasWork});
          cp.lastHook = m.offset; delete cp.state.turn; delete cp.state.pending; delete cp.state.tools;
        }
      };
      cp.mtime = st.mtimeMs;
      let pos = cp.scanned ?? cp.offset, start = pos, buf = Buffer.alloc(0), skipped = 0, records = 0;
      addMarkers(pos);
      // Defer an unfinished final record until another append. Never persist its bytes.
      if (!changed && cp.seenSize === st.size && old.mtime === st.mtimeMs && !cp.more) {
        return {events,checkpoint:cp,bytesRead,skipped,available:true,more:false};
      }
      while (pos < st.size) {
        signal?.throwIfAborted();
        const data = await chunk(fd,pos,Math.min(BLOCK,st.size-pos)); bytesRead += data.length; pos += data.length;
        if (!data.length) break;
        buf = buf.length ? Buffer.concat([buf,data]) : data;
        let begin = 0;
        for (let end; (end=buf.indexOf(10,begin)) >=0 && records<MAX_LINES;) {
          const raw = buf.subarray(begin,end);
          const offset = start+begin;
          const next = start+end+1;
          cp.line++; cp.offset = next; records++;
          if (cp.scanned != null || raw.length > MAX_RECORD) { skipped++; delete cp.scanned; }
          else {
            try {
              const r = JSON.parse(raw.toString('utf8'));
              const loc = {path:source.path,provider:source.provider,generation:cp.generation,offset,length:raw.length,line:cp.line,hash:digest(raw)};
              const normalized = decode(r,loc,source,cp.state);
              const command = normalized.find(e=>e.type==='clear') && source.provider==='claude';
              if (command) {
                cp.state.lastClearEnd = next;
                normalized.filter(e=>e.type==='clear').forEach(e=>{e.id='clear:at:' + (cp.lastHook === offset ? offset : next);});
              }
              for (const e of normalized) events.push(e);
            } catch { skipped++; }
          }
          addMarkers(next);
          begin=end+1;
        }
        if (begin) { buf=buf.subarray(begin); start+=begin; }
        if (records || cp.scanned != null || buf.length >= MAX_RECORD) {
          if (!records && (cp.scanned != null || buf.length >= MAX_RECORD)) cp.scanned = pos;
          break;
        }
      }
      if (records) {
        const length = Math.min(PROBE,cp.offset);
        const proof = await chunk(fd,cp.offset-length,length); bytesRead+=proof.length;
        cp.probe = digest(proof);
      }
      if (cp.offset >= cp.state.reconcileThrough) delete cp.state.reconcileThrough;
      cp.seenSize = st.size;
      cp.more = (cp.scanned ?? cp.offset) < st.size && (pos < st.size || (records >= MAX_LINES && buf.includes(10)));
      return {events,checkpoint:cp,bytesRead,skipped,more:cp.more,available:true};
    } finally { await fd.close(); }
  }
  return readBatch;
}

export async function readJsonBody(loc, page = {}) {
  const unavailable = {available:false,text:'',nextOffset:null};
  if (!loc || loc.opaque || !Array.isArray(loc.field) || !Number.isSafeInteger(loc.length) || loc.length<0 || loc.length>MAX_RECORD ||
    !Number.isSafeInteger(loc.offset) || loc.offset<0 || typeof loc.generation!=='string') return unavailable;
  let fd;
  try {
    fd = await open(loc.path,'r');
    const st = await fd.stat();
    if (fileId(st) !== loc.generation.split('/')[0] || loc.offset+loc.length>st.size) return unavailable;
    const bytes = await chunk(fd,loc.offset,loc.length);
    if (digest(bytes)!==loc.hash) return unavailable;
    let value = renderValue(fieldValue(JSON.parse(bytes.toString('utf8')),loc.field),loc.format);
    if (loc.range) {
      const [start,end] = loc.range;
      if (typeof value !== 'string' || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) ||
          start < 0 || end < start || end > value.length) return unavailable;
      value = value.slice(start,end);
    }
    return pageText(value, page);
  } catch { return unavailable; }
  finally { await fd?.close(); }
}
export function pageText(value,{offset=0,limit=4096}={}) {
  if (typeof value!=='string') return {available:false,text:'',nextOffset:null};
  const start = Math.max(0,Math.min(value.length,Number.isSafeInteger(offset)?offset:0));
  let end = Math.min(value.length,start+Math.max(1,Math.min(16384,Number.isSafeInteger(limit)?limit:4096)));
  if (end<value.length && value.charCodeAt(end)>=0xdc00 && value.charCodeAt(end)<=0xdfff) end++;
  return {available:true,text:value.slice(start,end),nextOffset:end<value.length?end:null};
}
