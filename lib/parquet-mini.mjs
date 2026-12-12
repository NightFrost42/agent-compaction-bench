import zlib from 'node:zlib';

/**
 * Pure-JS Snappy block decompressor (RFC-compatible framing for Parquet Snappy pages).
 */
export function snappyUncompress(src) {
  const buf = Buffer.isBuffer(src) ? src : Buffer.from(src);
  let pos = 0;
  let uncompLen = 0;
  let shift = 0;
  while (pos < buf.length) {
    const b = buf[pos++];
    uncompLen |= (b & 0x7f) << shift;
    if ((b & 0x80) === 0) break;
    shift += 7;
  }
  const out = Buffer.allocUnsafe(uncompLen);
  let outPos = 0;
  while (pos < buf.length) {
    const tag = buf[pos++];
    const type = tag & 0x03;
    if (type === 0) {
      let len = (tag >> 2) + 1;
      if (len > 60) {
        const extraBytes = len - 60;
        len = 0;
        for (let i = 0; i < extraBytes; i++) {
          len |= buf[pos++] << (8 * i);
        }
        len += 1;
      }
      buf.copy(out, outPos, pos, pos + len);
      pos += len;
      outPos += len;
    } else {
      let len;
      let offset;
      if (type === 1) {
        len = ((tag >> 2) & 0x07) + 4;
        offset = ((tag & 0xe0) << 3) | buf[pos++];
      } else if (type === 2) {
        len = (tag >> 2) + 1;
        offset = buf[pos] | (buf[pos + 1] << 8);
        pos += 2;
      } else {
        len = (tag >> 2) + 1;
        offset = (buf[pos] | (buf[pos + 1] << 8) | (buf[pos + 2] << 16) | (buf[pos + 3] << 24)) >>> 0;
        pos += 4;
      }
      if (offset <= 0 || offset > outPos) {
        throw new Error(`Invalid Snappy back-reference offset ${offset} at outPos=${outPos}`);
      }
      for (let i = 0; i < len; i++) {
        out[outPos] = out[outPos - offset];
        outPos += 1;
      }
    }
  }
  if (outPos !== uncompLen) {
    throw new Error(`Snappy uncompressed size mismatch: expected ${uncompLen}, got ${outPos}`);
  }
  return out;
}

/**
 * Decode a Thrift Compact Protocol struct from `buf` starting at `posObj.p`.
 */
export function parseThriftStruct(buf, posObj = { p: 0 }) {
  const fields = {};
  let lastId = 0;
  const readVarint = () => {
    let shift = 0n;
    let res = 0n;
    while (posObj.p < buf.length) {
      const b = buf[posObj.p++];
      res |= BigInt(b & 0x7f) << shift;
      if ((b & 0x80) === 0) break;
      shift += 7n;
    }
    return res;
  };
  const readZigZag = () => {
    const n = readVarint();
    return Number((n >> 1n) ^ -(n & 1n));
  };
  const readVal = (type) => {
    if (type === 1) return true;
    if (type === 2) return false;
    if (type === 3) return buf.readInt8(posObj.p++);
    if (type === 4 || type === 5 || type === 6) return readZigZag();
    if (type === 7) {
      const v = buf.readDoubleLE(posObj.p);
      posObj.p += 8;
      return v;
    }
    if (type === 8) {
      const len = Number(readVarint());
      const s = buf.slice(posObj.p, posObj.p + len);
      posObj.p += len;
      return s.toString('utf8');
    }
    if (type === 9 || type === 10) {
      const hdr = buf[posObj.p++];
      let size = (hdr >> 4) & 0x0f;
      const elemType = hdr & 0x0f;
      if (size === 15) size = Number(readVarint());
      const arr = [];
      for (let i = 0; i < size; i++) {
        // Inline bool values in Compact Protocol use elemType 1 or 2? Wait: in lists bools are bytes 1/2
        arr.push(readVal(elemType));
      }
      return arr;
    }
    if (type === 11) {
      const size = Number(readVarint());
      if (size === 0) return {};
      const kv = buf[posObj.p++];
      const kt = (kv >> 4) & 0x0f;
      const vt = kv & 0x0f;
      const m = {};
      for (let i = 0; i < size; i++) {
        const k = readVal(kt);
        m[k] = readVal(vt);
      }
      return m;
    }
    if (type === 12) return parseThriftStruct(buf, posObj);
    if (type === 13) {
      // UUID (16 bytes)
      posObj.p += 16;
      return null;
    }
    throw new Error(`Unsupported Thrift compact type ${type}`);
  };

  while (posObj.p < buf.length) {
    const b = buf[posObj.p++];
    if (b === 0) break;
    const type = b & 0x0f;
    const delta = (b >> 4) & 0x0f;
    lastId = delta === 0 ? readZigZag() : lastId + delta;
    fields[lastId] = readVal(type);
  }
  return fields;
}

