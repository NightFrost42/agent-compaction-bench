import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { estimateFullMessageTokens, estimateTextTokens } from '../adapters/base.mjs';
import { interpolateTemplate } from '../adapters/dsh-plugin.mjs';
import { compact as naiveSummaryCompact } from '../adapters/examples/naive-summary.mjs';
import { computeUsd, resolveBenchmarkConfig } from '../lib/config.mjs';
import {
  B11_JUDGE_VERSION,
  B12_JUDGE_HISTORY_MAX_CHARS,
  buildB11JudgePrompt,
  buildB12JudgePrompt,
  extractLoCoMoEvidenceExcerpts,
  formatB12JudgeHistory,
  parseB11JudgeResult,
  scoreB12JudgeResult,
} from '../lib/dataset-utils.mjs';
import {
  callModelWithRetry,
  createOpenAiPiAdapter,
  createOpenAiWire,
  createStandaloneOpenAiAdapter,
  normUsage,
  StandaloneBlockAssembler,
} from '../lib/openai-wire.mjs';
import { generateReport } from '../lib/report.mjs';
import { runConcurrentJobs } from '../lib/scheduler.mjs';
import { appendSyntheticTurn, runIsolatedArm } from '../lib/session-runner.mjs';
import { summarizeBenchmarkRecords } from '../lib/summarize.mjs';
import {
  PYTHON_MODULE_PROBE_TIMEOUT_MS,
  buildPythonModuleProbeScript,
  parseJudgeJson,
  resolvePythonExecutable,
} from '../workers/_common.mjs';

function makeSseText(content, { promptTokens = 1000, completionTokens = 20, model = 'mock-1' } = {}) {
  return (
    `data: ${JSON.stringify({ model, choices: [{ delta: { content } }] })}\n\n` +
    `data: ${JSON.stringify({ model, choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: promptTokens, completion_tokens: completionTokens } })}\n\n` +
    'data: [DONE]\n\n'
  );
}

function makeSseToolCall({ id, name, args, promptTokens = 1000, completionTokens = 20, model = 'mock-1' }) {
  return (
    `data: ${JSON.stringify({
      model,
      choices: [{
        delta: {
          tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(args) } }],
        },
      }],
    })}\n\n` +
    `data: ${JSON.stringify({
      model,
      choices: [{ delta: {}, finish_reason: 'tool_calls' }],
      usage: { prompt_tokens: promptTokens, completion_tokens: completionTokens },
    })}\n\n` +
    'data: [DONE]\n\n'
  );
}

test('parseJudgeJson parses nested B02-style JSON intact (direct, fenced, with prose, stray braces, and escaped quotes)', () => {
  const expected = {
    results: [
      { idx: 1, passed: true, reason: 'ok' },
      { idx: 2, passed: false, reason: 'missing tag' },
    ],
  };

  assert.deepEqual(parseJudgeJson(JSON.stringify(expected)), expected);

  const fenced =
    'Here is my evaluation of all criteria:\n```json\n' +
    JSON.stringify(expected, null, 2) +
    '\n```\nHope this helps!';
  assert.deepEqual(parseJudgeJson(fenced), expected);

  const noisy =
    'Draft note { unclosed brace and {"draft": true}\n' +
    'Final verdict: {"results": [{"idx": 1, "passed": true, "note": "saw \\"{braces}\\" ok"}, {"idx": 2, "passed": false, "note": "trailing } char"}]} done.';
  const parsedNoisy = parseJudgeJson(noisy);
  assert.ok(Array.isArray(parsedNoisy?.results), 'outer results array must not be truncated to inner object');
  assert.equal(parsedNoisy.results.length, 2);
  assert.equal(parsedNoisy.results[0].note, 'saw "{braces}" ok');
  assert.equal(parsedNoisy.results[1].passed, false);

  assert.equal(parseJudgeJson(''), null);
  assert.equal(parseJudgeJson('no json here'), null);
});

test('runTurn auto-synthesizes final answer with tools:[] when hitting maxSteps on a tool call (and adds 0 calls for zero-tool arms)', async () => {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acb-maxsteps-synth-'));
  const prevEnv = process.env.ACB_SYNTH_KEY;
  process.env.ACB_SYNTH_KEY = 'sk-synth-mock';

  try {
    const observedRequests = [];
    let callIdx = 0;
    const mockFetch = async (_url, init) => {
      callIdx += 1;
      const body = JSON.parse(Buffer.from(init.body).toString('utf8'));
      observedRequests.push(body);

      if (callIdx <= 2) {
        const sse = makeSseToolCall({
          id: `tc_${callIdx}`,
          name: 'lookup_note',
          args: { key: `k${callIdx}` },
        });
        return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }
      const sse = makeSseText('FINAL_SYNTHESIZED_ANSWER: k1=alpha, k2=beta');
      return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    };

    let lastSurfaceRole = null;
    let r1Text = '';
    const rec = await runIsolatedArm({
      runConfig: {
        outDir,
        hostModules: null,
        effectiveWindow: 200000,
        maxTokens: 2048,
        arms: [{ id: 'uncompressed', adapter: 'uncompressed' }],
        manifest: { benchmarks: { B01: { thresholdRatio: 0.14, retainRatio: 0.03 } } },
      },
      benchId: 'B01',
      taskId: 'maxsteps-finalize',
      modelSpec: {
        id: 'mock',
        model: 'mock-1',
        baseUrl: 'https://mock.synth.local/v1',
        apiKeyEnv: 'ACB_SYNTH_KEY',
        contextWindow: 200000,
        maxTokens: 2048,
        reasoningEffort: 'none',
        pricing: null,
      },
      armName: 'uncompressed',
      systemPrompt: 'Sys',
      customTools: [
        {
          name: 'lookup_note',
          description: 'Lookup key',
          parameters: { type: 'object', properties: { key: { type: 'string' } } },
          async execute(args) {
            return `value_for_${args.key}`;
          },
        },
      ],
      wireFetchImpl: mockFetch,
      episodeFn: async ({ session, runTurn }) => {
        const r1 = await runTurn({
          turnNum: 1,
          phaseName: 'after-R1',
          userText: 'Find k1 and k2 and answer.',
          append: true,
          maxSteps: 2,
          enableHistoryTools: true,
          autoCompactBeforeStep: false,
        });
        r1Text = r1.text;
        const nodes = session.surface.nodes;
        const lastEv = session.eventAt(nodes[nodes.length - 1]);
        lastSurfaceRole = session.deriveEventMessage(lastEv)?.role ?? null;
        return { passed: 1, total: 1, accuracyPct: 100 };
      },
    });

    assert.equal(rec.status, 'completed', rec.errorMessage ?? 'failed');
    assert.equal(r1Text, 'FINAL_SYNTHESIZED_ANSWER: k1=alpha, k2=beta');
    assert.equal(rec.totalSteps, 3, '2 tool steps + 1 tools:[] finalization step');
    assert.equal(lastSurfaceRole, 'assistant', 'session must end on assistant/message with zero dangling toolResult');
    assert.equal(observedRequests.length, 3);
    assert.ok(Array.isArray(observedRequests[0].tools) && observedRequests[0].tools.length > 0);
    assert.equal(observedRequests[2].tools, undefined, 'finalization step must omit tools');
    const lastSentMsg = observedRequests[2].messages.at(-1);
    assert.equal(lastSentMsg.role, 'user');
    assert.match(String(lastSentMsg.content), /Tool call step limit reached/i);

    let zeroToolCalls = 0;
    const recZero = await runIsolatedArm({
      runConfig: {
        outDir,
        hostModules: null,
        effectiveWindow: 200000,
        maxTokens: 2048,
        arms: [{ id: 'uncompressed', adapter: 'uncompressed' }],
        manifest: { benchmarks: { B01: { thresholdRatio: 0.14, retainRatio: 0.03 } } },
      },
      benchId: 'B01',
      taskId: 'zero-tool-arm',
      modelSpec: {
        id: 'mock',
        model: 'mock-1',
        baseUrl: 'https://mock.synth.local/v1',
        apiKeyEnv: 'ACB_SYNTH_KEY',
        contextWindow: 200000,
        maxTokens: 2048,
        reasoningEffort: 'none',
        pricing: null,
      },
      armName: 'uncompressed',
      systemPrompt: 'Sys',
      wireFetchImpl: async () => {
        zeroToolCalls += 1;
        return new Response(makeSseText('DIRECT_ANSWER'), { status: 200, headers: { 'content-type': 'text/event-stream' } });
      },
      episodeFn: async ({ runTurn }) => {
        const r = await runTurn({ turnNum: 1, phaseName: 'after-R1', userText: 'Hi', append: true, maxSteps: 8 });
        assert.equal(r.text, 'DIRECT_ANSWER');
        return { passed: 1, total: 1, accuracyPct: 100 };
      },
    });
    assert.equal(recZero.totalSteps, 1);
    assert.equal(zeroToolCalls, 1);
  } finally {
    if (prevEnv === undefined) delete process.env.ACB_SYNTH_KEY;
    else process.env.ACB_SYNTH_KEY = prevEnv;
    fs.rmSync(outDir, { recursive: true, force: true });
  }
});

