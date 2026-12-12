import { CAPABILITY_CATEGORY_BENCH_MAP } from './config.mjs';
import { ASSERT_EPS, isScoredAttempt } from './metrics.mjs';

const category = new Map(Object.entries(CAPABILITY_CATEGORY_BENCH_MAP)
  .flatMap(([name, ids]) => ids.map(id => [id, name])));

export const baseTask = (bid, id) => bid === 'B10' ? String(id).replace(/_t\d+$/, '') : String(id);
export const score = r => !r || !isScoredAttempt(r) ? null : r.status === 'failed' ? 0
  : Number.isFinite(r.accuracyPct) ? r.accuracyPct : null;
export const round = n => Number.isFinite(n) ? Math.round(n * 10000) / 10000 : null;

export function groupsBy(values, key) {
  const groups = new Map();
  for (const v of values) {
    const k = key(v);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(v);
  }
  return groups;
}

const average = xs => xs.reduce((a, b) => a + b, 0) / xs.length;

export function externalCoverage(records) {
  const rows = records.filter(r => r.benchId === 'B15' || r.benchId === 'B16');
  const key = r => [r.benchId,r.arm,r.windowBudget?.protocol ?? null,
    r.windowBudget?.effectiveWindow ?? null,r.windowBudget?.reservedOutput ?? null,
    r.windowBudget?.sourceRevision ?? null];
  return [...groupsBy(rows,r => JSON.stringify(key(r))).values()].map(group => {
    const [benchId,arm,mode,window,reserve,revision] = key(group[0]);
    const count = fn => group.filter(fn).length;
    const triggered = count(r => r.compactionTriggered === true);
    const notTriggered = count(r => r.compactionTriggered === false);
    const scored = group.filter(r => score(r) != null);
    const subset = scored.filter(r => r.compactionTriggered === true);
    return {benchId,arm,mode,window,reserve,revision,attempts:group.length,
      completed:count(r => r.status === 'completed'),failed:scored.filter(r => r.status === 'failed').length,
      unresolved:group.length-scored.length,triggered,notTriggered,unknown:group.length-triggered-notTriggered,
      overflow:count(r => r.errorCode === 'CONTEXT_LENGTH_EXCEEDED' || r.windowOverflowCount > 0 ||
        r.hardWindowRejectCount > 0 || r.details?.terminatedBy === 'budget_wall'),
      verified:count(r => r.details?.tokensVerified === true && r.details?.snapshots > 0),
      invalidChoices:count(r => r.details?.validChoice === false),
      accuracyPct:scored.length ? round(average(scored.map(score))) : null,
      triggeredScored:subset.length,triggeredAccuracyPct:subset.length ? round(average(subset.map(score))) : null};
  });
}
const vectorMean = rows => rows[0].scores.map((_, i) => average(rows.map(r => r.scores[i])));
const order = (a, b) => Math.abs(a - b) < ASSERT_EPS ? 0 : Math.sign(a - b);
const rate = (n, total) => ({ n, total, pct: total ? round(100 * n / total) : null });

// Collapse *matched* trials together. Never average each arm separately before
// pairing, or expand a chain into several independently scored tasks.
export function collapseTrials(rows) {
  const tasks = groupsBy(rows, r => JSON.stringify([r.benchId, baseTask(r.benchId, r.taskId)]));
  return [...tasks.values()].map(trials => {
    const { benchId, taskId, group } = trials[0];
    return { benchId, taskId: baseTask(benchId, taskId), group, scores: vectorMean(trials), trials };
  });
}

function risk(tasks, i, listCases) {
  const deltas = tasks.map(t => t.scores[i] - t.scores[0]).sort((a,b) => a - b);
  const referencePoints = tasks.reduce((sum,t) => sum + t.scores[0],0);
  const lostPoints = deltas.reduce((sum,d) => sum + Math.max(0,-d),0);
  const perfect = tasks.filter(t => t.scores[0] === 100);
  const zero = tasks.filter(t => t.scores[0] === 0);
  const tail = pct => {
    const n = Math.ceil(tasks.length * pct / 100);
    return { n, meanDeltaPp: round(average(deltas.slice(0, n))) };
  };
  const thresholds = [20, 50, 80].map(pp => ({
    pp, ...rate(deltas.filter(d => d <= -pp + ASSERT_EPS).length, tasks.length),
    anyTrial: rate(tasks.filter(t => t.trials.some(r => r.scores[0] - r.scores[i] >= pp - ASSERT_EPS)).length, tasks.length),
  }));
  const losses = [];
  if (listCases) for (const task of tasks) {
    const delta = r => r.scores[i] - r.scores[0];
    const worst = task.trials.reduce((a,b) => delta(a) <= delta(b) ? a : b);
    if (delta(worst) > -thresholds[0].pp + ASSERT_EPS) continue;
    losses.push({ benchId: task.benchId, taskId: task.taskId, records: task.trials.length,
      basePct: round(task.scores[0]), candidatePct: round(task.scores[i]), deltaPp: round(delta(task)),
      worstRecord: worst.taskId, worstDeltaPp: round(delta(worst)), failed: worst.failed });
  }
  losses.sort((a,b) => a.deltaPp - b.deltaPp || a.worstDeltaPp - b.worstDeltaPp);
  return {
    ...(listCases ? { losses } : {}),
    lostReferencePct: referencePoints > 0 ? round(100 * lostPoints / referencePoints) : null,
    thresholds, perfectToZero: rate(perfect.filter(t => t.scores[i] === 0).length, perfect.length),
    zeroToPerfect: rate(zero.filter(t => t.scores[i] === 100).length, zero.length),
    worst5: tail(5), worst10: tail(10),
  };
}

