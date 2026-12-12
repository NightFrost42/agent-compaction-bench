import { ASSERT_EPS, isScoredAttempt } from './metrics.mjs';
import { mulberry32 } from './sampling.mjs';
import { baseTask, collapseTrials } from './quality-views.mjs';

const round = n => Number.isFinite(n) ? Math.round(n * 100) / 100 : null;
const quantile = (sorted, p) => sorted[Math.ceil(p * sorted.length) - 1];
const interval = values => {
  if (values.length < 2) return null;
  values.sort((a, b) => a - b);
  if (values.at(-1) - values[0] < ASSERT_EPS) return null;
  return [round(quantile(values, 0.025)), round(quantile(values, 0.975))];
};
const taskKey = r => JSON.stringify([r.benchId, String(r.taskId)]);

export function indexArms(rows) {
  const arms = new Map();
  for (const row of rows) {
    if (row.benchId === 'P0') continue;
    if (!arms.has(row.arm)) arms.set(row.arm, new Map());
    arms.get(row.arm).set(taskKey(row), row);
  }
  return arms;
}

// All competing arms use exactly the same sampled task blocks in each draw.
// Index zero is the uncompressed denominator, never a candidate for first place.
export function qualityStability(arms, leaderboard, weighting, {
  seed = 42, draws = 2000, useMaterialGroups = false, averageTrials = false,
} = {}) {
  const competitors = leaderboard.filter(r => !r.isPartial && !r.windowIncompatible && !r.isBudgetDrift)
    .map(r => r.armName);
  const names = ['uncompressed', ...competitors];
  const custom = weighting?.mode === 'custom';
  const result = {
    method: 'paired-stratified-block-bootstrap', seed, requestedDraws: draws, validDraws: 0,
    weighting: custom ? 'custom' : 'task-count', unit: averageTrials ? 'task' : 'record', contenders: competitors,
    tasks: 0, blocks: 0, strata: {}, ranks: [], pairs: [], unavailable: null,
  };
  const unavailable = reason => ({ ...result, unavailable: reason });
  if (competitors.length < 2) return unavailable('fewer-than-two-eligible-arms');
  const strata = new Map();
  const matches = [];
  const base = arms.get('uncompressed');
  for (const [key, r] of [...(base ?? [])].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) {
    if (r.status !== 'completed' || !Number.isFinite(r.accuracyPct)) continue;
    const id = r.benchId;
    if (custom && !(weighting.weightsByBench[id] > 0)) continue;
    const records = names.map(n => arms.get(n)?.get(key));
    if (records.some(x => !x || !isScoredAttempt(x) || (x.status === 'completed' && !Number.isFinite(x.accuracyPct)))) {
      return unavailable('incomplete-pairs');
    }
    matches.push({ benchId: id, taskId: r.taskId, group: useMaterialGroups ? r.studyBlock :
      (id === 'B15' || id === 'B16') ? r.materialGroup : null,
      scores: records.map(x => x.status === 'completed' ? x.accuracyPct : 0) });
  }
  for (const row of averageTrials ? collapseTrials(matches) : matches) {
    const id = row.benchId;
    const block = row.group ?? baseTask(id, row.taskId);
    if (!strata.has(id)) strata.set(id, new Map());
    const group = strata.get(id);
    if (!group.has(block)) group.set(block, []);
    group.get(block).push(row.scores);
    result.tasks++;
  }
  const groups = [...strata].map(([id, group]) => {
    const blocks = [...group.values()];
    result.strata[id] = { tasks: blocks.reduce((n, b) => n + b.length, 0), blocks: blocks.length };
    result.blocks += blocks.length;
    return { blocks, weight: custom ? weighting.weightsByBench[id] : null };
  });
  if (!result.tasks) return unavailable('no-completed-reference');
  const rng = mulberry32(seed);
  function evaluate(resample) {
    const totals = names.map(() => 0);
    let weight = 0;
    for (const g of groups) {
      const sums = names.map(() => 0);
      let n = 0;
      for (let i = 0; i < g.blocks.length; i++) {
        const selected = resample ? Math.floor(rng() * g.blocks.length) : i;
        for (const row of g.blocks[selected]) {
          for (let j = 0; j < names.length; j++) sums[j] += row[j];
          n++;
        }
      }
      const w = g.weight ?? n;
      for (let j = 0; j < names.length; j++) totals[j] += w * sums[j] / n;
      weight += w;
    }
    return totals.map(s => s / weight);
  }
  const observed = evaluate(false);
  if (!(observed[0] > 0)) return unavailable('zero-reference');
  const pairs = [];
  for (let a = 1; a < names.length; a++) {
    for (let b = a + 1; b < names.length; b++) {
      const outcomes = { wins: 0, ties: 0, losses: 0 };
      for (const { blocks } of groups) for (const block of blocks) for (const vector of block) {
        const diff = vector[a] - vector[b];
        outcomes[Math.abs(diff) < ASSERT_EPS ? 'ties' : diff > 0 ? 'wins' : 'losses']++;
      }
      pairs.push({ a, b, outcomes, differences: [] });
    }
  }
  const first = names.map(() => 0);
  const ranks = names.map(() => []);
  if (groups.some(g => g.blocks.length > 1)) {
    for (let draw = 0; draw < draws; draw++) {
      const scores = evaluate(true);
      if (!(scores[0] > 0)) continue;
      result.validDraws++;
      const quality = scores.slice(1);
      const top = Math.max(...quality);
      const ties = quality.filter(q => top - q < ASSERT_EPS).length;
      for (let i = 1; i < names.length; i++) {
        if (top - scores[i] < ASSERT_EPS) first[i] += 1 / ties;
        ranks[i].push(1 + quality.filter(q => q - scores[i] >= ASSERT_EPS).length);
      }
      for (const p of pairs) p.differences.push(100 * (scores[p.a] - scores[p.b]) / scores[0]);
    }
  }
  result.ranks = competitors.map((arm, i) => {
    const values = ranks[i + 1].sort((a, b) => a - b);
    return {
      arm, retentionPct: round(100 * observed[i + 1] / observed[0]),
      firstSharePct: values.length ? round(100 * first[i + 1] / values.length) : null,
      rank95: values.length ? [quantile(values, 0.025), quantile(values, 0.975)] : null,
    };
  });
  result.pairs = pairs.map(({ a, b, outcomes, differences }) => ({
    arm: names[a], reference: names[b], ...outcomes,
    accuracyDeltaPp: round(observed[a] - observed[b]),
    retentionDeltaPp: round(100 * (observed[a] - observed[b]) / observed[0]),
    retentionCi95Pp: interval(differences),
  }));
  if (!result.validDraws) result.unavailable = 'insufficient-resampling-support';
  return result;
}
