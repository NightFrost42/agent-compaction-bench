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
  const perModelMax = Math.max(1, Math.ceil(baseConc / Math.max(1, runConfig.models.length)));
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
  const pendingQueue = jobs.map((j) => ({ ...j, retryAttempt: j.retryAttempt ?? 0 }));
  const inFlight = new Set();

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

  const countRemainingModels = () => {
    const activeSet = new Set();
    for (const [mid, activeCount] of modelActive.entries()) {
      if (activeCount > 0) activeSet.add(mid);
    }
    for (const qJob of pendingQueue) {
      const qMid = qJob.modelSpec?.id;
      if (!qMid || activeSet.has(qMid)) continue;
      if (stoppedModels.has(`${qJob.benchId}::${qMid}`)) continue;
      const qArm = qJob.armSpec?.id ?? qJob.armName;
      const qLookup = qJob.completedLookupId ?? qJob.taskId;
      const qKey = `${qJob.benchId}::${qLookup}::${qMid}::${qArm}`;
      if (qJob.retryAttempt === 0 && (completedKeys.has(qKey) || terminalFailKeys.has(qKey))) continue;
      activeSet.add(qMid);
    }
    return activeSet.size;
  };

  const countOtherModelsDemand = (targetModelId) => {
    let otherActive = 0;
    for (const [mid, activeCount] of modelActive.entries()) {
      if (mid !== targetModelId) otherActive += activeCount;
    }
    let otherPendingNonDocker = 0;
    let otherPendingDocker = 0;
    for (const qJob of pendingQueue) {
      const qMid = qJob.modelSpec?.id;
      if (!qMid || qMid === targetModelId) continue;
      if (stoppedModels.has(`${qJob.benchId}::${qMid}`)) continue;
      const qArm = qJob.armSpec?.id ?? qJob.armName;
      const qLookup = qJob.completedLookupId ?? qJob.taskId;
      const qKey = `${qJob.benchId}::${qLookup}::${qMid}::${qArm}`;
      if (qJob.retryAttempt === 0 && (completedKeys.has(qKey) || terminalFailKeys.has(qKey))) continue;
      if (runConfig.manifest?.benchmarks?.[qJob.benchId]?.requiresDocker) {
        otherPendingDocker += 1;
      } else {
        otherPendingNonDocker += 1;
      }
    }
    const availableDockerSlots = Math.max(0, maxDocker - dockerActive);
    return otherActive + otherPendingNonDocker + Math.min(availableDockerSlots, otherPendingDocker);
  };

  return await new Promise((resolve) => {
    let settled = false;

    const finishIfIdle = () => {
      if (!settled && pendingQueue.length === 0 && inFlight.size === 0) {
        settled = true;
        resolve({ globalBudgetStopped, stoppedModels: [...stoppedModels], failures, requeued });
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
            pendingQueue.push({ ...job, retryAttempt: nextAttempt });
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
      let i = 0;
      while (i < pendingQueue.length) {
        const job = pendingQueue[i];
        const armId = job.armSpec?.id ?? job.armName;
        const lookupId = job.completedLookupId ?? job.taskId;
        const modelId = job.modelSpec.id;
        const key = `${job.benchId}::${lookupId}::${modelId}::${armId}`;

        if (job.retryAttempt === 0 && completedKeys.has(key)) {
          console.log(`[SKIP CACHED] ${key}`);
          pendingQueue.splice(i, 1);
          continue;
        }
        if (job.retryAttempt === 0 && terminalFailKeys.has(key)) {
          console.log(`[SKIP TERMINAL-FAIL] ${key}`);
          pendingQueue.splice(i, 1);
          continue;
        }
        if (globalBudgetStopped || stoppedModels.has(`${job.benchId}::${modelId}`)) {
          pendingQueue.splice(i, 1);
          continue;
        }

        const maxGlobal = checkThrottleMaxGlobal();
        const isDocker = Boolean(runConfig.manifest?.benchmarks?.[job.benchId]?.requiresDocker);
        const mCur = modelActive.get(modelId) ?? 0;
        const remainingModels = countRemainingModels();
        const dynamicPerModelMax = Math.max(1, Math.ceil(maxGlobal / Math.max(1, remainingModels)));
        const otherDemand = countOtherModelsDemand(modelId);
        const effectivePerModelMax = Math.max(dynamicPerModelMax, maxGlobal - otherDemand);

        if (globalActive >= maxGlobal || mCur >= effectivePerModelMax || (isDocker && dockerActive >= maxDocker)) {
          i += 1;
          continue;
        }

        try {
          assertBudgetAvailable(runConfig.outDir, runConfig.budget);
        } catch (err) {
          if (err.code === 'BUDGET_HARD_STOP') globalBudgetStopped = true;
          stoppedModels.add(`${job.benchId}::${modelId}`);
          onBudgetStop(job, err);
          pendingQueue.splice(i, 1);
          continue;
        }

        pendingQueue.splice(i, 1);
        launchJob(job);
      }

      finishIfIdle();
    };

    pump();
  });
}
