import fs from 'node:fs';
import { CAPABILITY_CATEGORY_BENCH_MAP as categories, loadCuratedManifest } from './config.mjs';
import { DATASET_CANDIDATES, checkSourceIndex } from './dataset-paths.mjs';
import { datasetIndex } from './dataset-index.mjs';
import { findFile, hash, items, partitions, verifyHoldout } from './holdout.mjs';
import { groupsBy } from './quality-views.mjs';
import { fileDigest } from './run-integrity.mjs';

const categoryOf = new Map(Object.entries(categories).flatMap(([name, ids]) => ids.map(id => [id, name])));
const distinct = values => [...new Set(values)].sort();
const order = (a,b) => a < b ? -1 : a > b ? 1 : 0;
const ranked = (values, key) => values.map(value => [key(value), value]).sort(([a],[b]) => order(a,b)).map(([,v]) => v);
const labels = {
  B06: ['<15 min fix','15 min - 1 hour','1-4 hours','>4 hours'],
  B07: ['easy','medium','hard'],
};

function checkOptions({ board, partition, round, seed, size }) {
  if (!partitions.includes(partition)) throw new Error('Choose --partition development|validation|holdout.');
  if (!Number.isSafeInteger(size) || size < 1 || size > 1000000) throw new Error('Use --size 1..1000000.');
  if (!Number.isInteger(seed) || seed < 0 || seed > 0xffffffff) throw new Error('Use an unsigned 32-bit --seed.');
  if (board === 'fixed') {
    if (round != null) throw new Error('Fixed papers do not use --round.');
  } else if (board === 'rolling') {
    if (partition === 'holdout') throw new Error('HOLDOUT_REUSE: rolling papers require development or validation.');
    if (!Number.isInteger(round) || round < 1 || round > 1000000) throw new Error('Rolling papers require --round 1..1000000.');
  } else throw new Error('Choose --board fixed|rolling.');
}

// Input size is a within-source proxy. Exclude answers, patches, rubrics,
// results and model output. Never serialize source content into the paper.
function inputBytes(bid, row, raw, shared) {
  const bytes = value => value == null ? null : Buffer.byteLength(JSON.stringify(value));
  const cached = (key, fn) => {
    if (!shared.has(key)) shared.set(key, bytes(fn()));
    return shared.get(key);
  };
  switch (bid) {
    case 'B01': return bytes(row.haystack_sessions);
    case 'B02': return row.instruction || row.input ? bytes([row.instruction,row.input]) : null;
    case 'B03': return bytes(row.H);
    case 'B05': return bytes(row.instruction);
    case 'B06': case 'B08': return bytes(row.problem_statement);
    case 'B07': return row.title || row.body ? bytes([row.title,row.body]) : null;
    case 'B11': return cached(row.sample_id, () => raw.conversations?.[row.sample_id]?.conversation);
    case 'B12': return cached(JSON.stringify([row.persona,row.cutoff_turn]), () =>
      raw.histories?.[row.persona]?.filter((r,i) => Number(r['轮次'] ?? i+1) <= Number(row.cutoff_turn)));
    case 'B13': return bytes(row.prompt);
    case 'B14': return cached(row.contextKey, () => raw.contexts?.[row.contextKey]?.context);
    case 'B16': return row.contextBytes;
    default: return null;
  }
}

function pool(cacheDir, bid, dataset, partition, excluded) {
  checkSourceIndex(bid,dataset.sha256);
  const spec = DATASET_CANDIDATES[bid];
  const file = spec && findFile(cacheDir, spec);
  if (!file || fileDigest(file) !== dataset.sha256) throw new Error('SPLIT_SOURCE_MISMATCH: ' + bid);
  const inScope = dataset.tasks.filter(t => t.partition === partition);
  const known = inScope.filter(t => !t.unknownSource);
  const wanted = new Map(known.filter(t => !excluded.has(t.group)).map(t => [t.id,t]));
  const raw = {}, shared = new Map(), rows = [];
  if (wanted.size) for (const r of items(file, datasetIndex(file, bid), raw)) {
    const id = String(r[spec.idField] ?? r.id);
    if (!wanted.has(id)) continue;
    const difficulty = bid === 'B15' ? r.family + '/' + r.level : bid === 'B16' ? r.difficulty
      : labels[bid]?.includes(r.difficulty) ? r.difficulty : 'unknown';
    const { group, exposed } = wanted.get(id);
    rows.push({ benchId: bid, id, group, exposed, difficulty, inputBytes: inputBytes(bid, r, raw, shared),
      ...(bid === 'B15' ? { streamedTokens:r.streamedTokens, lengthBand:r.streamedTokens <= r.budget-r.reserve ? 'short' :
        r.streamedTokens <= r.budget ? 'medium' : 'long' } : {}),
      ...(bid === 'B16' ? { lengthBand:r.lengthBand, domain:r.domain } : {}) });
    wanted.delete(id);
  }
  if (wanted.size || fileDigest(file) !== dataset.sha256) throw new Error('SPLIT_SOURCE_MISMATCH: ' + bid);
  // Midranks keep equal lengths in the same tertile, including constant inputs.
  const lengths = rows.map(r => r.inputBytes).filter(Number.isFinite).sort((a,b) => a-b);
  const bands = new Map();
  for (let i = 0, j; i < lengths.length; i = j) {
    j = i + 1;
    while (lengths[j] === lengths[i]) j++;
    bands.set(lengths[i], ['short','medium','long'][Math.floor(3 * (i+j) / (2 * lengths.length))]);
  }
  for (const r of rows) r.lengthBand ??= bands.get(r.inputBytes) ?? 'unknown';
  return { rows, unknownSource: inScope.length - known.length, excludedTasks: known.length - rows.length };
}

