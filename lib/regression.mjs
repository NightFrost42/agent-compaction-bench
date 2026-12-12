import { isDeepStrictEqual } from 'node:util';
import { compareSpend } from './paired-cost.mjs';
import { indexArms } from './paired-analysis.mjs';
import { groupsBy, mean, overflow, round, score, trigger } from './study.mjs';
import { mulberry32 } from './sampling.mjs';
import { depths } from './continuity.mjs';
import { collapseTrials, qualityViews } from './quality-views.mjs';

function controls(base, candidate, leftArm, rightArm) {
  const a = base.config, b = candidate.config;
  const mismatches = [], unknown = [];
  const left = a.experimentIdentity, right = b.experimentIdentity;
  if (!left?.base || !right?.base) unknown.push('experiment-fingerprint');
  else if (left.base !== right.base || left.version !== right.version) mismatches.push('experiment-fingerprint');
  if (!left?.controls || !right?.controls) unknown.push('runtime-controls');
  else for (const k of Object.keys(left.controls)) {
    if (left.controls[k] !== right.controls[k]) mismatches.push(k);
  }
  if ([left, right].some(x => x?.runtime?.external?.length && !x.runtime.environmentSha256)) unknown.push('external-environment');
  if (!left?.arms?.[leftArm] || !right?.arms?.[rightArm]) unknown.push('adapter-fingerprint');
  if (base.integrity.source !== 'plan' || candidate.integrity.source !== 'plan') unknown.push('sampling-plan');
  if (base.integrity.malformed || candidate.integrity.malformed) mismatches.push('malformed-results');
  if ([base,candidate].some(s => s.integrity.excluded || s.integrity.extraArms.length)) unknown.push('excluded-results');
  if ([base,candidate].some(s => s.integrity.material.source === 'external-id-match')) unknown.push('external-material-map');
  for (const field of ['windowOverride', 'effectiveWindow', 'maxTokens', 'strictWindow', 'enforceHardWireCap',
    'reasoningEffort', 'judge', 'benchmarks', 'weights', 'splitIdentity', 'paperIdentity', 'jobRetries','concurrency','dockerConcurrency']) {
    if (!isDeepStrictEqual(a[field] ?? null, b[field] ?? null)) mismatches.push(field);
  }
  for (const k of ['noRecall', 'depthProbes']) {
    if (base.integrity[k] !== candidate.integrity[k]) mismatches.push(k);
  }
  const models = c => c.models?.map(({ label, ...rest }) => rest);
  if (!a.models || !b.models) unknown.push('model-settings');
  else if (!isDeepStrictEqual(models(a), models(b))) mismatches.push('model-settings');
  const plan = c => Object.entries(c.samplingMap ?? {}).map(([id, m]) => [id, m.taskIds, m.seed ?? null]);
  if (a.samplingMap && b.samplingMap && !isDeepStrictEqual(plan(a), plan(b))) mismatches.push('tasks-or-seed');
  return { mismatches, unknown };
}

function summary(values) {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  const q = p => sorted[Math.ceil(p * sorted.length) - 1] ?? null;
  return { n: sorted.length, mean: mean(sorted), p50: q(0.5), p95: q(0.95) };
}

function measurement(pairs, get) {
  const data = pairs.map(([a, b]) => [get(a), get(b)]).filter(v => v.every(Number.isFinite));
  return { base: summary(data.map(v => v[0])), candidate: summary(data.map(v => v[1])),
    delta: summary(data.map(([a, b]) => b - a)) };
}

function pairedRows(pairs) {
  return pairs.map(([a, b]) => ({ benchId: a.benchId, group: a.studyBlock, taskId: a.taskId,
    scores: [score(a), score(b)], failed: b.status === 'failed' }))
    .sort((a,b) => a.benchId.localeCompare(b.benchId) || a.taskId.localeCompare(b.taskId));
}

