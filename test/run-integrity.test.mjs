import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { assertReadOnlyOutput, assertResumeCompatible, experimentIdentity } from '../lib/run-integrity.mjs';
import { buildPricingSpec, computeUsd } from '../lib/config.mjs';
import { normUsage, createOpenAiWire, toDisjointStreamUsage } from '../lib/openai-wire.mjs';
import { readBillingEvents, aggregateBillingEvents, assertBudgetAvailable, recordBillingEvent } from '../lib/billing.mjs';
import { buildPreflightPlan } from '../lib/preflight.mjs';
import { exactAnswerMatch, validJudgeResult, scoreB12JudgeResult } from '../lib/dataset-utils.mjs';
import { cacheSegments, pairedQuality, sourceEvidence, snapshotCounters, taskDiagnostics, usageTimeline, usageTotals } from '../lib/diagnostics.mjs';
import { loadDedupRecords, summarizeResultsDir } from '../lib/summarize.mjs';
import { generateReport } from '../lib/report.mjs';
import { runConcurrentJobs } from '../lib/scheduler.mjs';
import { loadResumeSkipState } from '../lib/session-runner.mjs';
import { assertThresholdAlignment } from '../adapters/base.mjs';

const temp = t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acb-integrity-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const writeRows = (file, rows) => fs.writeFileSync(file, rows.map(r => JSON.stringify(r)).join('\n') + '\n');
const row = (arm, taskId, extra = {}) => ({
  benchId: 'B01', arm, taskId, modelId: 'm', status: 'completed', accuracyPct: 100,
  totalInputTokens: 100, endToEndWallMs: 1000, ...extra,
});
const pricing = buildPricingSpec({ inputPer1M: 1, cachedPer1M: 0.1, cacheWritePer1M: 2, outputPer1M: 2 });

test('budget preflight blocks missing rates and the ledger cursor follows append, truncation and damage', t => {
  const dir = temp(t);
  const budget = { totalUsd: 1 };
  const plan = buildPreflightPlan({
    runConfig: { cacheDir: dir, benchmarks: ['B01'], arms: [{ id: 'a' }], models: [{ id: 'm', pricing }], judge: { id: 'j' }, budget },
    manifest: { benchmarks: { B01: {} } }, samplingMap: { B01: { taskIds: ['sample'] } },
  });
  assert.ok(plan.blockers.some(b => b.kind === 'pricing'));
  for (let i = 1; i <= 4; i++) {
    recordBillingEvent(dir, { taskId: '测试', usd: 0.2 });
    assert.equal(assertBudgetAvailable(dir, budget).globalUsd, aggregateBillingEvents(readBillingEvents(dir)).globalUsd);
  }
  recordBillingEvent(dir, { usd: 0.2 });
  assert.throws(() => assertBudgetAvailable(dir, budget), /BUDGET_HARD_STOP/);
  const file = path.join(dir, 'billing-events.jsonl');
  writeRows(file, [{ usd: 0.1 }]);
  assert.equal(assertBudgetAvailable(dir, budget).globalUsd, 0.1);
  fs.appendFileSync(file, 'broken\n');
  assert.throws(() => assertBudgetAvailable(dir, budget), /malformed ledger/);
  assert.equal(aggregateBillingEvents(readBillingEvents(dir)).malformedEvents, 1);
});

test('synthetic-only custom weights keep the main report with no empty official ranking', t => {
  const dir = temp(t);
  for (const id of ['B01', 'B04']) {
    writeRows(path.join(dir, id + '.jsonl'), [row('uncompressed', 'a', { benchId: id }), row('a', 'a', { benchId: id })]);
  }
  const benchmarks = summarizeResultsDir({ resultsDir: dir, manifest: {
    benchmarks: { B01: { origin: 'official' }, B04: { origin: 'synthetic' } },
  } });
  const out = generateReport({ benchmarks, noDsh: true, weights: 'B04:1', outDir: path.join(dir, 'out') });
  assert.match(fs.readFileSync(out.reportPath, 'utf8'), /Official split omitted/);
  const summary = JSON.parse(fs.readFileSync(out.summaryPath, 'utf8'));
  assert.equal(summary.leaderboardOfficialOnly, null);
  assert.equal(summary.leaderboard.m[0].weightingMode, 'custom');
});

