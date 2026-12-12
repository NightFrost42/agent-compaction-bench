import { comparableTaskUsd, extractRecordUsd, isScoredAttempt } from './metrics.mjs';

const horizons = [1, 3, 5, 10];
const r7 = n => Math.round(n * 1e7) / 1e7;
const credit = r => r.taskLedger ? r.taskLedger.readCreditUsd
  : (r.attemptCount ?? 1) > 1 ? r.attemptedCacheReadCreditUsd : r.usageTotals?.cacheReadCreditUsd;

// Include failed/abandoned earlier attempts in each point. A later attempt
// after the selected result cannot be moved backwards to an earlier turn.
function point(r, mark) {
  if (r.selectedLast === false || !Number.isFinite(mark?.usd)) return null;
  const prior = comparableTaskUsd(r) - extractRecordUsd(r);
  const current = r.usageTotals?.cacheReadCreditUsd;
  const all = credit(r);
  const read = Number.isFinite(mark.cacheReadCreditUsd) && Number.isFinite(current) && Number.isFinite(all)
    ? all - current + mark.cacheReadCreditUsd : null;
  return { usd: prior + mark.usd, read };
}

function difference(left, right) {
  if (!left || !right) return null;
  return {
    arm: left.usd, reference: right.usd,
    read: Number.isFinite(left.read) && Number.isFinite(right.read) ? left.read - right.read : null,
  };
}

function terminal(r) {
  return { usd: comparableTaskUsd(r), read: credit(r) };
}

function summarize(pairs) {
  const n = pairs.length;
  const sum = key => pairs.reduce((s, p) => s + p[key], 0);
  const arm = sum('arm');
  const ref = sum('reference');
  const readN = pairs.filter(p => p.read != null).length;
  return {
    n, armUsd: n ? r7(arm) : null, referenceUsd: n ? r7(ref) : null,
    netSavingsUsd: n ? r7(ref - arm) : null,
    savingsPct: ref > 0 ? Math.round((ref - arm) / ref * 10000) / 100 : null,
    readCreditPairs: readN, readCreditDeltaUsd: n && readN === n ? r7(sum('read')) : null,
    // Reprice exactly these observed reads at the ordinary input rate. No
    // assumption about a provider's cache key, eviction policy or future hits.
    withoutReadDiscountUsd: n && readN === n ? r7(ref - arm - sum('read')) : null,
  };
}

function orderedMarks(row) {
  const marks = row.turnLandmarks;
  if (!Array.isArray(marks) || !marks.length || row.wireInterceptMode) return null;
  const index = new Map();
  let prev = 0;
  for (const [i, mark] of marks.entries()) {
    if (!Array.isArray(mark?.key) || mark.key.length < 2 || !/^(chat|post-compact|after-R\d+)$/.test(mark.key[0]) ||
        !mark.key.slice(1).every(Number.isSafeInteger) || !Number.isSafeInteger(mark.generation) || mark.generation < 0 ||
        (i > 0 && mark.generation < marks[i - 1].generation)) return null;
    const key = JSON.stringify(mark.key);
    if (index.has(key) || !Number.isFinite(mark.usd) || mark.usd < prev || mark.usd > extractRecordUsd(row) + 1e-7) return null;
    if (mark.preAction && (!Number.isFinite(mark.preAction.usd) || mark.preAction.usd < prev ||
        mark.preAction.usd > mark.usd || !Number.isSafeInteger(mark.preAction.requests) ||
        mark.preAction.requests < (marks[i-1]?.requests ?? 0) || mark.preAction.requests > mark.requests)) return null;
    index.set(key, i);
    prev = mark.usd;
  }
  return index;
}

function trace(candidate, baseline) {
  const index = orderedMarks(baseline);
  if (!index || !orderedMarks(candidate)) return {points:[],start:null};
  const points = [];
  let start = null;
  let last = -1;
  for (const m of candidate.turnLandmarks) {
    if (m.generation < 1) continue;
    const i = index.get(JSON.stringify(m.key));
    if (i == null || i <= last) break;
    last = i;
    const other = baseline.turnLandmarks[i];
    if (!points.length) {
      const valid = mark => Number.isFinite(mark.preAction?.usd) && mark.preAction.usd >= 0 &&
        mark.preAction.usd <= mark.usd && mark.preAction.requests <= mark.requests;
      if (valid(m) && valid(other)) start = difference(point(candidate,m.preAction),point(baseline,other.preAction));
    }
    const pair = difference(point(candidate, m), point(baseline, other));
    if (!pair) break;
    points.push(pair);
  }
  return {points,start,unmatchedTail:last >= 0 && last !== baseline.turnLandmarks.length-1};
}

