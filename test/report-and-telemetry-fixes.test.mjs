import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { selectB11GradedResponse } from '../lib/dataset-utils.mjs';
import { computeParetoFrontier } from '../lib/metrics.mjs';
import { generateReport } from '../lib/report.mjs';
import { appendSyntheticTurn, runIsolatedArm } from '../lib/session-runner.mjs';
import { summarizeBenchmarkRecords, summarizeResultsDir } from '../lib/summarize.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BENCHMARKS_ROOT = path.resolve(HERE, '..');

test('Fix 1: B11 selectB11GradedResponse fallback + runTurn enableTools:false prevents tool loops', async () => {
  assert.deepEqual(selectB11GradedResponse('Primary Answer', 'Secondary'), { text: 'Primary Answer', gradedTurn: 'r1' });
  assert.deepEqual(selectB11GradedResponse('', 'Queen Arwa University'), { text: 'Queen Arwa University', gradedTurn: 'r2' });
  assert.deepEqual(selectB11GradedResponse('   \n  ', 'Fallback answer'), { text: 'Fallback answer', gradedTurn: 'r2' });
  assert.deepEqual(selectB11GradedResponse('', ''), { text: '', gradedTurn: 'r1' });

  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acb-fix1-'));
  const prevEnv = process.env.ACB_FIX1_KEY;
  process.env.ACB_FIX1_KEY = 'sk-fix1-mock-key';
  const payloads = [];
  const mockFetch = async (_url, init) => {
    const body = JSON.parse(Buffer.from(init.body).toString('utf8'));
    payloads.push(body);
    const sse =
      `data: ${JSON.stringify({ model: body.model, choices: [{ delta: { content: 'TOOL_FREE_FINAL' } }] })}\n\n` +
      `data: ${JSON.stringify({ model: body.model, choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 150, completion_tokens: 10 } })}\n\n` +
      'data: [DONE]\n\n';
    return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };

  try {
    const rec = await runIsolatedArm({
      runConfig: {
        outDir,
        hostModules: null,
        effectiveWindow: 100000,
        maxTokens: 2048,
        arms: [{ id: 'uncompressed', adapter: 'uncompressed' }],
        manifest: { benchmarks: { B11: { thresholdRatio: 0.14, retainRatio: 0.03 } } },
      },
      benchId: 'B11',
      taskId: '770',
      modelSpec: {
        id: 'mock',
        model: 'mock-1',
        baseUrl: 'https://mock.fix1.local/v1',
        apiKeyEnv: 'ACB_FIX1_KEY',
        contextWindow: 100000,
        maxTokens: 2048,
        reasoningEffort: 'none',
        pricing: null,
      },
      armName: 'uncompressed',
      systemPrompt: 'Sys',
      customTools: [{ name: 'search_web', description: 'Search', parameters: { type: 'object', properties: {} }, async execute() { return 'x'; } }],
      thresholdRatio: 0.14,
      retainRatio: 0.03,
      wireFetchImpl: mockFetch,
      episodeFn: async ({ runTurn }) => {
        await runTurn({ turnNum: 1, phaseName: 'after-R1', userText: 'With tools', append: true, maxSteps: 1, enableTools: true });
        await runTurn({ turnNum: 2, phaseName: 'after-R1-finalize', userText: 'No tools now', append: true, maxSteps: 1, enableTools: false, enableHistoryTools: false });
        return { passed: 1, total: 1, accuracyPct: 100 };
      },
    });
    assert.equal(rec.status, 'completed');
    assert.equal(payloads.length, 2);
    assert.ok(Array.isArray(payloads[0].tools) && payloads[0].tools.length === 1);
    assert.equal(payloads[1].tools, undefined);
  } finally {
    if (prevEnv === undefined) delete process.env.ACB_FIX1_KEY;
    else process.env.ACB_FIX1_KEY = prevEnv;
    fs.rmSync(outDir, { recursive: true, force: true });
  }
});

