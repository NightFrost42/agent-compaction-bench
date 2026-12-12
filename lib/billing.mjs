import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteFileSync, isProcessAlive, withFileLock } from './file-lock.mjs';

export function billingEventsPath(runDir) {
  return path.join(runDir, 'billing-events.jsonl');
}

export function billingSummaryPath(runDir) {
  return path.join(runDir, 'billing-summary.json');
}

/**
 * Append a single API call telemetry/cost event safely under multi-process concurrency.
 */
export function recordBillingEvent(runDir, event) {
  const p = billingEventsPath(runDir);
  withFileLock(p, () => appendEvent(p, event));
}

function appendEvent(file, event) {
  const line = JSON.stringify({
    ...event,
    timestamp: event.timestamp ?? new Date().toISOString(),
  }) + '\n';
  fs.appendFileSync(file, line, 'utf8');
}

// Share the chunk reader across admission checks and report aggregation.
// Split bytes before decoding so a UTF-8 character can straddle a chunk.
function* ledgerLines(file, start, end, requireNewline = false) {
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.allocUnsafe(Math.min(1024 * 1024, end - start));
    let tail = Buffer.alloc(0);
    while (start < end) {
      const n = fs.readSync(fd, buf, 0, Math.min(buf.length, end - start), start);
      if (!n) throw new Error('ledger changed while reading');
      start += n;
      const block = tail.length ? Buffer.concat([tail, buf.subarray(0, n)]) : buf.subarray(0, n);
      const cut = block.lastIndexOf(10) + 1;
      tail = Buffer.from(block.subarray(cut));
      for (const line of block.toString('utf8', 0, cut).split('\n')) if (line.trim()) yield line;
    }
    if (tail.length && requireNewline) throw stop('malformed ledger entry or incomplete write');
    if (tail.length) yield tail.toString('utf8');
  } finally { fs.closeSync(fd); }
}

export function* billingEvents(runDir) {
  const file = billingEventsPath(runDir);
  const stat = fs.statSync(file, { throwIfNoEntry: false });
  if (!stat) return;
  for (const line of ledgerLines(file, 0, stat.size)) {
    try {
      const event = JSON.parse(line);
      if (!event || typeof event !== 'object' || Array.isArray(event)) throw new Error();
      yield event;
    } catch {
      yield { malformed: true, usd: null };
    }
  }
}

export function readBillingEvents(runDir) {
  return [...billingEvents(runDir)];
}

const attemptKey = ev => JSON.stringify([ev.jobAttemptId, ev.requestId, ev.attempt]);

function duplicateAttempt(seen, ev) {
  if (!ev.requestId || !Number.isInteger(ev.attempt)) return false;
  const key = attemptKey(ev);
  if (seen.has(key)) return true;
  seen.add(key);
  return false;
}