test('inclusive, disjoint, cold, invalid and absent usage remain distinguishable', () => {
  const raw = { input_tokens: 1000, cache_read_input_tokens: 9000, cache_creation_input_tokens: 500, output_tokens: 10 };
  const usage = normUsage(raw);
  assert.equal(usage.inputTokens, 10500);
  assert.equal(usage.cacheHitRate, 0.8571);
  assert.equal(computeUsd(usage, pricing), 0.00292);
  assert.deepEqual(normUsage(null, toDisjointStreamUsage(raw)), usage);
  const warm = normUsage({ input_tokens: 10500, input_tokens_details: { cached_tokens: 9000, cache_write_tokens: 500 }, output_tokens: 10 });
  assert.deepEqual(warm, usage);
  assert.equal(normUsage({ ...raw, input_tokens: 20000 }).inputTokens, 29500);
  const missing = normUsage({ prompt_tokens: 200, completion_tokens: 0 });
  assert.equal(missing.cacheHitRate, null);
  assert.equal(missing.cachedInputTokens, null);
  assert.equal(normUsage({ prompt_tokens: 200, prompt_cache_hit_tokens: 0 }).cacheHitRate, 0);
  assert.equal(computeUsd(normUsage(null), pricing), null);
  const invalid = normUsage({ prompt_tokens: 10, completion_tokens: 0, cached_tokens: 11 });
  assert.equal(invalid.cacheHitRate, null);
  assert.equal(computeUsd(invalid, pricing), null);
  assert.equal(buildPricingSpec({ inputPer1M: 1, outputPer1M: 2 }).cachedPer1M, 1);
  assert.throws(() => buildPricingSpec({ inputPer1M: 1 }), /Pricing/);
  assert.throws(() => buildPricingSpec({ inputPer1M: 1, outputPer1M: -1 }), /Pricing/);
});

test('wire bills every physical retry without double counting logical calls or logging content', async t => {
  const runDir = temp(t);
  let i = 0;
  const wire = createOpenAiWire({
    runDir, benchId: 'B01', taskId: 't1', armName: 'a', apiKey: 'fake', gatewayRetryDelaysMs: [0, 0],
    modelSpec: { id: 'm', model: 'mock', baseUrl: 'https://example.invalid', pricing },
    fetchImpl: async () => {
      const failed = ++i < 3;
      return new Response(JSON.stringify({
        ...(failed ? { error: { message: 'DO_NOT_RECORD' } } : { choices: [] }),
        ...(i === 1 ? {} : { usage: { prompt_tokens: 1000, completion_tokens: 0, cached_tokens: 0 } }),
      }), { status: failed ? 502 : 200, headers: { 'content-type': 'application/json' } });
    },
  });
  t.after(() => wire.close());
  wire.setGeneration(3);
  wire.setTurnIndex(7);
  await wire.dispatch({ body: JSON.stringify({ model: 'mock', messages: [] }) });
  const events = readBillingEvents(runDir);
  assert.equal(wire.wireCalls.length, 1);
  assert.equal(events.length, 3);
  assert.equal(new Set(events.map(e => e.requestId)).size, 1);
  assert.deepEqual(events.map(e => e.attempt), [1, 2, 3]);
  assert.deepEqual(events.map(e => e.cachedInputTokens), [null, 0, 0]);
  assert.deepEqual(events.map(e => e.cacheReadCreditUsd), [null, 0, 0]);
  assert.equal(JSON.stringify(events).includes('DO_NOT_RECORD'), false);
  const totals = aggregateBillingEvents(events);
  assert.equal(totals.globalUsd, 0.002);
  assert.equal(totals.unpricedRequests, 1);
  assert.equal(totals.byBench.B01.byModel.m.byArm.a.retries, 2);
  assert.equal(usageTotals(events).inputTokens, null);
  assert.equal(usageTotals(events).cacheHitPct, null);
  assert.equal(usageTimeline(events)[0].postTurn, 1);
});