test('maybeCompactDuringReplay performs rolling online compaction on 90K history with bounded peakMeterTokens and realistic geometric-mean R', async () => {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acb-rolling-replay-'));
  const prevEnv = process.env.ACB_ROLLING_KEY;
  process.env.ACB_ROLLING_KEY = 'sk-rolling-mock';

  try {
    const runRollingArm = async (armSpec) => {
      const mockFetch = async (_url, init) => {
        const body = JSON.parse(Buffer.from(init.body).toString('utf8'));
        const charLen = JSON.stringify(body.messages ?? []).length;
        const promptTokens = Math.max(500, Math.round(charLen / 4));
        return new Response(makeSseText('{"ready":true}', { promptTokens }), {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        });
      };
      return runIsolatedArm({
        runConfig: {
          outDir,
          hostModules: null,
          effectiveWindow: 200000,
          maxTokens: 2048,
          arms: [armSpec],
          manifest: { benchmarks: { B01: { thresholdRatio: 0.14, retainRatio: 0.03 } } },
        },
        benchId: 'B01',
        taskId: `rolling-${armSpec.id}`,
        modelSpec: {
          id: 'mock',
          model: 'mock-1',
          baseUrl: 'https://mock.rolling.local/v1',
          apiKeyEnv: 'ACB_ROLLING_KEY',
          contextWindow: 200000,
          maxTokens: 2048,
          reasoningEffort: 'none',
          pricing: null,
        },
        armName: armSpec.id,
        armSpec,
        systemPrompt: 'Sys',
        thresholdRatio: 0.14,
        retainRatio: 0.03,
        wireFetchImpl: mockFetch,
        episodeFn: async ({ session, runTurn, maybeCompactDuringReplay, modelSpec: mSpec }) => {
          let turnNum = 1;
          for (let i = 1; i <= 30; i++) {
            const chunk = `Turn ${i} conversation detail token payload `.repeat(240);
            appendSyntheticTurn(session, {
              turn: turnNum++,
              userText: chunk,
              assistantText: `Ack turn ${i}. ${'summary detail '.repeat(80)}`,
              modelSpec: mSpec,
            });
            await maybeCompactDuringReplay({ turnNum });
          }
          await runTurn({
            turnNum: turnNum++,
            phaseName: 'before-probe',
            userText: 'Reply strictly with JSON: {"ready":true}',
            append: false,
            maxSteps: 1,
            autoCompactBeforeStep: false,
          });
          await runTurn({
            turnNum: turnNum++,
            phaseName: 'after-R1',
            userText: 'Final question.',
            append: true,
            maxSteps: 8,
            autoCompactBeforeStep: true,
          });
          return { passed: 1, total: 1, accuracyPct: 100 };
        },
      });
    };

    for (const armSpec of [
      { id: 'sliding-window', adapter: 'generic-fn', entry: 'sliding-window' },
      { id: 'head-drop', adapter: 'head-drop' },
    ]) {
      const rec = await runRollingArm(armSpec);
      assert.equal(rec.status, 'completed', `${armSpec.id}: ${rec.errorMessage ?? 'failed'}`);
      assert.ok(rec.compactionCount >= 3, `${armSpec.id} expected >= 3 rolling compactions, got ${rec.compactionCount}`);
      assert.ok(rec.replayCompactionCount >= 3, `${armSpec.id} expected replayCompactionCount >= 3, got ${rec.replayCompactionCount}`);
      assert.ok(rec.peakMeterTokens < 45000, `${armSpec.id} peakMeterTokens should stay bounded near 28K threshold, got ${rec.peakMeterTokens}`);
      assert.ok(rec.cumulativeHistoryTokens >= 80000, `${armSpec.id} cumulativeHistoryTokens should reflect ~90K raw history, got ${rec.cumulativeHistoryTokens}`);
      assert.ok(
        rec.compressionRatio > 1.5 && rec.compressionRatio < 12,
        `${armSpec.id} expected realistic single-window geomean R in (1.5, 12), got ${rec.compressionRatio}`,
      );
      assert.match(String(rec.compressionRatioSource), /-geomean$/);
    }

    const wirePlugDir = path.join(outDir, 'mock-wire-intercept');
    fs.mkdirSync(wirePlugDir, { recursive: true });
    fs.writeFileSync(
      path.join(wirePlugDir, 'index.mjs'),
      `export function apply(ctx) { ctx.tools.register({ name: 'wire_lookup', description: 'lookup', parameters: { type: 'object', properties: {} }, async execute() { return 'ok'; } }); }\n`,
    );
    const checkpointReqs = [];
    const wireRec = await runIsolatedArm({
      runConfig: {
        outDir,
        hostModules: null,
        effectiveWindow: 200000,
        maxTokens: 2048,
        strictWindow: false,
        arms: [{ id: 'wire-proxy-mock', adapter: 'dsh-plugin', entry: wirePlugDir, config: { standaloneHost: true, wireIntercept: true } }],
        manifest: { benchmarks: { B01: { thresholdRatio: 0.14, retainRatio: 0.03 } } },
      },
      benchId: 'B01',
      taskId: 'rolling-wire-intercept',
      modelSpec: {
        id: 'mock',
        model: 'mock-1',
        baseUrl: 'https://mock.rolling.local/v1',
        apiKeyEnv: 'ACB_ROLLING_KEY',
        contextWindow: 200000,
        maxTokens: 2048,
        reasoningEffort: 'none',
        pricing: null,
      },
      armName: 'wire-proxy-mock',
      systemPrompt: 'Sys',
      thresholdRatio: 0.14,
      retainRatio: 0.03,
      wireFetchImpl: async (_url, init) => {
        const body = JSON.parse(Buffer.from(init.body).toString('utf8'));
        const lastTxt = String(body.messages?.at(-1)?.content ?? '');
        if (lastTxt.includes('Thanks for sharing those details')) {
          checkpointReqs.push(body);
          const tok = checkpointReqs.length % 2 === 1 ? 28000 : 7000;
          return new Response(makeSseText('Noted, ready to continue.', { promptTokens: tok }), {
            status: 200,
            headers: { 'content-type': 'text/event-stream' },
          });
        }
        assert.ok(!lastTxt.includes('"ready":true'), 'before-probe should be skipped after wireIntercept replay checkpoints');
        return new Response(makeSseText('Final answer.', { promptTokens: 7000 }), {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        });
      },
      episodeFn: async ({ session, runTurn, maybeCompactDuringReplay, modelSpec: mSpec }) => {
        let turnNum = 1;
        for (let i = 1; i <= 30; i++) {
          const chunk = `Turn ${i} conversation detail token payload `.repeat(240);
          appendSyntheticTurn(session, {
            turn: turnNum++,
            userText: chunk,
            assistantText: `Ack turn ${i}. ${'summary detail '.repeat(80)}`,
            modelSpec: mSpec,
          });
          await maybeCompactDuringReplay({ turnNum });
        }
        await runTurn({
          turnNum: turnNum++,
          phaseName: 'before-probe',
          userText: 'Reply strictly with JSON: {"ready":true}',
          append: false,
          maxSteps: 1,
          autoCompactBeforeStep: false,
        });
        await runTurn({
          turnNum: turnNum++,
          phaseName: 'after-R1',
          userText: 'Final question.',
          append: true,
          maxSteps: 8,
          autoCompactBeforeStep: true,
        });
        return { passed: 1, total: 1, accuracyPct: 100 };
      },
    });

    assert.equal(wireRec.status, 'completed', wireRec.errorMessage ?? 'failed');
    assert.ok(checkpointReqs.length >= 4, `Expected >= 4 replay-checkpoint probes on 90K history, got ${checkpointReqs.length}`);
    for (const req of checkpointReqs) {
      assert.equal(req.max_tokens, 2048, 'replay-checkpoint must preserve modelSpec.maxTokens');
      assert.ok(Array.isArray(req.tools) && req.tools.length > 0, 'replay-checkpoint must carry active tools like main chat');
      assert.ok(req.tools.some((t) => (t.function?.name ?? t.name) === 'wire_lookup'));
    }
    assert.equal(wireRec.compressionRatio, 4, 'wire-intercept R must use real 28K->7K wireDrops (4.0x), ignoring any skipped probe');
    assert.equal(wireRec.compressionRatioSource, 'wire-drop-geomean');
  } finally {
    if (prevEnv === undefined) delete process.env.ACB_ROLLING_KEY;
    else process.env.ACB_ROLLING_KEY = prevEnv;
    fs.rmSync(outDir, { recursive: true, force: true });
  }
});

test('naive-summary enforces maxTokens >= 4096 with targetSummaryTokens prompt guidance and retries on max-tokens truncation', async () => {
  const msgs = [
    { role: 'system', content: [{ type: 'text', text: 'System rules' }] },
  ];
  for (let i = 1; i <= 6; i++) {
    msgs.push({ role: 'user', content: [{ type: 'text', text: `Turn ${i}: ${'context '.repeat(120)}` }] });
    msgs.push({ role: 'assistant', content: [{ type: 'text', text: `Ack ${i}.` }] });
  }

  // Case 1: small droppedTokens (~1,500 -> targetSummaryTokens ~300) still allocates maxTokens >= 4096 and retries on truncation
  const calls1 = [];
  const out1 = await naiveSummaryCompact({
    messages: msgs,
    retainTokens: 400,
    estimateTokens: estimateFullMessageTokens,
    callModel: async (req) => {
      calls1.push(req);
      if (calls1.length === 1) {
        return { text: '', finishReason: 'length' };
      }
      return { text: 'Compact recovered summary.', finishReason: 'stop' };
    },
  });

  assert.equal(calls1.length, 2, 'empty/truncated first call must retry once with larger budget');
  assert.ok(calls1[0].maxTokens >= 4096, `Expected maxTokens >= 4096, got ${calls1[0].maxTokens}`);
  assert.equal(calls1[0].reasoningEffort, 'low');
  assert.match(
    calls1[0].messages[1].content[0].text,
    new RegExp(`~${out1.targetSummaryTokens} tokens, roughly 1/5 of the original history`),
  );
  assert.ok(calls1[1].maxTokens >= 8192);
  assert.match(out1.messages[1].content[0].text, /Compact recovered summary\./);

  // Case 2: INCOMPLETE: max-tokens thrown error triggers retry and succeeds
  let attempt2 = 0;
  const out2 = await naiveSummaryCompact({
    messages: msgs,
    retainTokens: 400,
    estimateTokens: estimateFullMessageTokens,
    callModel: async (req) => {
      attempt2 += 1;
      if (attempt2 === 1) throw new Error('INCOMPLETE: max-tokens reached during reasoning');
      assert.ok(req.maxTokens >= 8192);
      return { text: 'Summary after error retry.' };
    },
  });
  assert.equal(attempt2, 2);
  assert.match(out2.messages[1].content[0].text, /Summary after error retry\./);
});

test('report.md, report.html, and summary.json emit [CACHE_ROUTING_NOISE] when uncompressed R2-R6 < 50% and suppress when healthy', () => {
  const outNoisyEn = fs.mkdtempSync(path.join(os.tmpdir(), 'acb-noise-en-'));
  const outNoisyZh = fs.mkdtempSync(path.join(os.tmpdir(), 'acb-noise-zh-'));
  const outClean = fs.mkdtempSync(path.join(os.tmpdir(), 'acb-noise-clean-'));

  try {
    const noisyB01 = summarizeBenchmarkRecords('B01', [
      { taskId: 't1', modelId: 'm-jitter', arm: 'uncompressed', status: 'completed', passed: 1, total: 1, accuracyPct: 100, R1Pct: 20, R2ToR6SteadyPct: 24.5 },
      { taskId: 't1', modelId: 'm-jitter', arm: 'dsh-basic', status: 'completed', passed: 1, total: 1, accuracyPct: 100, compactionTriggered: true, compressionRatio: 3.2, R1Pct: 18, R2ToR6SteadyPct: 22.0 },
    ], { armOrder: ['uncompressed', 'dsh-basic'] });

    const repEn = generateReport({
      outDir: outNoisyEn,
      benchmarks: { B01: noisyB01 },
      runConfig: { profile: 'core', noDsh: false },
      charts: true,
      lang: 'en',
    });
    const repZh = generateReport({
      outDir: outNoisyZh,
      benchmarks: { B01: noisyB01 },
      runConfig: { profile: 'core', noDsh: false },
      charts: true,
      lang: 'zh',
    });

    for (const rep of [repEn, repZh]) {
      const md = fs.readFileSync(rep.reportPath, 'utf8');
      const html = fs.readFileSync(rep.reportHtmlPath, 'utf8');
      const sum = JSON.parse(fs.readFileSync(rep.summaryPath, 'utf8'));
      assert.match(md, /\[CACHE_ROUTING_NOISE\]/);
      assert.match(md, /24\.5%/);
      assert.match(html, /CACHE_ROUTING_NOISE/);
      assert.equal(sum.cacheRoutingNoise, true);
      assert.equal(sum.cacheRoutingNoiseByModel['m-jitter'].detected, true);
      assert.equal(sum.cacheRoutingNoiseByModel['m-jitter'].uncompressedMeanR2ToR6Pct, 24.5);
    }

    const cleanB01 = summarizeBenchmarkRecords('B01', [
      { taskId: 't1', modelId: 'm-clean', arm: 'uncompressed', status: 'completed', passed: 1, total: 1, accuracyPct: 100, R1Pct: 88, R2ToR6SteadyPct: 94.2 },
      { taskId: 't1', modelId: 'm-clean', arm: 'dsh-basic', status: 'completed', passed: 1, total: 1, accuracyPct: 100, compactionTriggered: true, compressionRatio: 3.2, R1Pct: 70, R2ToR6SteadyPct: 91.0 },
    ], { armOrder: ['uncompressed', 'dsh-basic'] });

    const repHealthy = generateReport({
      outDir: outClean,
      benchmarks: { B01: cleanB01 },
      runConfig: { profile: 'core', noDsh: false },
      charts: true,
      lang: 'en',
    });
    const mdHealthy = fs.readFileSync(repHealthy.reportPath, 'utf8');
    const sumHealthy = JSON.parse(fs.readFileSync(repHealthy.summaryPath, 'utf8'));
    assert.doesNotMatch(mdHealthy, /\[CACHE_ROUTING_NOISE\]/);
    assert.equal(sumHealthy.cacheRoutingNoise, false);
    assert.equal(sumHealthy.cacheRoutingNoiseByModel['m-clean'].detected, false);
  } finally {
    fs.rmSync(outNoisyEn, { recursive: true, force: true });
    fs.rmSync(outNoisyZh, { recursive: true, force: true });
    fs.rmSync(outClean, { recursive: true, force: true });
  }
});