// All modes share one cohort. Weight both the numerator and denominator,
// including zero-reference tasks. Only the pooled reference must be positive.
export function qualityViews(rows, names, { weighting = null, pairedVersions = false } = {}) {
  if (!rows.length || names.length < 2) return null;
  const tasks = collapseTrials(rows);
  const byBench = groupsBy(tasks, t => t.benchId);
  const benches = [...byBench].map(([id, group]) => ({
    id, category: category.get(id), tasks: group.length, scores: vectorMean(group),
    trials: group.flatMap(t => t.trials),
  }));
  const categories = groupsBy(benches, b => b.category);
  const custom = weighting?.mode === 'custom';
  const modes = [
    ...(custom ? [['custom', b => weighting.weightsByBench[b.id]]] : []),
    ['record', b => b.trials.length],
    ['task', b => b.tasks],
    ['benchmark', () => 1],
    ['category', b => 1 / categories.get(b.category).length],
  ];
  const indices = names.map((_, i) => i).slice(pairedVersions ? 0 : 1);
  const changes = (values, original) => {
    const changed = [];
    if (!original) return changed;
    for (const i of indices) for (const j of indices) {
      if (i >= j) continue;
      const before = order(original[i], original[j]), after = order(values[i], values[j]);
      if (before !== after) changed.push({ a: names[i], b: names[j], before, after,
        kind: !after ? 'tied' : !before ? 'tie-broken' : 'reversed' });
    }
    return changed;
  };
  const scores = values => indices.map(i => ({
    arm: names[i], accuracyPct: round(values[i]), deltaPp: round(values[i] - values[0]),
    retentionPct: values[0] > 0 ? round(100 * values[i] / values[0]) : null,
    rank: 1 + indices.filter(j => order(values[j], values[i]) > 0).length,
  }));
  let original, firstLeaders;
  const views = modes.map(([mode, weight]) => {
    const mass = benches.reduce((s,b) => s + weight(b), 0);
    const weights = Object.fromEntries(benches.map(b => [b.id, weight(b) / mass]));
    const values = names.map((_, i) => benches.reduce((s,b) => s + weights[b.id] *
      (mode === 'record' || mode === 'custom' ? average(b.trials.map(r => r.scores[i])) : b.scores[i]), 0));
    const result = scores(values);
    const leaders = result.filter(r => r.rank === 1).map(r => r.arm);
    firstLeaders ??= leaders;
    const flips = changes(values, original);
    original ??= values;
    return { mode, weights, referencePct: round(values[0]), scores: result, leaders, flips,
      leaderChanged: leaders.length !== firstLeaders.length || leaders.some(a => !firstLeaders.includes(a)) };
  });
  const byCategory = [...categories].map(([id, group]) => {
    const trials = group.flatMap(b => b.trials);
    const items = group.flatMap(b => byBench.get(b.id));
    const record = vectorMean(trials), task = vectorMean(items), benchmark = vectorMean(group);
    return { id, benchmarks: group.map(b => b.id), records: trials.length, tasks: items.length,
      benchmarkReferencePct: round(benchmark[0]),
      scores: indices.map(i => ({
        arm: names[i], benchmarkAccuracyPct: round(benchmark[i]),
        recordDeltaPp: round(record[i] - record[0]), taskDeltaPp: round(task[i] - task[0]),
        benchmarkDeltaPp: round(benchmark[i] - benchmark[0]),
        directionChanged: new Set([record,task,benchmark].map(v => order(v[i],v[0]))).size > 1,
      })) };
  });
  return {
    reference: names[0], pairedVersions, records: rows.length, tasks: tasks.length,
    repeated: tasks.filter(t => t.trials.length > 1).length,
    views, byCategory,
    byBenchmark: benches.map(b => ({ id: b.id, category: b.category, records: b.trials.length,
      tasks: b.tasks, referencePct: round(b.scores[0]), scores: scores(b.scores) })),
    risks: names.slice(1).map((arm,i) => ({ arm, ...risk(tasks, i + 1, pairedVersions) })),
  };
}

export function eligibleArms(index, board) {
  return board.filter(r => !r.isPartial && !r.isBudgetDrift && !r.windowIncompatible && index.has(r.armName) &&
    !['uncompressed','head-drop'].includes(r.armName) &&
    ![...index.get(r.armName).values()].some(x => x.adapter === 'head-drop'));
}

// The mixed board uses the existing paired capability view. A smaller cohort
// (including zero-weight exclusions) cannot stand in for a complete paper.
export function paperBoard(views, paper) {
  const view = views?.views.find(v => v.mode === 'category');
  const matched = views?.tasks ?? 0;
  const complete = matched === paper.size && view && paper.coverage.every(c =>
    (views.byCategory.find(g => g.id === c.category)?.tasks ?? 0) === c.selected);
  return {
    checksum: paper.checksum, board: paper.board, round: paper.round, partition: paper.partition,
    planned: paper.size, matched, status: complete ? 'complete' : 'insufficient-coverage',
    weights: complete ? view.weights : null, referencePct: complete ? view.referencePct : null,
    scores: complete ? [...view.scores].sort((a,b) => a.rank - b.rank) : [],
  };
}

export function leaderboardViews(index, board, weighting) {
  const names = ['uncompressed', ...eligibleArms(index, board).map(r => r.armName)];
  const rows = [];
  for (const [key, r] of index.get('uncompressed') ?? []) {
    if (r.status !== 'completed' || (weighting?.mode === 'custom' && !(weighting.weightsByBench[r.benchId] > 0))) continue;
    const scores = names.map(n => score(index.get(n)?.get(key)));
    if (scores.includes(null)) return null;
    rows.push({ benchId: r.benchId, taskId: r.taskId, scores });
  }
  return qualityViews(rows, names, { weighting });
}
