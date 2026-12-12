import { isScoredAttempt } from './metrics.mjs';
import { continuityDiagnostics } from './continuity.mjs';
import { longSessionDiagnostics, successSpend } from './long-session.mjs';

// Counters only. Never copy prompts, summaries, tool results or archive paths into diagnostics.
const round = n => Math.round(n * 100) / 100;
const sumKnown = (events, field) => events.length && events.every(e => Number.isFinite(e[field]))
  ? events.reduce((s, e) => s + e[field], 0) : null;

export function usageTotals(events) {
  const inputTokens = sumKnown(events, 'inputTokens');
  const cachedInputTokens = sumKnown(events, 'cachedInputTokens');
  const cost = events.filter(e => Number.isFinite(e.usd));
  const costSum = cost.length ? Math.round(cost.reduce((n, e) => n + e.usd, 0) * 1e7) / 1e7 : null;
  return {
    requests: events.length,
    retries: events.filter(e => e.retried).length,
    inputTokens, cachedInputTokens, cacheWriteTokens: sumKnown(events, 'cacheWriteTokens'),
    outputTokens: sumKnown(events, 'outputTokens'),
    nonReadInputTokens: inputTokens != null && cachedInputTokens != null ? inputTokens - cachedInputTokens : null,
    cacheHitPct: inputTokens > 0 && cachedInputTokens != null ? round(100 * cachedInputTokens / inputTokens) : null,
    cacheReported: events.filter(e => Number.isFinite(e.cachedInputTokens)).length,
    missingUsage: events.filter(e => e.inputTokens == null || e.outputTokens == null).length,
    unpriced: events.length - cost.length,
    knownUsd: costSum,
    cacheReadCreditUsd: sumKnown(events, 'cacheReadCreditUsd'),
  };
}

// Group successive tool steps and retries in a single runTurn. A generation boundary
// inside a turn starts a new segment. Never infer generations from R1 labels.
export function usageTimeline(events) {
  const groups = new Map();
  for (const e of [...events].sort((a, b) => (a.requestIndex ?? 0) - (b.requestIndex ?? 0))) {
    const phase = e.phase === 'compaction' ? 'compaction'
      : e.turnIndex == null ? 'unattributed'
      : e.phase?.startsWith('before') || ['pre-compact-probe', 'replay-checkpoint', 'depth-probe'].includes(e.phase) ? 'probe'
      : e.generation > 0 ? 'post' : 'pre';
    const key = JSON.stringify([e.generation, phase, e.turnIndex]);
    if (!groups.has(key)) groups.set(key, { generation: e.generation, phase, turnIndex: e.turnIndex, events: [] });
    groups.get(key).events.push(e);
  }
  const turns = new Map();
  const rows = [];
  for (const { generation, phase, turnIndex, events: calls } of groups.values()) {
    const postTurn = phase === 'post' ? (turns.get(generation) ?? 0) + 1 : null;
    if (postTurn) turns.set(generation, postTurn);
    rows.push({ generation, phase, turnIndex, postTurn, ...usageTotals(calls) });
  }
  return rows;
}

export function snapshotCounters(result) {
  const out = {};
  for (const key of ['checkpointTokens', 'preservedPrefixTokens', 'auditRejectCount']) {
    if (Number.isSafeInteger(result?.[key]) && result[key] >= 0) out[key] = result[key];
  }
  if (['prefix', 'exact'].includes(result?.sessionMemoryReused)) out.sessionMemoryReused = result.sessionMemoryReused;
  return out;
}

export function phaseCachePct(rows) {
  if (!rows.length || rows.some(r => r.cachedInputTokens == null || r.inputTokens == null)) return null;
  const total = sumKnown(rows, 'inputTokens');
  return total > 0 ? round(100 * sumKnown(rows, 'cachedInputTokens') / total) : null;
}

// Observational only. Recovery means reaching the previous main turn's
// cache read percentage. It does not establish reuse of the same prefix.
export function cacheSegments(timeline, count) {
  const groups = new Map();
  for (const r of timeline) {
    if (!['pre', 'post'].includes(r.phase)) continue;
    if (!groups.has(r.generation)) groups.set(r.generation, []);
    groups.get(r.generation).push(r);
  }
  return Array.from({ length: count }, (_, i) => {
    const prev = groups.get(i)?.at(-1);
    const after = groups.get(i + 1) ?? [];
    const referencePct = prev?.cacheHitPct > 0 ? prev.cacheHitPct : null;
    let recoveredAtTurn = null;
    if (referencePct != null) {
      for (const r of after) {
        if (r.cacheHitPct == null) break;
        if (r.cacheHitPct >= referencePct) { recoveredAtTurn = r.postTurn; break; }
      }
    }
    let cumulative = 0;
    const turns = after.map(r => {
      cumulative = cumulative == null || r.unpriced || r.knownUsd == null ? null : cumulative + r.knownUsd;
      return { postTurn: r.postTurn, cacheHitPct: r.cacheHitPct,
        cumulativePostUsd: cumulative == null ? null : Math.round(cumulative * 1e7) / 1e7 };
    });
    return { generation: i + 1, referencePct, recoveredAtTurn, turns };
  });
}

