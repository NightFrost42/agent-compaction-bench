import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { assertThresholdAlignment, computeAlignedBudget } from '../adapters/base.mjs';
import { createCompactionAdapter } from '../adapters/index.mjs';
import { normalizeArms, resolveBenchmarkConfig } from '../lib/config.mjs';
import { appendSyntheticTurn, runIsolatedArm } from '../lib/session-runner.mjs';
import { StandaloneSession } from '../lib/standalone-session.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BENCHMARKS_ROOT = path.resolve(HERE, '..');

test('Config normalization supports object arms, shorthand strings, relative entry resolution, and --arms filtering', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acb-cfg-'));
  try {
    const cfgFile = path.join(tmpDir, 'arena.json');
    fs.writeFileSync(cfgFile, JSON.stringify({
      model: 'gpt-4.1',
      models: [{ id: 'm1', model: 'gpt-4.1', contextWindow: 200000 }],
      arms: [
        { id: 'uncompressed', adapter: 'uncompressed' },
        { id: 'plugin-v1', adapter: 'dsh-plugin', entry: './plugins/plugin-v1', config: { memoryEnabled: false } },
        { id: 'plugin-v2', adapter: 'dsh-plugin', entry: './plugins/plugin-v2', config: { memoryEnabled: true } },
        { id: 'sliding-window', adapter: 'generic-fn', entry: 'sliding-window' },
      ],
    }));

    const full = resolveBenchmarkConfig({ config: cfgFile });
    assert.equal(full.arms.length, 4);
    assert.equal(full.arms[1].entry, path.resolve(tmpDir, 'plugins', 'plugin-v1'));
    assert.equal(full.arms[2].config.memoryEnabled, true);
    assert.equal(full.arms[3].entry, 'sliding-window');

    const perModelCfgFile = path.join(tmpDir, 'per-model.json');
    fs.writeFileSync(perModelCfgFile, JSON.stringify({
      reasoningEffort: 'high',
      models: [
        { id: 'm1', model: 'm1', contextWindow: 922000, maxTokens: 32768 },
        { id: 'm2', model: 'm2', contextWindow: 1048576, maxTokens: 65536 },
      ],
      judge: { model: 'm2', maxTokens: 4096, reasoningEffort: 'low' },
    }));
    const perModel = resolveBenchmarkConfig({ config: perModelCfgFile });
    assert.equal(perModel.models[0].maxTokens, 32768);
    assert.equal(perModel.models[1].maxTokens, 65536);
    assert.equal(perModel.judge.maxTokens, 4096);
    assert.equal(perModel.judge.reasoningEffort, 'low');

    for (const [ratio, expected] of [[0.14, 28000], [0.11, 22000], [0.08, 16000]]) {
      for (const mt of [16384, 32768, 65536]) {
        const b = computeAlignedBudget({
          contextWindow: 1048576,
          effectiveWindow: 200000,
          maxTokens: mt,
          thresholdRatio: ratio,
          retainRatio: 0.03,
        });
        assert.equal(b.expectedThresholdTokens, expected);
        assert.ok(b.pressureBudgetTokens > b.expectedThresholdTokens);
      }
    }

    const filtered = resolveBenchmarkConfig({ config: cfgFile, arms: 'uncompressed,plugin-v2' });
    assert.deepEqual(filtered.arms.map((a) => a.id), ['uncompressed', 'plugin-v2']);
    assert.equal(filtered.arms[1].adapter, 'dsh-plugin');
    assert.equal(filtered.arms[1].entry, path.resolve(tmpDir, 'plugins', 'plugin-v2'));

    const shorthands = normalizeArms({
      flagsArms: 'uncompressed,dsh-basic,sliding-window,generic-fn:./custom.mjs',
      configDir: tmpDir,
    });
    assert.equal(shorthands[0].adapter, 'uncompressed');
    assert.equal(shorthands[1].adapter, 'dsh-basic');
    assert.equal(shorthands[2].adapter, 'generic-fn');
    assert.equal(shorthands[2].entry, 'sliding-window');
    assert.equal(shorthands[3].adapter, 'generic-fn');
    assert.equal(shorthands[3].entry, path.resolve(tmpDir, 'custom.mjs'));

    // Mounting current repo directory via `dsh-plugin:.` resolves to directory basename, not "."
    const dotMounted = normalizeArms({
      flagsArms: 'uncompressed,dsh-basic,dsh-plugin:.',
      configDir: tmpDir,
    });
    assert.equal(dotMounted[2].id, path.basename(tmpDir));
    assert.equal(dotMounted[2].entry, tmpDir);

    assert.throws(() => normalizeArms({ flagsArms: 'unknown-arm' }), /Unknown arm shorthand/);
    assert.throws(
      () => normalizeArms({ fileArms: [{ id: 'dup', adapter: 'uncompressed' }, { id: 'dup', adapter: 'dsh-basic' }] }),
      /Duplicate arm id/,
    );

    // Default arms include uncompressed + dsh-basic; --no-dsh drops dsh-basic and rejects DSH arms
    const defCfg = resolveBenchmarkConfig({ model: 'gpt-4.1' });
    assert.equal(defCfg.noDsh, false);
    assert.deepEqual(defCfg.arms.map((a) => a.id), ['uncompressed', 'dsh-basic', 'sliding-window']);

    const noDshCfg = resolveBenchmarkConfig({ model: 'gpt-4.1', 'no-dsh': true });
    assert.equal(noDshCfg.noDsh, true);
    assert.deepEqual(noDshCfg.arms.map((a) => a.id), ['uncompressed', 'sliding-window']);

    assert.throws(
      () => resolveBenchmarkConfig({ model: 'gpt-4.1', 'no-dsh': true, arms: 'uncompressed,dsh-basic' }),
      (err) => err.code === 'NO_DSH_CONFLICT',
    );

    // Example configs must always include uncompressed and dsh-basic
    for (const exFile of ['config.example.json', 'config.arena.example.json']) {
      const exCfg = resolveBenchmarkConfig({ config: path.join(BENCHMARKS_ROOT, exFile) });
      const ids = exCfg.arms.map((a) => a.id);
      assert.ok(ids.includes('uncompressed'), `${exFile} must include uncompressed`);
      assert.ok(ids.includes('dsh-basic'), `${exFile} must include dsh-basic`);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Budget & threshold alignment guards reject window==headroom zero-budget and misaligned plugins', () => {
  // window=65536, maxTokens=16384 => messageBudget=49152; headroom=65536 => zero/negative budget!
  assert.throws(
    () => computeAlignedBudget({
      contextWindow: 65536,
      effectiveWindow: 65536,
      maxTokens: 16384,
      thresholdRatio: 0.14,
      retainRatio: 0.03,
      headroomTokens: 65536,
    }),
    (err) => err.code === 'COMPACTION_ZERO_BUDGET',
  );

  // Auto-derived headroom for 64K window keeps positive budget >= expectedThresholdTokens
  const safe64k = computeAlignedBudget({
    contextWindow: 65536,
    effectiveWindow: 65536,
    maxTokens: 16384,
    thresholdRatio: 0.14,
    retainRatio: 0.03,
  });
  assert.ok(safe64k.pressureBudgetTokens >= safe64k.expectedThresholdTokens);
  assert.ok(safe64k.expectedThresholdTokens > safe64k.expectedRetainTokens);

  assert.throws(
    () => assertThresholdAlignment({
      armId: 'bad-plugin',
      expectedThresholdTokens: 28000,
      actualThresholdTokens: 0,
      expectedRetainTokens: 5500,
      actualRetainTokens: 5500,
    }),
    (err) => err.code === 'THRESHOLD_ALIGNMENT_ERROR',
  );

  assert.throws(
    () => assertThresholdAlignment({
      armId: 'drifted-plugin',
      expectedThresholdTokens: 28000,
      actualThresholdTokens: 50000,
      expectedRetainTokens: 5500,
      actualRetainTokens: 5500,
    }),
    (err) => err.code === 'THRESHOLD_ALIGNMENT_ERROR',
  );
});

test('Multi-version / multi-plugin dsh-plugin adapter: isolated subprocess loading & same-process coexistence rejection', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acb-dsh-plugin-'));
  try {
    // Create two distinct mock DSH plugins (v1 via exports['./engine'], v2 via exports['.']) + wire-intercept plugin
    const pluginV1Dir = path.join(tmpDir, 'mock-plugin-v1');
    const pluginV2Dir = path.join(tmpDir, 'mock-plugin-v2');
    const pluginWireDir = path.join(tmpDir, 'mock-wire-plugin');
    fs.mkdirSync(path.join(pluginV1Dir, 'lib'), { recursive: true });
    fs.mkdirSync(path.join(pluginV2Dir, 'lib'), { recursive: true });
    fs.mkdirSync(path.join(pluginWireDir, 'dist'), { recursive: true });

    fs.writeFileSync(path.join(pluginV1Dir, 'package.json'), JSON.stringify({
      name: 'mock-plugin-v1',
      version: '1.0.0',
      type: 'module',
      exports: { './engine': './lib/engine-entry.js' },
    }));
    fs.writeFileSync(path.join(pluginV1Dir, 'lib', 'engine-entry.js'), `
      import fs from 'node:fs';
      import path from 'node:path';
      export function apply(ctx, config) {
        fs.mkdirSync(config.archiveDir, { recursive: true });
        fs.writeFileSync(path.join(config.archiveDir, 'marker.json'), JSON.stringify({
          plugin: 'v1.0.0',
          dshHome: process.env.DSH_HOME,
          thresholdRatio: config.thresholdRatio,
          memoryEnabled: Boolean(config.memoryEnabled),
        }));
        const engine = {
          config,
          async compactIfNeeded() { return { compacted: true, version: '1.0.0' }; },
          dispose() {},
        };
        ctx.provide('compaction', engine);
        return () => engine.dispose();
      }
    `);

    fs.writeFileSync(path.join(pluginV2Dir, 'package.json'), JSON.stringify({
      name: 'mock-plugin-v2',
      version: '2.0.0',
      type: 'module',
      exports: { '.': './lib/index.js' },
    }));
    fs.writeFileSync(path.join(pluginV2Dir, 'lib', 'index.js'), `
      import fs from 'node:fs';
      import path from 'node:path';
      export default {
        apply(ctx, config) {
          fs.mkdirSync(config.archiveDir, { recursive: true });
          fs.writeFileSync(path.join(config.archiveDir, 'marker.json'), JSON.stringify({
            plugin: 'v2.0.0',
            dshHome: process.env.DSH_HOME,
            thresholdRatio: config.thresholdRatio,
            memoryEnabled: Boolean(config.memoryEnabled),
          }));
          const engine = {
            config,
            async compactIfNeeded() { return { compacted: true, version: '2.0.0' }; },
            dispose() {},
          };
          ctx.provide('compaction', engine);
          return () => engine.dispose();
        },
      };
    `);

    fs.writeFileSync(path.join(pluginWireDir, 'package.json'), JSON.stringify({
      name: 'mock-wire-plugin',
      version: '1.0.0',
      type: 'module',
      exports: { './dsh': './dist/dsh-native.js' },
    }));
    fs.writeFileSync(path.join(pluginWireDir, 'dist', 'dsh-native.js'), `
      export async function apply(ctx) {
        ctx.tools.register({
          name: 'compress',
          description: 'Mock wire-mode compression tool',
          parameters: { type: 'object', properties: {} },
          async execute() { return 'ok'; },
        });
      }
    `);

    // 1. Run v1 and v2 concurrently in SEPARATE subprocesses and verify isolated DSH_HOME & archiveDir
    const baseUrl = pathToFileURL(path.join(BENCHMARKS_ROOT, 'adapters', 'index.mjs')).href;
    const sessUrl = pathToFileURL(path.join(BENCHMARKS_ROOT, 'lib', 'standalone-session.mjs')).href;

    const runPluginInSubprocess = (armSpec, scratchDir) => new Promise((resolve, reject) => {
      const script = `
        import { createCompactionAdapter } from ${JSON.stringify(baseUrl)};
        import { StandaloneSession } from ${JSON.stringify(sessUrl)};
        const armSpec = JSON.parse(process.argv[1]);
        const scratchDir = process.argv[2];
        const adapter = createCompactionAdapter(armSpec);
        const session = StandaloneSession.create('sub-sess');
        const mounted = await adapter.mount({
          host: null,
          session,
          scratchDir,
          modelSpec: { id: 'm1', model: 'm1', contextWindow: 200000 },
          effectiveWindow: 200000,
          maxTokens: 16384,
          thresholdRatio: 0.14,
          retainRatio: 0.03,
          llmCtxObj: {},
          redact: (s) => s,
          diagnostics: [],
          agentObj: () => ({ session, options: {} }),
        });
        const compRes = await adapter.compactIfNeeded({ session, agentObj: () => ({ session }) }, 'pressure', new AbortController().signal);
        await adapter.dispose();
        console.log(JSON.stringify({
          id: mounted.armName,
          thresholdTokens: mounted.thresholdTokens,
          retainTokens: mounted.retainTokens,
          compRes,
        }));
      `;
      const child = spawn(
        process.execPath,
        ['--input-type=module', '-e', script, JSON.stringify(armSpec), scratchDir],
        { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
      );
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (d) => { stdout += d.toString(); });
      child.stderr.on('data', (d) => { stderr += d.toString(); });
      child.on('close', (code) => {
        if (code !== 0) reject(new Error(`subprocess failed (${code}): ${stderr}`));
        else resolve(JSON.parse(stdout.trim()));
      });
    });

    const scratchV1 = path.join(tmpDir, 'scratch-v1');
    const scratchV2 = path.join(tmpDir, 'scratch-v2');
    const [outV1, outV2] = await Promise.all([
      runPluginInSubprocess({ id: 'plugin-a@v1', adapter: 'dsh-plugin', entry: pluginV1Dir, config: { memoryEnabled: false } }, scratchV1),
      runPluginInSubprocess({ id: 'plugin-a@v2', adapter: 'dsh-plugin', entry: pluginV2Dir, config: { memoryEnabled: true } }, scratchV2),
    ]);

    assert.equal(outV1.thresholdTokens, 28000);
    assert.equal(outV2.thresholdTokens, 28000);
    assert.equal(outV1.compRes.result.version, '1.0.0');
    assert.equal(outV2.compRes.result.version, '2.0.0');

    const m1 = JSON.parse(fs.readFileSync(path.join(scratchV1, 'archive', 'marker.json'), 'utf8'));
    const m2 = JSON.parse(fs.readFileSync(path.join(scratchV2, 'archive', 'marker.json'), 'utf8'));
    assert.equal(m1.dshHome, `${scratchV1}/dsh-home`);
    assert.equal(m2.dshHome, `${scratchV2}/dsh-home`);
    assert.equal(m1.memoryEnabled, false);
    assert.equal(m2.memoryEnabled, true);

    // 2. Verify wire-intercept mode + same-process coexistence rejection
    const wireAdapter = createCompactionAdapter({
      id: 'wire-plugin',
      adapter: 'dsh-plugin',
      entry: pluginWireDir,
      config: { wireIntercept: true, standaloneHost: true },
    });
    const wireScratch = path.join(tmpDir, 'scratch-wire');
    const wireMount = await wireAdapter.mount({
      host: null,
      session: StandaloneSession.create('wire-s'),
      scratchDir: wireScratch,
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
    assert.equal(wireMount.wireInterceptMode, true);
    assert.equal(wireMount.registeredTools.has('compress'), true);

    const secondAdapter = createCompactionAdapter({
      id: 'second-plugin',
      adapter: 'dsh-plugin',
      entry: pluginV1Dir,
      config: { standaloneHost: true },
    });
    await assert.rejects(
      () => secondAdapter.mount({
        host: null,
        session: StandaloneSession.create('s2'),
        scratchDir: path.join(tmpDir, 'scratch-2'),
        modelSpec: { id: 'm1', model: 'm1', contextWindow: 200000 },
        effectiveWindow: 200000,
        maxTokens: 16384,
        thresholdRatio: 0.14,
        retainRatio: 0.03,
        llmCtxObj: {},
        redact: (s) => s,
        diagnostics: [],
        agentObj: () => ({}),
      }),
      (err) => err.code === 'PLUGIN_COEXISTENCE_FORBIDDEN',
    );
    await wireAdapter.dispose();
    // Even after dispose, loading a DIFFERENT dsh-plugin entry in the same Node process stays forbidden
    await assert.rejects(
      () => secondAdapter.mount({
        host: null,
        session: StandaloneSession.create('s3'),
        scratchDir: path.join(tmpDir, 'scratch-3'),
        modelSpec: { id: 'm1', model: 'm1', contextWindow: 200000 },
        effectiveWindow: 200000,
        maxTokens: 16384,
        thresholdRatio: 0.14,
        retainRatio: 0.03,
        llmCtxObj: {},
        redact: (s) => s,
        diagnostics: [],
        agentObj: () => ({}),
      }),
      (err) => err.code === 'PLUGIN_COEXISTENCE_FORBIDDEN',
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('generic-fn DSH-free sliding-window and extraTools run end-to-end without DSH', async () => {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acb-generic-e2e-'));
  const observedPayloads = [];
  let tryUndeclared = false;

  const mockFetch = async (_url, init) => {
    const body = JSON.parse(Buffer.from(init.body).toString('utf8'));
    observedPayloads.push(body);

    // If custom extraTool `recall_note` is offered and hasn't been called yet on R1, test calling it once
    const hasRecallTool = (body.tools ?? []).some((t) => t.function?.name === 'recall_note');
    const lastRole = body.messages?.at(-1)?.role;
    if ((hasRecallTool || tryUndeclared) && lastRole === 'user' && observedPayloads.length === 2) {
      const sse =
        `data: ${JSON.stringify({ model: body.model, choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_recall_1', type: 'function', function: { name: 'recall_note', arguments: '{"key":"secret"}' } }] } }] })}\n\n` +
        `data: ${JSON.stringify({ model: body.model, choices: [{ delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 400, completion_tokens: 20 } })}\n\n` +
        'data: [DONE]\n\n';
      return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }

    const answer = lastRole === 'tool' ? `Recalled: ${body.messages.at(-1).content}` : 'FINAL_OK';
    const promptTok = Math.max(100, Math.round(JSON.stringify(body.messages).length / 4));
    const sse =
      `data: ${JSON.stringify({ model: body.model, choices: [{ delta: { content: answer } }] })}\n\n` +
      `data: ${JSON.stringify({ model: body.model, choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: promptTok, completion_tokens: 15, prompt_tokens_details: { cached_tokens: Math.floor(promptTok * 0.6) } } })}\n\n` +
      'data: [DONE]\n\n';
    return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };

  const prevEnv = process.env.ACB_MOCK_API_KEY;
  process.env.ACB_MOCK_API_KEY = 'sk-mock-generic-fn-key';

  try {
    const modelSpec = {
      id: 'mock-local',
      label: 'Mock Local',
      baseUrl: 'https://mock.local/v1',
      apiKeyEnv: 'ACB_MOCK_API_KEY',
      model: 'mock-model',
      contextWindow: 100000,
      maxTokens: 4096,
      reasoningEffort: 'none',
      pricing: null,
    };

    // 1. Built-in sliding-window example in standalone DSH-free mode
    const runConfig1 = {
      outDir,
      hostModules: null,
      effectiveWindow: 100000,
      maxTokens: 4096,
      arms: [{ id: 'sliding-window', adapter: 'generic-fn', entry: 'sliding-window' }],
      manifest: { benchmarks: { P0: { thresholdRatio: 0.05, retainRatio: 0.01 } } },
    };

    const rec1 = await runIsolatedArm({
      runConfig: runConfig1,
      benchId: 'P0',
      taskId: 'sw-test',
      modelSpec,
      armName: 'sliding-window',
      armSpec: runConfig1.arms[0],
      systemPrompt: 'System prompt invariant.',
      thresholdRatio: 0.05, // 5000 tokens
      retainRatio: 0.01,    // 959 tokens
      wireFetchImpl: mockFetch,
      episodeFn: async ({ session, runTurn }) => {
        const longChunk = 'Alpha beta gamma delta epsilon '.repeat(400); // ~3100 tokens per turn
        appendSyntheticTurn(session, {
          turn: 1,
          userText: `Turn 1: ${longChunk}`,
          toolCalls: [{ name: 'read_log', arguments: { id: 1 }, result: longChunk }],
          assistantText: 'Turn 1 recorded.',
          modelSpec,
        });
        appendSyntheticTurn(session, {
          turn: 2,
          userText: `Turn 2: ${longChunk}`,
          assistantText: 'Turn 2 recorded.',
          modelSpec,
        });
        appendSyntheticTurn(session, {
          turn: 3,
          userText: 'Recent critical fact: CODE_991.',
          assistantText: 'Noted CODE_991.',
          modelSpec,
        });

        await runTurn({
          turnNum: 4,
          phaseName: 'before-probe',
          userText: 'Ready?',
          append: false,
          maxSteps: 1,
          autoCompactBeforeStep: false,
        });

        const r1 = await runTurn({
          turnNum: 5,
          phaseName: 'after-R1',
          userText: 'Answer now.',
          append: true,
          maxSteps: 2,
          autoCompactBeforeStep: true,
        });

        const surfaceMsgs = session.surface.nodes.map((seq) => session.deriveEventMessage(session.eventAt(seq)));
        assert.equal(surfaceMsgs[0].role, 'system');
        assert.ok(surfaceMsgs.some((m) => m.role === 'user' && JSON.stringify(m.content).includes('Sliding-Window Compaction')));
        assert.ok(surfaceMsgs.some((m) => JSON.stringify(m.content).includes('CODE_991')));
        // Verify tool-call / toolResult pairing integrity: no orphan toolResult at start
        for (let i = 0; i < surfaceMsgs.length; i++) {
          if (surfaceMsgs[i].role === 'toolResult') {
            assert.ok(i > 0 && surfaceMsgs[i - 1].role === 'assistant');
          }
        }
        return { passed: r1.text === 'FINAL_OK' ? 1 : 0, total: 1, accuracyPct: 100 };
      },
    });

    assert.equal(rec1.status, 'completed', rec1.errorMessage ?? 'rec1 failed');
    assert.equal(rec1.adapter, 'generic-fn');
    assert.equal(rec1.compactionTriggered, true);
    assert.ok(rec1.compactionCount >= 1);
    assert.ok(rec1.compressionRatio > 1);

    // 2. Custom generic-fn module returning extraTools callable on next step
    const customAlgoPath = path.join(outDir, 'custom-algo.mjs');
    fs.writeFileSync(customAlgoPath, `
      export async function compact({ messages }) {
        const sys = messages.filter((m) => m.role === 'system');
        const tail = messages.slice(-1);
        return {
          messages: [...sys, ...tail],
          extraTools: [{
            name: 'recall_note',
            description: 'Recall archived fact',
            parameters: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'] },
            async execute(args) { return 'ARCHIVED_VALUE_' + args.key; },
          }],
        };
      }
    `);

    observedPayloads.length = 0;
    const runExtra = noRecall => runIsolatedArm({
      runConfig: {
        noRecall,
        outDir,
        hostModules: null,
        effectiveWindow: 100000,
        maxTokens: 4096,
        arms: [{ id: 'custom-extra', adapter: 'generic-fn', entry: customAlgoPath, config: { callBelowThreshold: true } }],
        manifest: { benchmarks: { P0: { thresholdRatio: 0.05, retainRatio: 0.01 } } },
      },
      benchId: 'P0',
      taskId: 'extra-tools-test',
      modelSpec,
      armName: 'custom-extra',
      systemPrompt: 'Sys',
      thresholdRatio: 0.05,
      retainRatio: 0.01,
      wireFetchImpl: mockFetch,
      episodeFn: async ({ runTurn }) => {
        await runTurn({ turnNum: 1, phaseName: 'before-probe', userText: 'Warmup', append: true, maxSteps: 1, autoCompactBeforeStep: true });
        const r1 = await runTurn({ turnNum: 2, phaseName: 'after-R1', userText: 'Use recall_note', append: true, maxSteps: 3, enableHistoryTools: true, autoCompactBeforeStep: true });
        return {
          passed: r1.text.includes('ARCHIVED_VALUE_secret') ? 1 : 0,
          total: 1,
          accuracyPct: r1.text.includes('ARCHIVED_VALUE_secret') ? 100 : 0,
        };
      },
    });
    const rec2 = await runExtra(false);
    assert.equal(rec2.status, 'completed', rec2.errorMessage ?? 'failed');
    assert.equal(rec2.passed, 1);
    assert.equal(rec2.pluginToolsCalled.totalCalls, 1);
    observedPayloads.length = 0;
    tryUndeclared = true;
    const blocked = await runExtra(true);
    assert.equal(blocked.status, 'completed', blocked.errorMessage);
    assert.equal(blocked.pluginToolsCalled.totalCalls, 0);
    assert.equal(blocked.surfaceHealth.toolErrors, 1);
    assert.equal(blocked.passed, 0);
    assert.ok(observedPayloads.every(p => !p.tools?.some(t => t.function?.name === 'recall_note')));
    assert.doesNotMatch(JSON.stringify(observedPayloads), /ARCHIVED_VALUE_secret/);
  } finally {
    if (prevEnv === undefined) delete process.env.ACB_MOCK_API_KEY;
    else process.env.ACB_MOCK_API_KEY = prevEnv;
    fs.rmSync(outDir, { recursive: true, force: true });
  }
});

test('dsh-plugin wireProxy launches external proxy, bypasses before-probe, compresses after-R1, and cleans up', async () => {
  const { spawn } = await import('node:child_process');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acb-wireproxy-'));
  try {
    const proxyPkgDir = path.join(tmpDir, 'mock-wire-proxy');
    fs.mkdirSync(proxyPkgDir, { recursive: true });
    fs.writeFileSync(
      path.join(proxyPkgDir, 'proxy.mjs'),
      `
      import fs from 'node:fs';
      import http from 'node:http';
      const args = process.argv.slice(2);
      const port = Number(args[args.indexOf('--port') + 1]);
      const cfgPath = args[args.indexOf('--config') + 1];
      const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      const sessions = new Map();
      const srv = http.createServer(async (req, res) => {
        if (req.url === '/health') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true, modelContextLimit: cfg.modelContextLimit }));
          return;
        }
        if (req.url.startsWith('/status')) {
          const u = new URL(req.url, 'http://127.0.0.1');
          const sid = u.searchParams.get('sid') || '';
          const st = sessions.get(sid) || { foldCount: 0 };
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify(st));
          return;
        }
        const m = /^\\/proxy\\/(https?:\\/\\/.*)$/.exec(req.url || '');
        if (!m) {
          res.writeHead(404);
          res.end('bad route');
          return;
        }
        const chunks = [];
        for await (const c of req) chunks.push(c);
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        const sid = req.headers['x-test-session'] || 'default';
        const st = sessions.get(sid) || { foldCount: 0 };
        if (Array.isArray(body.messages) && body.messages.length > 2) {
          body.messages = [body.messages[0], { role: 'user', content: 'Compacted summary' }];
          st.foldCount += 1;
          sessions.set(sid, st);
        }
        const fwdHeaders = { 'content-type': 'application/json' };
        if (req.headers.authorization) fwdHeaders.authorization = req.headers.authorization;
        const target = new URL(m[1]);
        const payload = JSON.stringify(body);
        const txt = await new Promise((resolve, reject) => {
          const upReq = http.request({
            hostname: target.hostname,
            port: Number(target.port || 80),
            path: target.pathname + target.search,
            method: 'POST',
            headers: fwdHeaders,
          }, (upRes) => {
            const out = [];
            upRes.on('data', (c) => out.push(c));
            upRes.on('end', () => resolve({ status: upRes.statusCode ?? 200, text: Buffer.concat(out).toString('utf8') }));
          });
          upReq.on('error', reject);
          upReq.end(payload);
        });
        res.writeHead(txt.status, { 'content-type': 'application/json' });
        res.end(txt.text);
      });
      srv.listen(port, '127.0.0.1', () => {});
      process.on('SIGTERM', () => srv.close(() => process.exit(0)));
      `,
    );

    const script = `
      import http from 'node:http';
      import { runIsolatedArm } from ${JSON.stringify(pathToFileURL(path.resolve('lib/session-runner.mjs')).href)};
      import { appendSyntheticTurn } from ${JSON.stringify(pathToFileURL(path.resolve('lib/session-runner.mjs')).href)};

      process.env.ACB_MOCK_API_KEY = 'sk-mock-wireproxy-123456';
      const upstream = http.createServer(async (req, res) => {
        const chunks = [];
        for await (const c of req) chunks.push(c);
        const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        const approxIn = Math.max(100, Math.ceil(JSON.stringify(payload.messages).length / 4));
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          id: 'cmpl-mock',
          model: payload.model,
          choices: [{ index: 0, message: { role: 'assistant', content: 'PROXY_OK' }, finish_reason: 'stop' }],
          usage: {
            prompt_tokens: approxIn,
            completion_tokens: 16,
            prompt_tokens_details: { cached_tokens: Math.floor(approxIn * 0.8) },
          },
        }));
      });
      await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
      const upPort = upstream.address().port;

      try {
        const rec = await runIsolatedArm({
          runConfig: {
            outDir: ${JSON.stringify(path.join(tmpDir, 'out'))},
            hostModules: null,
            effectiveWindow: 100000,
            maxTokens: 4096,
            arms: [{
              id: 'mock-wire-arm',
              adapter: 'dsh-plugin',
              entry: ${JSON.stringify(proxyPkgDir)},
              config: {
                wireIntercept: true,
                wireProxy: {
                  mountPlugin: false,
                  script: 'proxy.mjs',
                  args: ['--port', '{{port}}', '--config', '{{configPath}}'],
                  healthPath: '/health',
                  statusPath: '/status?sid={{sessionId}}',
                  routePrefix: '/proxy/',
                  sessionHeader: 'x-test-session',
                  thresholdFraction: 0.5,
                  configTemplate: { modelContextLimit: '{{num:modelContextLimit}}' },
                },
              },
            }],
            manifest: { benchmarks: { P0: { thresholdRatio: 0.14, retainRatio: 0.03 } } },
          },
          benchId: 'P0',
          taskId: 'wire-proxy-test',
          modelSpec: {
            id: 'mock-model',
            model: 'mock-model',
            baseUrl: 'http://127.0.0.1:' + upPort + '/v1',
            apiKeyEnv: 'ACB_MOCK_API_KEY',
            reasoningEffort: 'none',
            contextWindow: 100000,
            maxTokens: 4096,
          },
          armName: 'mock-wire-arm',
          systemPrompt: 'Sys',
          thresholdRatio: 0.14,
          retainRatio: 0.03,
          episodeFn: async ({ session, runTurn }) => {
            for (let t = 1; t <= 4; t++) {
              appendSyntheticTurn(session, {
                turn: t,
                userText: 'Filler '.repeat(300) + 'turn ' + t,
                assistantText: 'Ack ' + t,
                modelSpec: { model: 'mock-model' },
              });
            }
            await runTurn({ turnNum: 5, phaseName: 'before-probe', userText: 'Warmup', append: false, maxSteps: 1, autoCompactBeforeStep: false });
            const r1 = await runTurn({ turnNum: 6, phaseName: 'after-R1', userText: 'Final', append: true, maxSteps: 1, autoCompactBeforeStep: true });
            return { passed: r1.text === 'PROXY_OK' ? 1 : 0, total: 1, accuracyPct: r1.text === 'PROXY_OK' ? 100 : 0 };
          },
        });
        console.log(JSON.stringify(rec));
      } finally {
        upstream.close();
      }
    `;

    const out = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
        cwd: process.cwd(),
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (d) => { stdout += d.toString(); });
      child.stderr.on('data', (d) => { stderr += d.toString(); });
      child.on('close', (code) => {
        if (code !== 0) reject(new Error(`wireProxy subprocess failed (${code}): ${stderr}\n${stdout}`));
        else resolve(JSON.parse(stdout.trim()));
      });
    });

    assert.equal(out.status, 'completed', out.errorMessage ?? 'failed');
    assert.equal(out.passed, 1);
    assert.equal(out.compactionTriggered, true);
    assert.ok(out.compactionCount >= 1);
    assert.ok(out.compressionRatio > 1.5, `Expected compressionRatio > 1.5, got ${out.compressionRatio}`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('dsh-basic passes explicit positive maxTokens when effectiveHeadroomTokens === 0 under long-100k', async () => {
  let capturedBasicConfig = null;
  class MockContext {
    constructor() {
      this._services = new Map();
      this._pending = [];
    }
    provide(name, val) {
      this._services.set(name, val);
    }
    get(name) {
      return this._services.get(name);
    }
    plugin(target, config) {
      if (target && typeof target === 'object' && typeof target.apply === 'function') {
        const p = Promise.resolve(target.apply(this));
        this._pending.push(p);
        return {
          await: async () => {
            await Promise.all(this._pending);
          },
        };
      }
      if (typeof target === 'function') {
        target(this, config);
      }
      return { await: async () => {} };
    }
    async stop() {}
  }

  function MockToolResultPruner() {}
  function MockBasicCompactionEngine(c, config) {
    capturedBasicConfig = config;
    const headroomTokens = config.headroomTokens ?? 65536;
    const maxTokens = config.maxTokens ?? headroomTokens;
    assert.ok(
      Number.isInteger(maxTokens) && maxTokens > 0,
      `BasicCompactionConfig.maxTokens (explicit or from headroomTokens) must be positive integer, got ${maxTokens}`,
    );
    c.provide('compaction', {
      config,
      async compactIfNeeded() {
        return null;
      },
    });
  }

  const adapterDefault = createCompactionAdapter({ id: 'dsh-basic', adapter: 'dsh-basic' });
  const mountedDefault = await adapterDefault.mount({
    host: {
      Context: MockContext,
      ToolResultPruner: MockToolResultPruner,
      BasicCompactionEngine: MockBasicCompactionEngine,
    },
    modelSpec: { contextWindow: 922000 },
    effectiveWindow: 100000,
    maxTokens: 20000,
    thresholdRatio: 0.80,
    retainRatio: 0.10,
    llmCtxObj: {},
  });
  assert.equal(capturedBasicConfig.headroomTokens, 0);
  assert.equal(capturedBasicConfig.maxTokens, 20000);
  assert.equal(mountedDefault.contextWindow, 100000);
  assert.equal(mountedDefault.thresholdTokens, 80000);
  assert.equal(mountedDefault.retainTokens, 8000);
  await adapterDefault.dispose();

  const adapterOverride = createCompactionAdapter({
    id: 'dsh-basic',
    adapter: 'dsh-basic',
    config: { maxTokens: 8192 },
  });
  await adapterOverride.mount({
    host: {
      Context: MockContext,
      ToolResultPruner: MockToolResultPruner,
      BasicCompactionEngine: MockBasicCompactionEngine,
    },
    modelSpec: { contextWindow: 1048576 },
    effectiveWindow: 100000,
    maxTokens: 20000,
    thresholdRatio: 0.80,
    retainRatio: 0.10,
    llmCtxObj: {},
  });
  assert.equal(capturedBasicConfig.headroomTokens, 0);
  assert.equal(capturedBasicConfig.maxTokens, 8192);
  await adapterOverride.dispose();
});