test('POST_COMPACTION_BUDGET_DRIFT audits oversized post-compaction contexts, emits report/HTML warnings, shows Avg After Tok, and bars drifting arms from Pareto Frontier', async () => {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acb-budget-drift-'));
  const repDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acb-budget-drift-rep-'));
  const prevEnv = process.env.ACB_DRIFT_KEY;
  process.env.ACB_DRIFT_KEY = 'sk-drift-mock';

  try {
    // 1. Live record-level detection: Rule A (after > 1.15 * thr) & Rule B (replayPeak > 1.75 * thr)
    const plugPath = path.join(outDir, 'passthrough-compactor.mjs');
    fs.writeFileSync(
      plugPath,
      `export async function compact({ messages, config }) {\n` +
      `  const sys = messages.filter((m) => m.role === 'system');\n` +
      `  if (config?.oversized) {\n` +
      `    return { messages: [...sys, { role: 'user', content: [{ type: 'text', text: 'oversized summary '.repeat(2600) }] }, ...messages.slice(-1)], compacted: true };\n` +
      `  }\n` +
      `  return { messages: [...sys, { role: 'user', content: [{ type: 'text', text: 'Compressed summary' }] }], compacted: true };\n` +
      `}\n`,
    );

    const runMock = async ({ armId, oversized = false, beforeTok, afterTok, replayPeak = null }) => runIsolatedArm({
      runConfig: {
        outDir,
        hostModules: null,
        effectiveWindow: 200000,
        maxTokens: 2048,
        strictWindow: false,
        arms: [{ id: armId, adapter: 'generic-fn', entry: plugPath, config: { oversized } }],
        manifest: { benchmarks: { B12: { thresholdRatio: 0.04, retainRatio: 0.01 } } },
      },
      benchId: 'B12',
      taskId: `bd-${armId}`,
      modelSpec: {
        id: 'mock',
        model: 'mock-1',
        baseUrl: 'https://mock.drift.local/v1',
        apiKeyEnv: 'ACB_DRIFT_KEY',
        contextWindow: 200000,
        maxTokens: 2048,
        reasoningEffort: 'none',
        pricing: null,
      },
      armName: armId,
      armSpec: { id: armId, adapter: 'generic-fn', entry: plugPath, config: { oversized } },
      systemPrompt: 'Sys',
      thresholdRatio: 0.04, // alignedThresholdTokens = 8000
      retainRatio: 0.01,
      wireFetchImpl: async (_url, init) => {
        const body = JSON.parse(Buffer.from(init.body).toString('utf8'));
        const txt = String(body.messages?.at(-1)?.content ?? '');
        const tok = txt.includes('"ready":true')
          ? (replayPeak ?? beforeTok)
          : afterTok;
        return new Response(makeSseText('OK', { promptTokens: tok }), {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        });
      },
      episodeFn: async ({ session, runTurn, maybeCompactDuringReplay, triggerCompactionIfNeeded }) => {
        if (replayPeak !== null) {
          appendSyntheticTurn(session, { turn: 1, userText: 'fill '.repeat(400), assistantText: 'ack', modelSpec: { model: 'mock-1' } });
          await maybeCompactDuringReplay({ turnNum: 1 });
        }
        await runTurn({ turnNum: 2, phaseName: 'before-probe', userText: 'Reply strictly with JSON: {"ready":true}', append: false, maxSteps: 1, autoCompactBeforeStep: false });
        // ~12.5K tokens synthetic turn so oversized=true leaves > 11K after compaction (> 1.15 * 8K = 9.2K)
        appendSyntheticTurn(session, { turn: 3, userText: 'large context '.repeat(3500), assistantText: 'ack '.repeat(400), modelSpec: { model: 'mock-1' } });
        await triggerCompactionIfNeeded('pressure');
        await runTurn({ turnNum: 4, phaseName: 'after-R1', userText: 'Answer', append: true, maxSteps: 2, autoCompactBeforeStep: true });
        return { passed: 100, total: 100, accuracyPct: 100 };
      },
    });

    const driftingRec = await runMock({
      armId: 'overweight-arm',
      oversized: true,
      beforeTok: 20000,
      afterTok: 15400,
      replayPeak: 18000, // > 1.75 * 8000 = 14000
    });
    assert.equal(driftingRec.status, 'completed', driftingRec.errorMessage ?? 'failed');
    assert.ok(driftingRec.postCompactionBudgetDrift, 'expected postCompactionBudgetDrift to be populated');
    assert.equal(driftingRec.postCompactionBudgetDrift.code, 'POST_COMPACTION_BUDGET_DRIFT');
    assert.ok(driftingRec.postCompactionBudgetDrift.reasons.includes('POST_COMPACTION_OVER_THRESHOLD'));
    assert.ok(driftingRec.postCompactionBudgetDrift.reasons.includes('REPLAY_PEAK_OVER_WINDOW'));

    const compliantRec = await runMock({
      armId: 'lean-arm',
      beforeTok: 12000,
      afterTok: 3600,
    });
    assert.equal(compliantRec.status, 'completed', compliantRec.errorMessage ?? 'failed');
    assert.equal(compliantRec.postCompactionBudgetDrift, null);

    // 2. Enforce-hard-wire-cap test: oversized non-uncompressed request receives HTTP 400 context_length_exceeded
    const hardCapRec = await runIsolatedArm({
      runConfig: {
        outDir,
        hostModules: null,
        effectiveWindow: 200000,
        maxTokens: 2048,
        enforceHardWireCap: true,
        arms: [{ id: 'lean-arm', adapter: 'generic-fn', entry: plugPath }],
        manifest: { benchmarks: { B12: { thresholdRatio: 0.04, retainRatio: 0.01 } } },
      },
      benchId: 'B12',
      taskId: 'hard-cap-exceed',
      modelSpec: {
        id: 'mock',
        model: 'mock-1',
        baseUrl: 'https://mock.drift.local/v1',
        apiKeyEnv: 'ACB_DRIFT_KEY',
        contextWindow: 200000,
        maxTokens: 2048,
        reasoningEffort: 'none',
        pricing: null,
      },
      armName: 'lean-arm',
      armSpec: { id: 'lean-arm', adapter: 'generic-fn', entry: plugPath },
      systemPrompt: 'Sys',
      thresholdRatio: 0.04, // thr=8000, hardCap = 14400
      retainRatio: 0.01,
      wireFetchImpl: async () => {
        throw new Error('upstream fetch should NOT be called when hardWireCap blocks payload');
      },
      episodeFn: async ({ runTurn }) => {
        await runTurn({
          turnNum: 1,
          phaseName: 'after-R1',
          userText: 'HUGE '.repeat(14000), // ~17.5k tokens > 14.4k cap
          append: true,
          maxSteps: 1,
          autoCompactBeforeStep: false,
        });
        return { passed: 100, total: 100, accuracyPct: 100 };
      },
    });
    assert.equal(hardCapRec.status, 'failed');
    assert.equal(hardCapRec.errorCode, 'CONTEXT_LENGTH_EXCEEDED');

    // 3. Report & Pareto Frontier test: higher-scoring overweight arm cannot steal Frontier from compliant arm
    const b11 = summarizeBenchmarkRecords('B11', [
      { taskId: 't1', modelId: 'm1', arm: 'uncompressed', status: 'completed', passed: 1, total: 1, accuracyPct: 100 },
      { taskId: 't2', modelId: 'm1', arm: 'uncompressed', status: 'completed', passed: 1, total: 1, accuracyPct: 100 },
      { taskId: 't3', modelId: 'm1', arm: 'uncompressed', status: 'completed', passed: 1, total: 1, accuracyPct: 100 },
      { taskId: 't4', modelId: 'm1', arm: 'uncompressed', status: 'completed', passed: 1, total: 1, accuracyPct: 100 },
      {
        taskId: 't1', modelId: 'm1', arm: 'overweight-arm', status: 'completed', passed: 1, total: 1, accuracyPct: 100,
        compactionTriggered: true, compressionRatio: 2.0, alignedThresholdTokens: 12000, wireAfterCompactionInput: 16200, peakWireInputTokens: 25000, replayHookUsed: true,
      },
      {
        taskId: 't2', modelId: 'm1', arm: 'overweight-arm', status: 'completed', passed: 1, total: 1, accuracyPct: 100,
        compactionTriggered: true, compressionRatio: 2.0, alignedThresholdTokens: 12000, wireAfterCompactionInput: 15800, peakWireInputTokens: 24000, replayHookUsed: true,
      },
      {
        taskId: 't3', modelId: 'm1', arm: 'overweight-arm', status: 'completed', passed: 1, total: 1, accuracyPct: 100,
        compactionTriggered: true, compressionRatio: 2.0, alignedThresholdTokens: 12000, wireAfterCompactionInput: 16200, peakWireInputTokens: 25000, replayHookUsed: true,
      },
      {
        taskId: 't4', modelId: 'm1', arm: 'overweight-arm', status: 'completed', passed: 1, total: 1, accuracyPct: 100,
        compactionTriggered: true, compressionRatio: 2.0, alignedThresholdTokens: 12000, wireAfterCompactionInput: 15800, peakWireInputTokens: 24000, replayHookUsed: true,
      },
      {
        taskId: 't1', modelId: 'm1', arm: 'compliant-arm', status: 'completed', passed: 1, total: 1, accuracyPct: 100,
        compactionTriggered: true, compressionRatio: 3.5, alignedThresholdTokens: 12000, wireAfterCompactionInput: 4800, peakWireInputTokens: 12500, replayHookUsed: true,
      },
      {
        taskId: 't2', modelId: 'm1', arm: 'compliant-arm', status: 'completed', passed: 1, total: 1, accuracyPct: 100,
        compactionTriggered: true, compressionRatio: 3.5, alignedThresholdTokens: 12000, wireAfterCompactionInput: 4900, peakWireInputTokens: 12300, replayHookUsed: true,
      },
      {
        taskId: 't3', modelId: 'm1', arm: 'compliant-arm', status: 'completed', passed: 1, total: 1, accuracyPct: 100,
        compactionTriggered: true, compressionRatio: 3.5, alignedThresholdTokens: 12000, wireAfterCompactionInput: 4800, peakWireInputTokens: 12500, replayHookUsed: true,
      },
      {
        taskId: 't4', modelId: 'm1', arm: 'compliant-arm', status: 'completed', passed: 0, total: 1, accuracyPct: 0,
        compactionTriggered: true, compressionRatio: 3.5, alignedThresholdTokens: 12000, wireAfterCompactionInput: 4900, peakWireInputTokens: 12300, replayHookUsed: true,
      },
    ], { armOrder: ['uncompressed', 'overweight-arm', 'compliant-arm'] });

    const rep = generateReport({
      outDir: repDir,
      benchmarks: { B11: b11 },
      runConfig: { profile: 'core', noDsh: true },
      charts: true,
      lang: 'zh',
    });

    const md = fs.readFileSync(rep.reportPath, 'utf8');
    const html = fs.readFileSync(rep.reportHtmlPath, 'utf8');
    const sum = JSON.parse(fs.readFileSync(rep.summaryPath, 'utf8'));

    assert.match(md, /平均压后 Tok/);
    assert.match(md, /16\.0k/);
    assert.match(md, /4\.8k/);
    assert.match(md, /POST_COMPACTION_BUDGET_DRIFT/);
    assert.match(md, /\[预算漂移\]/);
    assert.match(html, /POST_COMPACTION_BUDGET_DRIFT/);
    assert.match(html, /avgAfterTok/);

    const lb = sum.leaderboard.m1;
    const overRow = lb.find((r) => r.armName === 'overweight-arm');
    const cleanRow = lb.find((r) => r.armName === 'compliant-arm');
    assert.equal(overRow.isBudgetDrift, true);
    assert.equal(overRow.paretoOptimal, false);
    assert.equal(cleanRow.isBudgetDrift, false);
    assert.equal(cleanRow.paretoOptimal, true);
    assert.equal(cleanRow.avgAfterTokens, 4850);
  } finally {
    if (prevEnv === undefined) delete process.env.ACB_DRIFT_KEY;
    else process.env.ACB_DRIFT_KEY = prevEnv;
    fs.rmSync(outDir, { recursive: true, force: true });
    fs.rmSync(repDir, { recursive: true, force: true });
  }
});

