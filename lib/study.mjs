import fs from 'node:fs';
import path from 'node:path';
import { loadCuratedManifest, parseWeightsSpec } from './config.mjs';
import { aggregateBillingEvents, billingEvents } from './billing.mjs';
import { summarizeResultsDir } from './summarize.mjs';
import { assertPaperPlan } from './run-integrity.mjs';
import { computeModelAggregates } from './report.mjs';
import { comparableTaskUsd } from './metrics.mjs';
import { indexArms, qualityStability } from './paired-analysis.mjs';
import { parseChainTaskId } from './dataset-utils.mjs';
import { baseTask, collapseTrials, eligibleArms, groupsBy, round, score } from './quality-views.mjs';

export { baseTask, groupsBy, round, score };
export const mean = values => {
  const known = values.filter(Number.isFinite);
  return known.length ? round(known.reduce((a, b) => a + b, 0) / known.length) : null;
};

export const trigger = r => !r ? null : typeof r.compactionTriggered === 'boolean' ? r.compactionTriggered
  : Number.isInteger(r.compactionCount) ? r.compactionCount > 0 : null;
export const overflow = r => r.errorCode === 'CONTEXT_LENGTH_EXCEEDED' || r.windowOverflowCount > 0 || r.hardWindowRejectCount > 0;

function sourceKeys(bid, id, meta) {
  const ids = parseChainTaskId(baseTask(bid, id)).subTaskIds;
  return ids.map(t => meta?.materialGroups?.[t] ?? (
    ['B11', 'B14'].includes(bid) ? t.replace(/:q\d+$/, '')
      : bid === 'B12' ? t.split(/-(?:NEW|CASE)-/)[0]
      : bid === 'B09' ? t.replace(/_\d+$/, '')
      : bid === 'B08' ? t.replace(/^instance_/, '').replace(/-[a-f\d]{40}-.+$/, '')
      : ['B06', 'B07'].includes(bid) ? t.replace(/-\d+$/, '') : t));
}

// Chained tasks and shared sources form connected components. A trial or
// repeated source must never become an independent bootstrap observation.
export function assignBlocks(records, plan) {
  for (const [bid, rows] of groupsBy(records, r => r.benchId)) {
    const links = new Map();
    function root(k) {
      if (!links.has(k)) links.set(k, k);
      let parent = k;
      while (links.get(parent) !== parent) parent = links.get(parent);
      links.set(k, parent);
      return parent;
    }
    for (const row of rows) {
      const [first, ...rest] = sourceKeys(bid, row.taskId, plan?.[bid]);
      for (const key of rest) {
        const a = root(first), b = root(key);
        if (a !== b) links.set(a > b ? a : b, a > b ? b : a);
      }
    }
    for (const row of rows) row.studyBlock = root(sourceKeys(bid, row.taskId, plan?.[bid])[0]);
  }
}

function optional(file) {
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
}