test('local hard rejects record estimates outside the provider ledger', async t => {
  const runDir = temp(t);
  const wire = createOpenAiWire({
    runDir, benchId: 'B01', taskId: 'a', armName: 'a', apiKey: 'fake', strictWindowLimit: 100,
    modelSpec: { id: 'm', model: 'mock', baseUrl: 'https://example.invalid', pricing },
    fetchImpl: () => { throw new Error('Unexpected transport'); }, gatewayRetryDelaysMs: [],
  });
  t.after(() => wire.close());
  await wire.dispatch({ body: JSON.stringify({ model: 'mock', messages: [{ role: 'user', content: 'a'.repeat(10000) }] }) });
  assert.ok(wire.wireCalls[0].estimatedInputTokens > 100);
  assert.equal(wire.wireCalls[0].usage.inputTokens, null);
  assert.deepEqual(readBillingEvents(runDir), []);
});

test('phase timeline counts turns once across tool steps and resets at a new compaction', () => {
  const event = (generation, turnIndex, phase) => ({ generation, turnIndex, phase, inputTokens: 10, cachedInputTokens: 2, outputTokens: 3, usd: 1 });
  const timeline = usageTimeline([event(0, 1, 'chat'), event(0, 2, 'compaction'),
    event(1, 2, 'after-R1'), event(1, 2, 'after-R1'), event(1, 3, 'after-R1'),
    event(1, 3, 'compaction'), event(2, 3, 'chat'), event(2, null, 'chat')]);
  assert.deepEqual(timeline.map(s => s.postTurn), [null, null, 1, 2, null, 1, null]);
  assert.equal(timeline[2].nonReadInputTokens, 16);
  assert.equal(timeline[2].knownUsd, 2);
  assert.equal(timeline.at(-1).phase, 'unattributed');
  const [first, second] = cacheSegments(timeline, 2);
  assert.equal(first.turns.at(-1).cumulativePostUsd, 3);
  assert.equal(second.turns[0].cumulativePostUsd, 1);
  assert.equal(first.recoveredAtTurn, 1);
  timeline[2].cacheHitPct = null;
  timeline[2].unpriced = 1;
  const incomplete = cacheSegments(timeline, 2)[0];
  assert.equal(incomplete.recoveredAtTurn, null);
  assert.equal(incomplete.turns[1].cumulativePostUsd, null);
});

test('resume checks dataset, question, model, window, and existing arm content but allows adding an arm', t => {
  const dir = temp(t);
  const entry = path.join(dir, 'algorithm.mjs');
  const data = path.join(dir, 'sample.txt');
  fs.writeFileSync(entry, 'export default 0');
  fs.writeFileSync(data, 'old');
  const cfg = { models: [{ id: 'm' }], benchmarks: ['B01'], manifest: { benchmarks: { B01: {} } },
    arms: [{ id: 'a', entry }], effectiveWindow: 40000 };
  const identity = (overrides = {}, id = 'q') => experimentIdentity({ ...cfg, ...overrides }, { B01: { taskIds: [id], seed: 17 } }, { B01: [data] });
  const old = identity();
  fs.mkdirSync(path.join(dir, 'results'));
  fs.writeFileSync(path.join(dir, 'results', 'B01.jsonl'), '{}\n');
  assert.throws(() => assertResumeCompatible(dir, old, true), /RESUME_MISMATCH/);
  fs.writeFileSync(path.join(dir, 'resolved-config.json'), JSON.stringify({ experimentIdentity: old }));
  assert.throws(() => assertResumeCompatible(dir, old, false), /RUN_EXISTS/);
  assertResumeCompatible(dir, identity({ arms: [...cfg.arms, { id: 'b' }] }), true);
  for (const changed of [identity({ effectiveWindow: 41000 }), identity({ models: [{ id: 'n' }] }), identity({}, 'new')]) {
    assert.throws(() => assertResumeCompatible(dir, changed, true), /RESUME_MISMATCH/);
  }
  fs.writeFileSync(entry, 'export default 1');
  assert.throws(() => assertResumeCompatible(dir, identity(), true), /RESUME_MISMATCH/);
  fs.writeFileSync(entry, 'export default 0');
  fs.writeFileSync(data, 'new');
  assert.throws(() => assertResumeCompatible(dir, identity(), true), /RESUME_MISMATCH/);
});

