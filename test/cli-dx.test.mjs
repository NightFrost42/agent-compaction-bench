import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createCompactionAdapter } from '../adapters/index.mjs';
import { resolveBenchmarkConfig } from '../lib/config.mjs';
import { formatDoctorReport, runDoctor } from '../lib/doctor.mjs';
import { runInit } from '../lib/init.mjs';
import { appendSyntheticTurn, runIsolatedArm } from '../lib/session-runner.mjs';
import { StandaloneSession } from '../lib/standalone-session.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BENCHMARKS_ROOT = path.resolve(HERE, '..');

test('doctor: inspects Node, API keys without leaking values, DSH host, datasets, Docker & Python + CLI --json', () => {
  const tmpCache = fs.mkdtempSync(path.join(os.tmpdir(), 'acb-doctor-'));
  try {
    fs.mkdirSync(path.join(tmpCache, 'datasets'), { recursive: true });
    fs.writeFileSync(path.join(tmpCache, 'datasets', 'b01_longmemeval.json'), '[]');

    const repReady = runDoctor({
      cacheDir: tmpCache,
      env: { OPENAI_API_KEY: 'sk-super-secret-should-not-leak' },
      nodeVersion: '20.11.0',
      resolveHostFn: () => '/opt/dsh/node_modules',
      checkDockerFn: () => ({ available: true, version: '27.1.0' }),
      checkPythonFn: (bid) => ({
        available: bid === 'B09',
        pythonExe: bid === 'B09' ? '/venv/appworld/bin/python' : null,
        envVar: bid === 'B09' ? 'APPWORLD_PYTHON' : 'TAU2_PYTHON',
        dataDir: path.join(tmpCache, 'datasets', bid),
        dataReady: bid === 'B09',
        dataEnvVar: bid === 'B09' ? 'APPWORLD_ROOT' : 'TAU2_DATA_DIR',
      }),
    });

    assert.equal(repReady.ok, true);
    assert.equal(repReady.node.ok, true);
    assert.deepEqual(repReady.apiKeys.presentVars, ['OPENAI_API_KEY']);
    assert.equal(repReady.apiKeys.vars.OPENAI_API_KEY.set, true);
    assert.equal(repReady.dshHost.available, true);
    assert.equal(repReady.datasets.core.P0.ready, true);
    assert.equal(repReady.datasets.core.B04.ready, true);
    assert.equal(repReady.datasets.core.B01.ready, true);
    assert.equal(repReady.datasets.core.B02.ready, false);
    assert.ok(repReady.suggestions.some((s) => s.includes('prepare --benchmarks B02,B03,B11')));

    const text = formatDoctorReport(repReady);
    assert.doesNotMatch(text, /sk-super-secret-should-not-leak/);
    assert.doesNotMatch(JSON.stringify(repReady), /sk-super-secret-should-not-leak/);
    assert.match(text, /\[OK\] API Keys : OPENAI_API_KEY detected/);

    const repWarn = runDoctor({
      cacheDir: tmpCache,
      env: {},
      nodeVersion: '22.0.0',
      resolveHostFn: () => null,
      checkDockerFn: () => ({ available: false, reason: 'not installed' }),
      checkPythonFn: () => ({ available: false, pythonExe: null, envVar: 'TAU2_PYTHON', dataDir: tmpCache, dataReady: false, dataEnvVar: 'TAU2_DATA_DIR' }),
    });
    assert.equal(repWarn.ok, false);
    assert.equal(repWarn.dshHost.available, false);
    assert.ok(repWarn.suggestions.some((s) => s.includes('--no-dsh')));
    const warnText = formatDoctorReport(repWarn);
    assert.match(warnText, /\[WARN\] DSH Host/);
    assert.match(warnText, /\[WARN\] Docker Daemon/);

    // Verify real CLI `doctor --json` execution exits 0 and emits valid JSON
    const cliOut = execFileSync(
      process.execPath,
      [path.join(BENCHMARKS_ROOT, 'cli.mjs'), 'doctor', '--json', '--cache-dir', tmpCache],
      { encoding: 'utf8', windowsHide: true },
    );
    const parsed = JSON.parse(cliOut);
    assert.equal(typeof parsed.node.ok, 'boolean');
    assert.equal(parsed.datasets.core.B01.ready, true);
  } finally {
    fs.rmSync(tmpCache, { recursive: true, force: true });
  }
});