// Allocate shared material once across the whole paper. Reserve unique groups
// first, then give contested groups to the source with the smallest supply.
function assignGroups(rows, sources, seed) {
  const owners = new Map();
  const groups = [...groupsBy(rows, r => r.group)].map(([group, tasks]) =>
    ({ group, ids: distinct(tasks.map(t => t.benchId)), rank: hash([seed,group]) }));
  groups.sort((a,b) => a.ids.length - b.ids.length || order(a.rank,b.rank));
  for (const { group, ids } of groups) {
    ids.sort((a,b) => sources[a].capacity - sources[b].capacity || order(hash([seed,group,a]),hash([seed,group,b])));
    sources[ids[0]].capacity++;
    owners.set(group,ids[0]);
  }
  return rows.filter(t => owners.get(t.group) === t.benchId);
}

function interleave(rows, seed, key) {
  const cells = groupsBy(rows, r => JSON.stringify([r.difficulty,r.lengthBand]));
  const queues = ranked([...cells], ([cell]) => hash([seed,cell])).map(([,tasks]) =>
    ranked(tasks, t => hash([seed,key(t)])));
  const ordered = [];
  for (let i = 0; ordered.length < rows.length; i++) {
    for (const q of queues) if (i < q.length) ordered.push(q[i]);
  }
  return ordered;
}

// Rank each material group once, regardless of how many variants it has.
// Interleave strata within groups too, so a revisit rotates the native ID.
function deck(rows, seed) {
  const groups = groupsBy(rows, r => r.group);
  const decks = [...groups].map(([group,tasks]) => {
    const variants = interleave(tasks,[seed,group],t => t.id);
    const { difficulty, lengthBand } = variants[0];
    return { group, difficulty, lengthBand, variants };
  });
  return interleave(decks,seed,t => t.group).map(d => d.variants);
}

// Cumulative quotas let any round be reproduced directly, without a mutable
// history of previous papers. Rotate remainders before repeating a group.
function allocate(entries, total, rounds) {
  const result = new Map();
  const active = entries.filter(e => e.capacity > 0);
  let remaining = total;
  for (const e of [...active].sort((a,b) => a.capacity - b.capacity)) {
    const cap = e.capacity * rounds;
    if (cap * (active.length - result.size) > remaining) break;
    result.set(e.id, cap);
    remaining -= cap;
  }
  const free = active.filter(e => !result.has(e.id));
  free.forEach((e,i) => result.set(e.id, Math.floor(remaining/free.length) + Number(i < remaining % free.length)));
  return result;
}

function draw(rows, size, seed, round) {
  const benches = ranked([...groupsBy(rows, t => t.benchId)], ([id]) => hash([seed,id])).map(([id, tasks]) => {
    const groups = deck(tasks, seed);
    return { id, groups, capacity: groups.length };
  });
  const dims = ranked([...groupsBy(benches, b => categoryOf.get(b.id))], ([id]) => hash([seed,id]))
    .map(([id, children]) => ({ id, children, capacity: children.reduce((n,b) => n + b.capacity, 0) }));
  const quotas = n => {
    const seats = allocate(dims, n * size, n);
    return new Map(dims.flatMap(d => [...allocate(d.children, seats.get(d.id), n)]));
  };
  const before = quotas(round-1), after = quotas(round);
  const tasks = [];
  for (const b of benches) {
    for (let i = before.get(b.id); i < after.get(b.id); i++) {
      const group = b.groups[i % b.capacity];
      tasks.push({ ...group[Math.floor(i / b.capacity) % group.length], visit: Math.floor(i / b.capacity) + 1 });
    }
  }
  return tasks;
}

