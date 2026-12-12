import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { assertBudgetAvailable } from './billing.mjs';

export function spawnWorkerProcess({ workerPath, args, cwd }) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [workerPath, ...args], {
      cwd,
      env: { ...process.env },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => {
      const s = d.toString();
      stdout += s;
      process.stdout.write(s);
    });
    child.stderr.on('data', (d) => {
      const s = d.toString();
      stderr += s;
      process.stderr.write(s);
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve({ code, stdout, stderr });
      else reject(Object.assign(new Error(`Worker exited with code ${code}: ${stderr.slice(-400)}`), { code, stdout, stderr }));
    });
  });
}

function readMatchingJobRecords(resultsDir, { benchId, taskId, lookupId, modelId, armId }, start = 0) {
  const jsonlPath = path.join(resultsDir, `${benchId}.jsonl`);
  if (!fs.existsSync(jsonlPath)) return [];
  const targetId = String(lookupId ?? taskId);
  const matches = [];
  const fd = fs.openSync(jsonlPath, 'r');
  let data;
  try {
    const bytes = fs.fstatSync(fd).size - start;
    if (bytes <= 0) return [];
    const buf = Buffer.allocUnsafe(bytes);
    let n = 0;
    while (n < bytes) {
      const read = fs.readSync(fd, buf, n, bytes - n, start + n);
      if (!read) break;
      n += read;
    }
    data = buf.toString('utf8', 0, n);
  } finally {
    fs.closeSync(fd);
  }
  for (const line of data.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const rec = JSON.parse(line);
      const recModel = String(rec.modelId ?? rec.model ?? '');
      if (targetId === String(rec.taskId ?? '') && recModel === String(modelId) && String(rec.arm ?? '') === String(armId)) {
        matches.push(rec);
      }
    } catch {}
  }
  return matches;
}

/**
 * Return the latest persisted JSONL record for `(taskId/lookupId, modelId, armId)` in `<resultsDir>/<benchId>.jsonl`.
 */
export function readLatestJobRecord(resultsDir, query) {
  const matches = readMatchingJobRecords(resultsDir, query);
  return matches.length > 0 ? matches[matches.length - 1] : null;
}

export const DETERMINISTIC_NON_TRANSIENT_FAILURE_RE =
  /CONTEXT_LENGTH_EXCEEDED|STRICT_WINDOW_EXCEEDED|COMPACTION_CAPACITY_BLOCKED|THRESHOLD_ALIGNMENT_ERROR|PLUGIN_COEXISTENCE_FORBIDDEN|COMPACTION_INVALID_BUDGET|COMPACTION_ZERO_BUDGET|NO_DSH_CONFLICT|SUMMARY_ALL_FAILED|summarization produced no text summary content|compaction still above threshold|summary is not smaller/i;

const NON_RETRYABLE_RE = new RegExp(
  `BUDGET_HARD_STOP|${DETERMINISTIC_NON_TRANSIENT_FAILURE_RE.source}`,
  'i',
);

const TRANSIENT_UPSTREAM_RE = /UPSTREAM_GATEWAY_ERROR|UPSTREAM_CONTENT_FILTER|RATE_LIMIT|SERVER_ERROR|\bSERVER\b|TIMEOUT|TRANSPORT|\b(?:429|502|503|504)\b|ECONNRESET|ETIMEDOUT|ECONNREFUSED|EPIPE|UND_ERR_|fetch failed|socket hang up|content_filter|gateway timeout|bad gateway|service unavailable|rate limit|overloaded|connection lost|stream error|INTERNAL_ERROR|received from peer|could not be completed|please retry|try again(?: later)?|contact support/i;

const TRANSIENT_OR_ABORT_RE = new RegExp(`${TRANSIENT_UPSTREAM_RE.source}|\\bABORTED\\b`, 'i');

/**
 * Determine whether a persisted latest job record represents a deterministic, non-transient failure
 * that `--resume` should skip by default unless `--retry-failed` is passed.
 * Strictly excludes `budget-capped` / `BUDGET_HARD_STOP` and all transient upstream/network/timeout/abort errors.
 */
