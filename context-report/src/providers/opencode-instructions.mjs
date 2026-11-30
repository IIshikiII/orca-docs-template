import { digest, fieldValue, toolInfo } from './decode.mjs';
import { measure } from './tokens.mjs';

const maxBlobBytes = 1024 * 1024;
const maxSnapshotBytes = 2 * maxBlobBytes;
const maxItems = 256;
const sourceName = (value, fallback) => typeof value === 'string' && /^[\w.:/-]{1,160}$/.test(value) ? value : fallback;
const supported = new Set(['core/instructions', 'core/agent', 'core/date', 'core/environment', 'core/codemode', 'core/skill-guidance']);

// The OpenCode 2 instruction renderer wraps the recorded values in additional
// prose. Count only strings that enter its initial prompt; a provider's other
// bookkeeping fields (e.g. the complete list of tool IDs) are not model input.
function* inputFields(key, value, source) {
  if (key === 'core/instructions' && Array.isArray(value)) {
    for (const [i, file] of value.entries()) {
      const info = toolInfo('read', {filePath:file?.path}, source);
      if (info.origin !== 'command') yield {field:[i, 'content'], origin:info.origin, source:info.source};
    }
  } else if (key === 'core/codemode' && value?.total > 0 && Array.isArray(value.namespaces)) {
    for (const [i, namespace] of value.namespaces.entries()) {
      yield {field:['namespaces', i, 'description'], origin:'tools', source:sourceName(namespace?.name, key)};
      if (!Array.isArray(namespace?.entries)) continue;
      for (const [j, entry] of namespace.entries.entries()) {
        yield {field:['namespaces', i, 'entries', j, 'line'], origin:'tools', source:sourceName(entry?.path, key)};
      }
    }
  } else if (key === 'core/skill-guidance' && Array.isArray(value)) {
    for (const [i, skill] of value.entries()) {
      yield {field:[i, 'description'], origin:'system', source:sourceName(skill?.id, key)};
    }
  } else if (key === 'core/date' || key === 'core/environment' || key === 'core/agent') {
    yield {field:key === 'core/agent' ? ['active'] : [], origin:'system', source:key};
  }
}

// Snapshot values are content-addressed in OpenCode. Its identifier can hash
// a canonical encoding different from the stored JSON. Verify the actual
// recorded bytes separately when reopening an archived row.
const blobQuery = `SELECT length(CAST(value AS BLOB)) AS bytes,
  CASE WHEN length(CAST(value AS BLOB))<=? THEN value END AS body
  FROM instruction_blob WHERE hash=?`;

export function instructionBody(db, locator) {
  const row = db.prepare(blobQuery).get(maxBlobBytes, locator.instructionBlob);
  if (typeof row?.body !== 'string' || digest(row.body) !== locator.hash) return;
  const text = fieldValue(JSON.parse(row.body), locator.field);
  return typeof text === 'string' ? text : undefined;
}

export function instructionReader(db, source, generation, checkpoint) {
  const reader = {bytes:0, skipped:0};
  let state, blobs, entries;
  try {
    state = db.prepare(`SELECT epoch_start, through_seq,
      CASE WHEN length(CAST(initial_values AS BLOB))<=65536 THEN initial_values END AS initial_values
      FROM instruction_state WHERE session_id=?`).get(source.nativeId);
    if (!state) return reader;
    if (!Number.isSafeInteger(state.epoch_start) || state.epoch_start < 0 ||
        !Number.isSafeInteger(state.through_seq) || state.through_seq < state.epoch_start ||
        typeof state.initial_values !== 'string') throw Error();
    reader.bytes += Buffer.byteLength(state.initial_values);
    const values = JSON.parse(state.initial_values);
    if (!values || Array.isArray(values) || typeof values !== 'object') throw Error();
    entries = Object.entries(values).filter(([key]) => supported.has(key));
    blobs = db.prepare(blobQuery);
  } catch {
    reader.skipped++;
    return reader;
  }

  // The provider starts each assembly with this epoch's initial_values. Its
  // current_values include later changes, delivered as separate system
  // notices. They cannot reconstruct calls from earlier sequence positions.
  const signature = digest(JSON.stringify(entries));
  const cache = [...(checkpoint.instructionSets ?? [])];
  reader.forCall = (row, model) => {
    if (!Number.isSafeInteger(row.seq) || row.seq <= state.epoch_start) return [];
    const fingerprint = digest(JSON.stringify([signature, source.provider, model ?? '']));
    const cached = cache.find(set => set.fingerprint === fingerprint);
    const events = [];
    const ids = cached?.ids ?? [];
    let partial = cached?.partial ?? false;
    if (!cached) {
      let remaining = maxSnapshotBytes, missing = false;
      for (const [key, providerHash] of entries) {
        if (typeof providerHash !== 'string' || !/^[\da-f]{64}$/i.test(providerHash)) { reader.skipped++; partial = true; continue; }
        const blob = blobs.get(Math.min(maxBlobBytes, remaining), providerHash);
        if (typeof blob?.body !== 'string') { reader.skipped++; partial = true; missing ||= !blob; continue; }
        reader.bytes += blob.bytes;
        remaining -= blob.bytes;
        let value;
        try { value = JSON.parse(blob.body); } catch { reader.skipped++; partial = true; continue; }
        const hash = digest(blob.body);
        for (const {field, origin, source:label} of inputFields(key, value, source)) {
          if (ids.length >= maxItems) break;
          const text = fieldValue(value, field);
          if (typeof text !== 'string') continue;
          const size = measure(text, model);
          const id = 'instruction:' + digest(JSON.stringify([key, hash, field, size.method]));
          ids.push(id);
          events.push({type:'item', id, itemId:id, detached:true, origin, operation:key, source:label, ...size,
            locator:{format:'sql', path:source.path, generation, sessionId:source.nativeId, instructionBlob:providerHash,
              recordId:'instruction_blob · ' + providerHash, hash, field}});
        }
        if (ids.length >= maxItems) { reader.skipped++; partial = true; break; }
      }
      // Each cached ID points to an item committed in the same transaction as
      // this checkpoint. A new call can reuse it without loading any blob body.
      if (!missing) {
        cache.unshift({fingerprint, ids, partial});
        if (cache.length > 4) cache.pop();
        checkpoint.instructionSets = cache;
      }
    }
    events.push({type:'call-context', id:'instructions:' + row.id + ':' + digest(JSON.stringify(ids)),
      callId:row.id, at:row.time_created, itemIds:ids, partial});
    return events;
  };
  return reader;
}
