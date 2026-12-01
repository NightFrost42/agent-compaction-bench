import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createTokenMeter, estimateToolDefsTokens } from '../adapters/base.mjs';
import { computeHeadToHeadVsBaseline, computeParetoFrontier } from '../lib/metrics.mjs';
import { generateReport } from '../lib/report.mjs';
import { classifyRetryableFailure, readLatestJobRecord, runConcurrentJobs } from '../lib/scheduler.mjs';
import { appendSyntheticTurn, runIsolatedArm } from '../lib/session-runner.mjs';
import { StandaloneSession } from '../lib/standalone-session.mjs';
import { summarizeBenchmarkRecords } from '../lib/summarize.mjs';
import { scanRepoHygiene } from '../scripts/check.mjs';

test('Block 2: scheduler FIFO queue-tail auto-retry handles exit-0 failed JSONL and blocks non-retryable failures', async () => {
  assert.equal(classifyRetryableFailure({ errorMessage: 'UPSTREAM_GATEWAY_ERROR: 502 Bad Gateway' }).retryable, true);
  assert.equal(classifyRetryableFailure({ record: { status: 'failed', errorCode: 'UPSTREAM_CONTENT_FILTER', errorMessage: 'content_filter' } }).retryable, true);
  assert.equal(classifyRetryableFailure({ record: { status: 'budget-capped', errorCode: 'BUDGET_HARD_STOP' } }).retryable, false);
  assert.equal(classifyRetryableFailure({ errorMessage: 'COMPACTION_CAPACITY_BLOCKED: threshold exceeded' }).retryable, false);
  assert.equal(classifyRetryableFailure({ record: { status: 'failed', errorMessage: 'summarization produced no text summary content' } }).retryable, false);

  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acb-fifo-retry-'));
  const resultsDir = path.join(outDir, 'results');
  fs.mkdirSync(resultsDir, { recursive: true });
  const cfgPath = path.join(outDir, 'resolved-config.json');
  fs.writeFileSync(cfgPath, '{}', 'utf8');

  const modelSpec = { id: 'm1', model: 'mock-1' };
  const armSpec = { id: 'comp-a', adapter: 'sliding-window' };
  const spawnOrder = [];
  const attemptsByTask = new Map();

  const runRes = await runConcurrentJobs({
    runConfig: {
      outDir,
      concurrency: 1,
      jobRetries: 2,
      budget: null,
      models: [modelSpec],
      manifest: { benchmarks: { B03: { requiresDocker: false } } },
    },
    configFilePath: cfgPath,
    jobs: [
      { benchId: 'B03', taskId: 't1-transient-exit0', modelSpec, armSpec, workerPath: 'w.mjs' },
      { benchId: 'B03', taskId: 't2-normal', modelSpec, armSpec, workerPath: 'w.mjs' },
      { benchId: 'B03', taskId: 't3-plugin-bug', modelSpec, armSpec, workerPath: 'w.mjs' },
    ],
    spawnFn: async ({ job }) => {
      const attempt = (attemptsByTask.get(job.taskId) ?? 0) + 1;
      attemptsByTask.set(job.taskId, attempt);
      spawnOrder.push(`${job.taskId}#${attempt}`);
      const jsonl = path.join(resultsDir, `${job.benchId}.jsonl`);
      if (job.taskId === 't1-transient-exit0' && attempt === 1) {
        // Worker catches upstream 502, writes status='failed', and exits 0 cleanly.
        fs.appendFileSync(jsonl, JSON.stringify({
          benchId: 'B03', taskId: job.taskId, modelId: 'm1', arm: 'comp-a',
          status: 'failed', errorCode: 'UPSTREAM_GATEWAY_ERROR', errorMessage: 'HTTP 502 Bad Gateway',
        }) + '\n');
        return { code: 0, stdout: '', stderr: '' };
      }
      if (job.taskId === 't3-plugin-bug') {
        fs.appendFileSync(jsonl, JSON.stringify({
          benchId: 'B03', taskId: job.taskId, modelId: 'm1', arm: 'comp-a',
          status: 'failed', errorCode: 'COMPACTION_CAPACITY_BLOCKED', errorMessage: 'summarization produced no text summary content',
        }) + '\n');
        return { code: 0, stdout: '', stderr: '' };
      }
      fs.appendFileSync(jsonl, JSON.stringify({
        benchId: 'B03', taskId: job.taskId, modelId: 'm1', arm: 'comp-a',
        status: 'completed', passed: 1, total: 1, accuracyPct: 100,
      }) + '\n');
      return { code: 0, stdout: '', stderr: '' };
    },
  });

  try {
    // FIFO tail: t1 fails -> t2 runs -> t3 fails permanently -> t1 retries & succeeds at tail!
    assert.deepEqual(spawnOrder, ['t1-transient-exit0#1', 't2-normal#1', 't3-plugin-bug#1', 't1-transient-exit0#2']);
    assert.equal(runRes.requeued.length, 1);
    assert.equal(runRes.requeued[0].taskId, 't1-transient-exit0');
    assert.equal(runRes.failures.length, 1);
    assert.equal(runRes.failures[0].taskId, 't3-plugin-bug');
    const latestT1 = readLatestJobRecord(resultsDir, { benchId: 'B03', taskId: 't1-transient-exit0', modelId: 'm1', armId: 'comp-a' });
    assert.equal(latestT1?.status, 'completed');
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true });
  }
});

