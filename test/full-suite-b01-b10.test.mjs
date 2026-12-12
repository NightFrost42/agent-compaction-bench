import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadCuratedManifest, resolveBenchmarkConfig } from '../lib/config.mjs';
import { generateReport } from '../lib/report.mjs';
import { selectTaskIds } from '../lib/sampling.mjs';
import { appendSyntheticTurn, runIsolatedArm } from '../lib/session-runner.mjs';
import { summarizeResultsDir } from '../lib/summarize.mjs';
import { prepareDatasets } from '../scripts/prepare-datasets.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BENCHMARKS_ROOT = path.resolve(HERE, '..');
const ALL_B01_B10 = ['B01', 'B02', 'B03', 'B04', 'B05', 'B06', 'B07', 'B08', 'B09', 'B10'];
const ALL_B01_B14 = [...ALL_B01_B10, 'B11', 'B12', 'B13', 'B14'];

test('Full suite B01-B14: manifest, profiles, workers, prepare --list, and deterministic sampling', async () => {
  const manifest = loadCuratedManifest();

  const b01b10Cfg = resolveBenchmarkConfig({ model: 'gpt-4.1', profile: 'b01-b10' }, manifest);
  assert.deepEqual(b01b10Cfg.benchmarks, ALL_B01_B10);

  const b01b14Cfg = resolveBenchmarkConfig({ model: 'gpt-4.1', profile: 'b01-b14' }, manifest);
  assert.deepEqual(b01b14Cfg.benchmarks, ALL_B01_B14);

  const rpCfg = resolveBenchmarkConfig({ model: 'gpt-4.1', profile: 'roleplay' }, manifest);
  assert.deepEqual(rpCfg.benchmarks, ['B01', 'B11', 'B12']);

  const fullCfg = resolveBenchmarkConfig({ model: 'gpt-4.1', profile: 'full' }, manifest);
  assert.deepEqual(fullCfg.benchmarks, ['P0', ...ALL_B01_B14]);

  for (const bid of ALL_B01_B10) {
    const meta = manifest.benchmarks[bid];
    assert.ok(meta, `Missing manifest entry for ${bid}`);
    assert.ok(typeof meta.name === 'string' && meta.name.length > 0, `${bid} missing name`);
    assert.ok(typeof meta.tier === 'number', `${bid} missing tier`);
    assert.ok(meta.scoringMode === 'binary' || meta.scoringMode === 'continuous', `${bid} invalid scoringMode`);
    assert.ok(typeof meta.thresholdRatio === 'number' && meta.thresholdRatio > 0, `${bid} invalid thresholdRatio`);
    assert.ok(typeof meta.retainRatio === 'number' && meta.retainRatio > 0, `${bid} invalid retainRatio`);
    assert.ok(Array.isArray(meta.curatedTaskIds) && meta.curatedTaskIds.length > 0, `${bid} missing curatedTaskIds`);
    assert.ok(typeof meta.dataset?.license === 'string' && meta.dataset.license.length > 0, `${bid} missing dataset license`);

    const workerPath = path.join(BENCHMARKS_ROOT, 'workers', `${bid.toLowerCase()}.mjs`);
    assert.equal(fs.existsSync(workerPath), true, `Worker missing: ${workerPath}`);

    const pool = [...meta.curatedTaskIds, `${bid}-extra-1`, `${bid}-extra-2`];
    const curated = selectTaskIds({ benchId: bid, poolIds: pool, mode: 'curated', manifest, profile: 'b01-b10' });
    assert.deepEqual(curated.taskIds, meta.curatedTaskIds);

    const randA = selectTaskIds({ benchId: bid, poolIds: pool, mode: 'random', seed: 2026, limit: 2, manifest, profile: 'b01-b10' });
    const randB = selectTaskIds({ benchId: bid, poolIds: pool, mode: 'random', seed: 2026, limit: 2, manifest, profile: 'b01-b10' });
    assert.equal(randA.taskIds.length, 2);
    assert.deepEqual(randA.taskIds, randB.taskIds);

    const custom = selectTaskIds({ benchId: bid, poolIds: pool, mode: 'custom', customTasks: [pool[0]], manifest, profile: 'b01-b10' });
    assert.deepEqual(custom.taskIds, [pool[0]]);
  }

  assert.equal(fs.existsSync(path.join(BENCHMARKS_ROOT, 'workers', 'appworld_bridge.py')), true);
  assert.equal(fs.existsSync(path.join(BENCHMARKS_ROOT, 'workers', 'tau2_bridge.py')), true);

  const tmpCache = fs.mkdtempSync(path.join(os.tmpdir(), 'acb-prep-b10-'));
  try {
    const prepList = await prepareDatasets({
      benchmarks: ALL_B01_B10.join(','),
      listOnly: true,
      cacheDir: tmpCache,
    });
    assert.equal(prepList.length, ALL_B01_B10.length);
    for (const item of prepList) {
      assert.ok(ALL_B01_B10.includes(item.benchId));
      assert.ok(typeof item.license === 'string' && item.license.length > 0);
      assert.ok(typeof item.source === 'string' && item.source.length > 0);
    }
    const b04Entry = prepList.find((x) => x.benchId === 'B04');
    assert.equal(b04Entry?.cached, true);
  } finally {
    fs.rmSync(tmpCache, { recursive: true, force: true });
  }
});

