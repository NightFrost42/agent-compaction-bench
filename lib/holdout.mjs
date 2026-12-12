import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { BENCHMARKS_ROOT, loadCuratedManifest } from './config.mjs';
import { DATASET_CANDIDATES, checkSourceIndex } from './dataset-paths.mjs';
import { datasetIndex, readIndexedItems } from './dataset-index.mjs';
import { fileDigest } from './run-integrity.mjs';
import { parseChainTaskId } from './dataset-utils.mjs';

export const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const key = (bid, id) => JSON.stringify([bid, String(id)]);
const defaultHistory = path.join(BENCHMARKS_ROOT, 'runs');
export const partitions = ['development', 'validation', 'holdout'];

export function findFile(cacheDir, spec) {
  return spec.files.flatMap(rel => [path.join(cacheDir, 'datasets', rel), path.join(cacheDir, rel)]).find(f => fs.existsSync(f));
}

export function* items(file, index, envelope = {}) {
  if (index) {
    for (let i = 0; i < index.rows.length; i += 16) {
      yield* readIndexedItems(file, index, index.rows.slice(i, i + 16).map(r => r.id));
    }
  } else if (file.endsWith('.jsonl')) {
    for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) if (line.trim()) yield JSON.parse(line);
  } else {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!Array.isArray(raw)) Object.assign(envelope, raw);
    yield* Array.isArray(raw) ? raw : raw.items;
  }
}

// Use upstream source identities before considering task ids. Include distractor
// sessions too, even if this leaves a corpus with no independent holdout.
function material(bid, r) {
  const keys = [];
  function add(type, value) {
    if (value == null || value === '' || (Array.isArray(value) && !value.length)) return;
    keys.push(hash([type, value]));
  }
  if (bid === 'B01') {
    for (const s of [...(r.answer_session_ids ?? []), ...(r.haystack_session_ids ?? [])]) add('session', s);
  } else if (bid === 'B02') add('input', r.input || r.instruction);
  else if (bid === 'B03') add('session', r.sess);
  else if (bid === 'B05') add('input', r.instruction);
  else if (['B06', 'B07', 'B08'].includes(bid) && r.repo) {
    add('repo', (r.org && !r.repo.includes('/') ? r.org + '/' + r.repo : r.repo).toLowerCase());
  } else if (bid === 'B11') add('conversation', r.sample_id);
  else if (bid === 'B12') { add('persona', r.persona); add('history', r.history_sha256); }
  else if (bid === 'B13') add('input', r.prompt);
  else if (bid === 'B14') add('context', r.contextKey);
  else if (bid === 'B15') {
    add('contextbench-family-seed',r.seedBlock);
    add('contextbench-first-body',r.firstBodySha256);
    add('contextbench-stream',r.streamSha256);
  } else if (bid === 'B16') add('document',r.normalizedContextSha256);
  return keys;
}

function exposure(manifest, historyDir, ignore) {
  const known = new Set();
  const stats = { archives: 0, plans: 0, rows: 0, malformed: 0, historyAvailable: fs.existsSync(historyDir) };
  function record(bid, id) {
    if (id == null || !String(id).trim()) { stats.malformed++; return; }
    for (const part of parseChainTaskId(id).subTaskIds) known.add(key(bid, part));
  }
  for (const [bid, b] of Object.entries(manifest.benchmarks)) {
    for (const id of b.curatedTaskIds ?? []) record(bid, id);
    for (const p of Object.values(manifest.profiles)) for (const id of p.taskOverrides?.[bid] ?? []) record(bid, id);
  }
  function visit(dir) {
    const skipSelf = ignore && fs.realpathSync(dir) === ignore;
    const cfg = path.join(dir, 'resolved-config.json');
    const results = path.join(dir, 'results');
    if (!skipSelf && fs.existsSync(cfg)) {
      const plan = JSON.parse(fs.readFileSync(cfg, 'utf8')).samplingMap;
      if (plan) stats.plans++;
      for (const [bid, b] of Object.entries(plan ?? {})) for (const id of b.taskIds ?? []) record(bid, id);
    }
    if (!skipSelf && fs.existsSync(results)) {
      stats.archives++;
      for (const f of fs.readdirSync(results)) {
        if (!/^B\d\d(?:-pre[^.]*)?\.jsonl$/i.test(f)) continue;
        for (const line of fs.readFileSync(path.join(results, f), 'utf8').split(/\r?\n/)) {
          if (!line.trim()) continue;
          try { record(f.slice(0, 3).toUpperCase(), JSON.parse(line).taskId); stats.rows++; }
          catch { stats.malformed++; }
        }
      }
    }
    for (const f of fs.readdirSync(dir, { withFileTypes: true })) {
      if (f.isDirectory() && !['results', 'scratch', 'charts', '.git', 'node_modules'].includes(f.name)) visit(path.join(dir, f.name));
    }
  }
  if (stats.historyAvailable) visit(historyDir);
  return { known, stats };
}