test('Block 3 (Item 5): same-scale R prevents local-vs-wire < 1.0x distortion in runIsolatedArm and summarizeBenchmarkRecords', async () => {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acb-samescale-r-'));
  const compactorPath = path.join(outDir, 'shrink.mjs');
  fs.writeFileSync(compactorPath, `
export async function compact({ messages }) {
  const sys = messages.filter((m) => m.role === 'system');
  const tail = messages.slice(-1);
  return { messages: [...sys, ...tail] };
}
`, 'utf8');

  const prevEnv = process.env.ACB_SSR_KEY;
  process.env.ACB_SSR_KEY = 'sk-ssr-mock';
  let wireCall = 0;
  // Simulate open-loop encoding run where local heuristic beforeMeasure (~3500) is lower
  // than real wire input (~4800 including uncounted overhead), which previously caused R = 3500 / 4800 < 1.0x.
  const mockFetch = async (_url, init) => {
    wireCall += 1;
    const body = JSON.parse(Buffer.from(init.body).toString('utf8'));
    const inputTokens = wireCall === 1 ? 600 : 4800;
    const sse =
      `data: ${JSON.stringify({ model: body.model, choices: [{ delta: { content: 'DONE' } }] })}\n\n` +
      `data: ${JSON.stringify({ model: body.model, choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: inputTokens, completion_tokens: 10 } })}\n\n` +
      'data: [DONE]\n\n';
    return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };

  try {
    const rec = await runIsolatedArm({
      runConfig: {
        outDir,
        hostModules: null,
        effectiveWindow: 100000,
        maxTokens: 1024,
        arms: [{ id: 'shrink-algo', adapter: 'generic-fn', entry: compactorPath }],
        manifest: { benchmarks: { B05: { thresholdRatio: 0.14, retainRatio: 0.03 } } },
      },
      benchId: 'B05',
      taskId: 'open-loop-scale',
      modelSpec: {
        id: 'm1',
        model: 'gpt-4.1',
        baseUrl: 'https://mock.ssr.local/v1',
        apiKeyEnv: 'ACB_SSR_KEY',
        contextWindow: 100000,
        maxTokens: 1024,
        reasoningEffort: 'none',
        pricing: null,
      },
      armName: 'shrink-algo',
      systemPrompt: 'Sys',
      customTools: [],
      thresholdRatio: 0.14,
      retainRatio: 0.03,
      wireFetchImpl: mockFetch,
      episodeFn: async ({ session, modelSpec: mSpec, runTurn, triggerCompactionIfNeeded }) => {
        await runTurn('Step 1', { turnNum: 1, phaseName: 'chat', maxSteps: 2 });
        appendSyntheticTurn(session, {
          turn: 2,
          userText: 'HUGE LOCAL LOG '.repeat(5000),
          assistantText: 'Inspected log.',
          modelSpec: mSpec,
        });
        await triggerCompactionIfNeeded('pressure');
        await runTurn('Final verification', { turnNum: 3, phaseName: 'chat', maxSteps: 2 });
        return { passed: 1, total: 1 };
      },
    });

    assert.ok(rec.compressionRatio > 1.5, `Expected same-scale R > 1.5x, got ${rec.compressionRatio}`);
    assert.ok(rec.compressionRatioSource === 'stage1-snapshot' || rec.compressionRatioSource === 'stage2-snapshot');

    // Also verify historical mixed-scale record is repaired on replay in summarizeBenchmarkRecords
    const mixedBase = {
      benchId: 'B05', taskId: 'legacy-1', modelId: 'm1', arm: 'uncompressed',
      status: 'completed', passed: 1, total: 1, accuracyPct: 100, endToEndWallMs: 10000,
    };
    const mixedComp = {
      benchId: 'B05', taskId: 'legacy-1', modelId: 'm1', arm: 'comp-x',
      status: 'completed', passed: 1, total: 1, accuracyPct: 100,
      compactionTriggered: true,
      wireBeforeInput: 16920,
      wireAfterCompactionInput: 22677,
      compressionRatio: 0.746,
      compactionSnapshots: [{ beforeMeasure: 16920, afterMeasure: 15539, stage1Only: false }],
      endToEndWallMs: 12000,
    };
    const sum = summarizeBenchmarkRecords('B05', [mixedBase, mixedComp]);
    const fixedRec = sum.records.find((r) => r.arm === 'comp-x');
    assert.equal(fixedRec.compressionRatio, 1.089);
    assert.equal(fixedRec.compressionRatioSource, 'stage2-snapshot');
  } finally {
    if (prevEnv === undefined) delete process.env.ACB_SSR_KEY;
    else process.env.ACB_SSR_KEY = prevEnv;
    fs.rmSync(outDir, { recursive: true, force: true });
  }
});