test('interpolateTemplate supports generic {{num}}, {{scale}}, and {{clampScale}} across benchmark thresholds', () => {
  const tpl = {
    port: '{{num:port}}',
    upstream: 'http://127.0.0.1:{{wirePort}}',
    compress: {
      modelContextLimit: '{{num:modelContextLimit}}',
      scaledRaw: '{{scale:thresholdTokens:0.25}}',
      nudgeGrowthTokens: '{{clampScale:thresholdTokens:0.2:512:6000}}',
      minPressureBenefitTokens: '{{clampScale:thresholdTokens:0.05:256:1200}}',
      nestedArr: ['prefix-{{clampScale:thresholdTokens:0.1:256:3000}}', { inner: '{{scale:retainTokens:1.5}}' }],
    },
  };

  // B12-scale small window (8K)
  const small = interpolateTemplate(tpl, { port: 9101, wirePort: 9202, modelContextLimit: 17778, thresholdTokens: 8000, retainTokens: 2000 });
  assert.equal(small.port, 9101);
  assert.equal(small.upstream, 'http://127.0.0.1:9202');
  assert.equal(small.compress.modelContextLimit, 17778);
  assert.equal(small.compress.scaledRaw, 2000);
  assert.equal(small.compress.nudgeGrowthTokens, 1600);
  assert.equal(small.compress.minPressureBenefitTokens, 400);
  assert.equal(small.compress.nestedArr[0], 'prefix-800');
  assert.equal(small.compress.nestedArr[1].inner, 3000);

  // Min-clamp check on very small threshold (1K -> 200 < 512 => 512)
  const tiny = interpolateTemplate(tpl, { port: 9101, wirePort: 9202, modelContextLimit: 2222, thresholdTokens: 1000, retainTokens: 250 });
  assert.equal(tiny.compress.nudgeGrowthTokens, 512);
  assert.equal(tiny.compress.minPressureBenefitTokens, 256);

  // Max-clamp check on large window (60K -> 12K > 6000 => 6000)
  const large = interpolateTemplate(tpl, { port: 9101, wirePort: 9202, modelContextLimit: 133333, thresholdTokens: 60000, retainTokens: 15000 });
  assert.equal(large.compress.scaledRaw, 15000);
  assert.equal(large.compress.nudgeGrowthTokens, 6000);
  assert.equal(large.compress.minPressureBenefitTokens, 1200);
  assert.equal(large.compress.nestedArr[0], 'prefix-3000');
});

test('estimateTextTokens & estimateFullMessageTokens apply CJK-aware weights (1.2x CJK, 0.85x punct, 0.30x ASCII)', () => {
  // 12 CJK chars (14.4) + 2 CJK punct chars (1.7) => ceil(16.1) = 17
  const zhSample = '今天天气真不错，适合喝咖啡。';
  assert.equal(estimateTextTokens(zhSample), 17);
  // 40 ASCII chars * 0.30 = 12
  assert.equal(estimateTextTokens('a'.repeat(40)), 12);

  const zhMsgTok = estimateFullMessageTokens({
    role: 'user',
    content: [{ type: 'text', text: '测试中文长度'.repeat(100) }], // 600 CJK chars -> 720 tokens (+8 overhead = 728)
  });
  assert.equal(zhMsgTok, 728);
});

