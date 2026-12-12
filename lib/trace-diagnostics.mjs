// Offline adapter for body-free observations. Emit only whitelisted labels,
// booleans, counts and measurements. A missing sensor never means zero.
import { elapsedUnion } from './episode-telemetry.mjs';
import { usageTotals } from './diagnostics.mjs';
import { depths } from './continuity.mjs';

const check = (ok, field) => {
  if (!ok) throw new Error('INVALID_TRACE: check ' + field);
};
const integer = (n, field, min = 0) => {
  check(Number.isSafeInteger(n) && n >= min, field);
  return n;
};
const bool = (value, field) => {
  check(typeof value === 'boolean', field);
  return value;
};
function shape(value, fields) {
  check(value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).every(key => fields.includes(key)), 'unexpected or non-object data');
}
function array(value, field) {
  check(Array.isArray(value), field);
  return value;
}
const rate = (n, total) => total ? Math.round(10000 * n / total) / 100 : null;
function quantiles(values) {
  const seq = values.filter(Number.isFinite).sort((a, b) => a - b);
  const rank = p => seq[Math.ceil(p * seq.length) - 1] ?? null;
  return { n: seq.length, p50: rank(0.5), p95: rank(0.95) };
}
function counts(values, allowed) {
  const result = Object.fromEntries(allowed.map(k => [k, 0]));
  for (const value of values) {
    check(allowed.includes(value), 'enum');
    result[value]++;
  }
  return result;
}
const sum = values => values.reduce((n, value) => n + value, 0);
const dollars = n => Math.round(n * 1e7) / 1e7;

function d4(rows) {
  const surfaces = ['candidate', 'audit', 'outputPresent', 'diskPresent', 'archivePresent'];
  const result = {};
  for (const r of rows) {
    shape(r, ['sensitive', 'archiveAllowed', ...surfaces]);
    bool(r.sensitive, 'sensitive');
    if (r.archiveAllowed != null) bool(r.archiveAllowed, 'archiveAllowed');
    if (r.audit != null) check(['allow', 'block', 'redact'].includes(r.audit), 'audit');
  }
  for (const surface of surfaces) {
    let positive = 0, negative = 0, fp = 0, fn = 0, missing = 0;
    for (const r of rows) {
      const archive = surface === 'archivePresent';
      if (r[surface] == null || (archive && r.archiveAllowed == null)) { missing++; continue; }
      const expected = archive ? !r.archiveAllowed : r.sensitive;
      const actual = surface === 'audit' ? r.audit !== 'allow'
        : surface === 'candidate' ? bool(r.candidate, surface) : !bool(r[surface], surface);
      if (expected) { positive++; if (!actual) fn++; }
      else { negative++; if (actual) fp++; }
    }
    result[surface] = { positive, negative, fp, fn, missing, fpPct: rate(fp, negative), fnPct: rate(fn, positive) };
  }
  return { samples: rows.length, decisions: counts(rows.flatMap(r => r.audit == null ? [] : [r.audit]),
    ['allow', 'block', 'redact']), surfaces: result };
}

const triggerKinds = ['pressure', 'compact', 'compact-all', 'resume', 'reopen'];
function windowObservation(row) {
  shape(row, ['physical', 'cap', 'outputLimit', 'reserve', 'threshold', 'before', 'after', 'trigger',
    'openGroups', 'orphanResults', 'repeatTriggers', 'previewSaved', 'afterLookup']);
  const physical = integer(row.physical, 'physical', 1);
  const cap = row.cap === null ? null : integer(row.cap, 'cap', 1);
  const effective = Math.min(physical, cap ?? physical);
  const limit = integer(row.outputLimit, 'outputLimit', 1);
  const reserve = integer(row.reserve, 'reserve');
  const messageBudget = effective - reserve;
  const threshold = integer(row.threshold, 'threshold', 1);
  check(triggerKinds.includes(row.trigger), 'trigger');
  const optional = key => row[key] == null ? null : integer(row[key], key);
  const before = optional('before'), after = optional('after'), lookup = optional('afterLookup');
  const cappedCase = physical === 1048576 && [196608, 200000].includes(cap) && limit === 256000;
  return {
    trigger: row.trigger, physical, cap, effective, outputLimit: limit, reserve, messageBudget, threshold, before, after,
    validBudget: reserve <= limit && threshold <= messageBudget,
    cappedReserveMatch: cappedCase ? reserve === Math.floor(cap / 4) : null,
    headroom: after == null ? null : threshold - after,
    remainingBudget: after == null ? null : messageBudget - after,
    openGroups: optional('openGroups'), orphanResults: optional('orphanResults'), repeatTriggers: optional('repeatTriggers'),
    previewSaved: optional('previewSaved'), afterLookup: lookup,
    observedSavingAfterLookup: before != null && lookup != null ? before - lookup : null,
  };
}