test('Block 3 (Items 6, 7 & E2E): Section 3 unified allSamples denominator, pooled retention, total-USD aggregation, and E2E Wall deltas', () => {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acb-sec3-cost-'));
  try {
    // B01: cheap bench ($0.01 -> $0.11 = +1000% if averaged unweighted, only $0.10 diff in total!)
    const b01 = summarizeBenchmarkRecords('B01', [
      { taskId: 't1', modelId: 'm1', arm: 'uncompressed', status: 'completed', passed: 1, total: 1, accuracyPct: 100, usd: 0.01, endToEndWallMs: 10000 },
      { taskId: 't1', modelId: 'm1', arm: 'dsh-basic', status: 'completed', passed: 1, total: 1, accuracyPct: 100, usd: 0.01, compactionTriggered: true, compressionRatio: 2.0, totalCompactionWallMs: 1000, endToEndWallMs: 11000 },
      { taskId: 't1', modelId: 'm1', arm: 'plug-x', status: 'completed', passed: 1, total: 1, accuracyPct: 100, usd: 0.11, compactionTriggered: true, compressionRatio: 2.5, totalCompactionWallMs: 1200, endToEndWallMs: 12000 },
    ], { origin: 'official' });

    // B09: expensive bench ($10.00 -> $9.00) where plug-x triggers on only 1/3 tasks (100% triggered subset vs 66.7% allSamples vs 100% base).
    // Before unified allSamples denominator, Mean Macro % could invert below Attempted Retention %.
    const b09 = summarizeBenchmarkRecords('B09', [
      { taskId: 'k1', modelId: 'm1', arm: 'uncompressed', status: 'completed', passed: 1, total: 1, accuracyPct: 100, usd: 3.0, endToEndWallMs: 20000 },
      { taskId: 'k2', modelId: 'm1', arm: 'uncompressed', status: 'completed', passed: 1, total: 1, accuracyPct: 100, usd: 4.0, endToEndWallMs: 20000 },
      { taskId: 'k3', modelId: 'm1', arm: 'uncompressed', status: 'completed', passed: 0, total: 1, accuracyPct: 0, usd: 3.0, endToEndWallMs: 20000 },
      { taskId: 'k1', modelId: 'm1', arm: 'dsh-basic', status: 'completed', passed: 1, total: 1, accuracyPct: 100, usd: 3.0, compactionTriggered: true, compressionRatio: 2.0, totalCompactionWallMs: 1000, endToEndWallMs: 22000 },
      { taskId: 'k2', modelId: 'm1', arm: 'dsh-basic', status: 'completed', passed: 1, total: 1, accuracyPct: 100, usd: 4.0, compactionTriggered: true, compressionRatio: 2.0, totalCompactionWallMs: 1000, endToEndWallMs: 22000 },
      { taskId: 'k3', modelId: 'm1', arm: 'dsh-basic', status: 'completed', passed: 0, total: 1, accuracyPct: 0, usd: 3.0, compactionTriggered: true, compressionRatio: 2.0, totalCompactionWallMs: 1000, endToEndWallMs: 22000 },
      { taskId: 'k1', modelId: 'm1', arm: 'plug-x', status: 'completed', passed: 0, total: 1, accuracyPct: 0, usd: 3.0, compactionTriggered: true, compressionRatio: 3.0, totalCompactionWallMs: 1000, endToEndWallMs: 30000 },
      { taskId: 'k2', modelId: 'm1', arm: 'plug-x', status: 'completed', passed: 1, total: 1, accuracyPct: 100, usd: 3.0, compactionTriggered: false, endToEndWallMs: 30000 },
      { taskId: 'k3', modelId: 'm1', arm: 'plug-x', status: 'completed', passed: 0, total: 1, accuracyPct: 0, usd: 3.0, compactionTriggered: false, endToEndWallMs: 30000 },
    ], { origin: 'official' });

    const rep = generateReport({ outDir, benchmarks: { B01: b01, B09: b09 } });
    const rowPlug = rep.leaderboard.m1.find((r) => r.armName === 'plug-x');
    assert.ok(rowPlug);
    // Pooled Acc = (1*100 + 3*33.33)/4 = 50%, Pooled Ret vs Base ((1*100+3*66.67)/4=75%) = 66.67%
    assert.ok(Math.abs(rowPlug.meanAttemptedAccPct - 66.67) < 0.05);
    assert.equal(rowPlug.pooledAttemptedAccPct, 50);
    assert.ok(Math.abs(rowPlug.pooledAttemptedRetentionPct - 66.67) < 0.05);
    // Task-weighted E2E Wall: plug-x (1*12s + 3*30s)/4 = 25.5s vs base (1*10s + 3*20s)/4 = 17.5s -> +45.71%
    assert.equal(rowPlug.meanE2eSec, 25.5);
    assert.equal(rowPlug.e2eDeltaPct, 45.71);

    const h2h = computeHeadToHeadVsBaseline({ B01: b01, B09: b09 }, 'm1', { baselineArm: 'dsh-basic' });
    const comp = h2h.competitors[0];
    assert.equal(comp.deltas.costDeltaPct, -8.99);
    assert.ok(typeof comp.deltas.e2eDeltaSec === 'number' && comp.deltas.e2eDeltaSec > 0);
    assert.ok(typeof comp.deltas.e2eDeltaPct === 'number' && comp.deltas.e2eDeltaPct > 0);

    const md = fs.readFileSync(rep.reportMdPath, 'utf8');
    assert.match(md, /Pooled Acc %/);
    assert.match(md, /Pooled Ret\. %/);
    assert.match(md, /Macro RoM %/);
    assert.match(md, /Mean Att\. Acc %/);
    assert.match(md, /GeoMean R \(×\)/);
    assert.match(md, /Mean E2E \(s\)/);
    assert.match(md, /E2E Δ%/);
    assert.match(md, /Total Steps Δ%/);
    assert.match(md, /Δ E2E \(s \/ %\)/);
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true });
  }
});

