import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { computeAlignedBudget } from '../adapters/base.mjs';
import { loadCuratedManifest, parseWindowScaleSpec, resolveBenchmarkConfig } from '../lib/config.mjs';
import { diagnoseMrcrResponse, gradeMrcrResponse } from '../lib/dataset-utils.mjs';
import { buildPreflightPlan, formatPreflightPlan } from '../lib/preflight.mjs';
import { generateReport } from '../lib/report.mjs';
import { selectTaskIds } from '../lib/sampling.mjs';
import { isDeterministicNonTransientFailure, runConcurrentJobs } from '../lib/scheduler.mjs';
import { appendJsonl, loadResumeSkipState } from '../lib/session-runner.mjs';
import { summarizeResultsDir } from '../lib/summarize.mjs';

test('--profile long-100k and --window-scale 100k configure 100K/80K/10% strict windows without mutating core/full', () => {
  const manifest = loadCuratedManifest();
  const baseB01Threshold = manifest.benchmarks.B01.thresholdRatio;
  const baseB13Tasks = [...manifest.benchmarks.B13.curatedTaskIds];

  const longCfg = resolveBenchmarkConfig({ profile: 'long-100k', model: 'gpt-4.1', noDsh: true }, manifest);
  assert.deepEqual(longCfg.benchmarks, ['B01', 'B02', 'B03', 'B04', 'B06', 'B07', 'B09', 'B10', 'B11', 'B12', 'B13', 'B14']);
  assert.equal(longCfg.windowScale, '100k');
  assert.deepEqual(longCfg.windowOverride, {
    contextWindow: 100000,
    thresholdRatio: 0.80,
    retainRatio: 0.10,
  });
  assert.equal(longCfg.effectiveWindow, 100000);
  for (const bid of longCfg.benchmarks) {
    assert.equal(longCfg.manifest.benchmarks[bid].contextWindow, 100000);
    assert.equal(longCfg.manifest.benchmarks[bid].thresholdRatio, 0.80);
    assert.equal(longCfg.manifest.benchmarks[bid].retainRatio, 0.10);
    const budget = computeAlignedBudget({
      contextWindow: longCfg.models[0].contextWindow,
      effectiveWindow: longCfg.manifest.benchmarks[bid].contextWindow,
      maxTokens: longCfg.maxTokens,
      thresholdRatio: longCfg.manifest.benchmarks[bid].thresholdRatio,
      retainRatio: longCfg.manifest.benchmarks[bid].retainRatio,
    });
    assert.equal(budget.controlledContextWindow, 100000);
    assert.equal(budget.expectedThresholdTokens, 80000);
    assert.equal(Math.round(budget.expectedThresholdTokens / 0.80), 100000);
    assert.equal(budget.expectedRetainTokens, Math.floor((100000 - longCfg.maxTokens) * 0.10));
  }

  // Caller manifest and core/full defaults remain untouched
  assert.equal(manifest.benchmarks.B01.thresholdRatio, baseB01Threshold);
  assert.deepEqual(manifest.benchmarks.B13.curatedTaskIds, baseB13Tasks);

  const coreCfg = resolveBenchmarkConfig({ profile: 'core', model: 'gpt-4.1', noDsh: true }, manifest);
  assert.equal(coreCfg.windowScale, null);
  assert.equal(coreCfg.windowOverride, null);
  assert.equal(coreCfg.effectiveWindow, 200000);
  assert.equal(coreCfg.manifest.benchmarks.B01.thresholdRatio, baseB01Threshold);

  // taskOverrides apply strictly to long-100k and not to core
  const longB01Sel = selectTaskIds({
    benchId: 'B01',
    poolIds: manifest.benchmarks.B01.curatedTaskIds,
    manifest: longCfg.manifest,
    profile: 'long-100k',
  });
  assert.deepEqual(longB01Sel.taskIds, manifest.profiles['long-100k'].taskOverrides.B01);

  const coreB01Sel = selectTaskIds({
    benchId: 'B01',
    poolIds: manifest.benchmarks.B01.curatedTaskIds,
    manifest: coreCfg.manifest,
    profile: 'core',
  });
  assert.deepEqual(coreB01Sel.taskIds, manifest.benchmarks.B01.curatedTaskIds);

  // --window-scale 100k overrides arbitrary suites cleanly
  const scaledCfg = resolveBenchmarkConfig(
    { profile: 'core', benchmarks: 'B01,B11', 'window-scale': '100k', model: 'gpt-4.1', noDsh: true },
    manifest,
  );
  assert.equal(scaledCfg.windowScale, '100k');
  assert.equal(scaledCfg.manifest.benchmarks.B01.contextWindow, 100000);
  assert.equal(scaledCfg.manifest.benchmarks.B11.thresholdRatio, 0.80);
  assert.equal(scaledCfg.manifest.benchmarks.B11.retainRatio, 0.10);
  assert.throws(() => parseWindowScaleSpec('999k'), /Invalid --window-scale/);
});