test('report output guard follows directory aliases and non-existing descendants', t => {
  const dir = temp(t);
  const source = path.join(dir, 'results');
  const alias = path.join(dir, 'linked');
  fs.mkdirSync(source);
  try {
    fs.symlinkSync(source, alias, process.platform === 'win32' ? 'junction' : 'dir');
  } catch (err) {
    if (err.code !== 'EPERM') throw err;
    // Some Windows sandboxes disallow junction creation. Still exercise canonicalization.
    fs.mkdirSync(alias);
    const real = fs.realpathSync;
    t.mock.method(fs, 'realpathSync', p => real(p === alias ? source : p));
    t.diagnostic('Directory link permission unavailable, simulated realpath alias');
  }
  assert.throws(() => assertReadOnlyOutput(source, source), /READ_ONLY_RESULTS/);
  assert.throws(() => assertReadOnlyOutput(source, path.join(alias, 'nested')), /READ_ONLY_RESULTS/);
  assertReadOnlyOutput(source, path.join(dir, 'results-copy'));
});

test('rejects malformed verdicts, truthy strings and inexact negated or unit-altered answers', () => {
  assert.equal(exactAnswerMatch('No, 10 s', '10 s'), false);
  assert.equal(exactAnswerMatch('10 ms', '10 s'), false);
  assert.equal(exactAnswerMatch(' 10  s ', '10 s'), true);
  assert.equal(validJudgeResult('B11', { correct: 'false' }), false);
  assert.equal(validJudgeResult('B14', { correct: false }), true);
  const results = [{ idx: 2, passed: false }, { idx: 1, passed: true }];
  assert.ok(validJudgeResult('B02', { results }, 2));
  assert.equal(validJudgeResult('B02', { results: [results[0], results[0]] }, 2), false);
  assert.throws(() => scoreB12JudgeResult({ parsed: { score_pct: 100 }, reqTotal: 2 }), /INVALID_JUDGE_RESULT/);
});

test('missing, invalid verdicts, malformed lines, failed attempts and later completions stay separate', t => {
  const dir = temp(t);
  const file = path.join(dir, 'B01.jsonl');
  writeRows(file, [row('uncompressed', 'a'), row('uncompressed', 'b'), row('uncompressed', 'c'),
    row('a', 'a', { status: 'failed', usd: 0.2 }), row('a', 'a', { usd: 0.1, totalInputTokens: 70 }),
    row('a', 'b', { status: 'failed', errorCode: 'INVALID_JUDGE_RESULT' }),
    row('a', 'c', { accuracyPct: 'bad' }), row('a', 'outside')]);
  fs.appendFileSync(file, 'bad line\n');
  const rows = loadDedupRecords(file);
  const selected = rows.find(r => r.arm === 'a' && r.taskId === 'a');
  assert.equal(selected.attemptCount, 2);
  assert.ok(Math.abs(selected.attemptedUsd - 0.3) < 1e-7);
  assert.equal(selected.usd, 0.1);
  assert.equal(loadResumeSkipState(dir, ['B01']).completedKeys.has('B01::c::m::a'), false);
  const summaries = summarizeResultsDir({ resultsDir: dir, plannedModels: ['m'], allowedArms: ['uncompressed', 'a'],
    samplingMap: { B01: { taskIds: ['a', 'b', 'c'] }, B10: { taskIds: ['chain:x'] } },
    manifest: { benchmarks: { B01: {}, B10: { kTrials: 2 } } } });
  assert.equal(summaries.B01.integrity.malformedLines, 2);
  assert.equal(summaries.B01.integrity.excludedRows, 1);
  const a = summaries.B01.byModel.m.arms.a;
  assert.equal(a.attemptedAccuracyPct, 100);
  assert.deepEqual(a.coverage.missing, ['c']);
  assert.equal(a.coverage.unresolved, 1);
  assert.deepEqual(summaries.B10.byModel.m.arms.a.coverage.missing, ['chain:x_t1', 'chain:x_t2']);
  const { summaryPath, reportPath, reportHtmlPath } = generateReport({
    benchmarks: summaries, outDir: path.join(dir, 'output'), noDsh: true,
  });
  const arm = JSON.parse(fs.readFileSync(summaryPath, 'utf8')).leaderboard.m[0];
  assert.equal(arm.rank, null);
  assert.equal(arm.isPartial, true);
  assert.equal(arm.totalArmUsd, 0.3);
  assert.equal(arm.diagnostics.pairedInputSavingsPct, 30);
  assert.equal(arm.diagnostics.pairedQuality.tasks, 1);
  assert.match(fs.readFileSync(reportPath, 'utf8'), /Continuity and whole-task usage/);
  assert.match(fs.readFileSync(reportHtmlPath, 'utf8'), /Continuity and whole-task usage/);
});