function materialLinks() {
  const links = new Map();
  const root = k => {
    let p = k;
    while (links.has(p)) p = links.get(p);
    if (p !== k) links.set(k, p);
    return p;
  };
  const join = keys => {
    for (const k of keys) {
      const a = root(keys[0]), b = root(k);
      if (a !== b) links.set(a > b ? a : b, a > b ? b : a);
    }
  };
  return {root,join};
}

// Include unselected variants when resolving transitive links for custom/random samples.
export function sourceGroups(bid, rows) {
  const {root,join} = materialLinks();
  const selected = rows.map(r => {
    const keys = material(bid,r);
    join(keys);
    return [r.id,keys[0]];
  });
  return Object.fromEntries(selected.map(([id,key]) => [id,root(key)]));
}

export function buildSplit({ cacheDir = path.join(BENCHMARKS_ROOT, '.cache'), historyDir = defaultHistory,
  manifest = loadCuratedManifest(), seed = 42, benchmarks = Object.keys(manifest.benchmarks).filter(b => !manifest.benchmarks[b].optIn) } = {}) {
  if (!Number.isSafeInteger(seed)) throw new Error('Invalid split seed.');
  const { known, stats } = exposure(manifest, historyDir);
  const groups = new Map(), datasets = {}, skipped = [];
  const {root,join} = materialLinks();
  for (const bid of [...new Set(benchmarks)].sort()) {
    if (!Object.hasOwn(manifest.benchmarks, bid)) throw new Error('Unknown benchmark ' + bid);
    const spec = DATASET_CANDIDATES[bid];
    const file = spec && findFile(cacheDir, spec);
    if (!file || manifest.benchmarks[bid].origin === 'synthetic') {
      skipped.push({ benchId: bid, reason: !spec ? 'no-public-file-adapter' : !file ? 'not-cached' : 'synthetic' });
      continue;
    }
    const index = datasetIndex(file, bid);
    const data = { sha256: index?.sha256 ?? fileDigest(file), tasks: [] };
    checkSourceIndex(bid,data.sha256);
    const seen = new Set();
    const envelope = {}, normalized = new Map();
    for (const item of items(file, index, envelope)) {
      const id = String(item[spec.idField] ?? item.id ?? '');
      if (!id || seen.has(id)) throw new Error('INVALID_POOL_ID: ' + bid);
      seen.add(id);
      const keys = material(bid, item);
      if (bid === 'B14' && benchmarks.includes('B16')) {
        const doc = envelope.contexts?.[item.contextKey]?.context;
        if (typeof doc === 'string' && doc.trim()) {
          if (!normalized.has(item.contextKey)) normalized.set(item.contextKey,
            createHash('sha256').update(doc.replace(/\s+/gu,' ').trim()).digest('hex'));
          keys.push(hash(['document',normalized.get(item.contextKey)]));
        }
      }
      const row = { id, group: keys[0] ?? hash([bid, id]), exposed: known.has(key(bid, id)), unknownSource: !keys.length };
      join(keys);
      data.tasks.push(row);
    }
    if (fileDigest(file) !== data.sha256) throw new Error('DATASET_CHANGED: ' + bid);
    datasets[bid] = data;
  }
  for (const [bid, d] of Object.entries(datasets)) for (const r of d.tasks) {
    r.group = root(r.group);
    if (!groups.has(r.group)) groups.set(r.group, { id: r.group, bid, restricted: false, tasks: [] });
    const group = groups.get(r.group);
    group.tasks.push(r);
    group.restricted ||= r.exposed || r.unknownSource;
  }
  const pools = new Map();
  for (const g of groups.values()) {
    if (g.restricted) continue;
    if (!pools.has(g.bid)) pools.set(g.bid, []);
    pools.get(g.bid).push(g);
  }
  for (const pool of pools.values()) {
    pool.sort((a,b) => hash([seed, a.id]).localeCompare(hash([seed, b.id])));
    const n = Math.round(pool.length / 5);
    pool.forEach((g,i) => { g.partition = i < n ? 'holdout' : i < 2 * n ? 'validation' : 'development'; });
  }
  const counts = Object.entries(datasets).map(([benchId, d]) => {
    for (const t of d.tasks) t.partition = groups.get(t.group).partition ?? 'development';
    const count = tasks => new Set(tasks.map(t => t.group)).size;
    return { benchId, tasks: d.tasks.length, groups: count(d.tasks), exposed: d.tasks.filter(t => t.exposed).length,
      restricted: d.tasks.filter(t => groups.get(t.group).restricted).length,
      unknownSource: d.tasks.filter(t => t.unknownSource).length,
      ...Object.fromEntries(partitions.map(p => {
        const list = d.tasks.filter(t => t.partition === p);
        return [p, { tasks: list.length, groups: count(list) }];
      })) };
  });
  const data = { version: 1, kind: 'split', seed, history: stats, counts, skipped, datasets };
  return { ...data, checksum: hash(data) };
}