test('init: scaffolds dsh-plugin and generic-fn configs, enforces overwrite guard, and starter algorithm runs end-to-end', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'acb-init-'));
  const pluginDir = path.join(tmpRoot, 'my-cool-plugin');
  const algoDir = path.join(tmpRoot, 'my-algo-no-dsh');
  const algoWithDshDir = path.join(tmpRoot, 'my-algo-with-dsh');
  fs.mkdirSync(pluginDir, { recursive: true });
  fs.mkdirSync(algoDir, { recursive: true });
  fs.mkdirSync(algoWithDshDir, { recursive: true });

  const prevEnv = process.env.ACB_INIT_MOCK_KEY;
  process.env.ACB_INIT_MOCK_KEY = 'sk-init-mock-key';

  try {
    // 1. CLI `init --type dsh-plugin --entry .`
    execFileSync(
      process.execPath,
      [path.join(BENCHMARKS_ROOT, 'cli.mjs'), 'init', '--type', 'dsh-plugin', '--entry', '.', '--out-dir', pluginDir],
      { encoding: 'utf8', windowsHide: true },
    );
    const pluginCfgPath = path.join(pluginDir, 'bench.config.json');
    assert.equal(fs.existsSync(pluginCfgPath), true);
    const resolvedPlugin = resolveBenchmarkConfig({ config: pluginCfgPath });
    assert.deepEqual(resolvedPlugin.arms.map((a) => a.id), ['uncompressed', 'dsh-basic', 'my-cool-plugin']);
    assert.equal(resolvedPlugin.arms[2].entry, pluginDir);

    // Overwrite guard without --force, succeeds with --force
    await assert.rejects(
      () => runInit({ type: 'dsh-plugin', entry: '.', outDir: pluginDir }),
      /Refusing to overwrite/,
    );
    await runInit({ type: 'dsh-plugin', entry: '.', outDir: pluginDir, force: true });

    // Reject incompatible `--type dsh-plugin --no-dsh`
    await assert.rejects(
      () => runInit({ type: 'dsh-plugin', noDsh: true, outDir: pluginDir, configFile: 'bad.json' }),
      (err) => err.code === 'NO_DSH_CONFLICT',
    );

    // 2. Default `init --type generic-fn` keeps dsh-basic baseline
    const withDshRes = await runInit({ type: 'generic-fn', outDir: algoWithDshDir });
    assert.equal(withDshRes.noDsh, false);
    const resolvedWithDsh = resolveBenchmarkConfig({ config: withDshRes.configPath });
    assert.deepEqual(resolvedWithDsh.arms.map((a) => a.id), ['uncompressed', 'dsh-basic', 'my-compactor']);

    // 3. `init --type generic-fn --no-dsh` generates runnable starter compactor & config
    const noDshRes = await runInit({ type: 'generic-fn', noDsh: true, outDir: algoDir });
    assert.equal(noDshRes.noDsh, true);
    assert.ok(noDshRes.compactorPath && fs.existsSync(noDshRes.compactorPath));
    const resolvedNoDsh = resolveBenchmarkConfig({ config: noDshRes.configPath });
    assert.deepEqual(resolvedNoDsh.arms.map((a) => a.id), ['uncompressed', 'my-compactor']);

    const mockFetch = async (_url, init) => {
      const body = JSON.parse(Buffer.from(init.body).toString('utf8'));
      const promptTok = Math.max(100, Math.round(JSON.stringify(body.messages).length / 4));
      const sse =
        `data: ${JSON.stringify({ model: body.model, choices: [{ delta: { content: 'INIT_STARTER_OK' } }] })}\n\n` +
        `data: ${JSON.stringify({ model: body.model, choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: promptTok, completion_tokens: 10 } })}\n\n` +
        'data: [DONE]\n\n';
      return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    };

    const rec = await runIsolatedArm({
      runConfig: {
        outDir: path.join(algoDir, 'runs'),
        hostModules: null,
        effectiveWindow: 100000,
        maxTokens: 4096,
        arms: resolvedNoDsh.arms,
        manifest: { benchmarks: { P0: { thresholdRatio: 0.05, retainRatio: 0.01 } } },
      },
      benchId: 'P0',
      taskId: 'init-starter-smoke',
      modelSpec: {
        id: 'mock',
        label: 'mock',
        baseUrl: 'https://mock.init.local/v1',
        apiKeyEnv: 'ACB_INIT_MOCK_KEY',
        model: 'mock-1',
        contextWindow: 100000,
        maxTokens: 4096,
        reasoningEffort: 'none',
        pricing: null,
      },
      armName: 'my-compactor',
      armSpec: resolvedNoDsh.arms[1],
      systemPrompt: 'System prompt.',
      thresholdRatio: 0.05,
      retainRatio: 0.01,
      wireFetchImpl: mockFetch,
      episodeFn: async ({ session, runTurn }) => {
        const longText = 'Token filler alpha beta gamma delta '.repeat(450);
        appendSyntheticTurn(session, {
          turn: 1,
          userText: `Turn 1: ${longText}`,
          toolCalls: [{ name: 'read_log', arguments: { file: 'a.log' }, result: longText }],
          assistantText: 'Read a.log',
          modelSpec: { model: 'mock-1' },
        });
        appendSyntheticTurn(session, {
          turn: 2,
          userText: 'Recent critical fact: STARTER_OK.',
          assistantText: 'Noted.',
          modelSpec: { model: 'mock-1' },
        });
        await runTurn({ turnNum: 3, phaseName: 'before-probe', userText: 'Wait', append: false, maxSteps: 1, autoCompactBeforeStep: false });
        const r1 = await runTurn({ turnNum: 4, phaseName: 'after-R1', userText: 'Go', append: true, maxSteps: 2, autoCompactBeforeStep: true });
        return { passed: r1.text === 'INIT_STARTER_OK' ? 1 : 0, total: 1, accuracyPct: 100 };
      },
    });
    assert.equal(rec.status, 'completed', rec.errorMessage ?? 'starter generic-fn failed');
    assert.equal(rec.compactionTriggered, true);
    assert.ok(rec.compressionRatio > 1);
  } finally {
    if (prevEnv === undefined) delete process.env.ACB_INIT_MOCK_KEY;
    else process.env.ACB_INIT_MOCK_KEY = prevEnv;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('minimal-dsh-plugin.mjs mounts via dsh-plugin, preserves pairing, and portable config.example.json works outside repo', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'acb-min-plugin-'));
  try {
    // 1. Copy config.example.json to an external temp directory and verify sliding-window resolves portably
    const extCfgPath = path.join(tmpRoot, 'external-repo', 'config.example.json');
    fs.mkdirSync(path.dirname(extCfgPath), { recursive: true });
    fs.copyFileSync(path.join(BENCHMARKS_ROOT, 'config.example.json'), extCfgPath);
    const extResolved = resolveBenchmarkConfig({ config: extCfgPath });
    const swArm = extResolved.arms.find((a) => a.id === 'sliding-window');
    assert.equal(swArm?.entry, 'sliding-window');

    // 2. Mount adapters/examples/minimal-dsh-plugin.mjs with standaloneHost and compact StandaloneSession
    const minimalEntry = path.join(BENCHMARKS_ROOT, 'adapters', 'examples', 'minimal-dsh-plugin.mjs');
    const adapter = createCompactionAdapter({
      id: 'minimal-dsh',
      adapter: 'dsh-plugin',
      entry: minimalEntry,
      config: { standaloneHost: true },
    });
    const session = StandaloneSession.create('min-plugin-s');
    const modelSpec = { id: 'm1', model: 'm1', contextWindow: 100000 };
    const mounted = await adapter.mount({
      host: null,
      session,
      scratchDir: path.join(tmpRoot, 'scratch'),
      modelSpec,
      effectiveWindow: 100000,
      maxTokens: 4096,
      thresholdRatio: 0.05,
      retainRatio: 0.01,
      llmCtxObj: {},
      redact: (s) => s,
      diagnostics: [],
      agentObj: () => ({ session, options: {} }),
    });

    session.append('system/message', {
      message: { id: 'sys-1', role: 'system', content: [{ type: 'text', text: 'System rule.' }] },
    }, { surfaceOp: 'append' });

    const bigPayload = 'Large payload segment alpha beta gamma '.repeat(450);
    appendSyntheticTurn(session, {
      turn: 1,
      userText: bigPayload,
      toolCalls: [{ name: 'read_file', arguments: { path: 'a.js' }, result: bigPayload }],
      assistantText: 'Turn 1 done.',
      modelSpec,
    });
    appendSyntheticTurn(session, {
      turn: 2,
      userText: 'Keep me intact.',
      assistantText: 'Turn 2 done.',
      modelSpec,
    });

    assert.ok(mounted.thresholdTokens > 0);
    const compRes = await adapter.compactIfNeeded(
      { session, agentObj: () => ({ session }) },
      'pressure',
      new AbortController().signal,
    );
    assert.equal(compRes.compacted, true);
    assert.ok(compRes.result.beforeTokens > compRes.result.afterTokens);

    const afterMsgs = session.surface.nodes.map((seq) => session.deriveEventMessage(session.eventAt(seq)));
    assert.equal(afterMsgs[0].role, 'system');
    assert.ok(afterMsgs.some((m) => JSON.stringify(m.content).includes('Minimal DSH Plugin')));
    for (let i = 0; i < afterMsgs.length; i++) {
      if (afterMsgs[i].role === 'toolResult') {
        assert.ok(i > 0 && afterMsgs[i - 1].role === 'assistant');
      }
    }

    await adapter.dispose();
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