test('Fix 2: Crashing Signal benchmark never escapes into Floor and drops Mean Completion % below 100%', () => {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acb-fix2-'));
  try {
    // B01 is Signal (uncompressed 100%); B10 is Signal (uncompressed 66.67%, with task t6=0%).
    // `crashed-arm` passes B01, fails 5/6 on B10, and only completes t6 (where uncompressed=0%).
    const b01 = summarizeBenchmarkRecords('B01', [
      { taskId: 'b1-1', modelId: 'm1', arm: 'uncompressed', status: 'completed', passed: 1, total: 1, accuracyPct: 100 },
      { taskId: 'b1-1', modelId: 'm1', arm: 'crashed-arm', status: 'completed', passed: 1, total: 1, accuracyPct: 100, compactionTriggered: true, compressionRatio: 3.0 },
      { taskId: 'b1-1', modelId: 'm1', arm: 'healthy-arm', status: 'completed', passed: 1, total: 1, accuracyPct: 100, compactionTriggered: true, compressionRatio: 3.0 },
    ], { armOrder: ['uncompressed', 'crashed-arm', 'healthy-arm'] });

    const b10Tasks = ['t1', 't2', 't3', 't4', 't5', 't6'];
    const b10Recs = [];
    for (const tid of b10Tasks) {
      const baseOk = tid !== 't6' && tid !== 't5'; // 4/6 = 66.67%
      b10Recs.push({ taskId: tid, modelId: 'm1', arm: 'uncompressed', status: 'completed', passed: baseOk ? 1 : 0, total: 1, accuracyPct: baseOk ? 100 : 0 });
      b10Recs.push({ taskId: tid, modelId: 'm1', arm: 'healthy-arm', status: 'completed', passed: baseOk ? 1 : 0, total: 1, accuracyPct: baseOk ? 100 : 0, compactionTriggered: true, compressionRatio: 2.5 });
      if (tid === 't6') {
        b10Recs.push({ taskId: tid, modelId: 'm1', arm: 'crashed-arm', status: 'completed', passed: 0, total: 1, accuracyPct: 0, compactionTriggered: true, compressionRatio: 2.5 });
      } else {
        b10Recs.push({ taskId: tid, modelId: 'm1', arm: 'crashed-arm', status: 'failed', passed: 0, total: 1, accuracyPct: 0, errorCode: 'ERROR' });
      }
    }
    const b10 = summarizeBenchmarkRecords('B10', b10Recs, { armOrder: ['uncompressed', 'crashed-arm', 'healthy-arm'] });

    const out = generateReport({
      outDir,
      benchmarks: { B01: b01, B10: b10 },
      runConfig: { profile: 'quick', noDsh: true, sampling: { mode: 'curated' } },
      noDsh: true,
    });

    const lb = out.leaderboard.m1;
    const crashedRow = lb.find((r) => r.armName === 'crashed-arm');
    const healthyRow = lb.find((r) => r.armName === 'healthy-arm');
    assert.ok(crashedRow && healthyRow);
    // (100 + 16.67) / 2 = 58.333... (must NOT be 100%!)
    assert.ok(crashedRow.meanCompletionPct < 60, `Expected crashed Mean Completion % < 60, got ${crashedRow.meanCompletionPct}`);
    // Attempted Retention includes B10's 0% -> (100 + 0) / 2 = 50%
    assert.ok(Math.abs(crashedRow.meanAttemptedRetentionPct - 50) < 0.1, `Expected 50%, got ${crashedRow.meanAttemptedRetentionPct}`);
    assert.equal(healthyRow.meanCompletionPct, 100);
    assert.equal(crashedRow.signalBenches, 2);
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true });
  }
});