/**
 * Decode Parquet RLE / Bit-Packed Hybrid stream into `count` integers.
 */
export function decodeRleBitPacked(buf, pos, bitWidth, count, end = buf.length) {
  const vals = [];
  if (bitWidth === 0) {
    while (vals.length < count) vals.push(0);
    return { vals, pos };
  }
  const mask = bitWidth === 32 ? 0xffffffff : ((1 << bitWidth) - 1);
  while (vals.length < count && pos < end) {
    let hdr = 0;
    let shift = 0;
    while (pos < end) {
      const b = buf[pos++];
      hdr |= (b & 0x7f) << shift;
      if ((b & 0x80) === 0) break;
      shift += 7;
    }
    if ((hdr & 1) === 0) {
      const runLen = hdr >>> 1;
      const bwBytes = Math.ceil(bitWidth / 8);
      let val = 0;
      for (let i = 0; i < bwBytes; i++) {
        val |= buf[pos++] << (8 * i);
      }
      for (let i = 0; i < runLen && vals.length < count; i++) {
        vals.push(val);
      }
    } else {
      const groups = hdr >>> 1;
      const nVals = groups * 8;
      let bitBuf = 0;
      let bitCnt = 0;
      for (let i = 0; i < nVals && pos <= end; i++) {
        while (bitCnt < bitWidth && pos < end) {
          bitBuf |= buf[pos++] << bitCnt;
          bitCnt += 8;
        }
        const v = bitBuf & mask;
        bitBuf >>>= bitWidth;
        bitCnt -= bitWidth;
        if (vals.length < count) vals.push(v);
      }
    }
  }
  return { vals, pos };
}

function decompressPage(slice, codec) {
  if (codec === 0 || codec === undefined) return slice;
  if (codec === 1) return snappyUncompress(slice);
  if (codec === 2) return zlib.gunzipSync(slice);
  if (codec === 6 && typeof zlib.zstdDecompressSync === 'function') return zlib.zstdDecompressSync(slice);
  throw new Error(`Unsupported Parquet compression codec ${codec}`);
}

function scanByteArrayOffsets(rawBuf, maxItems = Infinity) {
  const spans = [];
  let off = 0;
  while (off + 4 <= rawBuf.length && spans.length < maxItems) {
    const len = rawBuf.readUInt32LE(off);
    off += 4;
    if (off + len > rawBuf.length) break;
    spans.push([off, off + len]);
    off += len;
  }
  return spans;
}

function decodeParquetColumn(colBuf, numRows, { physType, codec, optional, wantedRowIndices = null, stopAfterRow = Infinity }) {
  const pObj = { p: 0 };
  const state = createColumnDecodeState(numRows, { physType, codec, optional, wantedRowIndices });

  while (pObj.p < colBuf.length && state.rowCursor < numRows && state.rowCursor <= stopAfterRow) {
    const hdr = parseThriftStruct(colBuf, pObj);
    const compSize = hdr[3];
    const slice = colBuf.slice(pObj.p, pObj.p + compSize);
    pObj.p += compSize;
    applyParquetPage(state, hdr, slice);
  }
  return state.out;
}

