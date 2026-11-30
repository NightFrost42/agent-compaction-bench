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

  const mockFetch = async (_url, init) => {
    const body = JSON.parse(Buffer.from(init.body).toString('utf8'));
    observedPayloads.push(body);

    // If custom extraTool `recall_note` is offered and hasn't been called yet on R1, test calling it once
    const hasRecallTool = (body.tools ?? []).some((t) => t.function?.name === 'recall_note');
    const lastRole = body.messages?.at(-1)?.role;
    if (hasRecallTool && lastRole === 'user' && observedPayloads.length === 2) {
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
    const rec2 = await runIsolatedArm({
      runConfig: {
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
    assert.equal(rec2.status, 'completed', rec2.errorMessage ?? 'failed');
    assert.equal(rec2.passed, 1);
  } finally {
    if (prevEnv === undefined) delete process.env.ACB_MOCK_API_KEY;
    else process.env.ACB_MOCK_API_KEY = prevEnv;
    fs.rmSync(outDir, { recursive: true, force: true });
  }
});