/** Compute aggregate token and optional USD totals from physical attempts. */
export function aggregateBillingEvents(events) {
  let priced = false;
  let globalUsd = 0;
  const byModel = Object.create(null);
  const byBench = Object.create(null);
  let unpricedRequests = 0;
  let uncertainUsd = 0, recoveredReservations = 0, reservedRequests = 0, underestimatedRequests = 0;
  let budgetWaitMs = 0;
  let missingUsage = 0;
  let cacheReported = 0;
  let retries = 0;
  let judgeUsd = null;
  const seenAttempts = new Set();
  let duplicateEvents = 0;
  let malformedEvents = 0;
  let taskRequests = 0, totalRequests = 0;

  const ensureModel = (id) => {
    if (!byModel[id]) {
      byModel[id] = {
        usd: null,
        requests: 0,
        inputTokens: 0,
        cachedInputTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 0,
        unpricedRequests: 0, missingUsage: 0, cacheReported: 0,
      };
    }
    return byModel[id];
  };

  for (const ev of events) {
    if (ev.malformed) { malformedEvents++; continue; }
    if (duplicateAttempt(seenAttempts, ev)) { duplicateEvents++; continue; }
    totalRequests++;
    const mId = String(ev.modelId ?? ev.model ?? 'unknown');
    const bId = String(ev.benchId ?? 'UNKNOWN');
    const m = ensureModel(mId);
    const pricedRequest = Number.isFinite(ev.usd);
    if (Number.isFinite(ev.reservedUsd)) {
      reservedRequests++;
      if (Number.isFinite(ev.budgetWaitMs)) budgetWaitMs += ev.budgetWaitMs;
      if (!pricedRequest) uncertainUsd += ev.reservedUsd;
      else if (ev.usd > ev.reservedUsd) underestimatedRequests++;
      if (ev.recovered) recoveredReservations++;
    }
    const missing = ev.inputTokens == null || ev.outputTokens == null;
    const reported = Number.isFinite(ev.cachedInputTokens);
    if (!pricedRequest) { unpricedRequests++; m.unpricedRequests++; }
    if (missing) { missingUsage++; m.missingUsage++; }
    if (reported) { cacheReported++; m.cacheReported++; }
    if (ev.retried) retries++;
    m.requests += 1;
    m.inputTokens += Number(ev.inputTokens ?? 0);
    m.cachedInputTokens += Number(ev.cachedInputTokens ?? 0);
    m.cacheWriteTokens += Number(ev.cacheWriteTokens ?? 0);
    m.outputTokens += Number(ev.outputTokens ?? 0);

    if (!byBench[bId]) {
      byBench[bId] = { usd: null, requests: 0, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, byModel: Object.create(null) };
    }
    const bb = byBench[bId];
    bb.requests += 1;
    bb.inputTokens += Number(ev.inputTokens ?? 0);
    bb.cachedInputTokens += Number(ev.cachedInputTokens ?? 0);
    bb.outputTokens += Number(ev.outputTokens ?? 0);
    if (!bb.byModel[mId]) bb.byModel[mId] = { usd: null, requests: 0, byArm: Object.create(null) };
    bb.byModel[mId].requests += 1;
    const arm = bb.byModel[mId].byArm[ev.arm ?? 'unknown'] ??= {
      requests: 0, retries: 0, cacheReported: 0, missingUsage: 0, unpricedRequests: 0, usd: null,
    };
    arm.requests++;
    if (ev.retried) arm.retries++;
    if (reported) arm.cacheReported++;
    if (missing) arm.missingUsage++;
    if (!pricedRequest) arm.unpricedRequests++;

    // Preserve enough information to reconcile retries that exited without
    // writing a result. Judge calls are accounted for on their separate arm.
    if (ev.phase !== 'judge' && ev.jobAttemptId && ev.taskId != null) {
      taskRequests++;
      const tasks = arm.tasks ??= Object.create(null);
      const t = tasks[String(ev.taskId)] ??= {
        jobs: 0, requests: 0, unpriced: 0, knownUsd: 0, readCreditUsd: 0,
        totalTokens: 0, inputTokens: 0, compactionUsd: 0,
      };
      if (t.lastJob !== ev.jobAttemptId) {
        t.jobs++;
        t.lastJob = ev.jobAttemptId;
        t.lastRequests = 0;
        t.lastUsd = 0;
      }
      t.requests++;
      t.lastRequests++;
      if (!ev.phase || ['unknown','unattributed'].includes(ev.phase) || (ev.phase === 'compaction' && !pricedRequest)) t.compactionUsd = null;
      else if (ev.phase === 'compaction' && t.compactionUsd != null) t.compactionUsd += ev.usd;
      if (!Number.isFinite(ev.inputTokens)) t.inputTokens = null;
      else if (t.inputTokens != null) t.inputTokens += ev.inputTokens;
      if (!Number.isFinite(ev.inputTokens) || !Number.isFinite(ev.outputTokens)) t.totalTokens = null;
      else if (t.totalTokens != null) t.totalTokens += ev.inputTokens + ev.outputTokens;
      if (pricedRequest) { t.knownUsd += ev.usd; t.lastUsd += ev.usd; }
      else t.unpriced++;
      if (!Number.isFinite(ev.cacheReadCreditUsd)) t.readCreditUsd = null;
      else if (t.readCreditUsd != null) t.readCreditUsd += ev.cacheReadCreditUsd;
    }

    if (typeof ev.usd === 'number' && Number.isFinite(ev.usd)) {
      priced = true;
      globalUsd += ev.usd;
      if (ev.phase === 'judge') judgeUsd = (judgeUsd ?? 0) + ev.usd;
      arm.usd = (arm.usd ?? 0) + ev.usd;
      m.usd = (m.usd ?? 0) + ev.usd;
      bb.usd = (bb.usd ?? 0) + ev.usd;
      bb.byModel[mId].usd = (bb.byModel[mId].usd ?? 0) + ev.usd;
    }
  }

  const r7 = (v) => (v === null ? null : Math.round(v * 1e7) / 1e7);
  for (const m of Object.values(byModel)) m.usd = r7(m.usd);
  for (const bb of Object.values(byBench)) {
    bb.usd = r7(bb.usd);
    for (const bm of Object.values(bb.byModel)) {
      bm.usd = r7(bm.usd);
      for (const a of Object.values(bm.byArm)) {
        a.usd = r7(a.usd);
        for (const task of Object.values(a.tasks ?? {})) {
          task.knownUsd = r7(task.knownUsd);
          task.lastUsd = r7(task.lastUsd);
          task.readCreditUsd = r7(task.readCreditUsd);
        }
      }
    }
  }

  return {
    priced,
    globalUsd: priced ? r7(globalUsd) : null,
    totalRequests,
    malformedEvents, duplicateEvents, taskRequests,
    reservedRequests, recoveredReservations, underestimatedRequests, uncertainUsd: r7(uncertainUsd), budgetWaitMs,
    unpricedRequests, missingUsage, cacheReported, retries, judgeUsd: r7(judgeUsd),
    byModel,
    byBench,
  };
}