export function readSplit(file) {
  const { checksum, ...data } = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (hash(data) !== checksum || data.kind !== 'split' || data.version !== 1) throw new Error('INVALID_SPLIT: checksum or format.');
  return { ...data, checksum };
}

export function verifyHoldout(data, selected, manifest, historyDir = defaultHistory, ignore = null) {
  const { known, stats } = exposure(manifest, historyDir, ignore);
  if (stats.malformed || data.history.malformed || !stats.historyAvailable || !data.history.historyAvailable) {
    throw new Error('UNVERIFIED_HISTORY: verify the history directory and malformed records.');
  }
  for (const [bid, d] of Object.entries(data.datasets)) for (const row of d.tasks) {
    if (selected.has(row.group) && (known.has(key(bid, row.id)) || row.partition !== 'holdout' || row.exposed || row.unknownSource)) {
      throw new Error('HOLDOUT_EXPOSED: a selected source is already in development or run history.');
    }
  }
}

export function attachSplit(config, flags, paper = null) {
  if (!flags.split && !flags.partition && !paper) return;
  const partition = paper?.partition ?? flags.partition;
  if (typeof flags.split !== 'string' || !partitions.includes(partition)) throw new Error('Use --split <split.json> with --partition development|validation|holdout or --paper <paper.json>.');
  const s = config.sampling;
  if (s.mode !== 'curated' || s.limit != null || s.customTasks.length || s.benchLimits || flags.seed != null) {
    throw new Error('SPLIT_CONFLICT: remove sampling, seed and task overrides.');
  }
  const data = readSplit(flags.split);
  const { checksum } = data;
  if (paper && (paper.splitChecksum !== checksum || (flags.partition != null && flags.partition !== partition))) {
    throw new Error('PAPER_SPLIT_MISMATCH: use the original split and partition.');
  }
  const selected = new Set();
  const taskMap = {};
  for (const bid of config.benchmarks) {
    const d = data.datasets[bid];
    const file = d && findFile(config.cacheDir, DATASET_CANDIDATES[bid]);
    if (!file || d.sha256 !== fileDigest(file)) throw new Error('SPLIT_SOURCE_MISMATCH: ' + bid);
    let rows = d.tasks.filter(r => r.partition === partition);
    if (paper) {
      const byId = new Map(rows.map(r => [r.id, r]));
      rows = paper.tasks.filter(t => t.benchId === bid).map(t => {
        const row = byId.get(t.id);
        if (!row || row.unknownSource || row.group !== t.group || paper.sources[bid].sha256 !== d.sha256) {
          throw new Error('PAPER_TASK_MISMATCH: ' + bid);
        }
        return row;
      });
    }
    if (!rows.length) throw new Error('EMPTY_PARTITION: select a populated benchmark. ' + bid);
    rows.forEach(r => selected.add(r.group));
    taskMap[bid] = { taskIds: rows.map(r => r.id), materialGroups: Object.fromEntries(rows.map(r => [r.id, r.group])), sha256: d.sha256 };
  }
  if (partition === 'holdout') {
    const resume = flags.resume === true || flags.resume === 'true';
    const ignore = resume && fs.existsSync(path.join(config.outDir, 'resolved-config.json')) ? fs.realpathSync(config.outDir) : null;
    verifyHoldout(data, selected, config.manifest, flags['history-dir'], ignore);
  }
  if (paper && selected.size !== paper.size) throw new Error('PAPER_TASK_MISMATCH: incomplete or repeated material.');
  config.splitIdentity = { checksum, partition, seed: data.seed };
  Object.defineProperty(config, 'splitTasks', { value: taskMap });
}
