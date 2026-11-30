import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';

// The rank data is reproduced from OpenAI's tiktoken distributions. The
// packaged files contain rank-ordered, one-byte-length-prefixed UTF-8 byte
// strings; their upstream hashes and license are in assets/.
const encodings = new Map();
const patterns = {
  cl100k_base: /'(?:[sSdDmMtT]|[lL][lL]|[vV][eE]|[rR][eE])|[^\r\n\p{L}\p{N}]?\p{L}+|\p{N}{1,3}| ?[^\s\p{L}\p{N}]+[\r\n]*|\s+$|\s*[\r\n]|\s+(?!\S)|\s/gu,
  o200k_base: /[^\r\n\p{L}\p{N}]?[\p{Lu}\p{Lt}\p{Lm}\p{Lo}\p{M}]*[\p{Ll}\p{Lm}\p{Lo}\p{M}]+(?:'[sStTmMdD]|'[rR][eE]|'[vV][eE]|'[lL][lL])?|[^\r\n\p{L}\p{N}]?[\p{Lu}\p{Lt}\p{Lm}\p{Lo}\p{M}]+[\p{Ll}\p{Lm}\p{Lo}\p{M}]*(?:'[sStTmMdD]|'[rR][eE]|'[vV][eE]|'[lL][lL])?|\p{N}{1,3}| ?[^\s\p{L}\p{N}]+[\r\n/]*|\s*[\r\n]+|\s+(?!\S)|\s+/gu,
};

function encodingFor(model = '') {
  if (/^(?:gpt-5|gpt-4\.[15](?:$|-)|(?:chatgpt-|gpt-)4o(?:$|-)|o[13](?:$|-)|o4-mini(?:$|-)|ft:gpt-4o)/.test(model)) return 'o200k_base';
  if (/^(?:gpt-4(?:$|-)|gpt-(?:3\.5|35)-turbo(?:$|-)|gpt-3\.5$|ft:gpt-(?:4|3\.5-turbo))/.test(model)) return 'cl100k_base';
  return null;
}

function ranks(name) {
  if (!encodings.has(name)) {
    const buffer = gunzipSync(readFileSync(new URL('./assets/' + name + '.gz', import.meta.url)));
    const table = new Map();
    for (let i = 0; i < buffer.length;) {
      const length = buffer[i++];
      table.set(buffer.toString('latin1', i, i + length), table.size);
      i += length;
    }
    encodings.set(name, table);
  }
  return encodings.get(name);
}

// Merge the lowest-ranked adjacent pair; equal ranks merge left to right.
// An index heap avoids quadratic rescans of long whitespace or punctuation.
function pieces(bytes, table) {
  const length = bytes.length;
  if (table.has(bytes)) return 1;
  const next = new Int32Array(length + 1);
  const previous = new Int32Array(length + 1);
  const heap = [];
  function add(i) {
    if (i < 0 || next[i] >= length) return;
    const j = next[i], end = next[j];
    const rank = table.get(bytes.slice(i, end));
    if (rank === undefined) return;
    const entry = { key: rank * length + i, i, j, end };
    let pos = heap.length;
    heap.push(entry);
    while (pos > 0) {
      const parent = (pos - 1) >> 1;
      if (heap[parent].key <= entry.key) break;
      heap[pos] = heap[parent];
      pos = parent;
    }
    heap[pos] = entry;
  }
  for (let i = 0; i <= length; i++) { next[i] = i + 1; previous[i] = i - 1; }
  for (let i = 0; i < length - 1; i++) add(i);
  let count = length;
  while (heap.length) {
    const { i, j, end } = heap[0];
    const tail = heap.pop();
    if (heap.length) {
      let pos = 0;
      while (pos * 2 + 1 < heap.length) {
        let child = pos * 2 + 1;
        if (child + 1 < heap.length && heap[child + 1].key < heap[child].key) child++;
        if (tail.key <= heap[child].key) break;
        heap[pos] = heap[child];
        pos = child;
      }
      heap[pos] = tail;
    }
    if (next[i] !== j || next[j] !== end) continue;
    next[i] = end; next[j] = -1; previous[end] = i;
    count--;
    add(previous[i]); add(i);
  }
  return count;
}

export function measure(value, model, measured) {
  if (Number.isSafeInteger(measured) && measured >= 0) return { size: measured, basis: 'measured', method: 'provider' };
  if (typeof value !== 'string') return { size: null, basis: 'unknown', method: 'unavailable' };
  const encoding = encodingFor(model);
  if (!encoding) return { size: Math.ceil(Buffer.byteLength(value) / 4), basis: 'coarse', method: 'utf8/4-v1' };
  const table = ranks(encoding);
  let size = 0;
  for (const [part] of value.matchAll(patterns[encoding])) size += pieces(Buffer.from(part).toString('latin1'), table);
  return { size, basis: 'tokenizer', method: encoding + '/v1' };
}
