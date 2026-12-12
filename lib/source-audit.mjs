import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import zlib from 'node:zlib';
import { scanDataset } from './dataset-index.mjs';
import { hash } from './holdout.mjs';
import { readParquetColumnsFromBuffer } from './parquet-mini.mjs';
import { groupsBy } from './quality-views.mjs';
import { fileDigest } from './run-integrity.mjs';

// Only these immutable snapshots are accepted by the optional adapters.
// The file digests are the LFS SHA-256 values at the listed dataset commits.
const sources = {
  contextbench: {
    dataset: 'context-language-model/ContextBench', revision: 'de5f575587888c341de301a28d3311ba7ad4770d',
    release: 'v0.1', verifierRevision: 'a92c98c037bc2fff678cad10015baccc3858cc49',
    license: 'Apache-2.0', split: 'test', scoring: 'host-verifier-and-snapshots-required',
    files: [
      ['data/kv_store.parquet',64,11894440,'7cf5f19812143495fdec73e097d67ba6a36b3ebe98cb63dcacdae4cab5440e11'],
      ['data/log_triage.parquet',56,5891832,'99ba1f0f479c5cc4780c61572323db642e90a50b45736c9459c9c97cc12bc3ba'],
      ['data/needle_retention.parquet',80,40076404,'4676617211f8beb029303629922630cb27458c9254794093a06eef3ff0ec2bfe'],
      ['data/sudoku_sketchpad.parquet',56,144182,'5130d8cd005f47dbe7f0ffaedf0ec5b56b4d9429ed1a777b8835e3e70aece9d2'],
    ],
  },
  'longbench-v2': {
    dataset: 'zai-org/LongBench-v2', revision: '2b48e494f2c7a2f0af81aae178e05c7e1dde0fe9',
    license: 'Apache-2.0', split: 'train', scoring: 'multiple-choice',
    files: [['data.json',503,465490535,'15d61c22d92c96900b3c4948b6aeea218d3214b676a65df48e7b8555604c7fe2']],
  },
};

export function sourceCatalog() {
  return Object.entries(sources).map(([source,s]) => ({
    source,...s, files: s.files.map(([name,rows,bytes,sha256]) => ({name,rows,bytes,sha256,
      url: 'https://huggingface.co/datasets/' + s.dataset + '/resolve/' + s.revision + '/' + name })),
  }));
}

const sha = value => createHash('sha256').update(value).digest('hex');
const validText = v => typeof v === 'string' && v.trim().length > 0;
const count = (rows, fn) => new Set(rows.map(fn)).size;
const range = (rows, fn) => {
  const values = rows.map(fn);
  return [Math.min(...values),Math.max(...values)];
};
const leaves = ['index','header','body'].map(field => 'chunks.list.element.' + field);
const columns = ['task_id','family','level','seed','budget','reserve','n_ops','streamed_tokens',...leaves];

// Check every operation in order. Do not read gold or copy text into reports.
// A repeated body can be a short common instruction, so this is an overlap
// diagnostic only. A family/seed block is not proof of independence either.
export function contextMetadata(r, family, seen) {
  const [indices,headers,bodies] = leaves.map(k => r[k]);
  if (r.family !== family || !validText(r.level) || !Number.isInteger(r.seed) || r.seed < 42 || r.seed > 49 ||
      r.task_id !== family.replaceAll('_','-') + '-' + r.level + '-seed' + r.seed ||
      r.budget !== 32768 || r.reserve !== 2048 || !Number.isSafeInteger(r.streamed_tokens) || r.streamed_tokens < 1 ||
      !Number.isSafeInteger(r.n_ops) || r.n_ops < 1 || ![indices,headers,bodies].every(a => Array.isArray(a) && a.length === r.n_ops)) {
    throw new Error('INVALID_SOURCE_ROW: ContextBench metadata or operation count.');
  }
  const stream = createHash('sha256');
  let firstBody;
  for (let i = 0; i < r.n_ops; i++) {
    if (indices[i] !== i || !validText(headers[i]) || !validText(bodies[i])) throw new Error('INVALID_SOURCE_STREAM: operation sequence.');
    const key = sha(bodies[i]);
    firstBody ??= key;
    stream.update(hash([headers[i],key]));
    if (!seen.has(key)) seen.set(key,new Set());
    seen.get(key).add(r.seed);
  }
  return { id: r.task_id, family, seed:r.seed, level:r.level, operations:r.n_ops,
    budget:r.budget, reserve:r.reserve, streamedTokens:r.streamed_tokens,
    seedBlock:hash([family,r.seed]), firstBodySha256:firstBody, streamSha256:stream.digest('hex') };
}

function pressure(rows) {
  return { tasks:rows.length, operations:rows.reduce((sum,r) => sum+r.operations,0),
    streamedTokens:range(rows,r => r.streamedTokens),
    overUsable:rows.filter(r => r.streamedTokens > r.budget-r.reserve).length,
    overBudget:rows.filter(r => r.streamedTokens > r.budget).length };
}