test('Weighted Stats & 2D Epsilon-Pareto: eliminates tiny-sample inversion, +0.01x Frontier noise, crash blindspot, geoMean R & total steps skew', () => {
  // 1. 2D epsilon-dominance dead-zone (1.0% quality / 0.15x R) filters +0.01x noise & assigns Frontier roles
  const frontierRanked = computeParetoFrontier([
    { armName: 'best-q', pooledAttemptedRetentionPct: 98.0, weightedGeoMeanR: 2.50, isPartial: false },
    { armName: 'noise-01', pooledAttemptedRetentionPct: 95.0, weightedGeoMeanR: 3.10, isPartial: false },
    { armName: 'high-r', pooledAttemptedRetentionPct: 94.8, weightedGeoMeanR: 3.11, isPartial: false },
  ]);
  // `high-r` (94.8%, 3.11x) and `noise-01` (95.0%, 3.10x) are within dead-zone,
  // while `best-q` dominates neither on R; wait: verify strict epsilon dominance when a strong High-R arm dominates a 0.01x-weaker one:
  const frontierWithDominated = computeParetoFrontier([
    { armName: 'best-q', pooledAttemptedRetentionPct: 100.0, weightedGeoMeanR: 2.50, isPartial: false },
    { armName: 'high-r', pooledAttemptedRetentionPct: 95.0, weightedGeoMeanR: 3.11, isPartial: false },
    { armName: 'noisy-inferior', pooledAttemptedRetentionPct: 93.5, weightedGeoMeanR: 3.10, isPartial: false },
  ]);
  assert.equal(frontierWithDominated[0].armName, 'best-q');
  assert.equal(frontierWithDominated[0].paretoOptimal, true);
  assert.equal(frontierWithDominated[0].frontierRole, '★ Frontier (Best Quality)');
  assert.equal(frontierWithDominated[1].armName, 'high-r');
  assert.equal(frontierWithDominated[1].paretoOptimal, true);
  assert.equal(frontierWithDominated[1].frontierRole, '★ Frontier (High R)');
  assert.equal(frontierWithDominated[2].armName, 'noisy-inferior');
  assert.equal(frontierWithDominated[2].paretoOptimal, false);
  assert.ok(frontierRanked.length === 3);

  // 2. 2-task 200% small sample vs 10-task primary leaderboard + Floor 0->1 rescue + Section 4 attempted pairing & total steps & geoMean R
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acb-weighted-6-'));
  try {
    // B01 (10 tasks, 30 steps each): strong-arm scores 9/10 (90%) vs base 9/10, lucky-arm scores 7/10 (70%); dsh-basic crashes on 3 tasks (60% attempted)
    const b01Recs = [];
    for (let i = 0; i < 10; i++) {
      b01Recs.push({ taskId: `m${i}`, modelId: 'm1', arm: 'uncompressed', status: 'completed', passed: i < 9 ? 1 : 0, total: 1, accuracyPct: i < 9 ? 100 : 0, totalSteps: 30, endToEndWallMs: 10000 });
      b01Recs.push({ taskId: `m${i}`, modelId: 'm1', arm: 'dsh-basic', status: i < 3 ? 'failed' : 'completed', passed: (i >= 3 && i < 9) ? 1 : 0, total: 1, accuracyPct: (i >= 3 && i < 9) ? 100 : 0, compactionTriggered: i >= 3, compressionRatio: 2.0, totalSteps: 30, endToEndWallMs: 10000 });
      b01Recs.push({ taskId: `m${i}`, modelId: 'm1', arm: 'strong-arm', status: 'completed', passed: i < 9 ? 1 : 0, total: 1, accuracyPct: i < 9 ? 100 : 0, compactionTriggered: true, compressionRatio: 2.0, totalSteps: 27, endToEndWallMs: 11000 }); // -10% steps on 300 base steps
      b01Recs.push({ taskId: `m${i}`, modelId: 'm1', arm: 'lucky-arm', status: 'completed', passed: i < 7 ? 1 : 0, total: 1, accuracyPct: i < 7 ? 100 : 0, compactionTriggered: true, compressionRatio: 4.0, totalSteps: 30, endToEndWallMs: 11000 });
    }
    // B06 Floor (2 tasks, 3 steps each): base=0%, lucky-arm scores 2/2 (100% rescue, R=0.5x!), strong-arm scores 1/2 (50% rescue, R=2.0x)
    const b06Recs = [
      { taskId: 'f1', modelId: 'm1', arm: 'uncompressed', status: 'completed', passed: 0, total: 1, accuracyPct: 0, totalSteps: 3, endToEndWallMs: 5000 },
      { taskId: 'f2', modelId: 'm1', arm: 'uncompressed', status: 'completed', passed: 0, total: 1, accuracyPct: 0, totalSteps: 3, endToEndWallMs: 5000 },
      { taskId: 'f1', modelId: 'm1', arm: 'dsh-basic', status: 'completed', passed: 0, total: 1, accuracyPct: 0, compactionTriggered: true, compressionRatio: 2.0, totalSteps: 3, endToEndWallMs: 5000 },
      { taskId: 'f2', modelId: 'm1', arm: 'dsh-basic', status: 'failed', passed: 0, total: 1, accuracyPct: 0, totalSteps: 3, endToEndWallMs: 5000 },
      { taskId: 'f1', modelId: 'm1', arm: 'strong-arm', status: 'completed', passed: 1, total: 1, accuracyPct: 100, compactionTriggered: true, compressionRatio: 2.0, totalSteps: 5, endToEndWallMs: 6000 }, // +66% on tiny 6 steps
      { taskId: 'f2', modelId: 'm1', arm: 'strong-arm', status: 'completed', passed: 0, total: 1, accuracyPct: 0, compactionTriggered: true, compressionRatio: 2.0, totalSteps: 5, endToEndWallMs: 6000 },
      { taskId: 'f1', modelId: 'm1', arm: 'lucky-arm', status: 'completed', passed: 1, total: 1, accuracyPct: 100, compactionTriggered: true, compressionRatio: 0.5, totalSteps: 3, endToEndWallMs: 6000 },
      { taskId: 'f2', modelId: 'm1', arm: 'lucky-arm', status: 'completed', passed: 1, total: 1, accuracyPct: 100, compactionTriggered: true, compressionRatio: 0.5, totalSteps: 3, endToEndWallMs: 6000 },
    ];
    // B07 Signal (2 tasks, 3 steps each): base=50%, lucky-arm=100% (200% single-bench ratio!)
    const b07Recs = [
      { taskId: 's1', modelId: 'm1', arm: 'uncompressed', status: 'completed', passed: 1, total: 1, accuracyPct: 100, totalSteps: 3, endToEndWallMs: 5000 },
      { taskId: 's2', modelId: 'm1', arm: 'uncompressed', status: 'completed', passed: 0, total: 1, accuracyPct: 0, totalSteps: 3, endToEndWallMs: 5000 },
      { taskId: 's1', modelId: 'm1', arm: 'dsh-basic', status: 'completed', passed: 1, total: 1, accuracyPct: 100, compactionTriggered: true, compressionRatio: 2.0, totalSteps: 3, endToEndWallMs: 5000 },
      { taskId: 's2', modelId: 'm1', arm: 'dsh-basic', status: 'failed', passed: 0, total: 1, accuracyPct: 0, totalSteps: 3, endToEndWallMs: 5000 },
      { taskId: 's1', modelId: 'm1', arm: 'strong-arm', status: 'completed', passed: 1, total: 1, accuracyPct: 100, compactionTriggered: true, compressionRatio: 0.5, totalSteps: 5, endToEndWallMs: 6000 },
      { taskId: 's2', modelId: 'm1', arm: 'strong-arm', status: 'completed', passed: 1, total: 1, accuracyPct: 100, compactionTriggered: true, compressionRatio: 0.5, totalSteps: 5, endToEndWallMs: 6000 },
      { taskId: 's1', modelId: 'm1', arm: 'lucky-arm', status: 'completed', passed: 1, total: 1, accuracyPct: 100, compactionTriggered: true, compressionRatio: 0.5, totalSteps: 3, endToEndWallMs: 6000 },
      { taskId: 's2', modelId: 'm1', arm: 'lucky-arm', status: 'completed', passed: 1, total: 1, accuracyPct: 100, compactionTriggered: true, compressionRatio: 0.5, totalSteps: 3, endToEndWallMs: 6000 },
    ];

    const rep = generateReport({
      outDir,
      benchmarks: {
        B01: summarizeBenchmarkRecords('B01', b01Recs, { origin: 'official' }),
        B06: summarizeBenchmarkRecords('B06', b06Recs, { origin: 'official' }),
        B07: summarizeBenchmarkRecords('B07', b07Recs, { origin: 'official' }),
      },
    });

    const lb = rep.leaderboard.m1;
    const strongRow = lb.find((r) => r.armName === 'strong-arm');
    const luckyRow = lb.find((r) => r.armName === 'lucky-arm');
    // Strong-arm has higher pooled accuracy (12/14 vs 11/14) so ranks ABOVE lucky-arm despite B07 200% ratio!
    assert.equal(lb[0].armName, 'strong-arm');
    assert.ok(strongRow.pooledAttemptedRetentionPct > luckyRow.pooledAttemptedRetentionPct);
    // Floor 0->1 rescues included without NaN/Infinity; macroRatioOfMeansPct also favors strong-arm (80% vs 90%? wait: strong= (90+50+100)/3=80 vs lucky=(70+100+100)/3=90, whereas pooled weights 10 tasks properly!)
    assert.ok(Number.isFinite(strongRow.macroRatioOfMeansPct));
    // Weighted geoMean R on strong-arm: 12 tasks @ 2.0x + 2 tasks @ 0.5x = exp((12*ln(2)+2*ln(0.5))/14) ~ 1.64x (NOT unweighted arithmetic 1.50x)
    assert.equal(strongRow.weightedGeoMeanR, 1.64);
    // Total Steps Δ% on strong-arm: (10*27 + 2*5 + 2*5) = 290 vs base (10*30 + 2*3 + 2*3) = 312 => -7.05% (tiny +66% on B06/B07 doesn't make total positive!)
    assert.equal(strongRow.totalStepsDeltaPct, -7.05);

    // Section 4 Head-to-Head includes dsh-basic crashed tasks as 0 -> strong-arm net W-T-L > 0 AND ΔAcc > 0
    const h2hStrong = rep.vsDshBasic.m1.competitors.find((c) => c.armName === 'strong-arm');
    assert.equal(h2hStrong.pairedTaskCount, 14);
    assert.ok(h2hStrong.taskRecord.win > h2hStrong.taskRecord.loss);
    assert.ok(h2hStrong.deltas.accuracyPp > 0, `Expected positive task-weighted ΔAcc, got ${h2hStrong.deltas.accuracyPp}`);
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true });
  }
});