/**
 * Materialize `billing-events.jsonl` -> `billing-summary.json` atomically.
 */
export function materializeBilling(runDir, { budget = null, benchStatus = {} } = {}) {
  const reservations = budget ? budgetSnapshot(runDir) : null;
  const totals = aggregateBillingEvents(billingEvents(runDir));
  const summary = {
    version: 1,
    updatedAt: new Date().toISOString(),
    budget,
    ...(reservations ? { reservations } : {}),
    benchStatus,
    totals,
  };
  atomicWriteFileSync(billingSummaryPath(runDir), JSON.stringify(summary, null, 2) + '\n');
  return summary;
}

// A single lock covers both the append-only ledger and the small set of live
// reservations. The durable settlement is written first, so recovery after a
// crash between the two writes only has to remove an already settled key.
let cursor;
const roundUsd = value => Math.round(value * 1e7) / 1e7;
function stop(message) {
  return Object.assign(new Error('BUDGET_HARD_STOP: ' + message), { code: 'BUDGET_HARD_STOP' });
}

function updateSpend(state, event) {
  if (!event || typeof event !== 'object' || Array.isArray(event)) throw stop('malformed ledger entry');
  if (duplicateAttempt(state.seen, event)) return;
  if (Number.isFinite(event.usd) && event.usd >= 0) state.known += event.usd;
  else if (Number.isFinite(event.reservedUsd) && event.reservedUsd >= 0) state.uncertain += event.reservedUsd;
  else state.unbounded++;
}

function readSpend(file) {
  const stat = fs.statSync(file, { throwIfNoEntry: false });
  const reuse = stat && cursor?.file === file && cursor.ino === stat.ino && cursor.birth === stat.birthtimeMs &&
    (stat.size > cursor.size || (stat.size === cursor.size && stat.mtimeMs === cursor.mtime));
  const state = reuse ? cursor : { file, size: 0, seen: new Set(), known: 0, uncertain: 0, unbounded: 0 };
  if (!stat) { cursor = null; return state; }
  if (reuse && stat.size === state.size) return state;
  cursor = null;
  try {
    for (const line of ledgerLines(file, state.size, stat.size, true)) updateSpend(state, JSON.parse(line));
    state.size = stat.size;
  } catch {
    throw stop('malformed ledger entry, cannot verify spend');
  }
  cursor = Object.assign(state, { ino: stat.ino, birth: stat.birthtimeMs, mtime: stat.mtimeMs });
  return state;
}

const validAttempt = e => typeof e?.requestId === 'string' && e.requestId &&
  Number.isSafeInteger(e.attempt) && e.attempt >= 1;