// Opt-in reader for dense LIST<STRUCT> leaves in the pinned ContextBench
// files. A continuation may start a new page in the middle of a list.
export function decodeDenseListLeaf(colBuf, numRows, { physType, codec, values }) {
  if (!Number.isSafeInteger(values) || !Number.isSafeInteger(numRows) || numRows < 1 || values < numRows) {
    throw new Error('Invalid dense list dimensions.');
  }
  const p = { p: 0 };
  const state = createColumnDecodeState(values, { physType, codec, optional: false });
  const starts = [];
  while (p.p < colBuf.length) {
    const h = parseThriftStruct(colBuf, p);
    const size = h[3];
    if (!Number.isSafeInteger(size) || size < 0 || p.p + size > colBuf.length) throw new Error('Invalid list page size.');
    const data = colBuf.subarray(p.p,p.p+size);
    p.p += size;
    if (h[1] === 2) {
      applyParquetPage(state,h,data);
      continue;
    }
    const count = h[5]?.[1];
    if (h[1] !== 0 || h[5]?.[3] !== 3 || h[5]?.[4] !== 3 ||
        !Number.isSafeInteger(count) || count < 1 || count + state.rowCursor > values) {
      throw new Error('Unsupported dense list encoding.');
    }
    const raw = decompressPage(data,codec);
    let offset = 0;
    function levels(width) {
      const end = offset + 4 + raw.readUInt32LE(offset);
      if (end > raw.length) throw new Error('Invalid list level length.');
      const { vals } = decodeRleBitPacked(raw,offset+4,width,count,end);
      if (vals.length !== count) throw new Error('Truncated list levels.');
      offset = end;
      return vals;
    }
    const rep = levels(1), def = levels(3);
    for (let i = 0; i < count; i++) {
      if (def[i] !== 4 || rep[i] > 1) throw new Error('Expected non-null list elements.');
      if (rep[i] === 0) starts.push(state.rowCursor+i);
    }
    // The remaining payload is a plain or dictionary-encoded flat column.
    const page = { ...state, codec: 0 };
    applyParquetPage(page,h,raw.subarray(offset));
    state.rowCursor = page.rowCursor;
  }
  if (starts[0] !== 0 || starts.length !== numRows || state.rowCursor !== values) throw new Error('List row count mismatch.');
  return starts.map((start,i) => state.out.slice(start,starts[i+1] ?? values));
}

function createColumnDecodeState(numRows, { physType, codec, optional, wantedRowIndices = null }) {
  const isInt64 = physType === 2;
  const isInt32 = physType === 1;
  const isByteArray = physType === 6;
  if (!isInt64 && !isInt32 && !isByteArray) {
    throw new Error(`Unsupported Parquet physical type ${physType}`);
  }
  return {
    numRows,
    codec,
    optional,
    wantedRowIndices,
    isInt64,
    isInt32,
    isByteArray,
    dictRaw: null,
    dictSpans: null,
    dictInts: null,
    out: new Array(numRows).fill(null),
    rowCursor: 0,
  };
}

