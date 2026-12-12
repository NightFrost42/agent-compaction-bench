import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { atomicWriteFileSync } from './file-lock.mjs';
import { fileDigest } from './run-integrity.mjs';

// These workers only need the selected records. Other datasets may also
// need shared conversations, histories or context stored outside items.
const fields = new Map([
  ['B01', 'question_id'], ['B06', 'instance_id'], ['B07', 'instance_id'], ['B13', 'id'],
]);
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const sidecar = file => file + '.acb-index.json';
const chunkSize = 1024 * 1024;

// Scan structural ASCII bytes only. Keep UTF-8, escapes and nested values in
// their original byte ranges, and use JSON.parse for each complete record.
// Unsupported envelopes fall back to the existing dataset loader.
export function scanDataset(file, field, onItem = null) {
  const fd = fs.openSync(file, 'r');
  const hash = createHash('sha256');
  const rows = [];
  let prefix, offset = 0, start = 0, depth = 0;
  let quoted = false, escaped = false, ended = false;
  let parts = [], tail = [];
  try {
    const size = fs.fstatSync(fd).size;
    while (offset < size) {
      const buf = Buffer.allocUnsafe(Math.min(chunkSize, size - offset));
      const n = fs.readSync(fd, buf, 0, buf.length, offset);
      if (!n) throw new Error('DATASET_CHANGED: unexpected EOF during indexing');
      const chunk = buf.subarray(0, n);
      hash.update(chunk);
      let from = 0;
      if (offset === 0) {
        const open = chunk.indexOf(91);
        if (open < 0) return null;
        prefix = chunk.subarray(0, open).toString('utf8');
        if (prefix.trim()) {
          if (!/"items"\s*:\s*$/.test(prefix)) return null;
          // Only recognize a top-level items array, never an array inside metadata.
          try {
            if (!Array.isArray(JSON.parse(prefix + '[]}').items)) return null;
          } catch { return null; }
        }
        start = from = open + 1;
      }
      for (let i = from; !ended && i < n; i++) {
        const b = chunk[i];
        if (quoted) {
          if (escaped) escaped = false;
          else if (b === 92) escaped = true;
          else if (b === 34) quoted = false;
        } else if (b === 34) quoted = true;
        else if (b === 123 || b === 91) depth++;
        else if (depth === 0 && (b === 44 || b === 93)) {
          parts.push(chunk.subarray(from, i));
          const bytes = parts.length === 1 ? parts[0] : Buffer.concat(parts);
          const text = bytes.toString('utf8');
          ended = b === 93;
          if (!ended || rows.length || /[^\x20\t\n\r]/.test(text)) {
            const item = JSON.parse(text);
            const id = item?.[field] ?? item?.id;
            if (id == null || !String(id)) return null;
            if (onItem) onItem(item);
            rows.push({ id: String(id), offset: start, length: bytes.length, sha256: sha(bytes) });
          }
          parts = [];
          from = i + 1;
          start = offset + from;
        } else if (b === 125 || b === 93) depth--;
      }
      if (ended) {
        if (size - start > chunkSize) return null;
        tail.push(chunk.subarray(from));
      } else parts.push(chunk.subarray(from));
      offset += n;
    }
    if (!ended) return null;
    const shell = JSON.parse(prefix + '[]' + Buffer.concat(tail).toString('utf8'));
    if (!Array.isArray(shell) && (!Array.isArray(shell.items) || shell.items.length)) return null;
    return { version: 1, field, size, sha256: hash.digest('hex'), rows };
  } finally {
    fs.closeSync(fd);
  }
}

// Validate the source once in the parent. Workers get only selected offsets
// in resolved-config.json and verify each record before using it.
export function datasetIndex(file, benchId, { persist = false, session = null } = {}) {
  const field = fields.get(benchId);
  if (!field || !file.endsWith('.json')) return null;
  const cache = sidecar(file);
  // Scoped to one CLI invocation. The independent final source digest in
  // experimentIdentity and per-record verification remain mandatory.
  const stat = fs.statSync(file, { bigint: true });
  const stamp = [field, stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join('/');
  const hit = session?.get(file);
  let index = hit?.stamp === stamp ? hit.index : null;
  if (index && (!persist || hit.persisted)) return index;
  if (!index && fs.existsSync(cache)) {
    try {
      const { index, checksum } = JSON.parse(fs.readFileSync(cache, 'utf8'));
      if (index?.version === 1 && index.field === field && index.size === fs.statSync(file).size &&
          Array.isArray(index.rows) && checksum === sha(JSON.stringify(index)) && index.sha256 === fileDigest(file)) {
        session?.set(file, { stamp, index, persisted: true });
        return index;
      }
    } catch {
      // A partial or invalid cache is disposable. The source is authoritative.
    }
  }
  index ??= scanDataset(file, field);
  let persisted = false;
  if (index && persist) {
    const checksum = sha(JSON.stringify(index));
    try { atomicWriteFileSync(cache, JSON.stringify({ index, checksum }) + '\n'); persisted = true; }
    catch (err) {
      if (!['EACCES', 'EPERM', 'EROFS'].includes(err.code)) throw err;
      console.warn('[INDEX] Read-only cache. Using an in-memory index for ' + benchId);
    }
  }
  if (index) session?.set(file, { stamp, index, persisted });
  return index;
}

export function selectIndexRows(index, ids) {
  const needed = new Set(ids.map(String));
  return { ...index, rows: index.rows.filter(row => needed.has(row.id)) };
}

export function readIndexedItems(file, index, ids) {
  const fd = fs.openSync(file, 'r');
  const changed = () => new Error('DATASET_CHANGED: source no longer matches the selected dataset index. Repeat preflight.');
  try {
    if (fs.fstatSync(fd).size !== index.size) throw changed();
    return selectIndexRows(index, ids).rows.map(({ id, offset, length, sha256 }) => {
      if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || offset < 0 ||
          length < 1 || offset + length > index.size) throw changed();
      const bytes = Buffer.allocUnsafe(length);
      for (let n = 0; n < length;) {
        const read = fs.readSync(fd, bytes, n, length - n, offset + n);
        if (!read) throw changed();
        n += read;
      }
      if (sha(bytes) !== sha256) throw changed();
      const item = JSON.parse(bytes.toString('utf8'));
      if (String(item[index.field] ?? item.id) !== id) throw changed();
      return item;
    });
  } finally {
    fs.closeSync(fd);
  }
}