test('Block 3 (Item 8): createTokenMeter accounts for header tool schema tokens when present and adds 0 when absent', () => {
  const tools = [{ name: 'inspect_db', description: 'Run read-only query', parameters: { type: 'object', properties: { sql: { type: 'string' } } } }];
  assert.ok(estimateToolDefsTokens(tools) > 10);
  assert.equal(estimateToolDefsTokens([]), 0);

  const sWithTools = StandaloneSession.create('s-tools');
  sWithTools.append('request/header', { header: { config: { model: 'gpt-4.1' }, tools }, reason: 'initial' });
  sWithTools.append('user/message', { id: 'u1', role: 'user', content: [{ type: 'text', text: 'Hello' }] }, { surfaceOp: 'append' });

  const sNoTools = StandaloneSession.create('s-notools');
  sNoTools.append('request/header', { header: { config: { model: 'gpt-4.1' } }, reason: 'initial' });
  sNoTools.append('user/message', { id: 'u1', role: 'user', content: [{ type: 'text', text: 'Hello' }] }, { surfaceOp: 'append' });

  const meter = createTokenMeter();
  const mWith = meter.measure(sWithTools);
  const mWithout = meter.measure(sNoTools);
  assert.equal(mWithout.toolsTokens, 0);
  assert.equal(mWithout.totalTokens, mWithout.surfaceTokens);
  assert.ok(mWith.toolsTokens > 10);
  assert.equal(mWith.totalTokens, mWith.surfaceTokens + mWith.toolsTokens);
});