test('strict-window defaults to true, rejects oversized non-uncompressed requests with 400 context_length_exceeded, exempts uncompressed/compaction/before-probe, and emits WINDOW_OVERFLOW alerts', async () => {
  const defaultCfg = resolveBenchmarkConfig({ model: 'gpt-4.1' });
  assert.equal(defaultCfg.strictWindow, true);
  const disabledCfg = resolveBenchmarkConfig({ model: 'gpt-4.1', 'no-strict-window': true });
  assert.equal(disabledCfg.strictWindow, false);

  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acb-strict-win-'));
  const repDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acb-strict-win-rep-'));
  const prevEnv = process.env.ACB_STRICT_KEY;
  process.env.ACB_STRICT_KEY = 'sk-strict-mock';

  try {
    // 1. Default strictWindow=true rejects oversized main chat request (> round(8000/0.8)*1.08 = 10800) without calling upstream
    const compactorPath = path.join(outDir, 'noop-compactor.mjs');
    fs.writeFileSync(
      compactorPath,
      'export async function compact({ messages }) { return { messages, compacted: false }; }\n',
    );
    let upstreamHitsOnReject = 0;
    const rejectedRec = await runIsolatedArm({
      runConfig: {
        outDir,
        hostModules: null,
        effectiveWindow: 200000,
        maxTokens: 2048,
        arms: [{ id: 'noop-comp', adapter: 'generic-fn', entry: compactorPath }],
        manifest: { benchmarks: { B12: { thresholdRatio: 0.04, retainRatio: 0.01 } } },
      },
      benchId: 'B12',
      taskId: 'strict-reject',
      modelSpec: {
        id: 'mock',
        model: 'mock-1',
        baseUrl: 'https://mock.strict.local/v1',
        apiKeyEnv: 'ACB_STRICT_KEY',
        contextWindow: 200000,
        maxTokens: 2048,
        reasoningEffort: 'none',
        pricing: null,
      },
      armName: 'noop-comp',
      systemPrompt: 'Sys',
      thresholdRatio: 0.04, // alignedThreshold=8000, strictWindowLimit=10000, hardRejectTokens=10800
      retainRatio: 0.01,
      wireFetchImpl: async () => {
        upstreamHitsOnReject += 1;
        return new Response(makeSseText('OK', { promptTokens: 500 }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
      },
      episodeFn: async ({ runTurn }) => {
        // before-probe is exempt even if message is large; after-R1 > 10800 CJK tokens is rejected locally
        await runTurn({ turnNum: 1, phaseName: 'before-probe', userText: '测试'.repeat(6000), append: false, maxSteps: 1, autoCompactBeforeStep: false });
        await runTurn({ turnNum: 2, phaseName: 'after-R1', userText: '测试'.repeat(6000), append: true, maxSteps: 1, autoCompactBeforeStep: false });
        return { passed: 100, total: 100, accuracyPct: 100 };
      },
    });
    assert.equal(upstreamHitsOnReject, 1, 'before-probe must be exempt (1 upstream hit), oversized after-R1 must be blocked before upstream');
    assert.equal(rejectedRec.status, 'failed');
    assert.equal(rejectedRec.errorCode, 'CONTEXT_LENGTH_EXCEEDED');

    // 2. Uncompressed arm is exempt even on oversized requests
    let uncompHits = 0;
    const uncompRec = await runIsolatedArm({
      runConfig: {
        outDir,
        hostModules: null,
        effectiveWindow: 200000,
        maxTokens: 2048,
        arms: [{ id: 'uncompressed', adapter: 'uncompressed' }],
        manifest: { benchmarks: { B12: { thresholdRatio: 0.04, retainRatio: 0.01 } } },
      },
      benchId: 'B12',
      taskId: 'strict-exempt-uncompressed',
      modelSpec: {
        id: 'mock',
        model: 'mock-1',
        baseUrl: 'https://mock.strict.local/v1',
        apiKeyEnv: 'ACB_STRICT_KEY',
        contextWindow: 200000,
        maxTokens: 2048,
        reasoningEffort: 'none',
        pricing: null,
      },
      armName: 'uncompressed',
      systemPrompt: 'Sys',
      thresholdRatio: 0.04,
      retainRatio: 0.01,
      wireFetchImpl: async () => {
        uncompHits += 1;
        return new Response(makeSseText('OK', { promptTokens: 25000 }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
      },
      episodeFn: async ({ runTurn }) => {
        await runTurn({ turnNum: 1, phaseName: 'after-R1', userText: '测试'.repeat(6000), append: true, maxSteps: 1, autoCompactBeforeStep: false });
        return { passed: 100, total: 100, accuracyPct: 100 };
      },
    });
    assert.equal(uncompRec.status, 'completed');
    assert.equal(uncompHits, 1);
    assert.equal(uncompRec.windowOverflowCount, 0);

    // 3. Allowed request whose upstream returns usage.inputTokens > strictWindowLimit * 1.12 records windowOverflowCount & emits WINDOW_OVERFLOW
    const overflowRec = await runIsolatedArm({
      runConfig: {
        outDir,
        hostModules: null,
        effectiveWindow: 200000,
        maxTokens: 2048,
        arms: [{ id: 'noop-comp', adapter: 'generic-fn', entry: compactorPath }],
        manifest: { benchmarks: { B12: { thresholdRatio: 0.04, retainRatio: 0.01 } } },
      },
      benchId: 'B12',
      taskId: 'strict-overflow-usage',
      modelSpec: {
        id: 'mock',
        model: 'mock-1',
        baseUrl: 'https://mock.strict.local/v1',
        apiKeyEnv: 'ACB_STRICT_KEY',
        contextWindow: 200000,
        maxTokens: 2048,
        reasoningEffort: 'none',
        pricing: null,
      },
      armName: 'noop-comp',
      systemPrompt: 'Sys',
      thresholdRatio: 0.04, // strictLimit = 10000, overflow > 11200
      retainRatio: 0.01,
      wireFetchImpl: async () => new Response(makeSseText('OK', { promptTokens: 13500 }), { status: 200, headers: { 'content-type': 'text/event-stream' } }),
      episodeFn: async ({ runTurn }) => {
        await runTurn({ turnNum: 1, phaseName: 'after-R1', userText: 'Short question', append: true, maxSteps: 1, autoCompactBeforeStep: false });
        return { passed: 100, total: 100, accuracyPct: 100 };
      },
    });
    assert.equal(overflowRec.status, 'completed');
    assert.equal(overflowRec.strictWindowLimit, 10000);
    assert.equal(overflowRec.windowOverflowCount, 1);

    const b12Sum = summarizeBenchmarkRecords('B12', [
      { ...uncompRec, taskId: 't1', arm: 'uncompressed' },
      { ...overflowRec, taskId: 't1', arm: 'noop-comp' },
    ], { armOrder: ['uncompressed', 'noop-comp'] });
    const rep = generateReport({ outDir: repDir, benchmarks: { B12: b12Sum }, runConfig: { profile: 'core', noDsh: true }, charts: true, lang: 'zh' });
    const md = fs.readFileSync(rep.reportPath, 'utf8');
    const html = fs.readFileSync(rep.reportHtmlPath, 'utf8');
    assert.match(md, /WINDOW_OVERFLOW/);
    assert.match(html, /WINDOW_OVERFLOW/);
  } finally {
    if (prevEnv === undefined) delete process.env.ACB_STRICT_KEY;
    else process.env.ACB_STRICT_KEY = prevEnv;
    fs.rmSync(outDir, { recursive: true, force: true });
    fs.rmSync(repDir, { recursive: true, force: true });
  }
});

test('runConcurrentJobs dynamicPerModelMax splits active throttle across remainingModels and grants full maxGlobal after one model finishes', async () => {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acb-dyn-conc-'));
  const resultsDir = path.join(outDir, 'results');
  fs.mkdirSync(resultsDir, { recursive: true });
  const cfgPath = path.join(outDir, 'resolved-config.json');
  fs.writeFileSync(cfgPath, '{}', 'utf8');

  const mA = { id: 'm-a', model: 'm-a' };
  const mB = { id: 'm-b', model: 'm-b' };
  const armSpec = { id: 'comp-a', adapter: 'sliding-window' };

  try {
    const active = { 'm-a': 0, 'm-b': 0 };
    const peak = { 'm-a': 0, 'm-b': 0 };
    const jobs = [
      ...Array.from({ length: 4 }, (_, i) => ({ benchId: 'B01', taskId: `b-${i}`, modelSpec: mB, armSpec, workerPath: 'w.mjs' })),
      ...Array.from({ length: 16 }, (_, i) => ({ benchId: 'B01', taskId: `a-${i}`, modelSpec: mA, armSpec, workerPath: 'w.mjs' })),
    ];

    await runConcurrentJobs({
      runConfig: {
        outDir,
        concurrency: 12,
        jobRetries: 0,
        budget: null,
        models: [mA, mB],
        manifest: { benchmarks: { B01: { requiresDocker: false } } },
      },
      configFilePath: cfgPath,
      jobs,
      spawnFn: async ({ job }) => {
        const mid = job.modelSpec.id;
        active[mid] += 1;
        peak[mid] = Math.max(peak[mid], active[mid]);
        await new Promise((r) => setTimeout(r, mid === 'm-b' ? 10 : 40));
        fs.appendFileSync(path.join(resultsDir, 'B01.jsonl'), JSON.stringify({
          benchId: 'B01', taskId: job.taskId, modelId: mid, arm: 'comp-a',
          status: 'completed', passed: 1, total: 1, accuracyPct: 100,
        }) + '\n');
        active[mid] -= 1;
        return { code: 0, stdout: '', stderr: '' };
      },
    });

    assert.equal(peak['m-a'], 12, `Remaining model must scale up to full concurrency=12 once m-b finishes, got ${peak['m-a']}`);
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true });
  }
});

function createFakeVenvExecutables(venvDir) {
  const pyPath = process.platform === 'win32'
    ? path.join(venvDir, 'Scripts', 'python.exe')
    : path.join(venvDir, 'bin', 'python');
  fs.mkdirSync(path.dirname(pyPath), { recursive: true });
  fs.writeFileSync(pyPath, process.platform === 'win32' ? 'fake-python' : '#!/bin/sh\n', 'utf8');
  return pyPath;
}

test('resolvePythonExecutable skips incomplete venvs lacking requiredModule and hits next usable interpreter', () => {
  const tmpCache = fs.mkdtempSync(path.join(os.tmpdir(), 'acb-py-probe-'));
  const prevAppworld = process.env.APPWORLD_PYTHON;
  const prevBench = process.env.BENCH_PYTHON;
  delete process.env.APPWORLD_PYTHON;
  delete process.env.BENCH_PYTHON;

  try {
    const brokenPy = createFakeVenvExecutables(path.join(tmpCache, 'appworld'));
    const workingPy = createFakeVenvExecutables(path.join(tmpCache, 'venvs', 'appworld'));

    // Backward-compatible mode without requiredModule returns the first existing venv candidate
    const legacySelected = resolvePythonExecutable(
      { cacheDir: tmpCache },
      ['APPWORLD_PYTHON', 'BENCH_PYTHON'],
      ['appworld', '.venv-appworld', '.venv'],
    );
    assert.equal(legacySelected, brokenPy);

    // With requiredModule + probeModule, incomplete brokenPy is skipped in favor of workingPy
    const probed = [];
    const selected = resolvePythonExecutable(
      { cacheDir: tmpCache },
      ['APPWORLD_PYTHON', 'BENCH_PYTHON'],
      ['appworld', '.venv-appworld', '.venv'],
      {
        requiredModule: 'appworld',
        probeModule: (candidate, mod) => {
          assert.equal(mod, 'appworld');
          probed.push(candidate);
          if (candidate === brokenPy) {
            return { ok: false, reason: "ModuleNotFoundError: No module named 'appworld'" };
          }
          if (candidate === workingPy) {
            return { ok: true };
          }
          return { ok: false, reason: 'unexpected candidate' };
        },
      },
    );
    assert.equal(selected, workingPy);
    assert.deepEqual(probed, [brokenPy, workingPy]);

    // Env override pointing to a broken venv is tried first, skipped on probe failure, and falls through to workingPy
    const envBrokenPy = createFakeVenvExecutables(path.join(tmpCache, 'env-broken-venv'));
    process.env.APPWORLD_PYTHON = envBrokenPy;
    const probedWithEnv = [];
    const selectedAfterEnvSkip = resolvePythonExecutable(
      { cacheDir: tmpCache },
      ['APPWORLD_PYTHON', 'BENCH_PYTHON'],
      ['appworld', '.venv-appworld', '.venv'],
      {
        requiredModule: 'appworld',
        probeModule: (candidate) => {
          probedWithEnv.push(candidate);
          if (candidate === workingPy) return { ok: true };
          return { ok: false, reason: "ModuleNotFoundError: No module named 'appworld'" };
        },
      },
    );
    assert.equal(selectedAfterEnvSkip, workingPy);
    assert.deepEqual(probedWithEnv, [envBrokenPy, brokenPy, workingPy]);
  } finally {
    if (prevAppworld === undefined) delete process.env.APPWORLD_PYTHON;
    else process.env.APPWORLD_PYTHON = prevAppworld;
    if (prevBench === undefined) delete process.env.BENCH_PYTHON;
    else process.env.BENCH_PYTHON = prevBench;
    fs.rmSync(tmpCache, { recursive: true, force: true });
  }
});

test('resolvePythonExecutable real execFileSync probe skips broken fake venv and throws actionable error when all candidates fail', () => {
  const tmpCache = fs.mkdtempSync(path.join(os.tmpdir(), 'acb-py-realprobe-'));
  const prevAppworld = process.env.APPWORLD_PYTHON;
  const prevTau2 = process.env.TAU2_PYTHON;
  const prevBench = process.env.BENCH_PYTHON;
  delete process.env.APPWORLD_PYTHON;
  delete process.env.TAU2_PYTHON;
  delete process.env.BENCH_PYTHON;

  try {
    const brokenAppworldPy = createFakeVenvExecutables(path.join(tmpCache, 'appworld'));

    assert.throws(
      () =>
        resolvePythonExecutable(
          { cacheDir: tmpCache },
          ['APPWORLD_PYTHON', 'BENCH_PYTHON'],
          ['appworld', '.venv-appworld', '.venv'],
          { requiredModule: '__acb_missing_test_module_xyz__' },
        ),
      (err) => {
        assert.match(err.message, /__acb_missing_test_module_xyz__/);
        assert.ok(err.message.includes(brokenAppworldPy), `Expected broken venv path in error:\n${err.message}`);
        assert.match(err.message, /APPWORLD_PYTHON/);
        assert.match(err.message, /node cli\.mjs prepare/);
        return true;
      },
    );

    assert.throws(
      () =>
        resolvePythonExecutable(
          { cacheDir: tmpCache },
          ['TAU2_PYTHON', 'BENCH_PYTHON'],
          ['tau2', '.venv-tau2', '.venv'],
          { requiredModule: '__acb_missing_tau2_test__' },
        ),
      (err) => {
        assert.match(err.message, /__acb_missing_tau2_test__/);
        assert.match(err.message, /TAU2_PYTHON/);
        assert.match(err.message, /node cli\.mjs prepare/);
        return true;
      },
    );

    let hasSystemPython = false;
    for (const sysPy of (process.platform === 'win32' ? ['python', 'python3'] : ['python3', 'python'])) {
      try {
        execFileSync(sysPy, ['-c', 'import json'], { stdio: 'ignore', timeout: 5000, windowsHide: true });
        hasSystemPython = true;
        break;
      } catch {}
    }
    if (hasSystemPython) {
      const resolvedSystem = resolvePythonExecutable(
        { cacheDir: tmpCache },
        ['APPWORLD_PYTHON'],
        ['appworld'],
        { requiredModule: 'json' },
      );
      assert.ok(
        resolvedSystem === 'python' || resolvedSystem === 'python3',
        `Expected real system python fallback after skipping broken fake venv, got: ${resolvedSystem}`,
      );
    }

    // Static check: B09 passes requiredModule: 'appworld' and B10 passes requiredModule: 'tau2'
    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    const b09Src = fs.readFileSync(path.join(repoRoot, 'workers', 'b09.mjs'), 'utf8');
    const b10Src = fs.readFileSync(path.join(repoRoot, 'workers', 'b10.mjs'), 'utf8');
    assert.match(b09Src, /resolvePythonExecutable\([\s\S]*requiredModule:\s*'appworld'/);
    assert.match(b10Src, /resolvePythonExecutable\([\s\S]*requiredModule:\s*'tau2'/);
  } finally {
    if (prevAppworld === undefined) delete process.env.APPWORLD_PYTHON;
    else process.env.APPWORLD_PYTHON = prevAppworld;
    if (prevTau2 === undefined) delete process.env.TAU2_PYTHON;
    else process.env.TAU2_PYTHON = prevTau2;
    if (prevBench === undefined) delete process.env.BENCH_PYTHON;
    else process.env.BENCH_PYTHON = prevBench;
    fs.rmSync(tmpCache, { recursive: true, force: true });
  }
});

test('createOpenAiWire allows slow steady chunked streaming past idle window and aborts promptly on stream stall or total cap', async () => {
  const modelSpec = {
    id: 'mock-stream-model',
    model: 'mock-stream-model',
    baseUrl: 'https://mock.upstream.local/v1',
    contextWindow: 100000,
    maxTokens: 16384,
    pricing: { inputPerMTok: 1, outputPerMTok: 1, cacheReadPerMTok: 0.1 },
  };
  const encoder = new TextEncoder();

  // 1) Slow steady streaming: 6 chunks spaced 55ms apart (~330ms > 130ms idle/firstByte) must finish 200 intact
  {
    const slowChunks = [
      'data: {"model":"mock-stream-model","choices":[{"delta":{"content":"part1 "}}]}\n\n',
      'data: {"model":"mock-stream-model","choices":[{"delta":{"content":"part2 "}}]}\n\n',
      'data: {"model":"mock-stream-model","choices":[{"delta":{"content":"part3 "}}]}\n\n',
      'data: {"model":"mock-stream-model","choices":[{"delta":{"content":"part4 "}}]}\n\n',
      'data: {"model":"mock-stream-model","choices":[{"delta":{"content":"part5"}}]}\n\n',
      'data: {"model":"mock-stream-model","choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":100,"completion_tokens":20}}\n\ndata: [DONE]\n\n',
    ];
    const fetchImpl = async () => {
      let idx = 0;
      const body = new ReadableStream({
        async pull(controller) {
          if (idx >= slowChunks.length) {
            controller.close();
            return;
          }
          await new Promise((r) => setTimeout(r, 55));
          controller.enqueue(encoder.encode(slowChunks[idx++]));
        },
      });
      return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    };
    const wire = createOpenAiWire({
      benchId: 'B03',
      taskId: 'slow-steady',
      modelSpec,
      armName: 'test-arm',
      apiKey: 'mock-key',
      fetchImpl,
      gatewayRetryDelaysMs: [],
      firstByteTimeoutMs: 130,
      streamIdleTimeoutMs: 130,
      totalTimeoutMs: 3000,
    });
    const resp = await wire.dispatch({
      method: 'POST',
      url: '/chat/completions',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'mock-stream-model', messages: [{ role: 'user', content: 'hi' }], stream: true }),
    });
    assert.equal(resp.status, 200);
    for (const part of ['part1 ', 'part2 ', 'part3 ', 'part4 ', 'part5', '[DONE]']) {
      assert.ok(resp.bodyText.includes(part), `Expected slow stream output to contain "${part}"`);
    }
    assert.equal(wire.wireCalls.length, 1);
    assert.equal(wire.wireCalls[0].error, null);
  }

  // 2) Mid-stream stall (> streamIdleTimeoutMs after first chunk) aborts promptly with WIRE_STREAM_IDLE_TIMEOUT
  {
    let releaseStall = null;
    const fetchImpl = async (_url, init) => {
      let sentFirst = false;
      const onStop = () => {
        if (releaseStall) {
          releaseStall();
          releaseStall = null;
        }
      };
      init?.signal?.addEventListener('abort', onStop, { once: true });
      const body = new ReadableStream({
        async pull(controller) {
          if (!sentFirst) {
            sentFirst = true;
            await new Promise((r) => setTimeout(r, 10));
            controller.enqueue(encoder.encode('data: {"model":"mock-stream-model","choices":[{"delta":{"content":"hello"}}]}\n\n'));
            return;
          }
          await new Promise((resolve) => {
            releaseStall = resolve;
            if (init?.signal?.aborted) onStop();
          });
        },
        cancel() {
          onStop();
        },
      });
      return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    };
    const wire = createOpenAiWire({
      benchId: 'B03',
      taskId: 'mid-stall',
      modelSpec,
      armName: 'test-arm',
      apiKey: 'mock-key',
      fetchImpl,
      gatewayRetryDelaysMs: [],
      firstByteTimeoutMs: 500,
      streamIdleTimeoutMs: 80,
      totalTimeoutMs: 10000,
    });
    const started = Date.now();
    const resp = await wire.dispatch({
      method: 'POST',
      url: '/chat/completions',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'mock-stream-model', messages: [{ role: 'user', content: 'hi' }], stream: true }),
    });
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 2000, `Expected stalled stream to abort well before 10s totalTimeoutMs, took ${elapsed}ms`);
    assert.equal(resp.status, 502);
    assert.match(resp.bodyText, /WIRE_STREAM_IDLE_TIMEOUT/);
    assert.equal(wire.wireCalls.length, 1);
    assert.match(wire.wireCalls[0].error ?? '', /WIRE_STREAM_IDLE_TIMEOUT/);
  }

  // 3) Total wall-clock cap aborts with WIRE_TOTAL_TIMEOUT even when chunks keep arriving
  {
    let stopTick = false;
    const fetchImpl = async (_url, init) => {
      init?.signal?.addEventListener('abort', () => { stopTick = true; }, { once: true });
      const body = new ReadableStream({
        async pull(controller) {
          if (stopTick) return;
          await new Promise((r) => setTimeout(r, 35));
          if (!stopTick) {
            controller.enqueue(encoder.encode('data: {"model":"mock-stream-model","choices":[{"delta":{"content":"x"}}]}\n\n'));
          }
        },
        cancel() {
          stopTick = true;
        },
      });
      return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    };
    const wire = createOpenAiWire({
      benchId: 'B03',
      taskId: 'total-cap',
      modelSpec,
      armName: 'test-arm',
      apiKey: 'mock-key',
      fetchImpl,
      gatewayRetryDelaysMs: [],
      firstByteTimeoutMs: 500,
      streamIdleTimeoutMs: 300,
      totalTimeoutMs: 140,
    });
    const started = Date.now();
    const resp = await wire.dispatch({
      method: 'POST',
      url: '/chat/completions',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'mock-stream-model', messages: [{ role: 'user', content: 'hi' }], stream: true }),
    });
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 2000, `Expected totalTimeoutMs cap to fire promptly, took ${elapsed}ms`);
    assert.equal(resp.status, 502);
    assert.match(resp.bodyText, /WIRE_TOTAL_TIMEOUT/);
    assert.equal(wire.wireCalls.length, 1);
    assert.match(wire.wireCalls[0].error ?? '', /WIRE_TOTAL_TIMEOUT/);
  }
});

