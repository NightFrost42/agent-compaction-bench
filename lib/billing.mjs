import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteFileSync, withFileLock } from './file-lock.mjs';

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
  const line = JSON.stringify({
    ...event,
    timestamp: event.timestamp ?? new Date().toISOString(),
  }) + '\n';
  withFileLock(p, () => {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.appendFileSync(p, line, 'utf8');
  });
}

/**
 * Read all append-only billing events without mutating anything.
 */
export function readBillingEvents(runDir) {
  const p = billingEventsPath(runDir);
  if (!fs.existsSync(p)) return [];
  const events = [];
  for (const line of fs.readFileSync(p, 'utf8').split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const event = JSON.parse(line);
      if (!event || typeof event !== 'object' || Array.isArray(event)) throw new Error();
      events.push(event);
    } catch {
      events.push({ malformed: true, usd: null });
    }
  }
  return events;
}

function duplicateAttempt(seen, ev) {
  if (!ev.requestId || !Number.isInteger(ev.attempt)) return false;
  const key = JSON.stringify([ev.jobAttemptId, ev.requestId, ev.attempt]);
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
  let missingUsage = 0;
  let cacheReported = 0;
  let retries = 0;
  let judgeUsd = null;
  const seenAttempts = new Set();
  let duplicateEvents = 0;
  let malformedEvents = 0;
  let taskRequests = 0;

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
    const mId = String(ev.modelId ?? ev.model ?? 'unknown');
    const bId = String(ev.benchId ?? 'UNKNOWN');
    const m = ensureModel(mId);
    const pricedRequest = Number.isFinite(ev.usd);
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
        totalTokens: 0,
      };
      if (t.lastJob !== ev.jobAttemptId) {
        t.jobs++;
        t.lastJob = ev.jobAttemptId;
        t.lastRequests = 0;
        t.lastUsd = 0;
      }
      t.requests++;
      t.lastRequests++;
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
    totalRequests: events.length - malformedEvents - duplicateEvents,
    malformedEvents, duplicateEvents, taskRequests,
    unpricedRequests, missingUsage, cacheReported, retries, judgeUsd: r7(judgeUsd),
    byModel,
    byBench,
  };
}

/**
 * Materialize `billing-events.jsonl` -> `billing-summary.json` atomically.
 */
export function materializeBilling(runDir, { budget = null, benchStatus = {} } = {}) {
  const events = readBillingEvents(runDir);
  const totals = aggregateBillingEvents(events);
  const summary = {
    version: 1,
    updatedAt: new Date().toISOString(),
    budget,
    benchStatus,
    totals,
  };
  atomicWriteFileSync(billingSummaryPath(runDir), JSON.stringify(summary, null, 2) + '\n');
  return summary;
}

// Budget checks run before every dispatch. Keep one process-local cursor for
// the append-only ledger. The full report always independently reads the file.
let cursor = null;
function readKnownSpend(runDir) {
  const file = path.resolve(billingEventsPath(runDir));
  if (!fs.existsSync(file)) { cursor = null; return null; }
  return withFileLock(file, () => {
    const stat = fs.statSync(file);
    const reusable = cursor?.file === file && cursor.ino === stat.ino && cursor.birth === stat.birthtimeMs &&
      (stat.size > cursor.size || (stat.size === cursor.size && stat.mtimeMs === cursor.mtime));
    const offset = reusable ? cursor.size : 0;
    const seen = reusable ? cursor.seen : new Set();
    let known = reusable ? cursor.known : null;
    if (stat.size === offset) return known;
    const fd = fs.openSync(file, 'r');
    const buf = Buffer.allocUnsafe(stat.size - offset);
    try {
      let n = 0;
      while (n < buf.length) {
        const bytes = fs.readSync(fd, buf, n, buf.length - n, offset + n);
        if (!bytes) throw new Error('Billing ledger changed during budget check');
        n += bytes;
      }
    } finally { fs.closeSync(fd); }
    for (const line of buf.toString('utf8').split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const event = JSON.parse(line);
        if (!event || typeof event !== 'object' || Array.isArray(event)) throw new Error();
        if (!duplicateAttempt(seen, event) && Number.isFinite(event.usd)) known = (known ?? 0) + event.usd;
      } catch {
        cursor = null;
        throw Object.assign(new Error('BUDGET_HARD_STOP: malformed ledger entry, cannot verify spend'), { code: 'BUDGET_HARD_STOP' });
      }
    }
    cursor = { file, ino: stat.ino, birth: stat.birthtimeMs, size: stat.size, mtime: stat.mtimeMs, known, seen };
    return known;
  });
}

// This stops future dispatches. Unreported usage and outstanding requests
// cannot be bounded by an observed-spend check.
export function assertBudgetAvailable(runDir, budget) {
  if (!budget || typeof budget.totalUsd !== 'number') return { skipped: true };
  const known = readKnownSpend(runDir);
  if (known == null) return { skipped: true };
  const totals = { globalUsd: Math.round(known * 1e7) / 1e7 };
  const softUsd = budget.softUsd ?? budget.totalUsd * (budget.softRatio ?? 0.9);
  const hardUsd = budget.hardUsd ?? budget.totalUsd * (budget.hardRatio ?? 0.975);
  if (totals.globalUsd >= hardUsd) {
    const err = new Error(`BUDGET_HARD_STOP: spent $${totals.globalUsd.toFixed(4)} >= hard stop $${hardUsd.toFixed(2)} (limit $${budget.totalUsd.toFixed(2)})`);
    err.code = 'BUDGET_HARD_STOP';
    throw err;
  }
  if (totals.globalUsd >= softUsd) {
    console.warn(`[BUDGET SOFT WARNING] spent $${totals.globalUsd.toFixed(4)} >= $${softUsd.toFixed(2)} (hard stop $${hardUsd.toFixed(2)})`);
  }
  return { globalUsd: totals.globalUsd, hardUsd, remainingUsd: Math.max(0, hardUsd - totals.globalUsd) };
}
