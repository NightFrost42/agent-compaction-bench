import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';

const episode = new AsyncLocalStorage();

export function withEpisodeTiming(timing, fn) {
  return episode.run(timing, fn);
}

// Equality of truncated predictions cannot establish identical judge inputs.
export function recordJudgeInput(prompt, cap, effort, route) {
  const t = episode.getStore();
  if (!t) return;
  t.judgeInputHash = createHash('sha256').update(JSON.stringify([t.judgeInputHash, prompt, cap, effort, route])).digest('hex');
}

export async function timeJudge(fn) {
  const timing = episode.getStore();
  if (!timing) return fn();
  const start = performance.now();
  try { return await fn(timing.jobAttemptId); }
  finally { timing.judge.push([start, performance.now()]); }
}

// Overlapping intervals within a category count once. Categories may overlap.
export function elapsedUnion(intervals) {
  let sum = 0;
  let last = -Infinity;
  for (const [start, end] of [...intervals].sort((a, b) => a[0] - b[0])) {
    sum += Math.max(0, end - Math.max(start, last));
    last = Math.max(last, end);
  }
  return Math.round(sum);
}

export function phaseTimings(timing, attempts) {
  const outside = attempts.filter(e => e.outsideForegroundCompaction && Number.isFinite(e.startedMs));
  const retry = attempts.filter(e => e.retried && Number.isFinite(e.startedMs));
  const duration = events => elapsedUnion(events.map(e => [e.startedMs, e.startedMs + e.ms]));
  return {
    judgeCalls: timing.judge.length, judgeMs: elapsedUnion(timing.judge),
    foregroundChecks: timing.foreground.length, foregroundCheckMs: elapsedUnion(timing.foreground),
    probeWaitMs: elapsedUnion(timing.probe),
    foregroundWaitMs: elapsedUnion([...timing.probe, ...timing.foreground]),
    outsideCompactionRequests: outside.length, outsideCompactionMs: outside.length ? duration(outside) : null,
    retriedRequestMs: duration(retry),
  };
}

// The caller presents settled physical attempts in completion order. A mark is
// an ordinary scripted turn boundary, independent of tool loops or replay probes.
export function createTurnMeter() {
  let offset = 0;
  let usd = 0;
  let credit = 0;
  let unknown = 0;
  let missingReads = 0;
  const marks = [];
  function snapshot(attempts) {
    while (offset < attempts.length) {
      const e = attempts[offset++];
      if (Number.isFinite(e.usd)) usd += e.usd;
      else unknown++;
      if (Number.isFinite(e.cacheReadCreditUsd)) credit += e.cacheReadCreditUsd;
      else missingReads++;
    }
    return {requests:offset, usd:unknown ? null : Math.round(usd*1e7)/1e7,
      cacheReadCreditUsd:missingReads ? null : Math.round(credit*1e7)/1e7};
  }
  return {
    marks, snapshot,
    mark(attempts, { turnNum, phaseName, generation, stepKey, preAction }) {
      if (!Number.isSafeInteger(turnNum) || !/^(chat|post-compact|after-R\d+)$/.test(phaseName)) return;
      snapshot(attempts);
      // Optional numeric coordinates distinguish variable confirmation loops.
      const key = Array.isArray(stepKey) && stepKey.every(Number.isSafeInteger)
        ? [phaseName, ...stepKey] : [phaseName, turnNum];
      marks.push({
        key, generation, requests: offset,
        ...(preAction ? {preAction} : {}),
        usd: !offset || unknown ? null : Math.round(usd * 1e7) / 1e7,
        cacheReadCreditUsd: !offset || missingReads ? null : Math.round(credit * 1e7) / 1e7,
      });
    },
  };
}