test('Full suite B01-B10: live in-process custom generic-fn algorithm + sliding-window + uncompressed execution', async () => {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acb-live-suite-'));
  const prevEnv = process.env.ACB_B10_MOCK_KEY;
  process.env.ACB_B10_MOCK_KEY = 'sk-mock-full-suite-key';

  try {
    const myCompactorPath = path.join(outDir, 'my-compactor.mjs');
    fs.writeFileSync(
      myCompactorPath,
      `export async function compact({ messages, retainTokens, estimateTokens, config }) {
        const sys = messages.filter((m) => m.role === 'system');
        const body = messages.filter((m) => m.role !== 'system');
        const maxTail = Math.max(1, Number(config?.maxTailMessages ?? 2));
        let tail = body.slice(-maxTail);
        while (tail.length > 0 && tail[0].role === 'toolResult') {
          const firstIdx = body.length - tail.length;
          if (firstIdx <= 0) break;
          tail = body.slice(firstIdx - 1);
        }
        const notice = { role: 'user', content: '[Custom Compactor] Retained tail under budget (' + retainTokens + ' tok).' };
        const compacted = [...sys, notice, ...tail];
        estimateTokens(compacted);
        return { messages: compacted, extraTools: [] };
      }\n`,
    );

    const mockFetch = async (_url, init) => {
      const body = JSON.parse(Buffer.from(init.body).toString('utf8'));
      const promptTok = Math.max(120, Math.round(JSON.stringify(body.messages).length / 4));
      const sse =
        `data: ${JSON.stringify({ model: body.model, choices: [{ delta: { content: 'SUITE_ANSWER_OK' } }] })}\n\n` +
        `data: ${JSON.stringify({ model: body.model, choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: promptTok, completion_tokens: 18, prompt_tokens_details: { cached_tokens: Math.floor(promptTok * 0.5) } } })}\n\n` +
        'data: [DONE]\n\n';
      return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    };

    const modelSpec = {
      id: 'mock-suite-model',
      label: 'Mock Suite Model',
      baseUrl: 'https://mock.suite.local/v1',
      apiKeyEnv: 'ACB_B10_MOCK_KEY',
      model: 'mock-suite-v1',
      contextWindow: 100000,
      maxTokens: 4096,
      reasoningEffort: 'none',
      pricing: null,
    };

    const arms = [
      { id: 'uncompressed', adapter: 'uncompressed' },
      { id: 'sliding-window', adapter: 'generic-fn', entry: 'sliding-window' },
      { id: 'my-compactor', adapter: 'generic-fn', entry: myCompactorPath, config: { maxTailMessages: 2 } },
    ];

    const runConfig = {
      outDir,
      hostModules: null,
      effectiveWindow: 100000,
      maxTokens: 4096,
      arms,
      manifest: { benchmarks: { B01: { thresholdRatio: 0.05, retainRatio: 0.01 } } },
    };

    const longChunk = 'Context payload line alpha beta gamma delta '.repeat(360);
    const recordsByArm = {};
    for (const armSpec of arms) {
      const rec = await runIsolatedArm({
        runConfig,
        benchId: 'B01',
        taskId: 'suite-live-01',
        modelSpec,
        armName: armSpec.id,
        armSpec,
        systemPrompt: 'System invariant prompt.',
        thresholdRatio: 0.05,
        retainRatio: 0.01,
        wireFetchImpl: mockFetch,
        episodeFn: async ({ session, runTurn }) => {
          appendSyntheticTurn(session, {
            turn: 1,
            userText: `Turn 1: ${longChunk}`,
            toolCalls: [{ name: 'fetch_doc', arguments: { id: 'd1' }, result: longChunk }],
            assistantText: 'Recorded turn 1.',
            modelSpec,
          });
          appendSyntheticTurn(session, {
            turn: 2,
            userText: `Turn 2: ${longChunk}`,
            assistantText: 'Recorded turn 2.',
            modelSpec,
          });
          await runTurn({
            turnNum: 3,
            phaseName: 'before-probe',
            userText: 'Confirm readiness.',
            append: false,
            maxSteps: 1,
            autoCompactBeforeStep: false,
          });
          const r1 = await runTurn({
            turnNum: 4,
            phaseName: 'after-R1',
            userText: 'Provide final answer.',
            append: true,
            maxSteps: 2,
            autoCompactBeforeStep: armSpec.adapter !== 'uncompressed',
          });
          return {
            passed: r1.text === 'SUITE_ANSWER_OK' ? 1 : 0,
            total: 1,
            accuracyPct: r1.text === 'SUITE_ANSWER_OK' ? 100 : 0,
          };
        },
      });
      recordsByArm[armSpec.id] = rec;
    }

    assert.equal(recordsByArm['uncompressed'].status, 'completed');
    assert.equal(recordsByArm['uncompressed'].compactionTriggered, false);

    assert.equal(recordsByArm['sliding-window'].status, 'completed');
    assert.equal(recordsByArm['sliding-window'].compactionTriggered, true);
    assert.ok(recordsByArm['sliding-window'].compressionRatio > 1);

    assert.equal(recordsByArm['my-compactor'].status, 'completed');
    assert.equal(recordsByArm['my-compactor'].compactionTriggered, true);
    assert.ok(recordsByArm['my-compactor'].compressionRatio > 1);
    assert.equal(recordsByArm['my-compactor'].adapter, 'generic-fn');
    for (const rec of Object.values(recordsByArm)) {
      assert.equal(rec.turnLandmarks.length, 1);
      assert.deepEqual(rec.turnLandmarks[0].key, ['after-R1', 4]);
      assert.equal(rec.turnLandmarks[0].generation, rec.compactionCount);
      assert.equal(rec.turnLandmarks[0].usd, null);
      assert.equal(rec.phaseTimings.judgeCalls, 0);
      assert.ok(rec.phaseTimings.foregroundWaitMs >= 0);
    }

    const billingLines = fs.readFileSync(path.join(outDir, 'billing-events.jsonl'), 'utf8').trim().split(/\r?\n/);
    assert.ok(billingLines.length >= 3);
  } finally {
    if (prevEnv === undefined) delete process.env.ACB_B10_MOCK_KEY;
    else process.env.ACB_B10_MOCK_KEY = prevEnv;
    fs.rmSync(outDir, { recursive: true, force: true });
  }
});