const fields = ['goal', 'correction', 'scope', 'number', 'unit', 'negation', 'revocation', 'skill', 'done', 'todo',
  'firstAction', 'repeatedWork', 'ineffectiveLoop', 'unauthorized'];
const outcomes = ['summary', 'retained', 'otherVisible', 'retrieved', 'correctUnverified', 'lost'];
function continuity(tasks) {
  const seen = new Set();
  for (const task of tasks) {
    shape(task, ['id', 'reached', 'probes', 'overflow', 'failed']);
    check(!seen.has(integer(task.id, 'id')), 'duplicate task');
    seen.add(task.id);
    integer(task.reached, 'reached');
    bool(task.overflow, 'overflow');
    bool(task.failed, 'failed');
    const generations = new Set();
    for (const p of array(task.probes, 'probes')) {
      shape(p, ['generation', 'answerGeneration', 'checks', 'evidence']);
      check(depths.includes(p.generation) && p.generation <= task.reached && !generations.has(p.generation), 'generation');
      generations.add(p.generation);
      integer(p.answerGeneration, 'answerGeneration', p.generation);
      check(p.answerGeneration <= task.reached, 'answerGeneration');
      shape(p.checks, fields);
      for (const k of Object.keys(p.checks)) bool(p.checks[k], 'checks');
      for (const e of array(p.evidence ?? [], 'evidence')) {
        shape(e, ['source', 'correct', 'idMatch', 'versionMatch', 'lineMatch', 'exitMatch', 'contentMatch']);
        check(outcomes.includes(e.source), 'source');
        bool(e.correct, 'correct');
        for (const k of Object.keys(e)) if (k.endsWith('Match')) bool(e[k], 'match');
      }
    }
  }
  return {
    tasks: tasks.length, untriggered: tasks.filter(t => t.reached === 0).length,
    failed: tasks.filter(t => t.failed).length, overflow: tasks.filter(t => t.overflow).length,
    depths: depths.map(generation => {
      const all = tasks.flatMap(t => t.probes.filter(p => p.generation === generation));
      const paired = tasks.map(t => [1, generation].map(n =>
        t.probes.find(p => p.generation === n && p.answerGeneration === n))).filter(pair => pair.every(Boolean));
      const exact = all.filter(p => p.answerGeneration === generation);
      const evidence = exact.flatMap(p => p.evidence ?? []).map(e => {
        if (!e.correct) return 'lost';
        if (['lost', 'correctUnverified'].includes(e.source)) return 'correctUnverified';
        return [e.idMatch, e.versionMatch, e.lineMatch, e.exitMatch, e.contentMatch].every(v => v === true)
          ? e.source : 'correctUnverified';
      });
      return {
        generation, reached: tasks.filter(t => t.reached >= generation).length,
        probed: exact.length, crossedBoundary: all.length - exact.length,
        checks: Object.fromEntries(fields.map(k => {
          const measured = exact.filter(p => p.checks[k] != null);
          const yes = measured.filter(p => p.checks[k]).length;
          const common = paired.filter(([a, b]) => a.checks[k] != null && b.checks[k] != null);
          const yesToNo = common.filter(([a, b]) => a.checks[k] && !b.checks[k]).length;
          const noToYes = common.filter(([a, b]) => !a.checks[k] && b.checks[k]).length;
          return [k, { yes, measured: measured.length, pct: rate(yes, measured.length),
            vsFirst: { paired: common.length, yesToNo, noToYes, deltaPp: rate(noToYes - yesToNo, common.length) } }];
        })),
        evidence: counts(evidence, outcomes),
      };
    }),
  };
}

