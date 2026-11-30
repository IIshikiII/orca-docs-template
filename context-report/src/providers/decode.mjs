import { createHash } from 'node:crypto';
import { basename, isAbsolute, relative, resolve, sep } from 'node:path';
import { measure } from './tokens.mjs';
import { decodeKimi } from '../kimi.mjs';

export const digest = buffer => createHash('sha256').update(buffer).digest('hex');
const count = n => Number.isSafeInteger(n) && n >= 0 ? n : undefined;
const identity = v => typeof v === 'string' && v.length && v.length <= 256 && !/[\u0000-\u001f]/.test(v) ? v : undefined;
const taskId = v => typeof v === 'string' && /^[\w.:-]{1,160}$/.test(v) ? v : undefined;
const name = v => typeof v === 'string' && /^[\w.:/-]{1,160}$/u.test(v) ? v : undefined;
const key = id => digest(String(id)).slice(0, 24);
const atTime = value => typeof value === 'number' ? (value < 1e11 ? value * 1000 : value) : (Date.parse(value) || undefined);
export const fieldValue = (root, parts) => parts.reduce((v, k) => v != null && Object.hasOwn(v, k) ? v[k] : undefined, root);
export const renderValue = (v, format) => typeof v === 'string' ? v : format === 'json' && v != null ? JSON.stringify(v) : undefined;
function remember(map, id, value, limit = 128) {
  const slot = key(id);
  delete map[slot];
  map[slot] = value;
  const entries = Object.keys(map);
  if (entries.length > limit) delete map[entries[0]];
}
function knownFile(file, source, operation) {
  if (typeof file !== 'string' || !file || file.length > 600 || /[\u0000-\u001f]/.test(file)) return null;
  const absolute = resolve(source.cwd || '/', file);
  const rel = source.cwd && relative(source.cwd, absolute);
  const local = rel != null && !rel.startsWith('..' + sep) && rel !== '..' && !isAbsolute(rel);
  return { origin: basename(absolute).toLowerCase() === 'agents.md' ? 'instructions' : local ? 'file' : 'unknown', source: local ? rel : absolute, operation };
}
export function toolInfo(toolName, args, source) {
  const operation = name(toolName) || 'tool';
  if (/^(?:mcp__|mcp[./])/.test(operation)) return { origin: 'external', source: operation, operation };
  // Codex's JS tool can wrap a single shell call. Only this literal form
  // establishes what ran; arbitrary JS (including parallel calls) stays opaque.
  if (operation === 'exec' && typeof args === 'string') {
    const literal = /^\s*text\(\s*await\s+tools\.exec_command\(\s*\{\s*(?:cmd|"cmd")\s*:\s*("(?:[^"\\]|\\.)*")\s*\}\s*\)\s*\)\s*;?\s*$/.exec(args);
    if (literal) {
      try { return toolInfo('exec_command',{cmd:JSON.parse(literal[1])},source); } catch { /* Not a literal. */ }
    }
  }
  if (typeof args === 'string') {
    try { args = JSON.parse(args); } catch { args = {}; }
  }
  if (/^(?:read|read_file|readfile|file_read)$/i.test(operation)) {
    const file = knownFile(args?.file_path ?? args?.filePath ?? args?.path ?? args?.absolute_path, source, operation);
    if (file) return file;
  }
  if (/^(?:bash|shell|exec_command|run_shell_command|terminal)$/i.test(operation)) {
    const cmd = args?.cmd ?? args?.command;
    // Restrict shell attribution to a single literal read. No substitutions,
    // pipes, command lists, expansions or ambiguous multi-file commands.
    const match = typeof cmd === 'string' && /^\s*cat\s+(?:--\s+)?(?:'([^'\n]+)'|"([^"$`\\\n]+)"|([\w./-]+))\s*$/.exec(cmd);
    const file = match && knownFile(match[1] || match[2] || match[3], source, operation);
    if (file) return file;
  }
  return { origin: 'command', source: operation, operation };
}

export function decode(record, loc, source, state) {
  if (source.provider === 'kimi') return decodeKimi(record,loc,source,state);
  const events = [];
  const rootId = 'record:' + loc.hash;
  const at = atTime(record.timestamp ?? record.created_at ?? record.time);
  const emit = (type, id, fields = {}) => events.push({ type, id, at, ...fields });
  const p = record.payload || {};
  const model = state.model;
  function item(field, origin, opts = {}) {
    const v = fieldValue(record, field);
    const text = opts.opaque ? undefined : renderValue(v, opts.format);
    const id = opts.itemId || rootId + ':' + field.join('.');
    const size = measure(text, state.model, opts.measured);
    emit('item', id, { itemId: id, origin, ...size, source: opts.source, operation: opts.operation,
      detached: opts.detached, locator: opts.opaque ? {...loc,field,opaque:true} :
        text === undefined ? undefined : { ...loc, field, format: opts.format } });
    return id;
  }
  function start(callId) {
    if (!state.pending) {
      state.pending = callId || 'start:' + rootId;
      emit('call', 'start:' + state.pending, { callId: state.pending, turnId: state.turn });
    }
    return state.pending;
  }
  function finish(turnId) {
    if (state.pending && state.output != null) emit('usage', 'estimate:' + state.pending, {
      callId: state.pending, turnId: turnId || state.turn, output: state.output,
      outputBasis: state.outputBasis || 'coarse' });
    delete state.pending; delete state.output; delete state.outputBasis;
  }
  function noteOutput(index) {
    const items = events.slice(index).filter(e => e.type === 'item' && e.size != null);
    if (items.length) {
      state.output = (state.output || 0) + items.reduce((s, e) => s + e.size, 0);
      state.outputBasis = items.some(e => e.basis === 'coarse') ? 'coarse' : (state.outputBasis || 'tokenizer');
    }
  }
  function turn(id, opts = {}) {
    if (!identity(id) || id === state.turn) return;
    finish();
    state.turn = id;
    emit('turn', 'turn:' + id, { turnId: id, ...opts });
  }
  function usage(id, u, { cacheOutside = false, cumulative = false, baseline, turnId, outputIncludesReasoning = true, historyPartId } = {}) {
    if (!u || (!id && !cumulative)) return;
    const n = normalizeUsage(u, cacheOutside, outputIncludesReasoning);
    if (Object.values(n).every(v => v == null || typeof v === 'object')) return;
    const callId = id || state.pending || rootId;
    emit('usage', 'usage:' + callId + (cumulative ? ':cumulative' : '') + ':' + key(JSON.stringify(n)), {
      ...n, callId, turnId: turnId || state.turn, startedCallId: state.pending, cumulative, baseline,
      ...(historyPartId && n.input != null && n.output != null ? {historyPartId,historyPartTotal:n.input+n.output} : {}) });
    delete state.pending; delete state.output; delete state.outputBasis;
  }
  function parts(field, defaultOrigin, opts = {}) {
    const value = fieldValue(record, field);
    if (!Array.isArray(value)) return [item(field, defaultOrigin, opts)];
    return value.map((part, i) => {
      const f = [...field, i];
      const kind = opts.kinds?.[i] || '';
      const provenance = opts.metadata?.[i]?.provenance;
      let origin = defaultOrigin;
      let sourceName = opts.source;
      let operation = opts.operation;
      if (kind.startsWith('agents_md.') || provenance?.type === 'agents_md') { origin = 'instructions'; sourceName = 'AGENTS.md'; }
      else if (kind.startsWith('tools.')) { origin = 'tools'; sourceName = name(kind); }
      else if (kind && !kind.startsWith('user.')) { origin = 'system'; sourceName = name(kind); }
      if (part?.type === 'thinking' || part?.type === 'reasoning_text' || part?.type === 'redacted_thinking') origin = 'reasoning';
      const leaf = typeof part?.text === 'string' ? 'text' : typeof part?.thinking === 'string' ? 'thinking' : null;
      const measured = count(part?.token_count ?? part?.tokens);
      if (kind === 'model.base_instructions' && leaf) return item([...f, leaf], origin, { itemId: 'base:' + digest(part[leaf]), source: 'model.base_instructions', measured });
      return item(leaf ? [...f, leaf] : f, origin, { ...opts, source: sourceName, operation, measured,
        itemId: opts.itemId ? opts.itemId + ':' + i : undefined, format: undefined });
    });
  }
  function boundary(type, id, fields = {}) {
    finish();
    emit(type, type + ':' + id, fields);
    if (type === 'clear') {
      for (const k of ['turn','lastCumulative','lastSpecific','lastAdjusted','compactCost','lastCompact','submittedTurn','afterCompact']) delete state[k];
    }
    delete state.tools;
  }
  function codexResponse(p) {
    usage(identity(p.response_id) || state.pending || rootId, p.usage, { turnId: identity(p.turn_id) });
    state.lastResponse = identity(p.response_id);
    state.lastCumulative = p.thread_token_usage ? usageSignature(p.thread_token_usage) : null;
    state.lastSpecific = p.usage ? usageSignature(p.usage) : null;
    state.lastAdjusted = p.thread_token_usage && state.compactCost ?
      adjustedSignature(p.thread_token_usage,state.compactCost) : null;
    delete state.afterCompact;
  }
  function codexItem(q, field) {
    if (!q || typeof q !== 'object') return;
    const meta = q.internal_chat_message_metadata_passthrough || {};
    const role = q.role;
    const type = q.type;
    if (type === 'additional_tools') {
      if (Array.isArray(q.tools)) q.tools.forEach((tool, i) => item([...field, 'tools', i], 'tools', { source: name(tool?.name) || 'tools', format: 'json' }));
    } else if (type === 'message' || type === 'agent_message' || type === 'reasoning') {
      const origin = type === 'reasoning' ? 'reasoning' : type === 'agent_message' || role === 'assistant' ? 'assistant' : role === 'user' ? 'user' : role === 'developer' || role === 'system' ? 'system' : 'unknown';
      const isOutput = origin === 'assistant' || origin === 'reasoning';
      if (isOutput && field.length === 1 && !state.foreignHistory) start();
      if (origin === 'user' && !state.turn && !state.foreignHistory && (meta.content_item_kinds || ['user.text']).some(k => k === 'user.text')) turn(meta.turn_id || rootId);
      const begin = events.length;
      const body = type === 'reasoning' && !q.content?.length && q.summary?.length ? 'summary' : 'content';
      if (q[body]?.length) parts([...field, body], origin, { kinds: meta.content_item_kinds, metadata: meta.content_item_metadata });
      else if (type === 'reasoning') item([...field, 'content'], origin);
      if (isOutput && field.length === 1 && !state.foreignHistory) noteOutput(begin);
    } else if (['function_call','custom_tool_call','local_shell_call'].includes(type)) {
      if (field.length === 1 && !state.foreignHistory) start();
      const operation = q.namespace && q.namespace.startsWith('mcp') ? q.namespace + '.' + (q.name || 'tool') : q.name;
      const info = toolInfo(operation, q.arguments ?? q.input, source);
      if (q.call_id) remember(state.tools ||= {}, q.call_id, info);
      const begin = events.length;
      item([...field, Object.hasOwn(q,'arguments') ? 'arguments' : 'input'], 'assistant', { source: name(operation) || 'tool', operation: 'call' });
      if (field.length === 1 && !state.foreignHistory) noteOutput(begin);
    } else if (['function_call_output','custom_tool_call_output','local_shell_call_output'].includes(type)) {
      const info = state.tools?.[key(q.call_id)] || { origin: 'unknown', operation: 'result' };
      parts([...field, 'output'], info.origin, info);
    }
  }
  if (source.provider === 'codex') {
    if (record.type === 'session_meta') {
      if (p.id && p.id !== source.nativeId) { state.foreignHistory = true; return []; }
      state.foreignHistory = !!(p.forked_from_id || p.forked_from_thread_id);
      state.model = name(p.model) || model;
      const parent = p.source?.subagent?.thread_spawn || p.subagent;
      if (identity(parent?.parent_thread_id)) {
        state.parent = parent.parent_thread_id;
        emit('lineage', 'parent:' + p.id, { parentNativeId: state.parent, parentTurnId: identity(parent.parent_turn_id) });
      }
      if (typeof p.base_instructions?.text === 'string') item(['payload','base_instructions','text'], 'system', { itemId: 'base:' + digest(p.base_instructions.text), source: 'model.base_instructions' });
    } else if (record.type === 'turn_context') {
      state.model = name(p.model) || model;
      if (p.turn_id && !state.turn && !state.foreignHistory) turn(p.turn_id);
    } else if (record.type === 'response_item') {
      codexItem(p, ['payload']);
    } else if (record.type === 'token_usage_record' && (p.thread_id === source.nativeId || (!p.thread_id && !state.foreignHistory))) {
      state.foreignHistory = false;
      codexResponse(p);
    } else if (record.type === 'compacted') {
      const usageRecord = p.latest_token_usage_record;
      if (usageRecord?.thread_id ? usageRecord.thread_id !== source.nativeId : state.foreignHistory) return [];
      const compression = usageRecord?.response_id && usageRecord.response_id === p.compaction_response_id ? usageRecord : null;
      if (compression && state.lastResponse !== compression.response_id) codexResponse(compression);
      if (compression?.usage && compression.response_id !== state.lastCompact) {
        state.lastCompact = compression.response_id;
        state.compactCost ||= {};
        const cost = normalizeUsage(compression.usage,false,true);
        for (const k of usageFields) if (cost[k] != null) state.compactCost[k] = (state.compactCost[k] || 0) + cost[k];
      }
      // An automatic in-turn compaction carries the same turn ID as the
      // provider's submitted UserMessage. A manual /compact runs in its own turn.
      const automatic = p.automatic === true || p.trigger === 'auto' ||
        (p.automatic == null && p.trigger == null && compression?.turn_id && compression.turn_id === state.submittedTurn);
      boundary('compact', identity(p.window_id || p.compaction_response_id) || rootId, {
        before:count(p.before_tokens) ?? count(compression?.usage?.input_tokens),
        after: count(p.after_tokens), automatic:!!automatic });
      state.afterCompact = true;
      const replacement = Array.isArray(p.replacement_history) ? p.replacement_history : [];
      const encrypted = replacement.findLastIndex(q => q?.type === 'compaction' && q.encrypted_content);
      replacement.forEach((q,i) => {
        if (q?.type !== 'compaction') return codexItem(q,['payload','replacement_history',i]);
        if (typeof q.summary === 'string') return item(['payload','replacement_history',i,'summary'],'summary',{operation:'compact'});
        // Current rollouts leave message empty and retain an encrypted summary.
        // Keep its position and provenance. Ciphertext has no observable token size.
        const field = i === encrypted && !p.message ? ['payload','message'] : ['payload','replacement_history',i];
        item(field,'summary',{operation:'compact',opaque:true,measured:count(q.token_count)});
      });
      if (typeof p.message === 'string' && (p.message || encrypted < 0) &&
        !replacement.some(q => q?.summary === p.message || q?.content?.some?.(c => c.text === p.message))) {
        item(['payload','message'], 'summary', { operation:'compact' });
      }
    } else if (record.type === 'event_msg') {
      if (p.thread_id && p.thread_id !== source.nativeId) return [];
      if (p.thread_id === source.nativeId || (state.parent && p.type === 'task_started' && p.turn_attribution?.parent_turn_id)) state.foreignHistory = false;
      if (state.foreignHistory) return [];
      if (p.type === 'task_started') {
        delete state.submittedTurn;
        turn(p.turn_id || rootId, {task:taskId(p.turn_attribution?.task_id ?? p.task?.id)});
        if (state.parent && !state.parentTurn && identity(p.turn_attribution?.parent_turn_id)) {
          state.parentTurn = p.turn_attribution.parent_turn_id;
          emit('lineage','parent-turn:' + state.parentTurn,{parentNativeId:state.parent,parentTurnId:state.parentTurn});
        }
      }
      else if (p.type === 'item_completed' && p.item?.type === 'UserMessage' && identity(p.turn_id)) {
        state.submittedTurn = p.turn_id;
      } else if (p.type === 'task_complete' || p.type === 'turn_aborted') { finish(); emit('end', rootId, { turnId: state.turn }); }
      else if (p.type === 'context_cleared' || (p.type === 'command_completed' && p.command === '/clear' && p.success === true)) {
        boundary('clear', identity(p.id) || rootId, { nextNativeId: identity(p.new_thread_id) });
      } else if (p.type === 'collab_agent_spawn_end' && p.status !== 'failed' && identity(p.new_agent_thread_id)) {
        emit('spawn', 'spawn:' + p.new_agent_thread_id, { childNativeId: p.new_agent_thread_id, parentTurnId: identity(p.turn_id) || state.turn });
      } else if (p.type === 'item_completed' && p.item?.type === 'CollabAgentToolCall' && /spawn/i.test(p.item.tool) && p.item.status === 'completed') {
        for (const id of p.item.receiver_thread_ids || []) if (identity(id)) emit('spawn', 'spawn:' + id, { childNativeId:id, parentTurnId:identity(p.turn_id) || state.turn });
      } else if (p.type === 'token_count' && p.info && !state.foreignHistory) {
        const cumulative = p.info.total_token_usage, last = p.info.last_token_usage;
        const signature = cumulative ? usageSignature(cumulative) : null;
        const sameTotal = signature && signature === state.lastCumulative;
        const sameResponse = !state.pending && state.lastSpecific && last && usageSignature(last) === state.lastSpecific &&
          (!signature || !state.lastCumulative || signature === state.lastAdjusted);
        // The first post-compaction UI counter may carry a window-size estimate
        // as total with zero usage fields. Later UI totals may omit the cost of
        // compaction even though an exact per-response receipt includes it.
        const windowReading = state.afterCompact && !state.pending && last?.input_tokens === 0 &&
          last.output_tokens === 0 && last.total_tokens > 0;
        if (sameTotal || sameResponse || windowReading) {
          if (!sameTotal && loc.offset < state.reconcileThrough) emit('decoderRepair','counter:' + rootId,
            {legacyCallId:'legacy:' + (signature || rootId)});
          state.lastCumulative = signature; delete state.lastSpecific;
        } else if (last) {
          usage(state.pending || 'legacy:' + (signature || rootId), last); state.lastCumulative = signature;
        } else if (cumulative) {
          usage(state.pending || 'cursor:' + signature, cumulative, { cumulative: true }); state.lastCumulative = signature;
        }
      }
    }
  } else if (source.provider === 'claude') {
    if (record.sessionId && record.sessionId !== (source.parentNativeId || source.nativeId)) return [];
    if (source.parentNativeId) emit('lineage','parent:' + source.nativeId, { parentNativeId: source.parentNativeId });
    const m = record.message || {};
    if (record.type === 'system' && record.subtype === 'compact_boundary') {
      boundary('compact', identity(record.uuid) || rootId, { before: count(record.compactMetadata?.preTokens), after: count(record.compactMetadata?.postTokens), automatic:record.compactMetadata?.trigger === 'auto' });
    } else if (record.type === 'system' && record.subtype === 'local_command' &&
      ['clear','/clear'].includes(record.commandRun?.command ?? record.commandRun)) {
      boundary('clear', 'at:' + loc.offset, {opensSession:!state.claudeHasWork});
    } else if (record.type === 'api-request-shape' && record.shapeHash && record.shape) {
      const ids = parts(['shape','system'], 'system', { detached: true, source:'system' });
      (record.shape.tools || []).forEach((tool,i) => ids.push(item(['shape','tools',i], 'tools', { detached: true, source: name(tool?.name) || 'tool', format: 'json' })));
      remember(state.shapes ||= {}, record.shapeHash, ids, 4);
    } else if (record.type === 'api-request-blob' && record.hash) {
      const ids = claudeParts(m, ['message','content'], true);
      remember(state.blobs ||= {}, record.hash, ids, 1024);
    } else if (record.type === 'api-request' && identity(record.id)) {
      state.claudeHasWork = true;
      // Newer Claude journals encode request messages as prefix-sharing hash lists.
      const base = record.base && state.requests?.[key(record.base)];
      // Persist only hashes even when an unfamiliar writer supplies a malformed reference.
      const tail = Array.isArray(record.tail) ? record.tail.map(h=>key(h)) : [];
      const hashes = (base || []).slice(0, Math.max(0, record.keep || 0)).concat(tail);
      const shape = state.shapes?.[key(record.shapeHash)];
      const known = hashes.map(h => state.blobs?.[h]);
      const complete = shape && (!record.keep || (base && base.length >= record.keep)) && known.every(Array.isArray);
      state.model = name(record.params?.model) || state.model;
      const ids = [...(shape || []), ...known.flatMap(a => a || [])];
      emit('call', 'start:' + record.id, { callId:record.id,turnId:state.turn,itemIds:ids,composition:complete?'snapshot':'partial' });
      if (hashes.length <= 4096) remember(state.requests ||= {},record.id,hashes,4);
    } else if (record.type === 'assistant' && identity(m.id)) {
      state.claudeHasWork = true;
      const callId = identity(record.requestRef) || m.id;
      state.model = name(m.model) || state.model;
      if (state.lastAssistant !== callId && !record.requestRef) emit('call','start:' + callId, { callId, turnId:state.turn });
      if (m.usage) usage(callId,m.usage,{ cacheOutside:true, historyPartId:identity(record.uuid) || rootId });
      const begin = events.length;
      claudeParts(m,['message','content'],false);
      if (!m.usage) {
        const visible = events.slice(begin).filter(e=>e.type==='item' && e.size != null);
        if (visible.length) emit('usage','estimate:' + rootId,{callId,output:visible.reduce((n,e)=>n+e.size,0),outputBasis:visible.some(e=>e.basis==='coarse')?'coarse':'tokenizer'});
      }
      state.lastAssistant = callId;
    } else if (record.type === 'user') {
      const userId = identity(record.promptId || record.uuid) || rootId;
      if (record.rowSource === 'local' && loc.offset < state.reconcileThrough) {
        emit('decoderRepair','local-turn:'+rootId,{localTurnId:userId});
      }
      if (!record.isMeta && record.rowSource !== 'local' && !record.isCompactSummary &&
        (typeof m.content === 'string' || m.content?.some(p => p.type === 'text' || p.type === 'image')) && !record.toolUseResult) {
        state.claudeHasWork = true;
        turn(userId);
      }
      if (record.isCompactSummary) parts(['message','content'],'summary',{operation:'compact'});
      else claudeParts(m, ['message','content'], false);
    } else if (record.type === 'attachment' && Array.isArray(record.rendered)) {
      const info = knownFile(record.attachment?.filename || record.attachment?.path, source, 'attachment');
      parts(['rendered'], info?.origin || 'system', info || { operation:'attachment' });
    }
  } else if (source.provider === 'pi' || source.provider === 'omp') {
    const m = record.message || {};
    if (record.type === 'compaction') {
      boundary('compact', identity(record.id) || rootId, { before: count(record.tokensBefore) });
      if (typeof record.summary === 'string') item(['summary'], 'summary');
    } else if (record.type === 'message' && m.role === 'user') {
      turn(identity(record.id) || rootId); parts(['message','content'],'user');
    } else if (record.type === 'message' && m.role === 'assistant') {
      const callId = identity(m.responseId || record.id) || rootId;
      state.model = name(m.model) || state.model;
      emit('call','start:' + callId,{callId,turnId:state.turn});
      if (m.usage) usage(callId,m.usage,{cacheOutside:true});
      claudeParts(m,['message','content'],false);
    } else if (record.type === 'message' && m.role === 'toolResult') {
      const info = state.tools?.[key(m.toolCallId)] || toolInfo(m.toolName,{},source);
      parts(['message','content'],info.origin,info);
    }
  } else if (source.provider === 'copilot') {
    const data = record.data || {};
    const linkedCall = id => typeof id === 'string' && id.length > 0 && id.length <= 8192 ? 'copilot:' + digest(id) : null;
    // Copilot persists the context and the usage record separately. A bounded
    // list of item IDs captures the input even when the assistant row precedes
    // or follows its usage record. Hidden provider messages remain unassigned.
    function addContent(field, origin, opts = {}) {
      const id = item(field,origin,{...opts,detached:true});
      const history = state.cpItems ||= [];
      history.push(id);
      if (history.length > 2048) history.shift();
    }
    function freeze(id, toolTokens) {
      const frozen = state.cpFrozen?.[key(id)];
      if (frozen && toolTokens == null) return;
      const members = [...(state.cpItems || [])];
      if (state.cpTools || toolTokens != null) {
        const itemId = 'tool-input:' + id;
        emit('item',itemId,{itemId,origin:'tools',detached:true,operation:'session.tool_baseline',source:'Copilot',
          ...measure(undefined,state.model,toolTokens),locator:state.cpTools});
        members.push(itemId);
      }
      if (!frozen) {
        emit('call','start:' + id,{callId:id,turnId:state.turn,itemIds:members,composition:'partial'});
        remember(state.cpFrozen ||= {},id,true);
      }
    }
    if (record.type === 'session.model_change' || record.type === 'session.auto_mode_resolved') {
      state.model = name(data.chosenModel || data.newModel) || state.model;
    } else if (record.type === 'user.message') {
      const id = identity(data.messageId || record.id) || rootId;
      turn(id,{task:taskId(data.parentAgentTaskId)});
      if (identity(record.id) && id !== record.id) emit('turn-alias','alias:'+record.id,{turnId:id,alias:record.id});
      addContent(['data','content'],'user');
    } else if (record.type === 'instruction.update' || record.type === 'system.message') {
      addContent(['data','content'],'system',{source:name(data.name) || 'Copilot',operation:record.type});
    } else if (record.type === 'session.tool_baseline' && Array.isArray(data.tools)) {
      state.model = name(data.model) || state.model;
      state.cpTools = {...loc,field:['data','tools'],format:'json'};
    } else if (record.type === 'session.usage_record' || record.type === 'assistant.usage') {
      const u = record.type === 'assistant.usage' ? data : data.usage;
      if (u && (!u.accounting?.sourceSessionId || u.accounting.sourceSessionId === source.nativeId)) {
        const id = linkedCall(u.apiCallId || (data.apiCallIdFromUsageId ? u.accounting?.usageId : null) || u.providerCallId) || rootId;
        freeze(id,count(u.toolTokenCount));
        // Copilot's documented inputTokens includes both cache counters.
        usage(id,{input_tokens:u.inputTokens,cached_input_tokens:u.cacheReadTokens,cache_write_input_tokens:u.cacheWriteTokens,
          output_tokens:u.outputTokens,reasoning_output_tokens:u.reasoningTokens});
      }
    } else if (record.type === 'assistant.message') {
      const id = linkedCall(data.apiCallId) || identity(data.messageId || record.id) || rootId;
      freeze(id);
      // Older indexes keyed this response by messageId. Both names are on
      // this exact record, even when the separate usage row arrived first.
      const messageId = identity(data.messageId);
      if (messageId && messageId !== id) emit('call-alias','alias:'+messageId,{callId:id,alias:messageId});
      if (data.usage) usage(id,data.usage);
      if (typeof data.content === 'string') addContent(['data','content'],'assistant');
      if (typeof data.reasoningText === 'string') addContent(['data','reasoningText'],'reasoning');
      if (Array.isArray(data.toolRequests)) data.toolRequests.forEach((v,i)=>{
        if (identity(v.toolCallId)) remember(state.tools ||= {},v.toolCallId,toolInfo(v.name,v.arguments,source));
        if (v.arguments != null) addContent(['data','toolRequests',i,'arguments'],'assistant',{operation:'call',source:name(v.name),format:'json'});
      });
    } else if (record.type === 'tool.execution_complete') {
      const info=state.tools?.[key(data.toolCallId)] || {origin:'unknown',operation:'result'};
      addContent(['data','result','content'],info.origin,info);
    } else if (record.type === 'session.usage_info' && identity(data.messageId) && data.usage) {
      usage(data.messageId,data.usage);
    } else if (record.type === 'session.compaction_complete' && data.success !== false) {
      boundary('compact',identity(record.id) || rootId,{before:count(data.preCompactionTokens),after:count(data.postCompactionTokens)});
      state.cpItems = [];
      if (typeof data.summaryContent === 'string') addContent(['data','summaryContent'],'summary');
    }
  }
  return events;

  function claudeParts(m, field, detached) {
    const role = m.role === 'assistant' ? 'assistant' : m.role === 'user' ? 'user' : 'system';
    if (!Array.isArray(m.content)) return [item(field, role, { detached })];
    return m.content.flatMap((block,i) => {
      const f = [...field,i];
      if (block.type === 'tool_use' || block.type === 'toolCall') {
        const info = toolInfo(block.name,block.input ?? block.arguments,source);
        if (block.id) remember(state.tools ||= {},block.id,info);
        return [item([...f,block.type === 'toolCall'?'arguments':'input'],'assistant',{detached,source:name(block.name) || 'tool',operation:'call',format:'json'})];
      }
      if (block.type === 'tool_result') {
        const info = state.tools?.[key(block.tool_use_id)] || {origin:'unknown',operation:'result'};
        return parts([...f,'content'],info.origin,{...info,detached});
      }
      const path = typeof block.text === 'string' ? [...f,'text'] : typeof block.thinking === 'string' ? [...f,'thinking'] : f;
      return [item(path,/thinking/.test(block.type)?'reasoning':role,{detached})];
    });
  }
}

function normalizeUsage(v, outside, inclusiveReasoning) {
  const base = count(v.input_tokens ?? v.inputTokens ?? v.prompt_tokens ?? v.input);
  const cached = count(v.cached_input_tokens ?? v.cache_read_input_tokens ?? v.cacheRead ?? v.input_tokens_details?.cached_tokens ?? v.prompt_tokens_details?.cached_tokens);
  const write = count(v.cache_creation_input_tokens ?? v.cache_write_input_tokens ?? v.cacheWrite);
  const output = count(v.output_tokens ?? v.outputTokens ?? v.completion_tokens ?? v.output);
  const reasoning = count(v.reasoning_output_tokens ?? v.reasoning ?? v.output_tokens_details?.reasoning_tokens);
  return { input:base == null ? undefined : base + (outside ? (cached || 0) + (write || 0) : 0), cached, output:output == null ? undefined : output + (inclusiveReasoning?0:reasoning||0),
    reasoning,total:count(v.total_tokens ?? v.totalTokens ?? v.total),fields:Object.fromEntries(Object.entries(v).filter(([k,n])=>name(k) && count(n)!=null)) };
}
const usageFields = ['input','cached','output','reasoning','total'];
const usageSignature = v => key(JSON.stringify(normalizeUsage(v,false,true),usageFields));
function adjustedSignature(cumulative, cost) {
  const n = normalizeUsage(cumulative,false,true);
  for (const k of usageFields) {
    if (n[k] == null) continue;
    n[k] -= cost[k] || 0;
    if (n[k] < 0) return null;
  }
  return key(JSON.stringify(n,usageFields));
}