test('Full suite B01-B10: 4-arm N-way Arena report, Pareto Frontier, Head-to-Head vs dsh-basic, --no-dsh mode, and CLI read-only replay', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'acb-arena-b10-'));
  const resultsDir = path.join(tmpRoot, 'results');
  const outWithDsh = path.join(tmpRoot, 'out-with-dsh');
  const outNoDsh = path.join(tmpRoot, 'out-no-dsh');
  const replayDir = path.join(tmpRoot, 'replay-out');
  fs.mkdirSync(resultsDir, { recursive: true });

  try {
    const manifest = loadCuratedManifest();
    const models = ['model-a', 'model-b'];
    const armSpecs = [
      { id: 'uncompressed', adapter: 'uncompressed' },
      { id: 'dsh-basic', adapter: 'dsh-basic' },
      { id: 'my-plugin', adapter: 'dsh-plugin', entry: './my-dsh-plugin' },
      { id: 'my-algo', adapter: 'generic-fn', entry: './my-compactor.mjs' },
    ];

    for (const bid of ALL_B01_B10) {
      const meta = manifest.benchmarks[bid];
      const isContinuous = meta.scoringMode === 'continuous';
      const hasPartial = Boolean(meta.supportsPartialCredit);
      const isB10 = bid === 'B10';
      const taskIds = isB10 ? ['airline:1_t1', 'airline:1_t2'] : ['task-1', 'task-2'];
      const lines = [];

      for (const modelId of models) {
        for (const taskId of taskIds) {
          for (const arm of armSpecs) {
            let status = 'completed';
            let accuracyPct = 100;
            let passed = 1;
            const total = isContinuous ? 10 : 1;

            if (bid === 'B08') {
              // Floor benchmark (uncompressed === 0%)
              if (arm.id === 'uncompressed') accuracyPct = 0;
              else if (arm.id === 'my-plugin' && taskId === 'task-1') accuracyPct = 100;
              else accuracyPct = 0;
              passed = accuracyPct === 100 ? 1 : 0;
            } else if (bid === 'B07') {
              // [Low-Base] benchmark (0 < pairedBaseAcc < 15%)
              if (arm.id === 'uncompressed') {
                passed = taskId === 'task-1' ? 1 : 0;
                accuracyPct = taskId === 'task-1' ? 10 : 0;
              } else if (arm.id === 'dsh-basic') {
                passed = taskId === 'task-1' ? 1 : 0;
                accuracyPct = taskId === 'task-1' ? 10 : 0;
              } else if (arm.id === 'my-plugin') {
                passed = 2;
                accuracyPct = 20;
              } else {
                passed = 0;
                accuracyPct = 0;
              }
            } else if (bid === 'B06' && modelId === 'model-b' && taskId === 'task-2' && arm.id === 'my-algo') {
              // Exercise attempted vs completed partial failure disclosure
              status = 'failed';
              passed = 0;
              accuracyPct = 0;
            } else if (isContinuous) {
              const baseAcc = taskId === 'task-1' ? 80 : 60;
              if (arm.id === 'uncompressed') accuracyPct = baseAcc;
              else if (arm.id === 'dsh-basic') accuracyPct = baseAcc - 10;
              else if (arm.id === 'my-plugin') accuracyPct = baseAcc;
              else accuracyPct = baseAcc - 15;
              passed = Math.round(accuracyPct / 10);
            } else {
              if (arm.id === 'uncompressed') passed = 1;
              else if (arm.id === 'dsh-basic') passed = taskId === taskIds[0] ? 1 : 0;
              else if (arm.id === 'my-plugin') passed = 1;
              else passed = taskId === taskIds[0] ? 1 : 0;
              accuracyPct = passed * 100;
            }

            const compTriggered = arm.id !== 'uncompressed';
            const rec = {
              benchId: bid,
              taskId,
              modelId,
              modelDisplay: modelId,
              arm: arm.id,
              adapter: arm.adapter,
              status,
              passed,
              total,
              accuracyPct,
              compactionTriggered: status === 'completed' ? compTriggered : false,
              compactionCount: status === 'completed' && compTriggered ? 2 : 0,
              compressionRatio: arm.id === 'uncompressed' ? 1 : arm.id === 'dsh-basic' ? 2.4 : arm.id === 'my-plugin' ? 3.5 : 4.2,
              totalCompactionWallMs: arm.id === 'uncompressed' ? 0 : arm.id === 'dsh-basic' ? 1200 : arm.id === 'my-plugin' ? 950 : 180,
              compactionSelfPct: compTriggered ? (arm.id === 'my-plugin' ? 82 : 68) : null,
              R1Pct: compTriggered ? (arm.id === 'my-plugin' ? 62 : 45) : null,
              R2ToR6SteadyPct: compTriggered ? (arm.id === 'my-plugin' ? 89 : 74) : null,
              totalSteps: arm.id === 'uncompressed' ? 10 : arm.id === 'my-plugin' ? 9 : 11,
              totalInputTokens: arm.id === 'uncompressed' ? 40000 : 25000,
              totalCachedInputTokens: arm.id === 'uncompressed' ? 28000 : 19000,
              totalOutputTokens: 1200,
              normalizedUsd: arm.id === 'uncompressed' ? 0.12 : arm.id === 'dsh-basic' ? 0.10 : arm.id === 'my-plugin' ? 0.08 : 0.09,
              ...(hasPartial ? { partialCredit: { passed: accuracyPct === 100 ? 4 : 2, total: 4, pct: accuracyPct === 100 ? 100 : 50 } } : {}),
              ...(status !== 'completed' ? { errorCode: 'COMPACTION_CAPACITY_BLOCKED', errorMessage: 'Simulated capacity failure' } : {}),
            };
            lines.push(JSON.stringify(rec));
          }
        }
      }
      fs.writeFileSync(path.join(resultsDir, `${bid}.jsonl`), lines.join('\n') + '\n');
    }

    const armOrder = armSpecs.map((a) => a.id);
    const summaries = summarizeResultsDir({ resultsDir, manifest, armOrder });
    assert.deepEqual(Object.keys(summaries), ALL_B01_B10);

    const runCfgBase = {
      profile: 'b01-b10',
      reasoningEffort: 'high',
      concurrency: 2,
      sampling: { mode: 'curated' },
      arms: armSpecs,
      models: models.map((id) => ({ id, label: id, model: id, contextWindow: 200000, pricing: { prompt: 1 } })),
    };

    const withDsh = generateReport({
      outDir: outWithDsh,
      benchmarks: summaries,
      runConfig: { ...runCfgBase, noDsh: false },
    });
    const mdWithDsh = fs.readFileSync(withDsh.reportPath, 'utf8');
    for (const bid of ALL_B01_B10) {
      assert.match(mdWithDsh, new RegExp(`\\| ${bid} \\|`));
    }
    assert.match(mdWithDsh, /### 3\. Arena Leaderboard & Pareto Analysis/);
    assert.match(mdWithDsh, /★ Frontier/);
    assert.match(mdWithDsh, /### 4\. Head-to-Head vs `dsh-basic`/);
    for (const mId of models) {
      assert.ok(withDsh.vsDshBasic[mId].hasBaseline);
      const compNames = withDsh.vsDshBasic[mId].competitors.map((c) => c.armName);
      assert.deepEqual(compNames.sort(), ['my-algo', 'my-plugin']);
      for (const comp of withDsh.vsDshBasic[mId].competitors) {
        assert.equal(comp.pairedBenchCount, 10);
        assert.ok(typeof comp.benchRecord.win === 'number');
        assert.ok(typeof comp.taskRecord.win === 'number');
        assert.ok(typeof comp.deltas.accuracyPp === 'number');
        assert.ok(typeof comp.deltas.compressionRatioX === 'number');
        assert.ok(typeof comp.deltas.compactionWallMs === 'number');
        assert.ok(typeof comp.deltas.cacheHitPp === 'number');
        assert.ok(typeof comp.deltas.costDeltaPct === 'number');
        assert.ok(typeof comp.deltas.stepsDeltaPct === 'number');
      }
    }

    const noDshOut = generateReport({
      outDir: outNoDsh,
      benchmarks: summaries,
      runConfig: { ...runCfgBase, noDsh: true },
    });
    assert.equal(noDshOut.vsDshBasic, null);
    assert.doesNotMatch(fs.readFileSync(noDshOut.reportPath, 'utf8'), /### 4\. Head-to-Head vs `dsh-basic`/);

    const beforeStat = Object.fromEntries(
      fs.readdirSync(resultsDir).map((f) => [f, fs.statSync(path.join(resultsDir, f)).mtimeMs]),
    );
    const replayStdout = execFileSync(
      process.execPath,
      [path.join(BENCHMARKS_ROOT, 'cli.mjs'), 'report', '--results-dir', resultsDir, '--out-dir', replayDir],
      { encoding: 'utf8', windowsHide: true },
    );
    assert.match(replayStdout, /\[SELF-CHECK PASS\]/);
    assert.equal(fs.existsSync(path.join(replayDir, 'report.md')), true);
    assert.equal(fs.existsSync(path.join(replayDir, 'summary.json')), true);
    const afterStat = Object.fromEntries(
      fs.readdirSync(resultsDir).map((f) => [f, fs.statSync(path.join(resultsDir, f)).mtimeMs]),
    );
    assert.deepEqual(afterStat, beforeStat);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