test('callModelWithRetry composes caller signal via AbortSignal.any and downstream timeouts match 100K budgets', async () => {
  const callerAc = new AbortController();
  let observedSignal = null;
  const mockHost = { BlockAssembler: StandaloneBlockAssembler };
  const mockAdapter = {
    async *stream(reqParams) {
      observedSignal = reqParams.signal;
      assert.ok(observedSignal && typeof observedSignal.aborted === 'boolean');
      assert.equal(observedSignal.aborted, false);
      callerAc.abort(new Error('CALLER_ABORTED'));
      assert.equal(observedSignal.aborted, true);
      yield { type: 'text-delta', index: 0, text: 'ok' };
      yield { type: 'finish', reason: { kind: 'stop' } };
    },
  };

  const res = await callModelWithRetry(
    mockHost,
    mockAdapter,
    {
      model: 'mock-model',
      sessionId: 'sess-signal',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      purpose: 'chat',
      signal: callerAc.signal,
    },
    {
      maxAttempts: 1,
      modelSpec: { id: 'mock-model', model: 'mock-model', maxTokens: 4096, contextWindow: 100000 },
    },
  );
  assert.equal(res.attempts, 1);
  assert.equal(observedSignal?.aborted, true);

  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const wireSrc = fs.readFileSync(path.join(repoRoot, 'lib', 'openai-wire.mjs'), 'utf8');
  const dshPluginSrc = fs.readFileSync(path.join(repoRoot, 'adapters', 'dsh-plugin.mjs'), 'utf8');
  const sessionRunnerSrc = fs.readFileSync(path.join(repoRoot, 'lib', 'session-runner.mjs'), 'utf8');

  assert.match(wireSrc, /AbortSignal\.timeout\(660000\)/);
  assert.match(wireSrc, /AbortSignal\.any\(\[params\.signal,\s*attemptTimeoutSignal\]\)/);
  assert.match(dshPluginSrc, /localHttpRequest\([^)]*timeoutMs\s*=\s*600000/);
  assert.match(dshPluginSrc, /startWireProxyHop[\s\S]*?timeoutMs:\s*600000/);
  assert.match(dshPluginSrc, /summaryTimeoutMs:\s*300000/);
  assert.match(sessionRunnerSrc, /compactIfNeeded\(adapterCtx,\s*trigger,\s*AbortSignal\.timeout\(600000\)\)/);
});

test('createOpenAiPiAdapter normalizes legacy toolResult messages to DSH role=tool with toolCallId', async () => {
  let seenMessages = null;
  const mockHost = {
    pi: {
      Config: (c) => c,
      apply(ctx) {
        ctx.llm.registerAdapter('bench', {
          async *stream(opts) {
            seenMessages = opts.messages;
            yield { type: 'text-delta', index: 0, text: 'verified' };
            yield { type: 'finish', reason: { kind: 'stop' } };
          },
        });
      },
    },
  };
  const piWrap = createOpenAiPiAdapter(
    mockHost,
    'http://127.0.0.1:1/v1',
    { id: 'mock-gpt', model: 'mock-gpt', contextWindow: 100000, maxTokens: 4096, reasoningEffort: 'none' },
    { apiKey: 'test-key', redact: (s) => s },
  );

  try {
    const legacyMessages = [
      { id: 's1', role: 'system', content: [{ type: 'text', text: 'sys' }], source: { kind: 'system-prompt' } },
      { id: 'u1', role: 'user', content: [{ type: 'text', text: 'find user' }], source: { kind: 'user' } },
      {
        id: 'a1',
        role: 'assistant',
        content: [{ type: 'tool-call', id: 'call_1', name: 'find_user_id_by_name_zip', arguments: '{}' }],
        source: { kind: 'model', provider: 'bench', model: 'mock-gpt' },
      },
      {
        id: 't1',
        role: 'toolResult',
        content: [{ type: 'text', text: 'yusuf_rossi_9620' }],
        isError: false,
        source: { kind: 'tool-result', callId: 'call_1', toolName: 'find_user_id_by_name_zip' },
      },
    ];
    for await (const _ of piWrap.adapter.stream({ model: 'mock-gpt', messages: legacyMessages })) {}
    assert.ok(Array.isArray(seenMessages) && seenMessages.length === 4);
    assert.equal(seenMessages[3].role, 'tool');
    assert.equal(seenMessages[3].toolCallId, 'call_1');
    assert.equal(seenMessages[3].source.kind, 'tool');
    assert.equal(seenMessages[3].source.callId, 'call_1');
    assert.equal(seenMessages[3].source.toolName, 'find_user_id_by_name_zip');
  } finally {
    piWrap.dispose();
  }
});