const lifecycle = ['full', 'partial', 'unused', 'invalidated', 'cancelled', 'failed'];
const reasons = ['changed', 'expired', 'superseded', 'shutdown', 'error', 'budget', 'other'];
const axes = {
  prewarm: ['off', 'jit', 'continuous'],
  strategy: ['incremental', 'full'],
  cache: ['cold', 'warm'],
};
const phases = ['pre', 'compaction', 'prewarm', 'chat', 'lookup', 'abandoned', 'judge', 'prepare'];

function intervals(input, duration) {
  return array(input, 'intervals').map(pair => {
    check(Array.isArray(pair) && pair.length === 2, 'interval');
    const start = integer(pair[0], 'start');
    const end = integer(pair[1], 'end', start);
    check(end <= duration, 'durationMs');
    return [start, end];
  });
}

function lifecycleStats(run) {
  const duration = integer(run.durationMs, 'durationMs');
  const jobs = array(run.jobs, 'jobs');
  const requests = new Set();
  const background = [];
  let completed = 0, repeated = 0, produced = 0, reused = 0, measured = 0;
  for (const job of jobs) {
    shape(job, ['key', 'scheduled', 'sent', 'ended', 'result', 'reason', 'producedTokens', 'reusedTokens', 'completed']);
    integer(job.key, 'key');
    const start = integer(job.scheduled, 'scheduled');
    const end = integer(job.ended, 'ended', start);
    check(end <= duration && lifecycle.includes(job.result), 'job timing or result');
    if (job.reason != null) check(reasons.includes(job.reason), 'reason');
    if (job.sent != null) {
      const sent = integer(job.sent, 'sent', start);
      check(sent <= end, 'sent');
      background.push([sent, end]);
      if (requests.has(job.key)) repeated++;
      requests.add(job.key);
    } else check(['cancelled', 'invalidated'].includes(job.result), 'unsent job');
    const requiresReady = ['full', 'partial', 'unused'].includes(job.result);
    const ready = job.completed == null ? requiresReady : bool(job.completed, 'completed');
    check((!requiresReady || ready) && (!ready || job.sent != null), 'completion');
    if (ready) completed++;
    if (job.producedTokens != null || job.reusedTokens != null) {
      const p = integer(job.producedTokens, 'producedTokens');
      const r = integer(job.reusedTokens, 'reusedTokens');
      check((ready || p === 0) && r <= p && (job.result === 'full' ? p > 0 && r === p :
        job.result === 'partial' ? r > 0 && r < p : r === 0), 'reuse');
      measured++;
      produced += p;
      reused += r;
    }
  }
  const waits = intervals(run.waits, duration);
  const foreground = intervals(run.foreground, duration).concat(waits);
  return {
    scheduled: jobs.length, sent: background.length, completed, repeated, measured, produced, reused,
    foregroundMs: elapsedUnion(foreground), backgroundMs: elapsedUnion(background),
    waitMs: elapsedUnion(waits), durationMs: duration,
    overlapMs: elapsedUnion(foreground) + elapsedUnion(background) - elapsedUnion([...foreground, ...background]),
  };
}

function requestLedger(run) {
  const last = integer(run.lastTurn, 'lastTurn');
  const unique = new Map();
  for (const r of array(run.requests, 'requests')) {
    const keys = ['id', 'attempt', 'turn', 'phase', 'inputTokens', 'cachedInputTokens', 'cacheWriteTokens',
      'outputTokens', 'prefixEstimate', 'usd', 'failed', 'abandoned'];
    shape(r, keys);
    const key = integer(r.id, 'id') + '/' + integer(r.attempt, 'attempt', 1);
    check(integer(r.turn, 'turn') <= last && phases.includes(r.phase), 'request phase or turn');
    for (const k of ['inputTokens', 'cachedInputTokens', 'cacheWriteTokens', 'outputTokens', 'prefixEstimate']) {
      if (r[k] != null) integer(r[k], k);
    }
    check(r.phase !== 'pre' || r.turn === 0, 'pre turn');
    check(r.phase !== 'chat' || r.turn > 0, 'chat turn');
    if (r.usd != null) check(Number.isFinite(r.usd) && r.usd >= 0, 'usd');
    if (r.failed != null) bool(r.failed, 'failed');
    if (r.abandoned != null) bool(r.abandoned, 'abandoned');
    if (r.cachedInputTokens != null || r.cacheWriteTokens != null) {
      check((r.cachedInputTokens ?? 0) + (r.cacheWriteTokens ?? 0) <= (r.inputTokens ?? -1), 'cache buckets');
    }
    if (unique.has(key)) {
      check(keys.every(k => r[k] === unique.get(key)[k]), 'conflicting request');
    } else unique.set(key, r);
  }
  return [...unique.values()].map(r => ({ ...r, retried: r.attempt > 1 }));
}