test('paired uncertainty groups repeated trials, includes scored failures, excludes unresolved pairs', () => {
  const rows = ['x_t1', 'x_t2', 'y_t1', 'y_t2', 'z_t1'].map((id, i) =>
    row('a', id, { benchId: 'B10', status: i < 2 ? 'completed' : i < 4 ? 'failed' : 'budget-capped' }));
  const base = new Map(rows.map(r => [JSON.stringify(['B10', r.taskId]), row('uncompressed', r.taskId)]));
  const result = pairedQuality(rows, base);
  assert.equal(result.blocks, 2);
  assert.equal(result.tasks, 4);
  assert.equal(result.deltaPp, -50);
  assert.deepEqual(result.ci95Pp, [-100, 0]);
  assert.deepEqual(pairedQuality(rows.reverse(), base), result);
});

test('snapshot reach cannot substitute for same-generation quality or verified source lines', () => {
  const rows = [row('a', 'b', { benchId: 'B04', compactionSnapshots: Array.from({ length: 5 }, () => ({ wallMs: 4 })),
    details: { cycles: [{ generationAtFirstAction: 3, generationAtAnswer: 3, passed: 1, total: 2 },
      { generationAtFirstAction: 5, generationAtAnswer: 6, passed: 1, total: 1 }] } })];
  const d = taskDiagnostics(rows, new Map());
  assert.deepEqual(d.depth.map(p => p.reached), [1, 1, 1, 0]);
  assert.deepEqual(d.depth.map(p => p.accuracyPct), [null, 50, null, null]);
  assert.equal(d.mixedGenerationProbes, 1);
  const evidence = sourceEvidence([{ sourceText: 'const RETRY_MS = 350;\nconst RETRY_CAP = 42;' }],
    { retryMs: 350, retryCap: 42, unknown: 1, revoked: true });
  evidence.observe('visible', 'const RETRY_MS = 350;');
  evidence.observe('retrieved', 'long irrelevant text 42 does not count as evidence');
  evidence.observe('retrieved', 'const RETRY_CAP = 42;');
  assert.deepEqual(evidence.score({ retryMs: 350, retryCap: 42, unknown: 1 }),
    { visible: 1, retrieved: 1, correctUnverified: 1, incorrect: 1, verifiable: 2 });
  assert.deepEqual(snapshotCounters({ checkpointTokens: 123, summary: 'sensitive', sessionMemoryReused: 'raw', archivePath: 'private' }),
    { checkpointTokens: 123 });
});

test('scheduler does not accept a clean worker exit with only stale results', async t => {
  const dir = temp(t);
  fs.mkdirSync(path.join(dir, 'results'));
  writeRows(path.join(dir, 'results', 'B01.jsonl'), [row('a', 'a')]);
  const result = await runConcurrentJobs({
    runConfig: { outDir: dir, models: [{ id: 'm' }] }, configFilePath: 'mock',
    jobs: [{ benchId: 'B01', taskId: 'a', modelSpec: { id: 'm' }, armName: 'a' }],
    spawnFn: async () => ({ code: 0 }),
  });
  assert.equal(result.failures[0].errorCode, 'WORKER_NO_RESULT');
});

test('retained token allowance must be aligned independently of the trigger', () => {
  const budget = { expectedThresholdTokens: 8000, expectedRetainTokens: 1000, actualThresholdTokens: 8000 };
  assertThresholdAlignment({ ...budget, actualRetainTokens: 1050 });
  assert.throws(() => assertThresholdAlignment({ ...budget, actualRetainTokens: 1051 }), /THRESHOLD_ALIGNMENT_ERROR/);
});