export function loadStudy(dir, { officialOnly = false, weights = null, groups = null } = {}) {
  if (typeof dir !== 'string' || !dir) throw new Error('A run directory is required.');
  const root = fs.realpathSync(dir);
  const config = optional(path.join(root, 'resolved-config.json')) ?? {};
  assertPaperPlan(config);
  const samplingMap = config.samplingMap ?? {};
  const manifest = loadCuratedManifest();
  const arms = config.arms?.map(a => a.id ?? a);
  const billingSummary = fs.existsSync(path.join(root, 'billing-events.jsonl'))
    ? { totals: aggregateBillingEvents(billingEvents(root)) } : optional(path.join(root, 'billing-summary.json'));
  const benchmarks = summarizeResultsDir({
    resultsDir: path.join(root, 'results'), manifest, samplingMap, billingSummary,
    armOrder: arms, allowedArms: arms, plannedModels: config.models?.map(m => m.id), officialOnly,
    wireInterceptArms: config.arms?.filter(a => a.config?.wireIntercept || a.config?.wireProxy).map(a => a.id),
  });
  const ids = Object.keys(benchmarks).filter(b => b !== 'P0' && Object.hasOwn(manifest.benchmarks, b));
  const records = ids.flatMap(b => benchmarks[b].records.map(r => ({ ...r, benchId: b })));
  if (!records.length) throw new Error('NO_STUDY_DATA: no non-smoke observations in this run.');
  const modes = new Set(records.map(r => JSON.stringify([Boolean(r.depthProbes), Boolean(r.noRecall)])));
  if (modes.size !== 1) throw new Error('DIAGNOSTIC_MIX: separate recall and depth modes.');
  const plan = { ...samplingMap };
  const material = { source: groups ? 'external-id-match' : config.splitIdentity ? 'run-split' :
    config.externalProtocol ? 'source-index-and-inferred' : 'inferred',
    checksum: groups?.checksum ?? config.splitIdentity?.checksum ?? null, mapped: 0, inferred: 0 };
  for (const bid of ids) {
    const data = groups?.datasets[bid];
    if (data) {
      const sha = plan[bid]?.sourceSha256 ?? config.datasetIndexes?.[bid]?.sha256;
      if (sha && data.sha256 !== sha) throw new Error('GROUP_SOURCE_MISMATCH: ' + bid);
      plan[bid] = { ...plan[bid], materialGroups: Object.fromEntries(data.tasks.map(t => [t.id,t.group])) };
    }
    const distinct = new Set(benchmarks[bid].records.flatMap(r => parseChainTaskId(baseTask(bid,r.taskId)).subTaskIds));
    for (const id of distinct) {
      if (Object.hasOwn(plan[bid]?.materialGroups ?? {}, id)) material.mapped++;
      else material.inferred++;
    }
  }
  assignBlocks(records, plan);
  const weightsSpec = parseWeightsSpec(weights ?? config.weights ?? null);
  const totals = billingSummary?.totals;
  const ledger = totals ? Object.fromEntries(['totalRequests','globalUsd','judgeUsd','unpricedRequests','missingUsage',
    'cacheReported','retries','recoveredReservations','uncertainUsd','malformedEvents'].map(k =>
      [k, Number.isFinite(totals[k]) ? totals[k] : null])) : null;
  const integrity = {
    material, ledger,
    ...(config.paperIdentity ? { paperIdentity: config.paperIdentity } : {}),
    source: ids.every(b => samplingMap[b]?.taskIds) ? 'plan' : 'observed-union',
    fingerprint: config.experimentIdentity?.base ? 'recorded' : 'legacy',
    malformed: ids.reduce((n, id) => n + benchmarks[id].integrity.malformedLines, 0),
    excluded: ids.reduce((n, id) => n + benchmarks[id].integrity.excludedRows, 0),
    extraArms: [...new Set(ids.flatMap(id => benchmarks[id].excludedExtraArms ?? []))],
    malformedBilling: billingSummary?.totals?.malformedEvents ?? null,
    depthProbes: Boolean(records[0].depthProbes), noRecall: Boolean(records[0].noRecall),
  };
  const byModel = groupsBy(records, r => r.modelId);
  for (const m of config.models ?? []) if (!byModel.has(m.id)) byModel.set(m.id, []);
  return { root, config, ids, benchmarks, records, integrity, weightsSpec, byModel };
}