function pairedDeltas(records) {
  const rows = collapseTrials(records).map(r => ({ ...r, delta: r.scores[1] - r.scores[0] }));
  const strata = [...groupsBy(rows, r => r.benchId).values()].map(g => [...groupsBy(g, r => r.group).values()]);
  const groups = strata.reduce((n, g) => n + g.length, 0);
  const result = { records: records.length, tasks: rows.length, groups, fixedStrata: strata.filter(s => s.length === 1).map(s => s[0][0].benchId),
    deltaPp: mean(rows.map(x => x.delta)), ci95Pp: null, draws: 0, seed: 42 };
  if (!strata.some(g => g.length > 1)) return result;
  const random = mulberry32(result.seed);
  const sample = [];
  for (let i = 0; i < 2000; i++) {
    let sum = 0, n = 0;
    for (const g of strata) for (let j = 0; j < g.length; j++) {
      for (const row of g[Math.floor(random() * g.length)]) { sum += row.delta; n++; }
    }
    sample.push(sum / n);
  }
  sample.sort((a, b) => a - b);
  result.draws = sample.length;
  if (sample[0] !== sample.at(-1)) result.ci95Pp = [round(sample[49]), round(sample[1949])];
  return result;
}

function steps(row) {
  return (row.details?.subTasks ?? [row.details]).flatMap(t => t?.generationAtFirstAction > 0 && t.actions?.firstReferenceMatch != null
    ? [Number(t.actions.firstReferenceMatch) * 100] : []);
}

function measuredProbe(row, depth) {
  const probe = row.details?.repeatedProbes?.find(p =>
    p.generationAtFirstAction === depth && p.generationAtAnswer === depth && p.total > 0 && Number.isFinite(p.passed));
  return probe ? 100 * probe.passed / probe.total : null;
}

function compareModel(model, left, right, reasons) {
  const cases = [], scored = [], common = [];
  let missing = 0, unresolved = 0;
  const mismatched = new Set();
  for (const key of new Set([...left.keys(), ...right.keys()])) {
    const a = left.get(key), b = right.get(key);
    const { benchId, taskId } = a ?? b;
    if (a && b) {
      for (const field of ['modelName', 'modelRouteUsed', 'controlledContextWindow', 'alignedThresholdTokens', 'alignedRetainTokens']) {
        if (a[field] != null && b[field] != null && a[field] !== b[field]) mismatched.add(field);
      }
      if (a.usedFallbackRoute || b.usedFallbackRoute) reasons.unknown.push('fallback-route');
      if (!a.modelRouteUsed || !b.modelRouteUsed) reasons.unknown.push('route');
      if ([a, b].some(r => r.postCompactionBudgetDrift || r.details?.postCompactionBudgetDrift)) reasons.unknown.push('budget-drift');
    }
    const old = score(a), current = score(b);
    const delta = old != null && current != null ? round(current - old) : null;
    const change = !a ? 'added' : !b ? 'missing' : delta == null ? 'unresolved'
      : delta > 0 ? 'improved' : delta < 0 ? 'regressed' : old === 100 ? 'kept-perfect' : old === 0 ? 'both-zero' : 'unchanged';
    if (!a || !b) missing++;
    else if (delta == null) unresolved++;
    else {
      scored.push([a, b]);
      if (a.status === 'completed' && b.status === 'completed') common.push([a, b]);
    }
    cases.push({ benchId, taskId, change, before: old, after: current, deltaPp: delta,
      status: [a?.status ?? null, b?.status ?? null], triggered: [trigger(a), trigger(b)],
      overflow: [a ? overflow(a) : null, b ? overflow(b) : null] });
  }
  if (missing) reasons.mismatches.push('task-set');
  if (unresolved) reasons.unknown.push('unresolved-results');
  reasons.mismatches.push(...mismatched);
  const active = scored.filter(([a,b]) => trigger(a) && trigger(b));
  const triggered = common.filter(([a,b]) => trigger(a) && trigger(b));
  const cache = {
    cachedInput: measurement(common, r => r.usageTotals?.cachedInputTokens),
    nonReadInput: measurement(common, r => r.usageTotals?.nonReadInputTokens),
    firstHitPct: measurement(triggered, r => r.usageTimeline?.some(e => e.postTurn === 1) ? r.R1Pct : null),
    steadyHitPct: measurement(triggered, r => r.usageTimeline?.some(e => e.postTurn >= 2) ? r.R2ToR6SteadyPct : null),
  };
  const engineering = {
    compressionRatio: measurement(triggered, r => r.compressionRatio),
    inputTokens: measurement(common, r => r.usageTotals?.missingUsage ? null : r.totalInputTokens),
    endToEndMs: measurement(common, r => r.endToEndWallMs),
    foregroundMs: measurement(common, r => r.phaseTimings?.foregroundWaitMs),
    compactionMs: measurement(common, r => r.totalCompactionWallMs),
    firstActionPct: measurement(common, r => mean(steps(r))),
    depth: depths.map(depth => ({ depth, ...measurement(common, r => measuredProbe(r, depth)) })),
  };
  const records = pairedRows(scored);
  return { model, missing, unresolved,
    failures: [left, right].map(x => [...x.values()].filter(r => r.status === 'failed').length),
    overflows: [left, right].map(x => [...x.values()].filter(overflow).length),
    untriggered: [left, right].map(x => [...x.values()].filter(r => trigger(r) === false).length),
    unknownTrigger: [left, right].map(x => [...x.values()].filter(r => trigger(r) == null).length),
    changes: Object.fromEntries([...groupsBy(cases, c => c.change)].map(([k, v]) => [k, v.length])),
    quality: pairedDeltas(records), bothCompleted: pairedDeltas(pairedRows(common)), bothTriggered: pairedDeltas(pairedRows(active)),
    qualityViews: qualityViews(records, ['base','candidate'], { pairedVersions: true }),
    engineering, cost: { ...compareSpend(right, left), cache }, cases };
}