function applyParquetPage(state, hdr, slice) {
  const pageType = hdr[1]; // 0=DATA, 2=DICTIONARY, 3=DATA_V2
  if (pageType === 2) {
    const dictRaw = decompressPage(slice, state.codec);
    state.dictRaw = dictRaw;
    const dictCount = hdr[7]?.[1] ?? Infinity;
    if (state.isByteArray) {
      state.dictSpans = scanByteArrayOffsets(dictRaw, dictCount);
    } else if (state.isInt64) {
      state.dictInts = [];
      for (let i = 0; i + 8 <= dictRaw.length && state.dictInts.length < dictCount; i += 8) {
        state.dictInts.push(Number(dictRaw.readBigInt64LE(i)));
      }
    } else if (state.isInt32) {
      state.dictInts = [];
      for (let i = 0; i + 4 <= dictRaw.length && state.dictInts.length < dictCount; i += 4) {
        state.dictInts.push(dictRaw.readInt32LE(i));
      }
    }
    return;
  }

  if (pageType !== 0 && pageType !== 3) return;
  const isV2 = pageType === 3;
  const n = isV2 ? hdr[8]?.[1] : hdr[5]?.[1];
  const enc = isV2 ? hdr[8]?.[4] : hdr[5]?.[2];
  const v2Compressed = isV2 ? (hdr[8]?.[7] !== false) : true;
  const defByteLenV2 = isV2 ? (hdr[8]?.[5] ?? 0) : 0;
  const repByteLenV2 = isV2 ? (hdr[8]?.[6] ?? 0) : 0;

  const raw = isV2
    ? (v2Compressed
        ? Buffer.concat([
            slice.slice(0, defByteLenV2 + repByteLenV2),
            decompressPage(slice.slice(defByteLenV2 + repByteLenV2), state.codec),
          ])
        : slice)
    : decompressPage(slice, state.codec);

  let off = 0;
  let defs;
  if (isV2) {
    off += repByteLenV2;
    if (state.optional && defByteLenV2 > 0) {
      defs = decodeRleBitPacked(raw, off, 1, n, off + defByteLenV2).vals;
      off += defByteLenV2;
    } else {
      defs = new Array(n).fill(1);
    }
  } else if (state.optional) {
    const defLen = raw.readUInt32LE(off);
    off += 4;
    defs = decodeRleBitPacked(raw, off, 1, n, off + defLen).vals;
    off += defLen;
  } else {
    defs = new Array(n).fill(1);
  }

  const nonNull = defs.reduce((acc, d) => acc + (d === 1 ? 1 : 0), 0);

  if (enc === 2 || enc === 8) {
    const bw = raw[off++];
    const { vals: idxs } = decodeRleBitPacked(raw, off, bw, nonNull, raw.length);
    let k = 0;
    for (let i = 0; i < n; i++) {
      const rIdx = state.rowCursor + i;
      if (defs[i] === 1) {
        const dIdx = idxs[k++];
        if (!state.wantedRowIndices || state.wantedRowIndices.has(rIdx)) {
          if (state.isByteArray) {
            const sp = state.dictSpans?.[dIdx];
            state.out[rIdx] = sp ? state.dictRaw.slice(sp[0], sp[1]).toString('utf8') : '';
          } else {
            state.out[rIdx] = state.dictInts?.[dIdx] ?? null;
          }
        }
      }
    }
  } else if (enc === 0) {
    for (let i = 0; i < n; i++) {
      const rIdx = state.rowCursor + i;
      if (defs[i] === 1) {
        if (state.isByteArray) {
          const len = raw.readUInt32LE(off);
          off += 4;
          if (!state.wantedRowIndices || state.wantedRowIndices.has(rIdx)) {
            state.out[rIdx] = raw.slice(off, off + len).toString('utf8');
          }
          off += len;
        } else if (state.isInt64) {
          if (!state.wantedRowIndices || state.wantedRowIndices.has(rIdx)) {
            state.out[rIdx] = Number(raw.readBigInt64LE(off));
          }
          off += 8;
        } else {
          if (!state.wantedRowIndices || state.wantedRowIndices.has(rIdx)) {
            state.out[rIdx] = raw.readInt32LE(off);
          }
          off += 4;
        }
      }
    }
  } else {
    throw new Error(`Unsupported Parquet page encoding ${enc}`);
  }
  state.rowCursor += n;
}