function quantiles(values) {
  const v = values.filter(Number.isFinite).sort((a, b) => a - b);
  const q = p => v[Math.ceil(v.length * p) - 1] ?? null;
  return { n: v.length, p50: q(0.5), p95: q(0.95) };
}

// Count only literal source lines that uniquely bind a key to its value.
// A correct answer without such a line could be a paraphrase or a guess.
export function sourceEvidence(stages, expected) {
  const lines = new Set(stages.flatMap(s => s.sourceText.split(/\r?\n/).map(l => l.trim())));
  const normalize = s => s.toLowerCase().replaceAll('_', '');
  const refs = new Map();
  for (const [key, value] of Object.entries(expected)) {
    const candidates = [...lines].filter(l => l.length >= 12 && normalize(l).includes(normalize(key)) &&
      l.split(/[^a-zA-Z0-9_.-]+/).includes(String(value)));
    if (candidates.length === 1) refs.set(key, candidates[0]);
  }
  const seen = new Map();
  const origins = new Map();
  return {
    observe(kind, text, message) {
      if (typeof text !== 'string') return;
      for (const [key, line] of refs) {
        if (seen.has(key) || !text.includes(line)) continue;
        seen.set(key, kind);
        const retained = ['toolResult', 'tool'].includes(message?.role) && stages.some(s => s.sourceText === text);
        const summary = ['summary', 'compaction-summary'].includes(message?.source?.kind);
        origins.set(key, kind === 'retrieved' ? kind : retained ? 'retained' : summary ? 'summary' : 'otherVisible');
      }
    },
    provenance(answer) {
      const result = { retained: 0, summary: 0, otherVisible: 0, retrieved: 0, correctUnverified: 0, incorrect: 0 };
      for (const [key, value] of Object.entries(expected)) {
        result[answer?.[key] === value ? origins.get(key) ?? 'correctUnverified' : 'incorrect']++;
      }
      return result;
    },
    score(answer) {
      const result = { visible: 0, retrieved: 0, correctUnverified: 0, incorrect: 0, verifiable: refs.size };
      for (const [k, v] of Object.entries(expected)) {
        const bucket = answer?.[k] === v ? seen.get(k) ?? 'correctUnverified' : 'incorrect';
        result[bucket]++;
      }
      return result;
    },
  };
}

export function taskDiagnostics(rows, baseline) {
  const complete = rows.filter(r => r.status === 'completed');
  const paired = r => baseline.get(JSON.stringify([r.benchId, r.taskId]));
  const matched = complete.filter(r => Number.isFinite(r.totalInputTokens) &&
    paired(r)?.status === 'completed' && paired(r).totalInputTokens > 0);
  const input = matched.reduce((s, r) => s + r.totalInputTokens, 0);
  const ref = matched.reduce((s, r) => s + paired(r).totalInputTokens, 0);
  const probes = complete.flatMap(r => r.benchId === 'B04' ? r.details?.cycles ?? [] : []);
  const segments = rows.flatMap(r => r.cacheSegments ?? []);
  const anchored = segments.filter(s => s.referencePct != null);
  const observedSteps = rows.flatMap(r => r.surfaceHealth ? [r.surfaceHealth] : []);
  const depth = [1, 3, 5, 10].map(generation => {
    const exact = probes.filter(c => c.generationAtFirstAction === generation && c.generationAtAnswer === generation &&
      c.total > 0 && Number.isFinite(c.passed));
    const checks = exact.reduce((s, c) => s + c.total, 0);
    return {
      generation,
      reached: complete.filter(r => r.compactionSnapshots?.length >= generation).length,
      probes: exact.length, checks,
      accuracyPct: checks ? round(100 * exact.reduce((s, c) => s + c.passed, 0) / checks) : null,
    };
  });
  return {
    completed: complete.length,
    ...(rows.some(r => r.localResources || r.longSession) ? {longSession:longSessionDiagnostics(rows,baseline)} : {}),
    successSpend:successSpend(rows),
    continuity: continuityDiagnostics(rows),
    surfaceHealth: observedSteps.length ? Object.fromEntries(['steps', 'openGroups', 'orphanResults', 'duplicateIds',
      'unchangedRepeats', 'toolErrors'].map(k => [k, sumKnown(observedSteps, k)])) : null,
    triggered: complete.filter(r => r.compactionTriggered).length,
    overflowTasks: rows.filter(r => r.windowOverflowCount > 0 || r.hardWindowRejectCount > 0 ||
      r.errorCode === 'CONTEXT_LENGTH_EXCEEDED').length,
    pairedInputTasks: matched.length,
    pairedInputSavingsPct: ref ? round(100 * (1 - input / ref)) : null,
    depth,
    cacheRecovery: {
      generations: segments.length, positiveReference: anchored.length,
      recoveryTurns: quantiles(anchored.map(s => s.recoveredAtTurn)),
      censored: anchored.filter(s => s.recoveredAtTurn == null).length,
      postCost: [1, 3, 5, 10].map(turn => ({
        turn, observed: segments.filter(s => s.turns.length >= turn).length,
        cumulativePostUsd: quantiles(segments.map(s => s.turns[turn - 1]?.cumulativePostUsd)),
      })),
    },
    sourceEvidence: Object.fromEntries(['visible', 'retrieved', 'correctUnverified', 'incorrect', 'verifiable']
      .map(key => [key, sumKnown(probes.map(p => p.sourceEvidence ?? {}), key)])),
    mixedGenerationProbes: probes.filter(p => p.generationAtFirstAction != null &&
      p.generationAtAnswer !== p.generationAtFirstAction).length,
    endToEndMs: quantiles(complete.map(r => r.endToEndWallMs)),
    foregroundCompactionMs: quantiles(complete.flatMap(r => (r.compactionSnapshots ?? []).map(s => s.wallMs))),
    beforeProbeWaitMs: quantiles(complete.flatMap(r => r.beforeProbeWaitMs ?? [])),
    timings: Object.fromEntries(['foregroundWaitMs', 'foregroundCheckMs', 'probeWaitMs', 'judgeMs',
      'outsideCompactionMs', 'retriedRequestMs'].map(key => [key, quantiles(complete.map(r => r.phaseTimings?.[key]))])),
    pairedTotalTokens: pairedTotalTokens(matched, paired),
    cacheReported: rows.reduce((s, r) => s + (r.usageTotals?.cacheReported ?? 0), 0),
    requests: rows.reduce((s, r) => s + (r.usageTotals?.requests ?? 0), 0),
    unpriced: rows.reduce((s, r) => s + (r.usageTotals?.unpriced ?? 0), 0),
    attempts: rows.reduce((s, r) => s + (r.attemptCount ?? 1), 0),
    unpricedAttempts: rows.reduce((s, r) => s + (r.unpricedAttempts ?? Number(!Number.isFinite(r.usd))), 0),
  };
}