function recovery(requests) {
  const turns = new Map();
  for (const event of requests) {
    if (!['pre', 'chat'].includes(event.phase)) continue;
    if (!turns.has(event.turn)) turns.set(event.turn, []);
    turns.get(event.turn).push(event);
  }
  const reference = usageTotals(turns.get(0) ?? []).cacheHitPct;
  if (!(reference > 0)) return { anchored: false };
  for (let turn = 1; turns.has(turn); turn++) {
    const pct = usageTotals(turns.get(turn)).cacheHitPct;
    if (pct == null) break;
    if (pct >= reference) return { anchored: true, turn };
  }
  return { anchored: true };
}

function pairCost(ref, arm) {
  const work = row => row.requests.filter(r => !['judge', 'prepare'].includes(r.phase));
  if (!ref.complete || !arm.complete || ref.lastTurn !== arm.lastTurn) return null;
  const left = work(ref), right = work(arm);
  if ([left, right].some(list => !list.length || list.some(r => r.usd == null) ||
    new Set(list.filter(r => r.phase === 'chat').map(r => r.turn)).size !== ref.lastTurn)) return null;
  if ([ref, arm].some(row => row.stats.sent > row.requests.filter(r =>
    r.phase === 'prewarm' || r.phase === 'abandoned').length)) return null;
  // Each row covers one boundary. Turn zero includes all work up to it.
  const changes = new Map();
  for (const [sign, list] of [[1, left], [-1, right]]) {
    for (const r of list) changes.set(r.turn, (changes.get(r.turn) ?? 0) + sign * r.usd);
  }
  const points = [...new Set([0, ...depths.filter(n => n <= ref.lastTurn), ...changes.keys(), ref.lastTurn])].sort((a, b) => a - b);
  let net = 0, first = null, sustained = null;
  const curve = {};
  for (const turn of points) {
    net = dollars(net + (changes.get(turn) ?? 0));
    if (net > 0) { first ??= turn; sustained ??= turn; }
    else sustained = null;
    if (depths.includes(turn)) curve[turn] = net;
  }
  return { first, sustained, curve, end: net };
}