async function decodeParquetColumnFromReader(
  reader,
  numRows,
  { physType, codec, optional, wantedRowIndices = null, stopAfterRow = Infinity, onChunk = null },
) {
  const state = createColumnDecodeState(numRows, { physType, codec, optional, wantedRowIndices });
  const chunks = [];
  let headOffset = 0;
  let totalQueued = 0;
  let streamDone = false;
  let bytesRead = 0;

  const available = () => totalQueued - headOffset;

  const compactBuffer = (minBytes) => {
    if (chunks.length === 0) return Buffer.alloc(0);
    if (chunks.length === 1) {
      return headOffset === 0 ? chunks[0] : chunks[0].slice(headOffset);
    }
    const merged = Buffer.concat(chunks);
    const trimmed = headOffset > 0 ? merged.slice(headOffset) : merged;
    chunks.length = 0;
    if (trimmed.length > 0) chunks.push(trimmed);
    headOffset = 0;
    totalQueued = trimmed.length;
    return trimmed;
  };

  const consumeBytes = (n) => {
    headOffset += n;
    while (chunks.length > 0 && headOffset >= chunks[0].length) {
      const len = chunks[0].length;
      headOffset -= len;
      totalQueued -= len;
      chunks.shift();
    }
  };

  const fillUntil = async (minBytes) => {
    while (!streamDone && available() < minBytes) {
      const { value, done } = await reader.read();
      if (done) {
        streamDone = true;
        break;
      }
      if (value && value.length > 0) {
        const chunk = Buffer.from(value);
        chunks.push(chunk);
        totalQueued += chunk.length;
        bytesRead += chunk.length;
        if (onChunk) onChunk({ bytesRead, rowCursor: state.rowCursor, stopAfterRow });
      }
    }
    return compactBuffer(minBytes);
  };

  while (state.rowCursor < numRows && state.rowCursor <= stopAfterRow) {
    let buf = await fillUntil(256);
    if (buf.length === 0 && streamDone) break;

    let hdr;
    let headerEnd;
    while (true) {
      const pObj = { p: 0 };
      try {
        hdr = parseThriftStruct(buf, pObj);
        headerEnd = pObj.p;
        if (!streamDone && (headerEnd === 0 || buf[headerEnd - 1] !== 0)) {
          throw new Error('Incomplete Thrift PageHeader buffer');
        }
        break;
      } catch (err) {
        if (streamDone) throw err;
        buf = await fillUntil(buf.length + 1024);
      }
    }

    const compSize = Number(hdr[3] ?? 0);
    buf = await fillUntil(headerEnd + compSize);
    if (buf.length < headerEnd + compSize) {
      throw new Error(`Truncated Parquet stream page: need ${headerEnd + compSize} bytes, got ${buf.length}`);
    }
    const slice = buf.slice(headerEnd, headerEnd + compSize);
    consumeBytes(headerEnd + compSize);
    applyParquetPage(state, hdr, slice);
  }

  await reader.cancel().catch(() => {});
  return state.out;
}

/**
 * Decode selected columns from an in-memory Parquet Buffer, optionally filtering
 * rows after decoding lightweight metadata columns to avoid unnecessary UTF-8 allocations.
 */