export function compareStudies(base, candidate, { baseArm, candidateArm, marginPp = null } = {}) {
  if (!baseArm || !candidateArm) throw new Error('Specify --base-arm and --candidate-arm.');
  if (marginPp !== null && (!Number.isFinite(marginPp) || marginPp < 0 || marginPp > 100)) {
    throw new Error('Invalid --margin-pp.');
  }
  const reasons = controls(base, candidate, baseArm, candidateArm);
  const models = [];
  for (const id of new Set([...base.byModel.keys(), ...candidate.byModel.keys()])) {
    const a = indexArms(base.byModel.get(id) ?? []).get(baseArm);
    const b = indexArms(candidate.byModel.get(id) ?? []).get(candidateArm);
    if (!a || !b) { reasons.mismatches.push('model-or-arm'); continue; }
    for (const [study, arm] of [[base, baseArm], [candidate, candidateArm]]) {
      for (const bid of study.ids) {
        const coverage = study.benchmarks[bid].byModel[id]?.arms?.[arm]?.coverage;
        if (!coverage || coverage.missing?.length > 0 || coverage.unresolved) reasons.unknown.push('incomplete-coverage');
      }
    }
    models.push(compareModel(id, a, b, reasons));
  }
  if (!models.length) throw new Error('NO_SHARED_MODEL: check run and arm selections.');
  const compatibility = {
    level: reasons.mismatches.length ? 'incompatible' : reasons.unknown.length ? 'descriptive-only' : 'matched-controls',
    mismatches: [...new Set(reasons.mismatches)], unknown: [...new Set(reasons.unknown)],
  };
  for (const m of models) {
    const ci = m.quality.ci95Pp;
    m.quality.interpretation = compatibility.level !== 'matched-controls' ? 'descriptive-only'
      : !ci ? 'insufficient-support'
      : marginPp != null && ci[0] >= -marginPp && ci[1] <= marginPp ? 'within-margin'
      : ci[0] > (marginPp ?? 0) ? 'improved' : ci[1] < -(marginPp ?? 0) ? 'regressed' : 'inconclusive';
    // Only use a declared quality margin to proceed to engineering comparisons.
    m.engineering.qualityGate = m.quality.interpretation === 'within-margin';
    if (compatibility.level === 'incompatible') {
      m.quality = { records: m.quality.records, tasks: m.quality.tasks, interpretation: 'incompatible' };
      m.bothCompleted = m.bothTriggered = m.qualityViews = m.engineering = m.cost = null;
      for (const c of m.cases) { c.deltaPp = null; c.change = 'unpaired'; }
      m.changes = null;
    }
  }
  const paired = models.filter(m => Number.isFinite(m.quality.deltaPp));
  const crossModel = paired.length === models.length && models.length > 1 ? {
    meanPp: mean(paired.map(m => m.quality.deltaPp)), worstPp: Math.min(...paired.map(m => m.quality.deltaPp)),
    allWithinMargin: paired.every(m => m.engineering.qualityGate),
  } : null;
  const evidence = [base,candidate].map(s => ({ ...s.integrity, controls: s.config.experimentIdentity?.controls ?? null }));
  return { version: 1, kind: 'comparison', baseArm, candidateArm, marginPp, compatibility, evidence, crossModel, models };
}