export function isDeterministicNonTransientFailure(record) {
  if (!record || record.status !== 'failed') return false;
  const combined = `${record.errorCode ?? ''} ${record.errorMessage ?? ''}`.trim();
  if (/BUDGET_HARD_STOP/i.test(combined)) return false;
  if (DETERMINISTIC_NON_TRANSIENT_FAILURE_RE.test(combined)) return true;
  if (TRANSIENT_OR_ABORT_RE.test(combined)) return false;
  if (Number(record.hardWindowRejectCount ?? 0) > 0) return true;
  return false;
}

/**
 * Classify whether a failed worker execution should be requeued to the FIFO tail.
 * Budget stops and plugin/baseline logic bugs are strictly non-retryable.
 */
export function classifyRetryableFailure({ errorMessage = '', record = null } = {}) {
  if (record?.status === 'budget-capped') {
    return { retryable: false, reason: 'budget-capped' };
  }
  const combined = `${record?.errorCode ?? ''} ${record?.errorMessage ?? ''} ${errorMessage ?? ''}`.trim();
  if (NON_RETRYABLE_RE.test(combined)) {
    return { retryable: false, reason: 'non-retryable-logic-or-budget' };
  }
  if (TRANSIENT_UPSTREAM_RE.test(combined)) {
    return { retryable: true, reason: 'transient-upstream' };
  }
  return { retryable: false, reason: 'non-transient' };
}

/**
 * Controlled concurrent FIFO benchmark job scheduler with queue-tail auto-retry (`--job-retries`).
 * - Defaults to concurrency=2 (supports up to 64); caps each model pool to `max(1, ceil(concurrency / models.length))`
 *   while both models have work, and dynamically steals freed slots up to `maxGlobal` as another model drains (Docker capped at 4).
 * - Polls `<runDir>/rate-limit-signal.json`: smoothly halves concurrency for 15s when `baseConc >= 8`
 *   (min 2), or falls back to 1 for 30s at lower concurrency.
 * - Checks both worker exit status and newly appended `<results>/<benchId>.jsonl` record status:
 *   transient upstream failures are appended to the FIFO queue tail so other jobs run before retrying.
 */