export function readParquetColumnsFromBuffer(
  parquetBuf,
  columnNames,
  { metaColumns = null, rowPredicate = null, denseListLeaves = [], onRow = null } = {},
) {
  const buf = Buffer.isBuffer(parquetBuf) ? parquetBuf : Buffer.from(parquetBuf);
  if (buf.length < 12 || buf.slice(0, 4).toString('ascii') !== 'PAR1' || buf.slice(buf.length - 4).toString('ascii') !== 'PAR1') {
    throw new Error('Invalid Parquet file: missing PAR1 magic header/footer.');
  }
  const metaLen = buf.readUInt32LE(buf.length - 8);
  const metaStart = buf.length - 8 - metaLen;
  if (metaStart < 4) {
    throw new Error(`Invalid Parquet metadata length ${metaLen}.`);
  }
  const fileMeta = parseThriftStruct(buf.slice(metaStart, buf.length - 8), { p: 0 });

  const optionalByName = new Map();
  for (const el of fileMeta[2] ?? []) {
    if (el?.[4]) {
      optionalByName.set(String(el[4]), el[3] === 1);
    }
  }

  const allCols = [...new Set(columnNames)];
  const metaSet = new Set(Array.isArray(metaColumns) && metaColumns.length > 0 && rowPredicate ? metaColumns : allCols);
  const deferredCols = allCols.filter((c) => !metaSet.has(c));

  const rowsOut = [];
  let globalRowOffset = 0;

  for (const rg of fileMeta[4] ?? []) {
    const numRows = Number(rg[3] ?? 0);
    const colMetaMap = new Map();
    for (const chunk of rg[1] ?? []) {
      const m = chunk[3];
      const name = (m?.[3] ?? []).join('.');
      const start = Math.min(m[9], m[11] && m[11] > 0 ? m[11] : m[9]);
      colMetaMap.set(name, {
        physType: m[1],
        values: m[5],
        codec: m[4],
        start,
        compBytes: m[7],
        optional: optionalByName.get(name) ?? true,
      });
    }

    const decodedMeta = {};
    for (const col of metaSet) {
      const cm = colMetaMap.get(col);
      if (!cm) throw new Error(`Parquet column "${col}" not found in row group.`);
      const colBuf = buf.slice(cm.start, cm.start + cm.compBytes);
      decodedMeta[col] = denseListLeaves.includes(col)
        ? decodeDenseListLeaf(colBuf, numRows, cm) : decodeParquetColumn(colBuf, numRows, cm);
    }

    const wantedLocal = new Set();
    for (let i = 0; i < numRows; i++) {
      const rowObj = {};
      for (const col of metaSet) rowObj[col] = decodedMeta[col][i];
      if (!rowPredicate || rowPredicate(rowObj, globalRowOffset + i)) {
        wantedLocal.add(i);
      }
    }

    const decodedDeferred = {};
    if (wantedLocal.size > 0) {
      for (const col of deferredCols) {
        if (denseListLeaves.includes(col)) throw new Error('Dense list leaves cannot be deferred.');
        const cm = colMetaMap.get(col);
        if (!cm) throw new Error(`Parquet column "${col}" not found in row group.`);
        const colBuf = buf.slice(cm.start, cm.start + cm.compBytes);
        decodedDeferred[col] = decodeParquetColumn(colBuf, numRows, {
          ...cm,
          wantedRowIndices: wantedLocal,
        });
      }
    }

    for (const i of wantedLocal) {
      const rowObj = { _rowIdx: globalRowOffset + i };
      for (const col of metaSet) rowObj[col] = decodedMeta[col][i];
      for (const col of deferredCols) rowObj[col] = decodedDeferred[col]?.[i] ?? null;
      if (onRow) onRow(rowObj);
      else rowsOut.push(rowObj);
    }
    globalRowOffset += numRows;
  }

  return rowsOut;
}

/**
 * Resolve remote Parquet columns efficiently via HTTP Range requests + streaming early-stop
 * whenever the target server supports Range + `fileSize > 1 MB`; falls back seamlessly to
 * full GET + `readParquetColumnsFromBuffer` for smaller files or simple mocks.
 */