test('Report flags >50% non-P0 strict-window rejections under <=40K as [Window-Incompatible] in EN/ZH/summary.json without hiding scores', () => {
  const manifest = loadCuratedManifest();
  const baseResultsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acb-win-incompat-res-'));
  const outEnDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acb-win-incompat-en-'));
  const outZhDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acb-win-incompat-zh-'));

  try {
    const model = { id: 'm1', model: 'mock-m1' };
    const tasks = [
      { benchId: 'B01', thr: 28000, limit: 35000, ids: ['t1', 't2', 't3', 't4'] },
      { benchId: 'B12', thr: 8000, limit: 10000, ids: ['t1', 't2'] },
    ];
    for (const grp of tasks) {
      grp.ids.forEach((tid, idx) => {
        appendJsonl(baseResultsDir, grp.benchId, {
          benchId: grp.benchId,
          taskId: tid,
          modelId: model.id,
          modelName: model.model,
          modelDisplay: 'Mock-M1',
          arm: 'uncompressed',
          status: 'completed',
          passed: 1,
          total: 1,
          accuracyPct: 100,
          totalInputTokens: 40000,
          totalOutputTokens: 200,
          usd: 0.02,
          endToEndWallMs: 1000,
          totalSteps: 2,
        });
        appendJsonl(baseResultsDir, grp.benchId, {
          benchId: grp.benchId,
          taskId: tid,
          modelId: model.id,
          modelName: model.model,
          modelDisplay: 'Mock-M1',
          arm: 'comp-compact',
          status: 'completed',
          passed: 1,
          total: 1,
          accuracyPct: 80,
          compactionTriggered: true,
          compactionCount: 1,
          compressionRatio: 2.5,
          alignedThresholdTokens: grp.thr,
          strictWindowLimit: grp.limit,
          wireAfterCompactionInput: Math.round(grp.thr * 0.8),
          peakWireInputTokens: grp.limit,
          hardWindowRejectCount: 0,
          totalInputTokens: 20000,
          totalOutputTokens: 200,
          usd: 0.01,
          endToEndWallMs: 800,
          totalSteps: 2,
        });
        // Reject 4 out of 6 non-P0 tasks (66.67% > 50%) on strict hard window <= 40K
        const rejected = !(grp.benchId === 'B01' && idx >= 2);
        appendJsonl(baseResultsDir, grp.benchId, {
          benchId: grp.benchId,
          taskId: tid,
          modelId: model.id,
          modelName: model.model,
          modelDisplay: 'Mock-M1',
          arm: 'comp-heavy-proxy',
          status: rejected ? 'failed' : 'completed',
          errorCode: rejected ? 'CONTEXT_LENGTH_EXCEEDED' : null,
          errorMessage: rejected ? 'Simulated strict window exceeded' : null,
          passed: rejected ? 0 : 1,
          total: 1,
          accuracyPct: rejected ? 0 : 100,
          compactionTriggered: !rejected,
          compactionCount: rejected ? 0 : 1,
          compressionRatio: rejected ? null : 2.1,
          alignedThresholdTokens: grp.thr,
          strictWindowLimit: grp.limit,
          wireAfterCompactionInput: rejected ? null : Math.round(grp.thr * 0.85),
          peakWireInputTokens: rejected ? grp.limit + 4000 : grp.limit,
          hardWindowRejectCount: rejected ? 1 : 0,
          totalInputTokens: 15000,
          totalOutputTokens: 100,
          usd: 0.01,
          endToEndWallMs: 900,
          totalSteps: 2,
        });
      });
    }

    const benchmarks = summarizeResultsDir({
      resultsDir: baseResultsDir,
      manifest,
      armOrder: ['uncompressed', 'comp-compact', 'comp-heavy-proxy'],
      writePerBenchDir: null,
    });
    const baseCfg = { profile: 'core', noDsh: true, reasoningEffort: 'high', concurrency: 2, sampling: { mode: 'curated' } };

    const enOut = generateReport({ outDir: outEnDir, benchmarks, runConfig: { ...baseCfg, lang: 'en' }, charts: true, lang: 'en' });
    const enSummary = JSON.parse(fs.readFileSync(enOut.summaryPath, 'utf8'));
    const enMd = fs.readFileSync(enOut.reportPath, 'utf8');
    const enHtml = fs.readFileSync(enOut.reportHtmlPath, 'utf8');

    const heavyEn = enSummary.leaderboard[model.id].find((r) => r.armName === 'comp-heavy-proxy');
    assert.equal(heavyEn.windowIncompatible, true);
    assert.equal(heavyEn.paretoOptimal, false);
    assert.equal(heavyEn.windowRejectCount, 4);
    assert.ok(heavyEn.windowRejectRatePct > 50);
    assert.ok(heavyEn.avgStrictWindowLimit <= 40000);
    // Raw metrics are preserved rather than hidden
    assert.ok(typeof heavyEn.meanCompletionPct === 'number' && heavyEn.meanCompletionPct < 50);
    assert.match(enMd, /`\[Window-Incompatible\]`/);
    assert.match(enMd, /--profile long-100k/);
    assert.match(enHtml, /Window-Incompatible/);

    const zhOut = generateReport({ outDir: outZhDir, benchmarks, runConfig: { ...baseCfg, lang: 'zh' }, charts: false, lang: 'zh' });
    const zhMd = fs.readFileSync(zhOut.reportPath, 'utf8');
    assert.match(zhMd, /`\[不适配紧凑硬窗\]`/);

    // Same >50% rejection at 100K strictWindowLimit MUST NOT trigger compact-window Window-Incompatible badge
    const dir100k = fs.mkdtempSync(path.join(os.tmpdir(), 'acb-win-100k-res-'));
    const out100k = fs.mkdtempSync(path.join(os.tmpdir(), 'acb-win-100k-out-'));
    try {
      for (const tid of ['t1', 't2']) {
        appendJsonl(dir100k, 'B01', {
          benchId: 'B01', taskId: tid, modelId: 'm1', modelDisplay: 'Mock-M1',
          arm: 'uncompressed', status: 'completed', passed: 1, total: 1, accuracyPct: 100,
        });
        appendJsonl(dir100k, 'B01', {
          benchId: 'B01', taskId: tid, modelId: 'm1', modelDisplay: 'Mock-M1',
          arm: 'comp-heavy-proxy', status: 'failed', errorCode: 'CONTEXT_LENGTH_EXCEEDED',
          passed: 0, total: 1, accuracyPct: 0, alignedThresholdTokens: 80000, strictWindowLimit: 100000, hardWindowRejectCount: 1,
        });
      }
      const b100 = summarizeResultsDir({ resultsDir: dir100k, manifest, writePerBenchDir: null });
      const res100 = generateReport({ outDir: out100k, benchmarks: b100, runConfig: { ...baseCfg, lang: 'en' }, charts: false, lang: 'en' });
      const sum100 = JSON.parse(fs.readFileSync(res100.summaryPath, 'utf8'));
      const row100 = sum100.leaderboard.m1.find((r) => r.armName === 'comp-heavy-proxy');
      assert.equal(row100.windowIncompatible, false);
      assert.equal(row100.avgStrictWindowLimit, 100000);
    } finally {
      fs.rmSync(dir100k, { recursive: true, force: true });
      fs.rmSync(out100k, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(baseResultsDir, { recursive: true, force: true });
    fs.rmSync(outEnDir, { recursive: true, force: true });
    fs.rmSync(outZhDir, { recursive: true, force: true });
  }
});

test('B13 diagnoseMrcrResponse detects prefix banner pollution and computes contentOnlyRatio without altering gradeMrcrResponse', () => {
  const prefix = 'AbCdEfGh12';
  const body = 'Here is the exact recalled poem stanza with every line preserved verbatim.';
  const gold = `${prefix}${body}`;

  // Banner prepended before official prefix (within first 300 chars): official score stays 0%, diagnostic captures full recall
  const pollutedResp = `[COMPACTED_NOTICE: restored from archive]\n${prefix}${body}`;
  assert.equal(gradeMrcrResponse(pollutedResp, gold, prefix), 0);
  const diagPolluted = diagnoseMrcrResponse(pollutedResp, gold, prefix);
  assert.equal(diagPolluted.prefixMatched, false);
  assert.equal(diagPolluted.prefixBannerDetected, true);
  assert.equal(diagPolluted.contentOnlyRatio, 1);

  // Clean exact prefix match: both official and diagnostic agree
  const cleanResp = `${prefix}${body}`;
  assert.equal(gradeMrcrResponse(cleanResp, gold, prefix), 1);
  const diagClean = diagnoseMrcrResponse(cleanResp, gold, prefix);
  assert.equal(diagClean.prefixMatched, true);
  assert.equal(diagClean.prefixBannerDetected, false);
  assert.equal(diagClean.contentOnlyRatio, 1);

  // Missing prefix completely: contentOnlyRatio is null
  const missingResp = body;
  assert.equal(gradeMrcrResponse(missingResp, gold, prefix), 0);
  const diagMissing = diagnoseMrcrResponse(missingResp, gold, prefix);
  assert.equal(diagMissing.prefixMatched, false);
  assert.equal(diagMissing.prefixBannerDetected, false);
  assert.equal(diagMissing.contentOnlyRatio, null);
});

test('--resume skips deterministic non-transient failures by default, keeps transient/budget-capped for rerun, and --retry-failed forces rerun', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acb-resume-skip-'));
  const resultsDir = path.join(tmpDir, 'results');
  fs.mkdirSync(resultsDir, { recursive: true });
  const cfgPath = path.join(tmpDir, 'resolved-config.json');
  fs.writeFileSync(cfgPath, '{}', 'utf8');

  try {
    // Classifier checks
    assert.equal(isDeterministicNonTransientFailure({ status: 'failed', errorCode: 'CONTEXT_LENGTH_EXCEEDED' }), true);
    assert.equal(isDeterministicNonTransientFailure({ status: 'failed', errorCode: 'COMPACTION_CAPACITY_BLOCKED' }), true);
    assert.equal(isDeterministicNonTransientFailure({ status: 'failed', errorCode: 'SUMMARY_ALL_FAILED' }), true);
    assert.equal(isDeterministicNonTransientFailure({ status: 'failed', errorCode: 'ERROR', errorMessage: 'SUMMARY_ALL_FAILED: audit rejected all candidates' }), true);
    assert.equal(isDeterministicNonTransientFailure({ status: 'failed', hardWindowRejectCount: 2, errorCode: 'ERROR' }), true);
    assert.equal(isDeterministicNonTransientFailure({ status: 'failed', errorCode: 'UPSTREAM_GATEWAY_ERROR', errorMessage: 'HTTP 502 Bad Gateway' }), false);
    assert.equal(isDeterministicNonTransientFailure({ status: 'failed', errorCode: 'TIMEOUT', errorMessage: 'request timed out' }), false);
    assert.equal(isDeterministicNonTransientFailure({ status: 'failed', errorCode: 'ABORTED', errorMessage: 'ABORTED by signal' }), false);
    assert.equal(isDeterministicNonTransientFailure({ status: 'budget-capped', errorCode: 'BUDGET_HARD_STOP' }), false);

    // Populate B01.jsonl with mixed statuses (model=m1, arm=a1)
    appendJsonl(resultsDir, 'B01', { benchId: 'B01', taskId: 't-done', modelId: 'm1', arm: 'a1', status: 'completed', passed: 1, total: 1 });
    appendJsonl(resultsDir, 'B01', { benchId: 'B01', taskId: 't-ctx', modelId: 'm1', arm: 'a1', status: 'failed', errorCode: 'CONTEXT_LENGTH_EXCEEDED', hardWindowRejectCount: 1 });
    appendJsonl(resultsDir, 'B01', { benchId: 'B01', taskId: 't-cap', modelId: 'm1', arm: 'a1', status: 'failed', errorCode: 'COMPACTION_CAPACITY_BLOCKED' });
    appendJsonl(resultsDir, 'B01', { benchId: 'B01', taskId: 't-sumfail', modelId: 'm1', arm: 'a1', status: 'failed', errorCode: 'SUMMARY_ALL_FAILED' });
    appendJsonl(resultsDir, 'B01', { benchId: 'B01', taskId: 't-502', modelId: 'm1', arm: 'a1', status: 'failed', errorCode: 'UPSTREAM_GATEWAY_ERROR', errorMessage: '502 Bad Gateway' });
    appendJsonl(resultsDir, 'B01', { benchId: 'B01', taskId: 't-timeout', modelId: 'm1', arm: 'a1', status: 'failed', errorCode: 'TIMEOUT', errorMessage: 'ETIMEDOUT' });
    appendJsonl(resultsDir, 'B01', { benchId: 'B01', taskId: 't-budget', modelId: 'm1', arm: 'a1', status: 'budget-capped', errorCode: 'BUDGET_HARD_STOP' });

    const defaultState = loadResumeSkipState(resultsDir, ['B01'], { retryFailed: false });
    assert.equal(defaultState.completedKeys.has('B01::t-done::m1::a1'), true);
    assert.equal(defaultState.terminalFailKeys.has('B01::t-ctx::m1::a1'), true);
    assert.equal(defaultState.terminalFailKeys.has('B01::t-cap::m1::a1'), true);
    assert.equal(defaultState.terminalFailKeys.has('B01::t-sumfail::m1::a1'), true);
    assert.equal(defaultState.skipKeys.has('B01::t-502::m1::a1'), false);
    assert.equal(defaultState.skipKeys.has('B01::t-timeout::m1::a1'), false);
    assert.equal(defaultState.skipKeys.has('B01::t-budget::m1::a1'), false);

    const manifest = loadCuratedManifest();
    const model = { id: 'm1', model: 'mock-m1' };
    const armSpec = { id: 'a1', adapter: 'sliding-window' };
    const samplingMap = { B01: { benchId: 'B01', taskIds: ['t-done', 't-ctx', 't-cap', 't-sumfail', 't-502', 't-timeout', 't-budget'] } };
    const runCfgBase = {
      outDir: tmpDir,
      cacheDir: tmpDir,
      profile: 'core',
      benchmarks: ['B01'],
      arms: [armSpec],
      models: [model],
      concurrency: 2,
      jobRetries: 0,
      budget: null,
      manifest,
    };

    const planDefault = buildPreflightPlan({
      runConfig: runCfgBase,
      manifest,
      samplingMap,
      completedKeys: defaultState.completedKeys,
      terminalFailKeys: defaultState.terminalFailKeys,
    });
    assert.equal(planDefault.jobs.total, 7);
    assert.equal(planDefault.jobs.completedSkipped, 1);
    assert.equal(planDefault.jobs.terminalFailSkipped, 3);
    assert.equal(planDefault.jobs.remaining, 3);
    assert.match(formatPreflightPlan(planDefault, { lang: 'en' }), /\[SKIP TERMINAL-FAIL\].*--retry-failed/);

    const jobs = samplingMap.B01.taskIds.map((taskId) => ({
      benchId: 'B01',
      taskId,
      modelSpec: model,
      armSpec,
      workerPath: 'w.mjs',
    }));

    const spawnedDefault = [];
    await runConcurrentJobs({
      runConfig: runCfgBase,
      configFilePath: cfgPath,
      jobs,
      completedKeys: defaultState.completedKeys,
      terminalFailKeys: defaultState.terminalFailKeys,
      spawnFn: async ({ job }) => {
        spawnedDefault.push(job.taskId);
        return { code: 0, stdout: '', stderr: '' };
      },
    });
    assert.deepEqual(spawnedDefault, ['t-502', 't-timeout', 't-budget']);

    // With --retry-failed: deterministic failures are queued alongside transient & budget-capped
    const retryState = loadResumeSkipState(resultsDir, ['B01'], { retryFailed: true });
    assert.equal(retryState.terminalFailKeys.size, 0);
    const planRetry = buildPreflightPlan({
      runConfig: { ...runCfgBase, retryFailed: true },
      manifest,
      samplingMap,
      completedKeys: retryState.completedKeys,
      terminalFailKeys: retryState.terminalFailKeys,
    });
    assert.equal(planRetry.jobs.completedSkipped, 1);
    assert.equal(planRetry.jobs.terminalFailSkipped, 0);
    assert.equal(planRetry.jobs.remaining, 6);

    const spawnedRetry = [];
    await runConcurrentJobs({
      runConfig: runCfgBase,
      configFilePath: cfgPath,
      jobs,
      completedKeys: retryState.completedKeys,
      terminalFailKeys: retryState.terminalFailKeys,
      spawnFn: async ({ job }) => {
        spawnedRetry.push(job.taskId);
        return { code: 0, stdout: '', stderr: '' };
      },
    });
    assert.deepEqual(spawnedRetry, ['t-ctx', 't-cap', 't-sumfail', 't-502', 't-timeout', 't-budget']);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