export function buildPaper({ split, cacheDir, historyDir, partition, board = 'fixed', round = null, exclude = null,
  seed = 42, size, benchmarks, categories: requested, manifest = loadCuratedManifest() }) {
  checkOptions({ partition, board, round, seed, size });
  if (exclude && (board !== 'rolling' || exclude.board !== 'fixed' || exclude.splitChecksum !== split.checksum ||
      exclude.partition !== partition)) throw new Error('PAPER_EXCLUSION_MISMATCH: exclude a fixed paper from the same split and partition when rolling.');
  const excluded = new Set(exclude?.tasks.map(t => t.group));
  const dims = distinct(requested ?? Object.keys(categories));
  if (!dims.length || dims.some(c => !Object.hasOwn(categories, c))) throw new Error('Invalid --categories selection.');
  const eligible = id => DATASET_CANDIDATES[id] && split.datasets[id] && dims.includes(categoryOf.get(id)) &&
    ['official','official-adapted'].includes(manifest.benchmarks[id]?.origin);
  const ids = distinct(benchmarks ?? Object.keys(split.datasets).filter(eligible));
  if (!ids.length || !ids.every(eligible)) throw new Error('PAPER_SOURCE_UNAVAILABLE: check split, categories and public benchmarks.');
  const sources = {}, candidates = [];
  for (const id of ids) {
    const data = split.datasets[id];
    const { rows, unknownSource, excludedTasks } = pool(cacheDir, id, data, partition, excluded);
    candidates.push(...rows);
    sources[id] = { category: categoryOf.get(id), origin: manifest.benchmarks[id].origin, sha256: data.sha256,
      eligible: rows.length, unknownSource, excludedTasks, groups: new Set(rows.map(r => r.group)).size, capacity: 0, selected: 0 };
  }
  const rows = assignGroups(candidates, sources, seed);
  const capacity = Object.values(sources).reduce((s,b) => s+b.capacity, 0);
  const tasks = draw(rows, Math.min(size,capacity), [board,seed], round ?? 1);
  const selected = new Set(tasks.map(t => t.group));
  if (tasks.length !== selected.size || tasks.length !== Math.min(size,capacity)) throw new Error('PAPER_ALLOCATION_ERROR');
  if (partition === 'holdout') verifyHoldout(split, selected, manifest, historyDir);
  const exposedGroups = new Set(Object.values(split.datasets).flatMap(d => d.tasks.filter(t => t.exposed).map(t => t.group)));
  for (const task of tasks) {
    sources[task.benchId].selected++;
    task.exposure = task.exposed ? 'direct' : exposedGroups.has(task.group) ? 'same-material' : 'not-observed';
    delete task.exposed;
  }
  const coverage = dims.map(category => {
    const suites = ids.filter(id => sources[id].category === category);
    const sum = k => suites.reduce((n,id) => n+sources[id][k], 0);
    return { category, suites, capacity: sum('capacity'), selected: sum('selected') };
  });
  const data = { version: 1, kind: 'paper', splitChecksum: split.checksum, partition, board, round, seed,
    size, capacity, shortfall: size-tasks.length, excludedPaper: exclude?.checksum ?? null, coverage, sources, tasks };
  return { ...data, checksum: hash(data) };
}

export function readPaper(file) {
  if (typeof file !== 'string') throw new Error('Use --paper <paper.json> with --split <split.json>.');
  const { checksum, ...p } = JSON.parse(fs.readFileSync(file,'utf8'));
  if (p.kind !== 'paper' || p.version !== 1 || checksum !== hash(p)) throw new Error('INVALID_PAPER: checksum or format.');
  checkOptions(p);
  if (p.shortfall || p.size !== p.tasks.length) throw new Error('PAPER_SHORTFALL: reduce --size or select more sources.');
  if (new Set(p.tasks.map(t => t.group)).size !== p.size || p.tasks.some(t =>
    !DATASET_CANDIDATES[t.benchId] || !p.sources[t.benchId] || !t.id || !t.group)) throw new Error('INVALID_PAPER: material or source.');
  return { ...p, checksum };
}

export function paperIdentity(p) {
  const { checksum, splitChecksum, board, round, partition, seed, size, coverage, excludedPaper } = p;
  return { checksum, splitChecksum, board, round, partition, seed, size, coverage, excludedPaper };
}