function auditContext(files, root) {
  if (typeof zlib.zstdDecompressSync !== 'function') {
    throw new Error('ZSTD_UNAVAILABLE: use Node with node:zlib.zstdDecompressSync for the ContextBench Parquet files.');
  }
  const tasks = [], families = [];
  for (const f of files) {
    const family = path.basename(f.name,'.parquet');
    const bytes = fs.readFileSync(path.join(root,f.name));
    if (sha(bytes) !== f.sha256) throw new Error('SOURCE_DIGEST_MISMATCH: ' + f.name);
    const seen = new Map(), rows = [];
    readParquetColumnsFromBuffer(bytes,columns,{ denseListLeaves:leaves,
      onRow: r => rows.push(contextMetadata(r,family,seen)) });
    const levels = [...groupsBy(rows,r => r.level)].map(([level,items]) => ({ level,...pressure(items) }));
    if (rows.length !== f.rows || levels.some(l => l.tasks !== 8)) throw new Error('SOURCE_COVERAGE_MISMATCH: ' + f.name);
    families.push({ family,...pressure(rows), levels, seedBlocks:count(rows,r => r.seed),
      uniqueStreams:count(rows,r => r.streamSha256), uniqueFirstBodies:count(rows,r => r.firstBodySha256),
      distinctBodies:seen.size, crossSeedBodies:[...seen.values()].filter(seeds => seeds.size > 1).length });
    tasks.push(...rows);
  }
  return { tasks,families,totals:{ ...pressure(tasks), budget:32768,reserve:2048,usable:30720,
    seedBlocks:count(tasks,r => r.seedBlock), tokenEncoding:'o200k_base' } };
}

export function longBenchMetadata(r) {
  if (!/^[a-f0-9]{24}$/.test(r._id) || ![r.domain,r.sub_domain,r.question,r.context].every(validText) ||
      !['short','medium','long'].includes(r.length) || !['easy','hard'].includes(r.difficulty) ||
      !['A','B','C','D'].every(letter => validText(r['choice_' + letter])) || !/^[A-D]$/.test(r.answer)) {
    throw new Error('INVALID_SOURCE_ROW: LongBench v2 metadata or options.');
  }
  return { id:r._id, domain:r.domain, subdomain:r.sub_domain, difficulty:r.difficulty,
    lengthBand:r.length, contextBytes:Buffer.byteLength(r.context), contextSha256:sha(r.context),
    normalizedContextSha256:sha(r.context.replace(/\s+/gu,' ').trim()) };
}

function contextCounts(rows) {
  return { tasks:rows.length, contexts:count(rows,t => t.contextSha256), normalizedContexts:count(rows,t => t.normalizedContextSha256),
    contextBytes:range(rows,t => t.contextBytes), hard:rows.filter(t => t.difficulty === 'hard').length,
    lengths:Object.fromEntries(['short','medium','long'].map(b => [b,rows.filter(t => t.lengthBand === b).length])) };
}

function auditLongBench([f], root, withOffsets) {
  const tasks = [];
  // Scan one record at a time and never trust or write a cache sidecar.
  const index = scanDataset(path.join(root,f.name),'_id',r => tasks.push(longBenchMetadata(r)));
  if (index?.sha256 !== f.sha256 || tasks.length !== f.rows) throw new Error('SOURCE_COVERAGE_MISMATCH: ' + f.name);
  if (withOffsets) tasks.forEach((t,i) => { t.record = index.rows[i]; });
  const domains = [...groupsBy(tasks,r => r.domain)].map(([domain,rows]) => ({ domain,...contextCounts(rows) }));
  return { tasks,domains,totals: contextCounts(tasks) };
}

export function auditSource(source, root, { withOffsets = false } = {}) {
  const spec = sourceCatalog().find(s => s.source === source);
  if (!spec || typeof root !== 'string' || !root.trim()) {
    throw new Error('Use --source contextbench|longbench-v2 --source-dir <local snapshot>. Run audit-source --list for pinned files.');
  }
  for (const f of spec.files) {
    const file = path.join(root,f.name);
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) throw new Error('MISSING_SOURCE_FILE: ' + f.name);
    if (fs.statSync(file).size !== f.bytes || fileDigest(file) !== f.sha256) throw new Error('SOURCE_DIGEST_MISMATCH: ' + f.name);
  }
  const result = source === 'contextbench' ? auditContext(spec.files,root) : auditLongBench(spec.files,root,withOffsets);
  if (count(result.tasks,r => r.id) !== result.tasks.length) throw new Error('DUPLICATE_SOURCE_ID');
  const data = { kind:'source-audit', version:1, ...spec, eligibleForLeaderboard:false, ...result };
  return { ...data, checksum:hash(data) };
}

export function sourceIndex(source, root) {
  const { revision, tasks } = auditSource(source,root,{ withOffsets:true });
  return JSON.stringify({ version:1, source, revision, items:tasks }) + '\n';
}

export function readContextInstance(root, item) {
  const name = 'data/' + item.family + '.parquet';
  const spec = sourceCatalog().find(s => s.source === 'contextbench').files.find(f => f.name === name);
  if (!spec) throw new Error('UNKNOWN_CONTEXT_FAMILY');
  const bytes = fs.readFileSync(path.join(root,name));
  if (sha(bytes) !== spec.sha256) throw new Error('SOURCE_DIGEST_MISMATCH: ' + name);
  let result;
  readParquetColumnsFromBuffer(bytes,[...columns,'gold','meta'],{ denseListLeaves:leaves, onRow:r => {
    if (r.task_id !== item.id) return;
    if (hash(contextMetadata(r,item.family,new Map())) !== hash(item)) throw new Error('CONTEXT_INDEX_MISMATCH');
    const [indices,headers,bodies] = leaves.map(k => r[k]);
    result = { family:r.family, gold:JSON.parse(r.gold), meta:JSON.parse(r.meta),
      ops:indices.map((index,i) => ({ index, header:headers[i], body:bodies[i] })) };
  } });
  if (!result) throw new Error('MISSING_CONTEXT_TASK');
  return result;
}