export async function readParquetColumnsFromRemote({
  url,
  headers = {},
  columnNames,
  metaColumns = null,
  rowPredicate = null,
  fetchImpl = globalThis.fetch,
  timeoutMs = 600000,
  stallTimeoutMs = 90000,
  onProgress = null,
} = {}) {
  const fullFallback = async () => {
    const resp = await fetchImpl(url, { headers, redirect: 'follow', signal: AbortSignal.timeout(timeoutMs) });
    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status} fetching ${url} (try HF_ENDPOINT=https://hf-mirror.com)`);
    }
    const buf = Buffer.from(await resp.arrayBuffer());
    return readParquetColumnsFromBuffer(buf, columnNames, { metaColumns, rowPredicate });
  };

  if (!rowPredicate || !Array.isArray(metaColumns) || metaColumns.length === 0) {
    return fullFallback();
  }

  let resolvedUrl = url;
  let fileSize = 0;
  try {
    let curUrl = url;
    for (let hop = 0; hop < 4; hop++) {
      const head = await fetchImpl(curUrl, {
        method: 'HEAD',
        headers,
        redirect: 'manual',
        signal: AbortSignal.timeout(30000),
      });
      const linked = Number(head.headers?.get?.('x-linked-size') ?? head.headers?.get?.('content-length') ?? 0);
      const loc = head.headers?.get?.('location');
      if (loc && head.status >= 300 && head.status < 400) {
        curUrl = new URL(loc, curUrl).toString();
        resolvedUrl = curUrl;
        if (Number.isFinite(linked) && linked > 0) {
          fileSize = linked;
          break;
        }
        continue;
      }
      if (head.ok && Number.isFinite(linked) && linked > 0) {
        resolvedUrl = curUrl;
        fileSize = linked;
      }
      break;
    }
  } catch {
    return fullFallback();
  }

  if (!(fileSize > 1_000_000)) {
    return fullFallback();
  }

  const tailBytes = Math.min(fileSize, 32768);
  const tailResp = await fetchImpl(resolvedUrl, {
    headers: { ...headers, Range: `bytes=${fileSize - tailBytes}-${fileSize - 1}` },
    redirect: 'follow',
    signal: AbortSignal.timeout(30000),
  });
  if (tailResp.status !== 206) {
    return fullFallback();
  }
  let tailBuf = Buffer.from(await tailResp.arrayBuffer());
  if (tailBuf.length < 12 || tailBuf.slice(tailBuf.length - 4).toString('ascii') !== 'PAR1') {
    return fullFallback();
  }
  const metaLen = tailBuf.readUInt32LE(tailBuf.length - 8);
  if (metaLen + 8 > tailBuf.length) {
    const biggerStart = Math.max(0, fileSize - (metaLen + 64));
    const biggerResp = await fetchImpl(resolvedUrl, {
      headers: { ...headers, Range: `bytes=${biggerStart}-${fileSize - 1}` },
      redirect: 'follow',
      signal: AbortSignal.timeout(30000),
    });
    if (biggerResp.status !== 206) return fullFallback();
    tailBuf = Buffer.from(await biggerResp.arrayBuffer());
  }
  const fileMeta = parseThriftStruct(tailBuf.slice(tailBuf.length - 8 - metaLen, tailBuf.length - 8), { p: 0 });
  const optionalByName = new Map();
  for (const el of fileMeta[2] ?? []) {
    if (el?.[4]) optionalByName.set(String(el[4]), el[3] === 1);
  }

  const allCols = [...new Set(columnNames)];
  const metaSet = new Set(metaColumns);
  const deferredCols = allCols.filter((c) => !metaSet.has(c));

  const rowsOut = [];
  let globalRowOffset = 0;
  for (const rg of fileMeta[4] ?? []) {
    const numRows = Number(rg[3] ?? 0);
    const colMetaMap = new Map();
    for (const chunk of rg[1] ?? []) {
      const m = chunk[3];
      const name = (m?.[3] ?? []).join('.');
      const start = Math.min(m[9], m[11] && m[11] > 0 ? m[11] : m[9]);
      colMetaMap.set(name, {
        physType: m[1],
        codec: m[4],
        start,
        compBytes: m[7],
        optional: optionalByName.get(name) ?? true,
      });
    }

    let minMetaStart = Infinity;
    let maxMetaEnd = 0;
    for (const col of metaSet) {
      const cm = colMetaMap.get(col);
      if (!cm) throw new Error(`Parquet column "${col}" not found in row group.`);
      minMetaStart = Math.min(minMetaStart, cm.start);
      maxMetaEnd = Math.max(maxMetaEnd, cm.start + cm.compBytes);
    }

    const metaResp = await fetchImpl(resolvedUrl, {
      headers: { ...headers, Range: `bytes=${minMetaStart}-${maxMetaEnd - 1}` },
      redirect: 'follow',
      signal: AbortSignal.timeout(120000),
    });
    if (metaResp.status !== 206 && metaResp.status !== 200) {
      throw new Error(`HTTP ${metaResp.status} fetching Parquet metadata columns from ${resolvedUrl}`);
    }
    const metaBuf = Buffer.from(await metaResp.arrayBuffer());
    const metaBaseOffset = metaResp.status === 206 ? minMetaStart : 0;

    const decodedMeta = {};
    for (const col of metaSet) {
      const cm = colMetaMap.get(col);
      const localStart = cm.start - metaBaseOffset;
      decodedMeta[col] = decodeParquetColumn(metaBuf.slice(localStart, localStart + cm.compBytes), numRows, cm);
    }

    const wantedLocal = new Set();
    for (let i = 0; i < numRows; i++) {
      const rowObj = {};
      for (const col of metaSet) rowObj[col] = decodedMeta[col][i];
      if (rowPredicate(rowObj, globalRowOffset + i)) wantedLocal.add(i);
    }

    const decodedDeferred = {};
    if (wantedLocal.size > 0) {
      const maxWantedLocal = Math.max(...wantedLocal);
      for (const col of deferredCols) {
        const cm = colMetaMap.get(col);
        if (!cm) throw new Error(`Parquet column "${col}" not found in row group.`);
        let lastStreamErr = null;
        for (let attempt = 1; attempt <= 3; attempt++) {
          const ac = new AbortController();
          let stallTimer = null;
          const resetStallTimer = () => {
            if (stallTimer) clearTimeout(stallTimer);
            stallTimer = setTimeout(
              () => ac.abort(new Error(`Stall timeout (${stallTimeoutMs}ms idle) streaming column "${col}"`)),
              stallTimeoutMs,
            );
          };
          resetStallTimer();
          let lastProgressBytes = 0;
          try {
            const colResp = await fetchImpl(resolvedUrl, {
              headers: { ...headers, Range: `bytes=${cm.start}-${cm.start + cm.compBytes - 1}` },
              redirect: 'follow',
              signal: ac.signal,
            });
            resetStallTimer();
            if (!colResp.ok) {
              throw new Error(`HTTP ${colResp.status} streaming Parquet column "${col}"`);
            }
            if (colResp.body && typeof colResp.body.getReader === 'function') {
              decodedDeferred[col] = await decodeParquetColumnFromReader(colResp.body.getReader(), numRows, {
                ...cm,
                wantedRowIndices: wantedLocal,
                stopAfterRow: maxWantedLocal,
                onChunk: ({ bytesRead, rowCursor, stopAfterRow }) => {
                  resetStallTimer();
                  if (onProgress && bytesRead - lastProgressBytes >= 10 * 1024 * 1024) {
                    lastProgressBytes = bytesRead;
                    onProgress({ col, bytesRead, rowCursor, stopAfterRow });
                  }
                },
              });
            } else {
              const cBuf = Buffer.from(await colResp.arrayBuffer());
              decodedDeferred[col] = decodeParquetColumn(cBuf, numRows, {
                ...cm,
                wantedRowIndices: wantedLocal,
                stopAfterRow: maxWantedLocal,
              });
            }
            lastStreamErr = null;
            break;
          } catch (err) {
            lastStreamErr = err;
            if (attempt >= 3) throw err;
          } finally {
            if (stallTimer) clearTimeout(stallTimer);
            ac.abort();
          }
        }
        if (lastStreamErr) throw lastStreamErr;
      }
    }

    for (const i of wantedLocal) {
      const rowObj = { _rowIdx: globalRowOffset + i };
      for (const col of metaSet) rowObj[col] = decodedMeta[col][i];
      for (const col of deferredCols) rowObj[col] = decodedDeferred[col]?.[i] ?? null;
      rowsOut.push(rowObj);
    }
    globalRowOffset += numRows;
  }

  return rowsOut;
}