test('Fix 3: allowedArms excludes historical extra arms and [Partial] arms cannot win Pareto Frontier', () => {
  const ranked = computeParetoFrontier([
    { armName: 'partial-cherry', signalBenches: 3, isPartial: true, meanMacroPct: 120, meanDeltaPp: 15, meanR: 8, meanCompletionPct: 100 },
    { armName: 'full-a', signalBenches: 10, isPartial: false, meanMacroPct: 98, meanDeltaPp: -1, meanR: 3.5, meanCompletionPct: 100 },
  ]);
  assert.equal(ranked[0].armName, 'full-a');
  assert.equal(ranked[0].paretoOptimal, true);
  assert.equal(ranked[1].armName, 'partial-cherry');
  assert.equal(ranked[1].paretoOptimal, false);

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'acb-fix3-'));
  const resultsDir = path.join(tmpRoot, 'results');
  const outFiltered = path.join(tmpRoot, 'out-filtered');
  const outWithExtra = path.join(tmpRoot, 'out-extra');
  fs.mkdirSync(resultsDir, { recursive: true });

  try {
    fs.writeFileSync(
      path.join(resultsDir, 'B01.jsonl'),
      [
        { taskId: 't1', modelId: 'm1', arm: 'uncompressed', status: 'completed', passed: 1, total: 1, accuracyPct: 100 },
        { taskId: 't1', modelId: 'm1', arm: 'dsh-basic', status: 'completed', passed: 1, total: 1, accuracyPct: 100, compactionTriggered: true, compressionRatio: 2 },
        { taskId: 't1', modelId: 'm1', arm: 'old-partial', status: 'completed', passed: 1, total: 1, accuracyPct: 100, compactionTriggered: true, compressionRatio: 9 },
      ].map((x) => JSON.stringify(x)).join('\n') + '\n',
    );
    fs.writeFileSync(
      path.join(resultsDir, 'B02.jsonl'),
      [
        { taskId: 't2', modelId: 'm1', arm: 'uncompressed', status: 'completed', passed: 1, total: 1, accuracyPct: 100 },
        { taskId: 't2', modelId: 'm1', arm: 'dsh-basic', status: 'completed', passed: 1, total: 1, accuracyPct: 100, compactionTriggered: true, compressionRatio: 2.5 },
      ].map((x) => JSON.stringify(x)).join('\n') + '\n',
    );

    const filtered = summarizeResultsDir({ resultsDir, allowedArms: ['uncompressed', 'dsh-basic'], armOrder: ['uncompressed', 'dsh-basic'] });
    assert.deepEqual(filtered.B01.excludedExtraArms, ['old-partial']);
    assert.equal(filtered.B01.byModel.m1.arms['old-partial'], undefined);

    const withExtra = summarizeResultsDir({ resultsDir, armOrder: ['uncompressed', 'dsh-basic'] });
    const rep = generateReport({ outDir: outWithExtra, benchmarks: withExtra, runConfig: { profile: 'core', noDsh: false } });
    const md = fs.readFileSync(rep.reportPath, 'utf8');
    assert.match(md, /`old-partial` `\[Partial\]`/);
    assert.match(md, /— \(Partial\)/);
    assert.equal(rep.leaderboard.m1[0].armName, 'dsh-basic');
    assert.equal(rep.leaderboard.m1.find((r) => r.armName === 'old-partial').paretoOptimal, false);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('Fix 4: triggerCompactionIfNeeded flushes wireCalls before setPhase & open-loop R ignores step-1 cold start', async () => {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acb-fix4-'));
  const prevEnv = process.env.ACB_FIX4_KEY;
  process.env.ACB_FIX4_KEY = 'sk-fix4-mock-key';

  try {
    // 1. Custom compaction plugin that fires an async LLM call during compactIfNeeded whose HTTP stream finishes slightly slowly
    const stage2PluginPath = path.join(outDir, 'stage2-plugin.mjs');
    fs.writeFileSync(
      stage2PluginPath,
      `export function apply(ctx) {
        ctx.provide('compaction', {
          config: { thresholdRatio: 0.05, retainRatio: 0.01 },
          async compactIfNeeded(agent, trigger) {
            if (trigger === 'pressure' && agent.session.surface.nodes.length < 4) return null;
            const stream = ctx.llm.stream({
              provider: 'bench',
              model: 'mock-1',
              messages: [{ role: 'user', content: [{ type: 'text', text: 'Summarize context' }] }],
              maxTokens: 128,
              purpose: 'compaction',
            });
            for await (const _ev of stream) {}
            const nodes = agent.session.surface.nodes;
            const sys = agent.session.deriveEventMessage(agent.session.eventAt(nodes[0]));
            agent.session.replaceSurfaceMessages([sys, { role: 'user', content: [{ type: 'text', text: '[Stage2 Summary]' }] }]);
            return { compacted: true };
          },
          dispose() {},
        });
      }\n`,
    );

    let callSeq = 0;
    const mockFetch = async (_url, init) => {
      callSeq += 1;
      const body = JSON.parse(Buffer.from(init.body).toString('utf8'));
      const firstText = JSON.stringify(body.messages ?? '');
      // Cold-start step 1 has ~400 tokens; Stage2 summary call has 'Summarize context'; post-compaction call has '[Stage2 Summary]'
      const promptTokens = firstText.includes('Cold start prompt')
        ? 450
        : firstText.includes('[Stage2 Summary]')
          ? 2000
          : firstText.includes('Summarize context')
            ? 8000
            : 12000;
      const sse =
        `data: ${JSON.stringify({ model: body.model, choices: [{ delta: { content: `STEP_${callSeq}_OK` } }] })}\n\n` +
        `data: ${JSON.stringify({ model: body.model, choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: promptTokens, completion_tokens: 12 } })}\n\n` +
        'data: [DONE]\n\n';
      return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    };

    const rec = await runIsolatedArm({
      runConfig: {
        outDir,
        hostModules: null,
        effectiveWindow: 100000,
        maxTokens: 4096,
        arms: [{ id: 'stage2-plug', adapter: 'dsh-plugin', entry: stage2PluginPath, config: { standaloneHost: true } }],
        manifest: { benchmarks: { B06: { thresholdRatio: 0.05, retainRatio: 0.01 } } },
      },
      benchId: 'B06',
      taskId: 'open-loop-test',
      modelSpec: {
        id: 'mock',
        model: 'mock-1',
        baseUrl: 'https://mock.fix4.local/v1',
        apiKeyEnv: 'ACB_FIX4_KEY',
        contextWindow: 100000,
        maxTokens: 4096,
        reasoningEffort: 'none',
        pricing: null,
      },
      armName: 'stage2-plug',
      systemPrompt: 'Sys',
      thresholdRatio: 0.05,
      retainRatio: 0.01,
      wireFetchImpl: mockFetch,
      episodeFn: async ({ session, runTurn }) => {
        // Open-loop step 1 (no before-probe!): cold start prompt (~450 tokens)
        await runTurn({ turnNum: 1, phaseName: 'after-R1', userText: 'Cold start prompt', append: true, maxSteps: 1, autoCompactBeforeStep: false });
        // Grow session past threshold before turn 2
        const filler = 'Long repo diff content line '.repeat(600);
        appendSyntheticTurn(session, { turn: 2, userText: filler, assistantText: 'Ack diff.', modelSpec: { model: 'mock-1' } });
        // Turn 3 triggers Stage-2 compaction before sending compacted request (~2000 tokens)
        await runTurn({ turnNum: 3, phaseName: 'after-R1', userText: 'Finish fix', append: true, maxSteps: 1, autoCompactBeforeStep: true });
        return { passed: 1, total: 1, accuracyPct: 100 };
      },
    });

    assert.equal(rec.status, 'completed', rec.errorMessage ?? 'failed');
    assert.equal(rec.stage2SummaryCount, 1);
    assert.equal(rec.stage1OnlyCount, 0);
    assert.equal(rec.compactionSnapshots[0].stage1Only, false);
    assert.ok(rec.compactionSnapshots[0].stage2Calls >= 1);
    assert.ok(rec.compactionSnapshots[0].wireCallsEndIndex >= 2, 'Stage-2 wire call must be flushed inside compaction window');
    // Same-scale R: without a pre-compaction wire call matching local scale, pairs snapshot before/after instead of mixing scales
    assert.equal(rec.compressionRatioSource, 'stage2-snapshot');
    assert.equal(rec.wireAfterCompactionInput, rec.compactionSnapshots[0].afterMeasure);
    assert.ok(rec.compressionRatio > 1.5 && rec.compressionRatio < 500, `Expected same-scale snapshot R, got ${rec.compressionRatio}`);
  } finally {
    if (prevEnv === undefined) delete process.env.ACB_FIX4_KEY;
    else process.env.ACB_FIX4_KEY = prevEnv;
    fs.rmSync(outDir, { recursive: true, force: true });
  }
});

test('Fix 5: wireIntercept inline latency reports N/A (inline), no-trigger drift emits diagnostic/alert, & wireProxy fraction mismatch throws', async () => {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acb-fix5-'));
  try {
    // 1. Historical & new wire-intercept zero-latency records normalize to `null` + `N/A (inline)` in Section 3 & Section 4
    const b01 = summarizeBenchmarkRecords('B01', [
      { taskId: 't1', modelId: 'm1', arm: 'uncompressed', status: 'completed', passed: 1, total: 1, accuracyPct: 100 },
      { taskId: 't1', modelId: 'm1', arm: 'dsh-basic', status: 'completed', passed: 1, total: 1, accuracyPct: 100, compactionTriggered: true, compressionRatio: 2.0, stage2WallMs: 5000, totalCompactionWallMs: 5000 },
      { taskId: 't1', modelId: 'm1', arm: 'wire-proxy-arm', status: 'completed', passed: 1, total: 1, accuracyPct: 100, compactionTriggered: true, compressionRatio: 3.0, stage1WallMs: 0, stage2WallMs: 0, totalCompactionWallMs: 0, compactionSnapshots: [] },
      // Drift sample: peakWire 60000 >> threshold 28000 * 1.25 without triggering!
      { taskId: 't2', modelId: 'm1', arm: 'uncompressed', status: 'completed', passed: 1, total: 1, accuracyPct: 100 },
      { taskId: 't2', modelId: 'm1', arm: 'dsh-basic', status: 'completed', passed: 1, total: 1, accuracyPct: 100, compactionTriggered: true, compressionRatio: 2.0, stage2WallMs: 4000, totalCompactionWallMs: 4000 },
      { taskId: 't2', modelId: 'm1', arm: 'wire-proxy-arm', status: 'completed', passed: 0, total: 1, accuracyPct: 0, compactionTriggered: false, alignedThresholdTokens: 28000, peakWireInputTokens: 60000, wireInterceptMode: true },
    ], { armOrder: ['uncompressed', 'dsh-basic', 'wire-proxy-arm'], wireInterceptArms: ['wire-proxy-arm'] });

    assert.equal(b01.byModel.m1.arms['wire-proxy-arm'].wireInterceptMode, true);
    assert.equal(b01.byModel.m1.arms['wire-proxy-arm'].allSamples.avgTotalCompactionWallMs, null);

    const rep = generateReport({ outDir, benchmarks: { B01: b01 }, runConfig: { profile: 'core', noDsh: false } });
    const md = fs.readFileSync(rep.reportPath, 'utf8');
    assert.match(md, /N\/A \(inline\)/);
    assert.match(md, /NO_TRIGGER_DRIFT \(peakWire=60000 vs thr=28000\)/);
    assert.equal(rep.vsDshBasic.m1.competitors[0].deltas.compactionWallMs, null);

    // 2. wireProxy thresholdFraction mismatch against configTemplate.compress.maxContextLimit aborts with THRESHOLD_ALIGNMENT_ERROR (isolated subprocess)
    const proxyDir = path.join(outDir, 'bad-proxy');
    fs.mkdirSync(proxyDir, { recursive: true });
    fs.writeFileSync(path.join(proxyDir, 'proxy.mjs'), 'export {};\n');
    const adaptersIdxUrl = pathToFileURL(path.join(BENCHMARKS_ROOT, 'adapters', 'index.mjs')).href;
    const subScript = `
      import { createCompactionAdapter } from ${JSON.stringify(adaptersIdxUrl)};
      const badAdapter = createCompactionAdapter({
        id: 'bad-wire-proxy',
        adapter: 'dsh-plugin',
        entry: ${JSON.stringify(proxyDir)},
        config: {
          wireIntercept: true,
          wireProxy: {
            mountPlugin: false,
            script: 'proxy.mjs',
            thresholdFraction: 0.45,
            configTemplate: { compress: { maxContextLimit: '80%' } },
          },
        },
      });
      try {
        await badAdapter.mount({
          host: null,
          session: { id: 's', surface: { nodes: [] } },
          scratchDir: ${JSON.stringify(path.join(outDir, 'scratch'))},
          modelSpec: { id: 'm1', model: 'm1', contextWindow: 200000 },
          effectiveWindow: 200000,
          maxTokens: 16384,
          thresholdRatio: 0.14,
          retainRatio: 0.03,
          llmCtxObj: {},
          redact: (s) => s,
          diagnostics: [],
          agentObj: () => ({}),
        });
        process.exit(1);
      } catch (err) {
        console.log(JSON.stringify({ code: err.code, message: err.message }));
      }
    `;
    const subOut = execFileSync(process.execPath, ['--input-type=module', '-e', subScript], {
      encoding: 'utf8',
      windowsHide: true,
    });
    const parsedErr = JSON.parse(subOut.trim());
    assert.equal(parsedErr.code, 'THRESHOLD_ALIGNMENT_ERROR');
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true });
  }
});