export function describeTask(rows) {
  const { benchId, taskId } = rows[0];
  const base = rows.find(r => r.arm === 'uncompressed');
  const drop = rows.find(r => r.arm === 'head-drop' || r.adapter === 'head-drop');
  const arms = rows.filter(r => r !== base && r !== drop);
  const scored = arms.filter(r => score(r) != null);
  const values = scored.map(score);
  const avg = mean(values);
  const maximum = values.length ? Math.max(...values) : null;
  const minimum = values.length ? Math.min(...values) : null;
  const variance = values.length > 1 ? mean(values.map(v => (v - avg) ** 2)) : null;
  const calibrated = base?.status === 'completed' && drop?.status === 'completed' && trigger(drop) === true;
  const flags = [];
  if (base?.status !== 'completed') flags.push('no-reference');
  if (base?.status === 'completed' && !score(base)) flags.push('baseline-zero');
  if (values.length < 2) flags.push('insufficient-arms');
  if (values.length >= 2) flags.push(minimum === 100 ? 'all-perfect' : maximum === 0 ? 'all-zero'
    : minimum === maximum ? 'tie' : 'separates');
  if (arms.length && arms.every(r => trigger(r) === false)) flags.push('none-triggered');
  if (arms.some(overflow)) flags.push('overflow');
  if (arms.some(r => r.status === 'failed')) flags.push('failure');
  return {
    benchId, taskId, flags, arms: arms.length, scored: scored.length,
    triggered: arms.filter(r => trigger(r) === true).length, unknownTrigger: arms.filter(r => trigger(r) == null).length,
    baselinePct: score(base), headDropPct: score(drop), historyGapPp: calibrated ? round(score(base) - score(drop)) : null,
    spreadPp: values.length > 1 ? round(maximum - minimum) : null, variance,
    failures: arms.filter(r => r.status === 'failed').length,
    generations: mean(arms.map(r => r.wireInterceptMode ? null : r.compactionCount)),
  };
}

function armCoverage(study, model, arm, index, common, dependent) {
  const map = index.get(arm) ?? new Map();
  const all = [...map.values()];
  const scored = all.filter(r => score(r) != null);
  const hit = scored.filter(r => trigger(r) === true);
  const cost = scored.map(comparableTaskUsd);
  const perfect = scored.filter(r => score(r) === 100).length;
  const rows = study.ids.map(id => study.benchmarks[id].byModel[model]?.arms?.[arm]?.coverage);
  const expected = rows.every(Boolean) ? rows.reduce((n, c) => n + c.expected, 0) : null;
  return {
    arm, expected, observed: all.length, scored: scored.length, completed: scored.filter(r => r.status === 'completed').length,
    missing: expected == null ? null : Math.max(0, expected - all.length),
    failures: scored.filter(r => r.status === 'failed').length, overflow: all.filter(overflow).length,
    triggered: hit.length, untriggered: scored.filter(r => trigger(r) === false).length,
    unknownTrigger: scored.filter(r => trigger(r) == null).length, accuracyPct: mean(scored.map(score)),
    triggeredPct: mean(hit.map(score)), commonTriggered: common.length,
    commonTriggeredPct: mean(common.map(key => score(map.get(key)))),
    historySensitive: dependent.filter(k => score(map.get(k)) != null).length,
    historySensitivePct: mean(dependent.map(k => score(map.get(k)))),
    priced: cost.filter(Number.isFinite).length, perfect,
    usdPerPerfect: perfect && cost.every(Number.isFinite) ? round(cost.reduce((a,b) => a+b, 0) / perfect) : null,
  };
}