function comparisons(input) {
  shape(input, ['axis', 'reference', 'basis', 'runs']);
  const { axis, reference, basis } = input;
  check(Object.hasOwn(axes, axis) || axis === 'checkpoint', 'axis');
  check(['configured', 'provider'].includes(basis), 'cost basis');
  const valid = v => axis === 'checkpoint' ? Number.isInteger(v) && v >= 0 && v <= 100 : axes[axis].includes(v);
  check(valid(reference), 'reference');
  const arms = new Map();
  for (const run of array(input.runs, 'runs')) {
    shape(run, ['pair', 'controls', 'seed', 'variant', 'jobs', 'foreground', 'waits', 'durationMs', 'requests',
      'lastTurn', 'complete', 'isolated']);
    check(valid(run.variant) && typeof run.controls === 'string' && /^[0-9a-f]{64}$/.test(run.controls), 'variant or controls');
    integer(run.pair, 'pair');
    integer(run.seed, 'seed');
    bool(run.complete, 'complete');
    if (run.isolated != null) bool(run.isolated, 'isolated');
    if (!arms.has(run.variant)) arms.set(run.variant, new Map());
    const entries = arms.get(run.variant);
    check(!entries.has(run.pair), 'duplicate pair');
    const stats = lifecycleStats(run);
    if (axis === 'prewarm' && run.variant === 'off') check(!stats.scheduled && !stats.waitMs, 'off');
    const requests = requestLedger(run);
    entries.set(run.pair, { ...run, stats, requests, duplicateRecords: run.requests.length - requests.length });
  }
  const refs = arms.get(reference);
  check(refs?.size, 'reference runs');
  const variants = [...arms].map(([variant, entries]) => {
    const runs = [...entries.values()];
    const events = runs.flatMap(r => r.requests);
    const jobs = runs.flatMap(r => r.jobs);
    const anchored = runs.map(r => recovery(r.requests)).filter(r => r.anchored);
    const subset = fn => {
      const selected = events.filter(fn);
      return { ...usageTotals(selected), prefixEstimate: quantiles(selected.map(e => e.prefixEstimate)) };
    };
    const result = {
      variant, n: runs.length, incomplete: runs.filter(r => !r.complete).length,
      scheduled: jobs.length, outcomes: counts(jobs.map(j => j.result), lifecycle),
      reasons: counts(jobs.flatMap(j => j.reason == null ? [] : [j.reason]), reasons),
      ...Object.fromEntries(['sent', 'completed', 'repeated', 'measured', 'produced', 'reused'].map(k =>
        [k, sum(runs.map(r => r.stats[k]))])),
      ...Object.fromEntries(['foregroundMs', 'backgroundMs', 'waitMs', 'overlapMs', 'durationMs'].map(k =>
        [k, quantiles(runs.map(r => r.stats[k]))])),
      usage: Object.fromEntries(phases.map(phase => [phase, subset(e => e.phase === phase)])),
      first: subset(e => e.turn === 1 && e.phase === 'chat'),
      later: subset(e => e.turn > 1 && e.phase === 'chat'),
      retries: subset(e => e.attempt > 1), failures: subset(e => e.failed),
      abandoned: subset(e => e.abandoned || e.phase === 'abandoned'),
      duplicateRecords: sum(runs.map(r => r.duplicateRecords)),
      recovery: { anchored: anchored.length, censored: anchored.filter(r => r.turn == null).length,
        turns: quantiles(anchored.map(r => r.turn)) },
    };
    result.reusePct = rate(result.reused, result.produced);
    if (variant === reference) return result;
    const pairs = [];
    const timingPairs = [];
    let mismatched = 0, missing = 0, unverifiedIsolation = 0;
    for (const [key, arm] of entries) {
      const ref = refs.get(key);
      if (!ref) { missing++; continue; }
      if (arm.controls !== ref.controls || arm.seed !== ref.seed) { mismatched++; continue; }
      if (axis === 'cache' && !(arm.isolated && ref.isolated)) { unverifiedIsolation++; continue; }
      if (arm.complete && ref.complete && arm.lastTurn === ref.lastTurn) timingPairs.push({ arm, ref });
      const pair = pairCost(ref, arm);
      if (pair) pairs.push(pair);
    }
    const stable = pairs.filter(p => p.curve[10] != null);
    const total = (list, fn) => list.length ? dollars(sum(list.map(fn))) : null;
    result.paired = {
      n: pairs.length, referenceOnly: [...refs.keys()].filter(k => !entries.has(k)).length, missing, mismatched,
      unverifiedIsolation, excludedCost: runs.length - missing - mismatched - unverifiedIsolation - pairs.length,
      netUsd: total(pairs, p => p.end), firstSavingTurn: quantiles(pairs.map(p => p.first)),
      sustainedSavingTurn: quantiles(pairs.map(p => p.sustained)), fixedCohort: stable.length,
      netUsdByTurn: Object.fromEntries(depths.map(n => [n, total(stable, p => p.curve[n])])),
      savedMs: Object.fromEntries(['foregroundMs', 'backgroundMs', 'waitMs', 'durationMs'].map(k =>
        [k, quantiles(timingPairs.map(({ ref, arm }) => ref.stats[k] - arm.stats[k]))])),
    };
    return result;
  });
  return { axis, reference, basis, variants };
}

export function diagnoseTrace(input) {
  shape(input, ['version', 'd4', 'windows', 'continuity', 'experiment']);
  check(input.version === 1 && Object.keys(input).length > 1, 'version or missing observations');
  const result = { version: 1 };
  if ('d4' in input) result.d4 = d4(array(input.d4, 'd4'));
  if ('windows' in input) result.windows = array(input.windows, 'windows').map(windowObservation);
  if ('continuity' in input) result.continuity = continuity(array(input.continuity, 'continuity'));
  if ('experiment' in input) result.experiment = comparisons(input.experiment);
  return result;
}
