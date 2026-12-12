import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { groupsBy, mean, round, score } from './study.mjs';
import { baseTask } from './quality-views.mjs';

export function seriesPlan(config, flags) {
  const repeat = Number(flags.repeats ?? 1);
  const tokens = String(flags.seeds ?? config.sampling.seed).split(',').map(x => x.trim());
  const seeds = tokens.map(Number);
  if (typeof flags['out-dir'] !== 'string' || !flags['out-dir'].trim()) throw new Error('A series needs an explicit --out-dir.');
  if (flags.partition === 'holdout') throw new Error('HOLDOUT_REUSE: use development or validation for repeats.');
  if (flags.seeds != null && (config.sampling.mode !== 'random' || flags.seed != null || flags.split)) {
    throw new Error('Use --seeds only with --sampling random and without a single --seed or a split.');
  }
  if (tokens.some(t => !/^\d+$/.test(t)) || seeds.some(n => !Number.isSafeInteger(n) || n > 0xffffffff) ||
      new Set(seeds).size !== seeds.length || flags.repeats === true || !Number.isSafeInteger(repeat) || repeat < 1) {
    throw new Error('Use unique unsigned 32-bit seeds and a positive repeat count.');
  }
  const jobs = seeds.length * repeat;
  if (jobs > 1000) throw new Error('Too many runs for a single series.');
  return seeds.flatMap(seed => Array.from({ length: repeat }, (_, i) => {
    const dir = path.join(config.outDir, config.sampling.mode === 'random' ? 'seed-' + seed : 'fixed', 'repeat-' + (i+1));
    const single = { ...flags };
    delete single.seeds;
    delete single.repeats;
    if (config.sampling.mode === 'random') single.seed = seed;
    if (config.budget) single['budget-usd'] = config.budget.totalUsd / jobs;
    return { ...single, 'out-dir': dir };
  }));
}

function summarizeArm(arm, rows, studies) {
  const byTask = groupsBy(rows, r => JSON.stringify([r.benchId, baseTask(r.benchId, r.taskId)]));
  const tasks = [];
  let judgeGroups = 0, judgeDisagreements = 0;
  for (const group of byTask.values()) {
    const values = [...groupsBy(group, r => r.run).values()].map(g => mean(g.map(score))).filter(Number.isFinite);
    const avg = mean(values);
    const variance = values.length <= 1 ? null : values.reduce((s, v) => s + (v-avg)**2, 0) / (values.length - 1);
    const { benchId } = group[0];
    const taskId = baseTask(benchId, group[0].taskId);
    const judged = group.filter(r => r.status === 'completed' && /^[0-9a-f]{64}$/.test(r.judgeInputHash));
    for (const identical of groupsBy(judged, r => r.judgeInputHash).values()) {
      if (new Set(identical.map(r => r.run)).size < 2) continue;
      judgeGroups++;
      if (new Set(identical.map(score)).size > 1) judgeDisagreements++;
    }
    tasks.push({ benchId, taskId, n: values.length, meanPct: avg, sdPp: variance == null ? null : round(Math.sqrt(variance)),
      rangePp: values.length > 1 ? round(Math.max(...values) - Math.min(...values)) : null });
  }
  const runs = studies.map((study, i) => {
    const current = rows.filter(r => r.run === i);
    const seeds = [...new Set(study.ids.map(id => study.config.samplingMap?.[id]?.seed ?? null))];
    const taskMeans = [...byTask.values()].map(g => mean(g.filter(r => r.run === i).map(score))).filter(Number.isFinite);
    return { run: i + 1, seeds, scored: current.filter(r => score(r) != null).length, tasks: taskMeans.length,
      recordAccuracyPct: mean(current.map(score)), accuracyPct: mean(taskMeans) };
  });
  return { arm, runs, tasks, repeated: tasks.filter(t => t.n >= 2).length, changed: tasks.filter(t => t.rangePp > 0).length,
    meanTaskPct: mean(tasks.map(t => t.meanPct)), meanWithinTaskSdPp: mean(tasks.map(t => t.sdPp)),
    failures: rows.filter(r => r.status === 'failed').length, judgeGroups, judgeDisagreements };
}

export function analyzeSeries(studies) {
  if (studies.length < 2 || new Set(studies.map(s => s.root)).size !== studies.length) {
    throw new Error('A series needs distinct run directories.');
  }
  const first = studies[0].config.experimentIdentity;
  if (!first?.controls || !first.arms) throw new Error('SERIES_UNVERIFIED: component fingerprints are required.');
  const rows = [], attempts = new Set(), routes = new Map(), plans = new Map();
  for (const [run, s] of studies.entries()) {
    const identity = s.config.experimentIdentity;
    if (!isDeepStrictEqual(s.config.paperIdentity, studies[0].config.paperIdentity) ||
        !isDeepStrictEqual(identity?.controls, first.controls) || !isDeepStrictEqual(identity?.arms, first.arms) ||
        s.integrity.malformed || s.integrity.excluded || s.integrity.extraArms.length || s.integrity.source !== 'plan' ||
        !isDeepStrictEqual(s.ids, studies[0].ids)) throw new Error('SERIES_MISMATCH: controls or coverage.');
    for (const bid of s.ids) {
      const meta = s.config.samplingMap[bid];
      const key = JSON.stringify([bid, meta.seed ?? null]);
      if (plans.has(key) && !isDeepStrictEqual(plans.get(key), meta.taskIds)) throw new Error('SERIES_MISMATCH: same seed, different tasks.');
      plans.set(key, meta.taskIds);
      for (const m of Object.values(s.benchmarks[bid].byModel)) {
        for (const a of Object.values(m.arms)) if (a.coverage.missing.length || a.coverage.unresolved) {
          throw new Error('SERIES_MISMATCH: incomplete series.');
        }
      }
    }
    for (const r of s.records) {
      if (!r.jobAttemptId || attempts.has(r.jobAttemptId)) throw new Error('SERIES_UNVERIFIED: missing or duplicate attempt.');
      attempts.add(r.jobAttemptId);
      if (r.usedFallbackRoute || !r.modelRouteUsed || (routes.has(r.modelId) && routes.get(r.modelId) !== r.modelRouteUsed)) {
        throw new Error('SERIES_MISMATCH: model route.');
      }
      routes.set(r.modelId, r.modelRouteUsed);
      rows.push({ ...r, run });
    }
  }
  const models = [...groupsBy(rows, r => r.modelId)].map(([model, list]) => ({
    model, arms: [...groupsBy(list, r => r.arm)].map(([arm, group]) => summarizeArm(arm, group, studies)),
  }));
  const externalUnverified = first.runtime?.external?.length > 0 && !first.runtime.environmentSha256;
  return { kind: 'series', version: 1, runs: studies.length, externalUnverified, models,
    ...(studies[0].config.paperIdentity ? { paperIdentity: studies[0].config.paperIdentity } : {}) };
}