export function sensitivity(index, names, weighting, officialIds) {
  if (names.length < 2 || !index.has('uncompressed')) return null;
  const custom = weighting.mode === 'custom';
  const cases = [];
  for (const [key, r] of index.get('uncompressed')) {
    if (r.status !== 'completed' || (custom && !(weighting.weightsByBench[r.benchId] > 0))) continue;
    const scores = names.map(n => score(index.get(n)?.get(key)));
    if (scores.includes(null)) return null;
    cases.push({ bench: r.benchId, task: r.taskId, group: r.studyBlock, scores: [score(r), ...scores] });
  }
  const totals = list => {
    const values = Array(names.length + 1).fill(0);
    for (const c of list) c.scores.forEach((v, i) => { values[i] += v; });
    return { count: list.length, values };
  };
  const benches = [...groupsBy(cases, c => c.bench)].map(([id, list]) => ({
    id, ...totals(list), list,
    perTask: totals(collapseTrials(list.map(c => ({ benchId: id, taskId: c.task, scores: c.scores })))),
  }));
  function rank(omit, subtract, mode = 'selected') {
    const sums = Array(names.length + 1).fill(0);
    for (const b of benches) {
      if (mode === 'official' && !officialIds.includes(b.id)) continue;
      const sub = b.id === omit ? subtract : null;
      const source = mode === 'equal-benchmark' ? b.perTask : b;
      const n = source.count - (sub?.count ?? 0);
      if (!n) continue;
      const weight = mode === 'equal-benchmark' ? 1 : custom ? weighting.weightsByBench[b.id] : n;
      source.values.forEach((v, j) => { sums[j] += weight * (v - (sub?.values[j] ?? 0)) / n; });
    }
    if (!(sums[0] > 0)) return null;
    const scores = names.map((arm, i) => ({ arm, retentionPct: round(100 * sums[i + 1] / sums[0]) }))
      .sort((a,b) => b.retentionPct - a.retentionPct || a.arm.localeCompare(b.arm));
    const leaders = scores.filter(s => s.retentionPct === scores[0].retentionPct).map(s => s.arm);
    return { leaders, gapPp: round(scores[0].retentionPct - scores[1].retentionPct), scores };
  }
  const full = rank();
  if (!full) return null;
  const omitOne = (b, held, kind) => {
    const r = rank(b.id, totals(held));
    return { kind, benchId: b.id, taskId: kind === 'benchmark' ? null : held[0].task, count: held.length,
      leaders: r?.leaders ?? null, gapPp: r?.gapPp ?? null,
      changed: r ? JSON.stringify(full.leaders) !== JSON.stringify(r.leaders) : null };
  };
  return {
    full, official: rank(null, null, 'official'), equalBenchmark: rank(null, null, 'equal-benchmark'),
    omissions: benches.flatMap(b => [
      omitOne(b, b.list, 'benchmark'),
      ...[...groupsBy(b.list, c => baseTask(b.id, c.task)).values()].map(g => omitOne(b, g, 'task')),
      ...[...groupsBy(b.list, c => c.group).values()].map(g => omitOne(b, g, 'material')),
    ]),
  };
}

export function analyzeStudy(study) {
  const official = study.ids.filter(id => study.benchmarks[id].origin !== 'synthetic');
  const models = [];
  for (const [model, rows] of study.byModel) {
    const index = indexArms(rows);
    const { rankedLeaderboard: board, weighting, comparisons } = computeModelAggregates(
      study.benchmarks, study.ids, model, Boolean(study.config.noDsh), study.weightsSpec, study.config.paperIdentity);
    const taskGroups = groupsBy(rows, r => JSON.stringify([r.benchId, r.taskId]));
    const tasks = [...taskGroups.values()].map(describeTask);
    const dependent = [...taskGroups.keys()].filter((k, i) => tasks[i].historyGapPp > 0);
    const candidates = eligibleArms(index, board);
    const names = candidates.map(r => r.armName);
    const common = names.length >= 2 ? [...taskGroups.keys()].filter(key => names.every(n => {
      const r = index.get(n).get(key);
      return score(r) != null && trigger(r) === true;
    })) : [];
    models.push({
      model, weighting: { mode: weighting.mode, weights: weighting.normalizedByBench },
      tasks, coverage: [...new Set([...index.keys(), ...(study.config.arms ?? []).map(a => a.id ?? a)])]
        .map(n => armCoverage(study, model, n, index, names.includes(n) ? common : [], dependent)),
      stability: qualityStability(index, candidates, weighting, { useMaterialGroups: true }),
      qualityViews: comparisons.qualityViews,
      paperBoard: comparisons.paperBoard,
      taskStability: comparisons.qualityViews?.repeated ? qualityStability(index, candidates, weighting,
        { useMaterialGroups: true, averageTrials: true }) : null,
      sensitivity: sensitivity(index, names, weighting, official),
      excluded: board.filter(r => !names.includes(r.armName)).map(r => r.armName),
    });
  }
  const byArm = groupsBy(models.flatMap(m => m.stability.ranks), r => r.arm);
  const crossModel = [...byArm].map(([arm, list]) => {
    const scores = list.map(r => r.retentionPct);
    const complete = list.length === models.length && models.length > 1;
    return { arm, models: list.length, meanPct: complete ? mean(scores) : null,
      worstPct: complete ? Math.min(...scores) : null,
      rangePp: complete ? round(Math.max(...scores) - Math.min(...scores)) : null };
  });
  return { version: 1, kind: 'analysis', integrity: study.integrity, crossModel, models };
}