function lockedBudget(runDir, fn) {
  const file = billingEventsPath(runDir);
  const pending = path.join(runDir, 'budget-inflight.json');
  return withFileLock(file, () => {
    const state = readSpend(file);
    const holds = new Map();
    let dirty = false;
    if (fs.existsSync(pending)) {
      let entries;
      try { entries = JSON.parse(fs.readFileSync(pending, 'utf8')); } catch {}
      if (!Array.isArray(entries)) throw stop('damaged reservation file');
      for (const entry of entries) {
        if (!validAttempt(entry) || !(Number.isSafeInteger(entry.pid) && entry.pid > 0) ||
            !Number.isFinite(entry.reservedUsd) || entry.reservedUsd < 0) throw stop('invalid reservation');
        const key = attemptKey(entry);
        if (state.seen.has(key)) { dirty = true; continue; }
        if (holds.has(key)) throw stop('duplicate reservation');
        if (entry.pid !== process.pid && !isProcessAlive(entry.pid)) {
          const { pid, ...fields } = entry;
          const recovered = { ...fields, recovered: true, usd: null, inputTokens: null, outputTokens: null };
          appendEvent(file, recovered);
          updateSpend(state, recovered);
          dirty = true;
        } else holds.set(key, entry);
      }
    }
    const save = () => { dirty = true; };
    try { return fn({ state, holds, file, save }); }
    finally {
      if (dirty) atomicWriteFileSync(pending, JSON.stringify([...holds.values()]) + '\n');
    }
  });
}

function snapshot({ state, holds }) {
  return {
    globalUsd: roundUsd(state.known), uncertainUsd: roundUsd(state.uncertain), unbounded: state.unbounded,
    inFlight: holds.size, reservedUsd: roundUsd([...holds.values()].reduce((n, e) => n + e.reservedUsd, 0)),
  };
}

export function budgetSnapshot(runDir) {
  return lockedBudget(runDir, snapshot);
}

function checkLimit(view, budget, needed = 0) {
  const hardUsd = budget.hardUsd ?? budget.totalUsd * (budget.hardRatio ?? 0.975);
  const committed = roundUsd(view.globalUsd + view.uncertainUsd);
  if (view.unbounded) throw stop('previous attempts have neither reported spend nor an estimate');
  if (committed >= hardUsd || roundUsd(committed + needed) > hardUsd) {
    throw stop('known $' + view.globalUsd + ', uncertain $' + view.uncertainUsd +
      ', requested $' + needed + ', hard stop $' + hardUsd);
  }
  return { ...view, hardUsd, remainingUsd: Math.max(0, roundUsd(hardUsd - committed - view.reservedUsd)) };
}

// Scheduler admission only checks settled exposure. A live request can still
// release capacity. The wire gate below checks the full amount under the lock.
export function assertBudgetAvailable(runDir, budget) {
  if (!budget || typeof budget.totalUsd !== 'number') return { skipped: true };
  const view = checkLimit(budgetSnapshot(runDir), budget);
  if (view.globalUsd + view.uncertainUsd >= (budget.softUsd ?? budget.totalUsd * (budget.softRatio ?? 0.9))) {
    console.warn('[BUDGET SOFT WARNING] remaining $' + view.remainingUsd);
  }
  return view;
}

export function reserveAttempt(runDir, budget, attempt, estimate) {
  if (!validAttempt(attempt) || !Number.isFinite(estimate) || estimate < 0) throw stop('invalid request estimate');
  const reservedUsd = Math.ceil(estimate * 1e7) / 1e7;
  return lockedBudget(runDir, ctx => {
    const key = attemptKey(attempt);
    if (ctx.holds.has(key) || ctx.state.seen.has(key)) throw stop('attempt already dispatched');
    const view = checkLimit(snapshot(ctx), budget, reservedUsd);
    if (reservedUsd > view.remainingUsd) return null;
    const { jobAttemptId, requestId, attempt: number, modelId, benchId, taskId, arm, phase } = attempt;
    ctx.holds.set(key, { jobAttemptId, requestId, attempt: number, modelId, benchId, taskId, arm, phase,
      reservedUsd, pid: process.pid });
    ctx.save();
    return reservedUsd;
  });
}

export function settleAttempt(runDir, event) {
  return lockedBudget(runDir, ({ state, holds, file, save }) => {
    const key = attemptKey(event);
    if (state.seen.has(key)) return false;
    const hold = holds.get(key);
    if (!hold || hold.pid !== process.pid) throw stop('reservation missing at settlement');
    appendEvent(file, { ...event, reservedUsd: hold.reservedUsd });
    holds.delete(key);
    save();
    return true;
  });
}