function pairedTotalTokens(rows, paired) {
  const total = r => {
    if (r.taskLedger?.matched === false || r.usageTotals?.missingUsage) return null;
    if (r.taskLedger && r.taskLedger.totalTokens !== undefined) return r.taskLedger.totalTokens;
    if (r.attemptCount > 1) return r.attemptedTokens;
    return Number.isFinite(r.totalOutputTokens) ? r.totalInputTokens + r.totalOutputTokens : null;
  };
  const usable = rows.filter(r => Number.isFinite(total(r)) && Number.isFinite(total(paired(r))));
  const current = usable.reduce((s, r) => s + total(r), 0);
  const reference = usable.reduce((s, r) => s + total(paired(r)), 0);
  return { tasks: usable.length, current, reference, savingsPct: reference ? round(100 * (1 - current / reference)) : null };
}

// Stratified pairs bootstrap. Each chain is a single row. Resample both
// B10 trials together. This diagnostic has its own task-count denominator.
export function pairedQuality(rows, baseline, draws = 2000) {
  const strata = new Map();
  let tasks = 0, delta = 0;
  for (const r of rows) {
    const b = baseline.get(JSON.stringify([r.benchId, r.taskId]));
    if (b?.status !== 'completed' || !Number.isFinite(b.accuracyPct)) continue;
    if (!isScoredAttempt(r)) continue;
    const acc = r.status === 'failed' ? 0 : r.accuracyPct;
    if (!Number.isFinite(acc)) continue;
    const key = r.benchId === 'B10' ? String(r.taskId).replace(/_t\d+$/, '') : String(r.taskId);
    if (!strata.has(r.benchId)) strata.set(r.benchId, new Map());
    const blocks = strata.get(r.benchId);
    if (!blocks.has(key)) blocks.set(key, { n: 0, sum: 0 });
    const block = blocks.get(key);
    block.n++;
    block.sum += acc - b.accuracyPct;
    tasks++;
    delta += acc - b.accuracyPct;
  }
  const groups = [...strata].sort(([a], [b]) => a.localeCompare(b))
    .map(([, blocks]) => [...blocks].sort(([a], [b]) => a.localeCompare(b)).map(([, v]) => v));
  const result = {
    tasks, blocks: groups.reduce((s, g) => s + g.length, 0), deltaPp: tasks ? round(delta / tasks) : null,
    ci95Pp: null, seed: 42, draws: 0,
  };
  if (!groups.some(g => g.length > 1)) return result;
  let state = result.seed;
  const samples = [];
  for (let d = 0; d < draws; d++) {
    let sum = 0, n = 0;
    for (const group of groups) {
      for (let i = 0; i < group.length; i++) {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        const block = group[Math.floor(state / 2 ** 32 * group.length)];
        sum += block.sum;
        n += block.n;
      }
    }
    samples.push(sum / n);
  }
  samples.sort((a, b) => a - b);
  result.draws = draws;
  if (samples[0] !== samples.at(-1)) result.ci95Pp = [0.025, 0.975].map(p => round(samples[Math.ceil(draws * p) - 1]));
  return result;
}
