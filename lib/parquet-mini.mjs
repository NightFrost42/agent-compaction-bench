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

function decodeParquetColumn(colBuf, numRows, { physType, codec, optional, wantedRowIndices = null }) {
  const pObj = { p: 0 };
  let dictRaw = null;
  let dictSpans = null;
  let dictInts = null;

  const isInt64 = physType === 2;
  const isInt32 = physType === 1;
  const isByteArray = physType === 6;
  if (!isInt64 && !isInt32 && !isByteArray) {
    throw new Error(`Unsupported Parquet physical type ${physType}`);
  }

  const out = new Array(numRows).fill(null);
  let rowCursor = 0;

  while (pObj.p < colBuf.length && rowCursor < numRows) {
    const hdr = parseThriftStruct(colBuf, pObj);
    const pageType = hdr[1]; // 0=DATA, 2=DICTIONARY, 3=DATA_V2
    const compSize = hdr[3];
    const slice = colBuf.slice(pObj.p, pObj.p + compSize);
    pObj.p += compSize;

    if (pageType === 2) {
      dictRaw = decompressPage(slice, codec);
      const dictCount = hdr[7]?.[1] ?? Infinity;
      if (isByteArray) {
        dictSpans = scanByteArrayOffsets(dictRaw, dictCount);
      } else if (isInt64) {
        dictInts = [];
        for (let i = 0; i + 8 <= dictRaw.length && dictInts.length < dictCount; i += 8) {
          dictInts.push(Number(dictRaw.readBigInt64LE(i)));
        }
      } else if (isInt32) {
        dictInts = [];
        for (let i = 0; i + 4 <= dictRaw.length && dictInts.length < dictCount; i += 4) {
          dictInts.push(dictRaw.readInt32LE(i));
        }
      }
      continue;
    }

    if (pageType === 0 || pageType === 3) {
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
                decompressPage(slice.slice(defByteLenV2 + repByteLenV2), codec),
              ])
            : slice)
        : decompressPage(slice, codec);

      let off = 0;
      let defs;
      if (isV2) {
        off += repByteLenV2;
        if (optional && defByteLenV2 > 0) {
          defs = decodeRleBitPacked(raw, off, 1, n, off + defByteLenV2).vals;
          off += defByteLenV2;
        } else {
          defs = new Array(n).fill(1);
        }
      } else if (optional) {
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
          const rIdx = rowCursor + i;
          if (defs[i] === 1) {
            const dIdx = idxs[k++];
            if (!wantedRowIndices || wantedRowIndices.has(rIdx)) {
              if (isByteArray) {
                const sp = dictSpans?.[dIdx];
                out[rIdx] = sp ? dictRaw.slice(sp[0], sp[1]).toString('utf8') : '';
              } else {
                out[rIdx] = dictInts?.[dIdx] ?? null;
              }
            }
          }
        }
      } else if (enc === 0) {
        for (let i = 0; i < n; i++) {
          const rIdx = rowCursor + i;
          if (defs[i] === 1) {
            if (isByteArray) {
              const len = raw.readUInt32LE(off);
              off += 4;
              if (!wantedRowIndices || wantedRowIndices.has(rIdx)) {
                out[rIdx] = raw.slice(off, off + len).toString('utf8');
              }
              off += len;
            } else if (isInt64) {
              if (!wantedRowIndices || wantedRowIndices.has(rIdx)) {
                out[rIdx] = Number(raw.readBigInt64LE(off));
              }
              off += 8;
            } else {
              if (!wantedRowIndices || wantedRowIndices.has(rIdx)) {
                out[rIdx] = raw.readInt32LE(off);
              }
              off += 4;
            }
          }
        }
      } else {
        throw new Error(`Unsupported Parquet page encoding ${enc}`);
      }
      rowCursor += n;
    }
  }
  return out;
}

/**
 * Decode selected columns from an in-memory Parquet Buffer, optionally filtering
 * rows after decoding lightweight metadata columns to avoid unnecessary UTF-8 allocations.
 */
export function readParquetColumnsFromBuffer(
  parquetBuf,
  columnNames,
  { metaColumns = null, rowPredicate = null } = {},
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
      decodedMeta[col] = decodeParquetColumn(colBuf, numRows, cm);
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
      rowsOut.push(rowObj);
    }
    globalRowOffset += numRows;
  }

  return rowsOut;
}