test('resolvePythonExecutable uses lightweight find_spec (45s timeout) and trusts explicit env override on ETIMEDOUT', () => {
  assert.equal(PYTHON_MODULE_PROBE_TIMEOUT_MS, 45000);
  const script = buildPythonModuleProbeScript('tau2');
  assert.match(script, /importlib\.util\.find_spec\("tau2"\)/);
  assert.doesNotMatch(script, /^\s*import\s+tau2\b/m);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acb-py-findspec-'));
  const prevTau2 = process.env.TAU2_PYTHON;
  const prevAppworld = process.env.APPWORLD_PYTHON;
  const prevPyPath = process.env.PYTHONPATH;
  delete process.env.TAU2_PYTHON;
  delete process.env.APPWORLD_PYTHON;

  try {
    // 1) Real Python proof: find_spec succeeds WITHOUT executing package __init__.py body
    let hasSystemPython = false;
    for (const sysPy of (process.platform === 'win32' ? ['python', 'python3'] : ['python3', 'python'])) {
      try {
        execFileSync(sysPy, ['-c', 'import importlib.util'], { stdio: 'ignore', timeout: 5000, windowsHide: true });
        hasSystemPython = true;
        break;
      } catch {}
    }
    if (hasSystemPython) {
      const pkgRoot = path.join(tmpDir, 'pylibs');
      const pkgDir = path.join(pkgRoot, '__acb_findspec_probe_pkg');
      fs.mkdirSync(pkgDir, { recursive: true });
      fs.writeFileSync(
        path.join(pkgDir, '__init__.py'),
        'raise RuntimeError("MUST_NOT_EXECUTE_MODULE_BODY")\n',
        'utf8',
      );
      process.env.PYTHONPATH = prevPyPath ? `${pkgRoot}${path.delimiter}${prevPyPath}` : pkgRoot;
      const found = resolvePythonExecutable(
        { cacheDir: tmpDir },
        ['TAU2_PYTHON'],
        [],
        { requiredModule: '__acb_findspec_probe_pkg' },
      );
      assert.ok(found === 'python' || found === 'python3', `Expected find_spec match without executing __init__.py, got ${found}`);
    }

    // 2) Explicit env override (TAU2_PYTHON): transient ETIMEDOUT retries once and succeeds
    const envPy = createFakeVenvExecutables(path.join(tmpDir, 'explicit-env-venv'));
    const cachePy = createFakeVenvExecutables(path.join(tmpDir, 'tau2'));
    process.env.TAU2_PYTHON = envPy;

    let retryCalls = 0;
    const retriedPath = resolvePythonExecutable(
      { cacheDir: tmpDir },
      ['TAU2_PYTHON'],
      ['tau2'],
      {
        requiredModule: 'tau2',
        probeModule: (candidate) => {
          assert.equal(candidate, envPy);
          retryCalls += 1;
          return retryCalls === 1
            ? { ok: false, timedOut: true, reason: 'probe timed out (45000ms: ETIMEDOUT)' }
            : { ok: true, timedOut: false };
        },
      },
    );
    assert.equal(retriedPath, envPy);
    assert.equal(retryCalls, 2);

    // 3) Explicit env override still fails ETIMEDOUT after retry -> trusted directly (never downgraded to missing module)
    let doubleTimeoutCalls = 0;
    const trustedPath = resolvePythonExecutable(
      { cacheDir: tmpDir },
      ['TAU2_PYTHON'],
      ['tau2'],
      {
        requiredModule: 'tau2',
        probeModule: (candidate) => {
          doubleTimeoutCalls += 1;
          assert.equal(candidate, envPy);
          return { ok: false, timedOut: true, reason: 'spawnSync python.exe ETIMEDOUT' };
        },
      },
    );
    assert.equal(trustedPath, envPy);
    assert.equal(doubleTimeoutCalls, 2);

    // 4) Explicit env override returning genuine non-timeout failure still skips to next working candidate
    const missingEnvCalls = [];
    const fallbackAfterMissing = resolvePythonExecutable(
      { cacheDir: tmpDir },
      ['TAU2_PYTHON'],
      ['tau2'],
      {
        requiredModule: 'tau2',
        probeModule: (candidate) => {
          missingEnvCalls.push(candidate);
          if (candidate === envPy) return { ok: false, timedOut: false, reason: 'find_spec failed' };
          if (candidate === cachePy) return { ok: true, timedOut: false };
          return { ok: false, timedOut: false, reason: 'unexpected' };
        },
      },
    );
    assert.equal(fallbackAfterMissing, cachePy);
    assert.deepEqual(missingEnvCalls, [envPy, cachePy]);

    // 5) Non-env cache candidate timing out skips to next working candidate
    delete process.env.TAU2_PYTHON;
    const secondVenvPy = createFakeVenvExecutables(path.join(tmpDir, '.venv-tau2'));
    const cacheTimeoutCalls = [];
    const skippedTimeoutCache = resolvePythonExecutable(
      { cacheDir: tmpDir },
      ['TAU2_PYTHON'],
      ['tau2', '.venv-tau2'],
      {
        requiredModule: 'tau2',
        probeModule: (candidate) => {
          cacheTimeoutCalls.push(candidate);
          if (candidate === cachePy) return { ok: false, timedOut: true, reason: 'spawnSync ETIMEDOUT' };
          if (candidate === secondVenvPy) return { ok: true, timedOut: false };
          return { ok: false, timedOut: false, reason: 'unexpected' };
        },
      },
    );
    assert.equal(skippedTimeoutCache, secondVenvPy);
    assert.deepEqual(cacheTimeoutCalls, [cachePy, secondVenvPy]);
  } finally {
    if (prevTau2 === undefined) delete process.env.TAU2_PYTHON;
    else process.env.TAU2_PYTHON = prevTau2;
    if (prevAppworld === undefined) delete process.env.APPWORLD_PYTHON;
    else process.env.APPWORLD_PYTHON = prevAppworld;
    if (prevPyPath === undefined) delete process.env.PYTHONPATH;
    else process.env.PYTHONPATH = prevPyPath;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('createStandaloneOpenAiAdapter emits DSH disjoint 3-bucket usage and totalTokens for streaming high-cache OpenAI SSE without billing drift', async () => {
  const rawUsage = {
    prompt_tokens: 75829,
    completion_tokens: 183,
    total_tokens: 76012,
    prompt_tokens_details: { cached_tokens: 75571 },
  };
  const sseBody =
    `data: ${JSON.stringify({ model: 'gpt-mock', choices: [{ delta: { content: 'ok' } }] })}\n\n` +
    `data: ${JSON.stringify({ model: 'gpt-mock', choices: [{ delta: {}, finish_reason: 'stop' }], usage: rawUsage })}\n\n` +
    'data: [DONE]\n\n';

  const { adapter } = createStandaloneOpenAiAdapter(
    'https://mock.usage.local/v1',
    { id: 'm1', model: 'gpt-mock', contextWindow: 100000, maxTokens: 4096 },
    {
      apiKey: 'sk-usage-mock',
      fetchImpl: async () => new Response(sseBody, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    },
  );

  const events = [];
  for await (const ev of adapter.stream({ messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] })) {
    events.push(ev);
  }
  const usageEv = events.find((e) => e.type === 'usage');
  assert.ok(usageEv, 'Expected streaming usage event');
  assert.deepEqual(usageEv.usage, {
    inputTokens: 258,
    cacheReadTokens: 75571,
    cacheWriteTokens: 0,
    outputTokens: 183,
    totalTokens: 76012,
  });
  assert.equal(
    usageEv.usage.inputTokens + usageEv.usage.cacheReadTokens + usageEv.usage.cacheWriteTokens,
    75829,
  );

  // normUsage(rawUsage) and normUsage(null, usageEv.usage) + computeUsd produce identical totals/cacheHitRate/billing
  const wireNorm = normUsage(rawUsage);
  const fallbackNorm = normUsage(null, usageEv.usage);
  const pricing = { prompt: 2e-6, cachedInput: 0.5e-6, cacheWrite: 0, completion: 8e-6 };
  assert.equal(wireNorm.inputTokens, 75829);
  assert.equal(fallbackNorm.inputTokens, 75829);
  assert.equal(fallbackNorm.cachedInputTokens, 75571);
  assert.equal(fallbackNorm.cacheHitRate, wireNorm.cacheHitRate);
  assert.equal(computeUsd(fallbackNorm, pricing), computeUsd(wireNorm, pricing));
});

test('createStandaloneOpenAiAdapter emits disjoint 3-bucket usage for non-streaming JSON and preserves already-disjoint upstream buckets', async () => {
  const highCachePayload = {
    id: 'chatcmpl-mock',
    model: 'gpt-mock',
    choices: [{ index: 0, message: { role: 'assistant', content: 'done' }, finish_reason: 'stop' }],
    usage: {
      prompt_tokens: 75829,
      completion_tokens: 183,
      total_tokens: 76012,
      prompt_tokens_details: { cached_tokens: 75571 },
    },
  };
  const { adapter: jsonAdapter } = createStandaloneOpenAiAdapter(
    'https://mock.usage.local/v1',
    { id: 'm1', model: 'gpt-mock', contextWindow: 100000, maxTokens: 4096 },
    {
      apiKey: 'sk-usage-mock',
      fetchImpl: async () => new Response(JSON.stringify(highCachePayload), { status: 200, headers: { 'content-type': 'application/json' } }),
    },
  );
  const jsonEvents = [];
  for await (const ev of jsonAdapter.stream({ messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] })) {
    jsonEvents.push(ev);
  }
  const jsonUsageEv = jsonEvents.find((e) => e.type === 'usage');
  assert.deepEqual(jsonUsageEv?.usage, {
    inputTokens: 258,
    cacheReadTokens: 75571,
    cacheWriteTokens: 0,
    outputTokens: 183,
    totalTokens: 76012,
  });
  assert.equal(
    jsonUsageEv.usage.inputTokens + jsonUsageEv.usage.cacheReadTokens + jsonUsageEv.usage.cacheWriteTokens,
    75829,
  );

  // Upstream already reporting disjoint Anthropic-style buckets (rawInput < cacheRead + cacheWrite) must NOT underflow
  const disjointPayload = {
    id: 'chatcmpl-disjoint',
    model: 'mock-anth',
    choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
    usage: {
      input_tokens: 258,
      cache_read_input_tokens: 75571,
      cache_creation_input_tokens: 100,
      output_tokens: 183,
    },
  };
  const { adapter: anthAdapter } = createStandaloneOpenAiAdapter(
    'https://mock.usage.local/v1',
    { id: 'm1', model: 'mock-anth', contextWindow: 100000, maxTokens: 4096 },
    {
      apiKey: 'sk-usage-mock',
      fetchImpl: async () => new Response(JSON.stringify(disjointPayload), { status: 200, headers: { 'content-type': 'application/json' } }),
    },
  );
  const anthEvents = [];
  for await (const ev of anthAdapter.stream({ messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] })) {
    anthEvents.push(ev);
  }
  const anthUsageEv = anthEvents.find((e) => e.type === 'usage');
  assert.deepEqual(anthUsageEv?.usage, {
    inputTokens: 258,
    cacheReadTokens: 75571,
    cacheWriteTokens: 100,
    outputTokens: 183,
    totalTokens: 76112,
  });
});

test('B12 judge prompt includes full slicedHistory with logical timestamps, KV-prefix ordering, truncation guard, and worker wiring', () => {
  assert.equal(B12_JUDGE_HISTORY_MAX_CHARS, 160000);

  const sampleHistory = [
    { 轮次: 1, 日: 1, 逻辑时间: '2026-04-01 09:00', 用户消息: '早安', 助手回复: '早呀' },
    { 轮次: 138, 日: 28, 逻辑时间: '2026-04-28 02:00', 用户消息: '凌晨两点饿了，下了泡面加两根火腿肠', 助手回复: '好香，记得少放点盐' },
    { 轮次: 181, 日: 38, 逻辑时间: '2026-05-05 18:30', 用户消息: '路过河坊街买了绿豆糕', 助手回复: '听起来不错' },
  ];

  const qItem = {
    id: 'P20-CASE-007/d45',
    persona: 'P20',
    cutoff_turn: 181,
    now: '2026-05-15 20:00',
    question: '我半夜饿了常吃什么？',
    anchors: [{ last_turn: 138 }],
    rubric: {
      required: ['夜宵常吃泡面'],
      acceptable: ['夜宵常吃泡面，有时会加火腿肠'],
      unknown: ['历史没有明确的信息。'],
      forbidden: ['与所记事实直接冲突或无依据补充。'],
    },
  };

  const armA = buildB12JudgePrompt({
    item: qItem,
    slicedHistory: sampleHistory,
    response: '你凌晨两点饿了常煮泡面加两根火腿肠。',
  });
  const armB = buildB12JudgePrompt({
    item: qItem,
    slicedHistory: sampleHistory,
    response: '你常吃麻辣烫配冰可乐。',
  });

  // Grounding & KV-cache prefix invariant: identical prefix before response marker across arms
  assert.equal(armA.historyMeta.truncated, false);
  assert.equal(armA.historyMeta.keptTurns, 3);
  assert.equal(armA.staticPrefix, armB.staticPrefix);
  const marker = '=== 被测助手回复 ===';
  const idxA = armA.prompt.indexOf(marker);
  const idxB = armB.prompt.indexOf(marker);
  assert.ok(idxA > 0 && idxA === idxB);
  assert.equal(armA.prompt.slice(0, idxA), armB.prompt.slice(0, idxB));
  assert.ok(armA.prompt.indexOf('2026-04-28 02:00') < idxA, 'history logical timestamps must sit inside static prefix');
  assert.ok(armA.prompt.indexOf('河坊街') < idxA, 'full history details must precede assistant response');
  assert.match(armA.staticPrefix, /严禁判为 forbidden_violated: true/);
  assert.match(armA.staticPrefix, /完整原始历史对话/);

  // Long-history truncation guard: preserves anchor ± 25 window + recent tail within budget
  const longHistory = Array.from({ length: 120 }, (_, i) => ({
    轮次: i + 1,
    日: Math.floor(i / 3) + 1,
    逻辑时间: `2026-05-${String((i % 28) + 1).padStart(2, '0')} 12:00`,
    用户消息: `第${i + 1}轮聊天：${i + 1 === 40 ? 'ANCHOR_FACT_MARKER' : '日常寒暄'}_${'x'.repeat(80)}`,
    助手回复: `收到第${i + 1}轮${i + 1 === 120 ? '_TAIL_MARKER' : ''}`,
  }));
  const trunc = formatB12JudgeHistory(longHistory, { anchors: [{ last_turn: 40 }], maxChars: 2500 });
  assert.equal(trunc.truncated, true);
  assert.ok(trunc.text.length <= 2500, `truncated text (${trunc.text.length}) must respect maxChars budget`);
  assert.match(trunc.text, /ANCHOR_FACT_MARKER/, 'anchor window turn must be preserved');
  assert.match(trunc.text, /_TAIL_MARKER/, 'recent tail turn must be preserved');
  assert.match(trunc.text, /已截断/);

  // Scoring contract
  assert.equal(scoreB12JudgeResult({ parsed: { score_pct: 100, required_hits: 1, forbidden_violated: false }, text: '', reqTotal: 1 }).score, 1);
  assert.equal(scoreB12JudgeResult({ parsed: { score_pct: 100, required_hits: 1, forbidden_violated: true }, text: '', reqTotal: 1 }).score, 0);

  // Worker static wiring verification
  const b12Src = fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../workers/b12.mjs'), 'utf8');
  assert.match(b12Src, /buildB12JudgePrompt/);
  assert.match(b12Src, /scoreB12JudgeResult/);
  assert.match(b12Src, /gradeOrnn8Companion\(\{\s*item:\s*subItem,\s*slicedHistory,\s*response:\s*r\.text,\s*host\s*\}\)/);
  assert.match(b12Src, /judgeGroundedHistory/);
});

test('B11 evidence extraction, bidirectional cat=1..4 & cat=5 judge prompts, KV-prefix stability, and worker input isolation', () => {
  assert.equal(B11_JUDGE_VERSION, 'b11-v2-evidence-grounded');

  const convObj = {
    session_1_date_time: '7:48 pm on 21 May, 2023',
    session_1: [
      { dia_id: 'D1:1', speaker: 'Tim', text: 'Hey John!' },
      { dia_id: 'D1:2', speaker: 'John', text: 'I love surfing and riding waves.', blip_caption: 'a man holding a surfboard' },
      { dia_id: 'D1:3', speaker: 'Tim', text: 'Nice!' },
      { dia_id: 'D1:4', speaker: 'John', text: 'Also joined the hiking club later.' },
    ],
    session_2_date_time: '4:45 pm on 26 March, 2023',
    session_2: [
      { dia_id: 'D2:9', speaker: 'Calvin', text: 'How was Boston festival?' },
      { dia_id: 'D2:10', speaker: 'Dave', text: 'If I had to pick a favorite band, it would definitely be Aerosmith.' },
      { dia_id: 'D2:11', speaker: 'Calvin', text: 'Classic rock!' },
    ],
  };

  // Deduplicates overlapping windows, normalizes D:2:10 / semicolon lists, and renders blip_caption in judge excerpt only
  const ex = extractLoCoMoEvidenceExcerpts(convObj, ['D1:2; D:2:10', 'D99:1'], { windowRadius: 1 });
  assert.deepEqual(ex.matchedIds, ['D1:2', 'D2:10']);
  assert.deepEqual(ex.missingIds, ['D99:1']);
  assert.equal(ex.excerptCount, 6);
  assert.match(ex.text, /\[Session 1 \| Date: 7:48 pm on 21 May, 2023\]/);
  assert.match(ex.text, /\* \[D1:2\] John: I love surfing and riding waves\. \[Shared photo caption: a man holding a surfboard\]/);
  assert.match(ex.text, /\[Session 2 \| Date: 4:45 pm on 26 March, 2023\]/);
  assert.match(ex.text, /\* \[D2:10\] Dave: If I had to pick a favorite band, it would definitely be Aerosmith\./);

  const emptyEx = extractLoCoMoEvidenceExcerpts(null, ['D1:1']);
  assert.equal(emptyEx.text, '');
  assert.equal(emptyEx.excerptCount, 0);

  // Category 1-4 bidirectional rules + KV-cache identical staticPrefix
  const qCat1 = {
    id: 'conv-43:q11',
    category: 1,
    question: 'What sports does John like besides basketball?',
    answer: 'surfing',
    evidence: ['D1:2'],
  };
  const p1 = buildB11JudgePrompt({ item: qCat1, convObj, prediction: 'John enjoys surfing, hiking, and yoga.' });
  const p2 = buildB11JudgePrompt({ item: qCat1, convObj, prediction: 'John enjoys hiking and yoga.' });
  assert.equal(p1.isCat5, false);
  assert.equal(p1.staticPrefix, p2.staticPrefix);
  assert.match(p1.staticPrefix, /MULTI-ITEM COMPLETENESS/);
  assert.match(p1.staticPrefix, /DATE \/ ENTITY \/ FACTUAL ACCURACY/);
  assert.match(p1.staticPrefix, /NON-CONTRADICTORY ADDITIONAL DETAILS/);
  assert.match(p1.staticPrefix, /\* \[D1:2\] John:/);
  assert.ok(p1.prompt.indexOf('=== Model Response ===') < p1.prompt.indexOf('John enjoys surfing, hiking, and yoga.'));

  // Category 5 adversarial premise-correction rule
  const qCat5 = {
    id: 'conv-50:q158',
    category: 5,
    question: "Which DJ was Dave's favorite at the music festival in April 2023?",
    adversarial_answer: 'Aerosmith',
    evidence: ['D2:10'],
  };
  const p5 = buildB11JudgePrompt({
    item: qCat5,
    convObj,
    prediction: "Dave's favorite was Aerosmith, a rock band—not a DJ.",
  });
  assert.equal(p5.isCat5, true);
  assert.match(p5.staticPrefix, /VALID PREMISE CORRECTION -> correct=true/);
  assert.match(p5.staticPrefix, /explicitly naming "Aerosmith" in order to reject the wrong role\/date\/speaker/i);
  assert.match(p5.staticPrefix, /\* \[D2:10\] Dave:/);

  // Judge JSON parser
  assert.deepEqual(
    parseB11JudgeResult({ parsed: { correct: true, reason: 'ok' }, text: '' }),
    { correct: true, judgeReason: 'ok' },
  );
  assert.equal(parseB11JudgeResult({ parsed: { correct: false, reason: 'missed' }, text: '' }).correct, false);

  // Worker static wiring & input-text isolation check (must NOT alter agent turn formatting with blip_caption)
  const b11Src = fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../workers/b11.mjs'), 'utf8');
  assert.match(b11Src, /B11_JUDGE_VERSION/);
  assert.match(b11Src, /buildB11JudgePrompt/);
  assert.match(b11Src, /parseB11JudgeResult/);
  assert.match(b11Src, /convObj:\s*sampleConvMap\.get\(sid\)/);
  const groupFnStart = b11Src.indexOf('function groupConversationTurns');
  const groupFnEnd = b11Src.indexOf('function extractSpeakers');
  assert.ok(groupFnStart >= 0 && groupFnEnd > groupFnStart);
  assert.doesNotMatch(b11Src.slice(groupFnStart, groupFnEnd), /blip_caption/);
});