// A spends less than B when B - A is positive. Compare the same scripted
// turn, irrespective of when or whether B compressed. No interpolation.
export function compareSpend(candidate, reference) {
  const scored = [];
  const completed = [];
  let common = 0, unpriced = 0, completedPairs = 0, rerunPairs = 0, ledgerPairs = 0, ledgerMismatch = 0;
  for (const [key, a] of candidate) {
    const b = reference.get(key);
    if (!b || !isScoredAttempt(a) || !isScoredAttempt(b)) continue;
    common++;
    const both = a.status === 'completed' && b.status === 'completed';
    if (both) completedPairs++;
    if (a.taskLedger?.matched === false || b.taskLedger?.matched === false) ledgerMismatch++;
    if (comparableTaskUsd(a) == null || comparableTaskUsd(b) == null) { unpriced++; continue; }
    if (a.taskLedger?.matched && b.taskLedger?.matched) ledgerPairs++;
    const end = difference(terminal(a), terminal(b));
    scored.push(end);
    if (!both) continue;
    if ((a.taskLedger?.jobs ?? a.attemptCount) > 1 || (b.taskLedger?.jobs ?? b.attemptCount) > 1) rerunPairs++;
    const {points,start,unmatchedTail} = trace(a, b);
    const expected = Array.isArray(a.turnLandmarks) ? a.turnLandmarks.filter(m => m?.generation > 0).length : 0;
    completed.push({ end, points, start, censored: Boolean(unmatchedTail) || points.length < expected });
  }
  const coverage = horizons.map(turn => ({
    turn, n: completed.filter(r => r.points.length >= turn).length,
  }));
  const horizon = coverage.filter(c => c.n).at(-1)?.turn ?? null;
  const cohort = horizon ? completed.filter(p => p.points.length >= horizon) : [];
  const fixed = [];
  const commonTurns = cohort.length ? cohort.reduce((n, r) => Math.min(n, r.points.length), Infinity) : 0;
  const censored = cohort.filter(p => p.censored || p.points.length > commonTurns).length;
  if (cohort.length) {
    for (let i = 0; i < commonTurns; i++) {
      fixed.push({ turn: i + 1, ...summarize(cohort.map(r => r.points[i])) });
    }
    fixed.push({ turn: 'end', ...summarize(cohort.map(r => r.end)) });
  }
  const first = fixed.find(p => p.netSavingsUsd > 0);
  const lastNonpositive = fixed.findLastIndex(p => p.netSavingsUsd <= 0);
  const start = cohort.length && cohort.every(p => p.start) ? summarize(cohort.map(p => p.start)) : null;
  const readCurve = fixed.length && start ? [{turn:0,...start},...fixed] : [];
  const discounted = readCurve.length && readCurve.every(p => p.withoutReadDiscountUsd != null);
  const sustained = field => !discounted || censored ? null :
    readCurve[readCurve.findLastIndex(p => p[field] <= 0)+1]?.turn ?? null;
  return {
    preAction:start,readContrast:discounted ? {
      withDiscountFrom:sustained('netSavingsUsd'),withoutDiscountFrom:sustained('withoutReadDiscountUsd'),
      reversalAtEnd:Math.sign(start.netSavingsUsd) * Math.sign(fixed.at(-1).netSavingsUsd) < 0,
    } : null,
    common, completedPairs, unpriced, rerunPairs, ledgerPairs, ledgerMismatch, scored: summarize(scored),
    completed: summarize(completed.map(r => r.end)), coverage, horizon, commonTurns, censored, fixed,
    firstPositive: first?.turn ?? null,
    positiveThroughEnd: censored ? null : fixed[lastNonpositive + 1]?.turn ?? null,
  };
}

export function spendComparisons(arms, leaderboard) {
  const rows = [];
  for (const { armName: arm } of leaderboard) {
    if (!arms.has(arm)) continue;
    for (const reference of ['uncompressed', ...leaderboard.map(r => r.armName)]) {
      if (arm === reference || !arms.has(reference)) continue;
      const comparison = compareSpend(arms.get(arm), arms.get(reference));
      rows.push({ arm, reference, ...comparison });
    }
  }
  return rows;
}