export async function runConcurrentJobs({
  runConfig,
  configFilePath,
  jobs, // [{ benchId, taskId, modelSpec, armName?, armSpec?, workerPath, extraArgs }]
  completedKeys = new Set(),
  terminalFailKeys = new Set(),
  onBudgetStop = () => {},
  spawnFn = spawnWorkerProcess,
}) {
  const baseConc = Math.max(1, Math.min(64, runConfig.concurrency ?? 2));
  const dockerCapRaw = Number(runConfig.dockerConcurrency ?? 4);
  const dockerCap = Number.isInteger(dockerCapRaw) ? Math.max(1, Math.min(16, dockerCapRaw)) : 4;
  const maxDocker = Math.min(baseConc, dockerCap);
  const rawRetries = Number(runConfig.jobRetries ?? 2);
  const maxRetries = Number.isInteger(rawRetries) ? Math.max(0, Math.min(5, rawRetries)) : 2;
  const rateSignalPath = path.join(runConfig.outDir, 'rate-limit-signal.json');
  const resultsDir = path.join(runConfig.outDir, 'results');

  const stoppedModels = new Set();
  const failures = [];
  const requeued = [];
  let globalBudgetStopped = false;

  let globalActive = 0;
  let dockerActive = 0;
  const modelActive = new Map(runConfig.models.map((m) => [m.id, 0]));
  // Compare just the oldest runnable job in each queue. Retry order is
  // global FIFO, and a blocked Docker job cannot block a CPU-only job.
  const queues = new Map();
  const inFlight = new Set();
  const queueWaitMs = [];
  let next = 0, pending = 0, peakActive = 0, peakDocker = 0, schedulerMs = 0, pumps = 0;
  const dockerJob = job => Boolean(runConfig.manifest?.benchmarks?.[job.benchId]?.requiresDocker);
  function enqueue(job) {
    const modelId = job.modelSpec.id;
    const docker = dockerJob(job);
    const key = JSON.stringify([modelId, docker]);
    if (!queues.has(key)) queues.set(key, { modelId, docker, entries: [], head: 0 });
    queues.get(key).entries.push({ job, order: next++, queuedAt: performance.now() });
    pending++;
  }
  for (const job of jobs) {
    const key = [job.benchId, job.completedLookupId ?? job.taskId, job.modelSpec.id, job.armSpec?.id ?? job.armName].join('::');
    if (!job.retryAttempt && (completedKeys.has(key) || terminalFailKeys.has(key))) {
      console.log((completedKeys.has(key) ? '[SKIP CACHED] ' : '[SKIP TERMINAL-FAIL] ') + key);
    } else enqueue({ ...job, retryAttempt: job.retryAttempt ?? 0 });
  }

  const checkThrottleMaxGlobal = () => {
    try {
      if (fs.existsSync(rateSignalPath)) {
        const sig = JSON.parse(fs.readFileSync(rateSignalPath, 'utf8'));
        const throttleWindowMs = baseConc >= 8 ? 15000 : 30000;
        if (Date.now() - Number(sig.at ?? 0) < throttleWindowMs) {
          return baseConc >= 8 ? Math.max(2, Math.floor(baseConc / 2)) : 1;
        }
      }
    } catch {}
    return baseConc;
  };

  function takeNext(maxGlobal) {
    const remaining = new Set([...modelActive].filter(([, n]) => n).map(([id]) => id));
    const counts = new Map();
    let docker = 0, normal = 0;
    for (const q of queues.values()) {
      while (q.head < q.entries.length && stoppedModels.has(q.entries[q.head].job.benchId + '::' + q.modelId)) {
        q.head++;
        pending--;
      }
      const n = q.entries.length - q.head;
      if (!n) continue;
      remaining.add(q.modelId);
      if (!counts.has(q.modelId)) counts.set(q.modelId, { normal: 0, docker: 0 });
      if (q.docker) { counts.get(q.modelId).docker += n; docker += n; }
      else { counts.get(q.modelId).normal += n; normal += n; }
    }
    const fair = Math.max(1, Math.ceil(maxGlobal / Math.max(1, remaining.size)));
    let chosen;
    for (const q of queues.values()) {
      if (q.head >= q.entries.length || (q.docker && dockerActive >= maxDocker)) continue;
      const active = modelActive.get(q.modelId) ?? 0;
      const mine = counts.get(q.modelId);
      const other = globalActive - active + normal - mine.normal + Math.min(maxDocker - dockerActive, docker - mine.docker);
      if (active >= Math.max(fair, maxGlobal - other)) continue;
      if (!chosen || q.entries[q.head].order < chosen.entries[chosen.head].order) chosen = q;
    }
    if (!chosen) return null;
    pending--;
    return chosen.entries[chosen.head++];
  }

  return await new Promise((resolve) => {
    let settled = false;

    const finishIfIdle = () => {
      if (!settled && pending === 0 && inFlight.size === 0) {
        settled = true;
        queueWaitMs.sort((a, b) => a - b);
        const percentile = p => queueWaitMs[Math.ceil(p * queueWaitMs.length) - 1] ?? null;
        const diagnostics = {
          launches: queueWaitMs.length, retries: requeued.length, peakActive, peakDocker, pumps,
          schedulerMs: Math.round(schedulerMs * 100) / 100,
          queueWaitMs: { p50: percentile(0.5), p95: percentile(0.95) },
        };
        resolve({ globalBudgetStopped, stoppedModels: [...stoppedModels], failures, requeued, diagnostics });
      }
    };

    const launchJob = (job) => {
      const armId = job.armSpec?.id ?? job.armName;
      const lookupId = job.completedLookupId ?? job.taskId;
      const modelId = job.modelSpec.id;
      const key = `${job.benchId}::${lookupId}::${modelId}::${armId}`;
      const isDocker = Boolean(runConfig.manifest?.benchmarks?.[job.benchId]?.requiresDocker);

      globalActive += 1;
      modelActive.set(modelId, (modelActive.get(modelId) ?? 0) + 1);
      if (isDocker) dockerActive += 1;

      const args = [
        '--config-file', configFilePath,
        '--task', String(job.taskId),
        '--model-id', modelId,
        '--arm', armId,
        ...(job.extraArgs ?? []),
      ];
      const attemptTag = job.retryAttempt > 0 ? ` (retry ${job.retryAttempt}/${maxRetries})` : '';
      console.log(`[SPAWN] ${job.benchId} | ${job.taskId} | ${modelId} | ${armId}${attemptTag}`);

      const file = path.join(resultsDir, `${job.benchId}.jsonl`);
      const startOffset = fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0;

      const p = (async () => {
        let spawnErr = null;
        let exit;
        try {
          exit = await spawnFn({ workerPath: job.workerPath, args, cwd: runConfig.outDir, job });
        } catch (err) {
          spawnErr = err;
        }

        const postMatches = readMatchingJobRecords(resultsDir, {
          benchId: job.benchId,
          taskId: job.taskId,
          lookupId,
          modelId,
          armId,
        }, startOffset);
        const appendedRecord = postMatches.at(-1);
        if (!spawnErr && exit?.code === 0 && !appendedRecord) {
          spawnErr = Object.assign(new Error('WORKER_NO_RESULT: successful exit without matching task record'),
            { code: 'WORKER_NO_RESULT' });
        }
        const recordFailed = appendedRecord?.status === 'failed' || appendedRecord?.status === 'budget-capped';

        if (spawnErr || recordFailed) {
          const msg = spawnErr?.message
            ?? appendedRecord?.errorMessage
            ?? appendedRecord?.errorCode
            ?? String(spawnErr ?? 'Worker recorded failed status');
          const cls = classifyRetryableFailure({ errorMessage: msg, record: appendedRecord });
          if (
            cls.retryable &&
            (job.retryAttempt ?? 0) < maxRetries &&
            !globalBudgetStopped &&
            !stoppedModels.has(`${job.benchId}::${modelId}`)
          ) {
            const nextAttempt = (job.retryAttempt ?? 0) + 1;
            console.warn(`[REQUEUE] ${job.benchId} | ${job.taskId} | ${modelId} | ${armId} (retry ${nextAttempt}/${maxRetries} -> tail): ${msg}`);
            requeued.push({
              benchId: job.benchId,
              taskId: lookupId,
              modelId,
              armName: armId,
              retryAttempt: nextAttempt,
              errorCode: appendedRecord?.errorCode ?? null,
              error: msg,
            });
            enqueue({ ...job, retryAttempt: nextAttempt });
          } else {
            console.error(`[WORKER FAILED] ${key}: ${msg}`);
            failures.push({
              benchId: job.benchId,
              taskId: lookupId,
              modelId,
              armName: armId,
              retryAttempt: job.retryAttempt ?? 0,
              errorCode: appendedRecord?.errorCode ?? spawnErr?.code ?? null,
              error: msg,
            });
          }
        }
      })().finally(() => {
        globalActive -= 1;
        modelActive.set(modelId, Math.max(0, (modelActive.get(modelId) ?? 1) - 1));
        if (isDocker) dockerActive -= 1;
        inFlight.delete(p);
        pump();
      });

      inFlight.add(p);
    };

    const pump = () => {
      if (settled) return;
      const start = performance.now();
      pumps++;
      const maxGlobal = checkThrottleMaxGlobal();
      let checked = false;
      while (pending && globalActive < maxGlobal) {
        if (globalBudgetStopped) { pending = 0; break; }
        const entry = takeNext(maxGlobal);
        if (!entry) break;
        const { job, queuedAt } = entry;
        // The wire still atomically reserves each physical attempt.
        if (!checked && runConfig.budget) {
          try {
            assertBudgetAvailable(runConfig.outDir, runConfig.budget);
            checked = true;
          } catch (err) {
            if (err.code === 'BUDGET_HARD_STOP') globalBudgetStopped = true;
            stoppedModels.add(job.benchId + '::' + job.modelSpec.id);
            onBudgetStop(job, err);
            continue;
          }
        }
        queueWaitMs.push(Math.round(performance.now() - queuedAt));
        launchJob(job);
        peakActive = Math.max(peakActive, globalActive);
        peakDocker = Math.max(peakDocker, dockerActive);
      }
      schedulerMs += performance.now() - start;
      finishIfIdle();
    };

    pump();
  });
}