test('Block 1 (Hygiene Gate): scanRepoHygiene flags forbidden literals in temp repo and passes with 0 violations on workspace', () => {
  const repoScan = scanRepoHygiene();
  assert.ok(repoScan.scannedCount >= 40);
  assert.deepEqual(repoScan.violations, []);

  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'acb-hygiene-gate-'));
  try {
    const leakedPlugin = ['compaction-', 'weave'].join('');
    const leakedModel = ['gpt-6.1-', 'sol'].join('');
    const leakedPath = ['C:\\Users\\', 'devuser\\secret'].join('');
    fs.writeFileSync(path.join(tmpRepo, 'bad.mjs'), `const x = "${leakedPlugin}";\nconst y = "${leakedModel}";\nconst z = "${leakedPath}";\n`, 'utf8');
    // Ignored local scratch file should be skipped by hygiene scanner
    fs.writeFileSync(path.join(tmpRepo, 'bench.config.json'), `{"entry":"${leakedPath}"}\n`, 'utf8');

    const res = scanRepoHygiene(tmpRepo);
    assert.equal(res.scannedCount, 1);
    assert.equal(res.violations.length, 3);
    assert.deepEqual(res.violations.map((v) => v.rule), ['downstream-plugin-name', 'private-model-slug', 'personal-absolute-path']);
  } finally {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }
});
