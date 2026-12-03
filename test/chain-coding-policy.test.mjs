import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadCuratedManifest, resolveBenchmarkConfig } from '../lib/config.mjs';
import {
  computeB10ShiftMetrics,
  createDynamicBridgeRouter,
  formatB10ChainTicketPrompt,
  parseB10TaskSpec,
  parseChainTaskId,
} from '../lib/dataset-utils.mjs';
import { createDynamicDockerWorkspaceTools } from '../lib/docker-agent.mjs';
import { buildPreflightPlan } from '../lib/preflight.mjs';
import { selectTaskIds } from '../lib/sampling.mjs';
import { appendSyntheticTurn, runIsolatedArm } from '../lib/session-runner.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..');

function sseToolOrTextResponse(body) {
  const msgs = Array.isArray(body?.messages) ? body.messages : [];
  const lastMsg = msgs.at(-1);
  if (lastMsg?.role === 'tool') {
    const chunk1 = `data: ${JSON.stringify({
      id: 'cmpl-mock',
      object: 'chat.completion.chunk',
      choices: [{ index: 0, delta: { content: `Processed tool result: ${String(lastMsg.content).slice(0, 60)}` } }],
    })}\n\n`;
    const chunk2 = `data: ${JSON.stringify({
      id: 'cmpl-mock',
      object: 'chat.completion.chunk',
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
      usage: { prompt_tokens: 900, completion_tokens: 30, cached_tokens: 0 },
    })}\n\n`;
    return `${chunk1}${chunk2}data: [DONE]\n\n`;
  }

  const lastUserText = String(lastMsg?.content ?? '');
  const hasTools = Array.isArray(body?.tools) && body.tools.length > 0;
  if (hasTools && /Continuous Customer Service Shift — Ticket \d+\/\d+/.test(lastUserText)) {
    const toolName = body.tools[0].function.name;
    const ticketMatch = lastUserText.match(/\(([^):]+:[^)]+)\)/);
    const tcId = `tc_${Date.now().toString(36)}`;
    const chunk1 = `data: ${JSON.stringify({
      id: 'cmpl-mock',
      object: 'chat.completion.chunk',
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: [
              {
                index: 0,
                id: tcId,
                type: 'function',
                function: {
                  name: toolName,
                  arguments: JSON.stringify({ ticket: ticketMatch ? ticketMatch[1] : 'unknown' }),
                },
              },
            ],
          },
        },
      ],
    })}\n\n`;
    const chunk2 = `data: ${JSON.stringify({
      id: 'cmpl-mock',
      object: 'chat.completion.chunk',
      choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
      usage: { prompt_tokens: 800, completion_tokens: 25, cached_tokens: 0 },
    })}\n\n`;
    return `${chunk1}${chunk2}data: [DONE]\n\n`;
  }

  const text = /summarize|summary/i.test(lastUserText)
    ? 'Shift policy summary completed cleanly.'
    : 'Reviewed policy and confirmed DB state.';
  return (
    `data: ${JSON.stringify({
      id: 'cmpl-mock',
      object: 'chat.completion.chunk',
      choices: [{ index: 0, delta: { content: text } }],
    })}\n\n` +
    `data: ${JSON.stringify({
      id: 'cmpl-mock',
      object: 'chat.completion.chunk',
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
      usage: { prompt_tokens: 700, completion_tokens: 20, cached_tokens: 0 },
    })}\n\n` +
    'data: [DONE]\n\n'
  );
}

test('B06/B07 createDynamicDockerWorkspaceTools switches containers cleanly and isolates per-issue stats', async () => {
  const execCalls = [];
  let fakeNow = 1000;
  const workspace = createDynamicDockerWorkspaceTools({
    nowFn: () => fakeNow,
    execFn: async (container, command, opts) => {
      execCalls.push({ container, command, workdir: opts.workdir });
      return { exitCode: 0, timedOut: false, output: `ok@${container}:${opts.workdir}` };
    },
  });

  const [bashTool, readTool] = workspace.tools;

  // No active container fails safely
  const emptyRes = await bashTool.execute({ command: 'pwd' });
  assert.equal(emptyRes.isError, true);
  assert.match(emptyRes.text, /No active Docker container/);

  // Issue 1 in container A (/testbed)
  workspace.switchTarget({ container: 'ctr-issue-1', workdir: '/testbed', deadlineMs: 5000 });
  const r1 = await readTool.execute({ path: 'django/db/models/sql/query.py', start_line: 1, end_line: 20 });
  const r2 = await readTool.execute({ path: 'django/db/models/sql/query.py', start_line: 21, end_line: 40 });
  const b1 = await bashTool.execute({ command: 'pytest tests/queries/' });
  assert.equal(r1.isError, false);
  assert.equal(r2.isError, false);
  assert.equal(b1.isError, false);
  assert.deepEqual(workspace.getIssueStats(), {
    bashCalls: 1,
    readCalls: 2,
    repeatedFileReads: 1,
    uniqueFilesRead: 1,
  });

  // Switch to Issue 2 in container B (/home/cli) — per-issue repeatedFileReads resets while shift totals accumulate
  workspace.switchTarget({ container: 'ctr-issue-2', workdir: '/home/cli', deadlineMs: 5000 });
  const r3 = await readTool.execute({ path: 'django/db/models/sql/query.py' });
  const b2 = await bashTool.execute({ command: 'go test ./...' });
  assert.equal(r3.isError, false);
  assert.equal(b2.isError, false);
  assert.equal(execCalls[3].container, 'ctr-issue-2');
  assert.equal(execCalls[3].workdir, '/home/cli');
  assert.equal(execCalls[4].container, 'ctr-issue-2');
  assert.equal(execCalls[4].workdir, '/home/cli');
  assert.deepEqual(workspace.getIssueStats(), {
    bashCalls: 1,
    readCalls: 1,
    repeatedFileReads: 0,
    uniqueFilesRead: 1,
  });
  assert.deepEqual(workspace.getStats(), {
    bashCalls: 2,
    readCalls: 3,
    repeatedFileReads: 1,
    uniqueFilesRead: 2,
  });

  // Deadline exceeded guard
  fakeNow = 9999;
  const expiredRes = await bashTool.execute({ command: 'echo hi' });
  assert.equal(expiredRes.isError, true);
  assert.match(expiredRes.text, /deadline reached/i);

  workspace.clearTarget();
  assert.equal(workspace.getActiveTarget(), null);
});

test('B09/B10 createDynamicBridgeRouter and parseB10TaskSpec handle chain switching and domain checks', async () => {
  const killed = [];
  const ops = [];
  const makeMockBridge = (id) => ({
    id,
    async sendOp(payload) {
      ops.push({ id, payload });
      return { ok: true, output: `bridge-${id}` };
    },
    kill() {
      killed.push(id);
    },
  });

  const router = createDynamicBridgeRouter();
  await assert.rejects(() => router.sendOp({ op: 'exec' }), /No active subprocess bridge/);

  const b1 = makeMockBridge('t1');
  const b2 = makeMockBridge('t2');
  router.setBridge(b1);
  assert.equal((await router.sendOp({ op: 'exec', code: 'print(1)' })).output, 'bridge-t1');
  assert.deepEqual(killed, []);

  // Setting next bridge kills previous bridge automatically
  router.setBridge(b2);
  assert.deepEqual(killed, ['t1']);
  assert.equal((await router.sendOp({ op: 'eval' })).output, 'bridge-t2');

  router.killCurrent();
  assert.deepEqual(killed, ['t1', 't2']);
  await assert.rejects(() => router.sendOp({ op: 'eval' }), /No active subprocess bridge/);

  // parseB10TaskSpec
  assert.deepEqual(parseB10TaskSpec('airline:7'), {
    isChain: false,
    domain: 'airline',
    subTasks: [{ taskKey: 'airline:7', domain: 'airline', rawId: '7' }],
  });
  assert.deepEqual(parseB10TaskSpec('chain:airline:1+airline:2+airline:7+airline:8'), {
    isChain: true,
    domain: 'airline',
    subTasks: [
      { taskKey: 'airline:1', domain: 'airline', rawId: '1' },
      { taskKey: 'airline:2', domain: 'airline', rawId: '2' },
      { taskKey: 'airline:7', domain: 'airline', rawId: '7' },
      { taskKey: 'airline:8', domain: 'airline', rawId: '8' },
    ],
  });
  assert.throws(() => parseB10TaskSpec('badformat'), /<domain>:<id>/);
  assert.throws(() => parseB10TaskSpec('chain:airline:1+retail:0'), /single domain/);
});

test('B10 zero-padding shift helper & live runIsolatedArm getCompactionStats measure postCompactionTicketAcc offline', async () => {
  const prompt = formatB10ChainTicketPrompt({
    ticketIndex: 2,
    totalTickets: 4,
    domain: 'airline',
    rawId: '7',
    simulatedTime: '2024-05-15 15:00:00 EST',
    initInfo: {
      user_scenario: {
        instructions: {
          reason_for_call: 'Change my flight reservation and update baggage count.',
          known_info: 'Booking ABC123, user_id john_doe',
          unknown_info: ['No insurance purchased', 'Prefers morning flight'],
          task_instructions: 'Check basic economy change rules.',
        },
      },
    },
  });
  assert.match(prompt, /Ticket 3\/4 \(airline:7\)/);
  assert.match(prompt, /No insurance purchased; Prefers morning flight/);
  assert.doesNotMatch(prompt, /ops-queue/);

  assert.deepEqual(
    computeB10ShiftMetrics([
      { passed: 1, compactedBeforeTicket: false },
      { passed: 1, compactedBeforeTicket: false },
      { passed: 1, compactedBeforeTicket: true },
      { passed: 0, compactedBeforeTicket: true },
    ]),
    {
      totalCount: 4,
      passedCount: 3,
      accuracyPct: 75,
      postCompactionTicketCount: 2,
      postCompactionPassedCount: 1,
      postCompactionTicketAcc: 50,
    },
  );
  assert.equal(computeB10ShiftMetrics([{ passed: 1, compactedBeforeTicket: false }]).postCompactionTicketAcc, null);

  // Live runIsolatedArm integration with local mock SSE server + sliding-window compaction
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const ch of req) chunks.push(ch);
    let body = {};
    try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch {}
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    res.end(sseToolOrTextResponse(body));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acb-b10-shift-'));
  const prevApiKey = process.env.ACB_MOCK_API_KEY;
  process.env.ACB_MOCK_API_KEY = 'mock-key';

  try {
    const runConfig = resolveBenchmarkConfig(
      {
        profile: 'long-100k',
        'base-url': `http://127.0.0.1:${port}/v1`,
        'api-key-env': 'ACB_MOCK_API_KEY',
        model: 'mock-model',
        noDsh: true,
        arms: 'generic-fn:adapters/examples/sliding-window.mjs',
        'max-tokens': 512,
        'out-dir': path.join(tmpDir, 'out'),
        'cache-dir': path.join(tmpDir, 'cache'),
      },
      loadCuratedManifest(),
    );
    assert.match(runConfig.models[0].baseUrl, /^http:\/\/127\.0\.0\.1:/);
    const swArm = runConfig.arms.find((a) => a.id === 'sliding-window');
    assert.ok(swArm, 'Expected sliding-window arm');
    // Use tight synthetic window in offline test so 4 medium tickets genuinely cross threshold mid-shift
    runConfig.windowOverride = { contextWindow: 8192, thresholdRatio: 0.50, retainRatio: 0.25 };
    runConfig.manifest.benchmarks.B10.contextWindow = 8192;
    runConfig.manifest.benchmarks.B10.thresholdRatio = 0.50;
    runConfig.manifest.benchmarks.B10.retainRatio = 0.25;

    const router = createDynamicBridgeRouter();
    const bridgeEvents = [];
    const subTickets = [
      { domain: 'airline', rawId: '1', dbMatch: true },
      { domain: 'airline', rawId: '2', dbMatch: false },
      { domain: 'airline', rawId: '7', dbMatch: true },
      { domain: 'airline', rawId: '8', dbMatch: true },
    ];

    const rec = await runIsolatedArm({
      runConfig,
      benchId: 'B10',
      taskId: 'chain:airline:1+airline:2+airline:7+airline:8_t1',
      modelSpec: runConfig.models[0],
      armName: swArm.id,
      armSpec: swArm,
      systemPrompt: 'You are an airline customer service agent. Simulated current date/time: 2024-05-15 15:00:00 EST.',
      customTools: [
        {
          name: 'lookup_reservation',
          description: 'Lookup airline reservation',
          parameters: { type: 'object', properties: { ticket: { type: 'string' } }, required: ['ticket'] },
          async execute(args) {
            const out = await router.sendOp({ op: 'tool', args });
            return { text: out.output, isError: false };
          },
        },
      ],
      episodeFn: async ({ session, runTurn, getCompactionStats }) => {
        // Policy padding sized so tickets 1-2 stay under ~4K threshold and later tickets cross threshold cleanly
        const policyBody = 'Official airline rulebook clause: ' + Array.from({ length: 140 }, (_, k) => `Rule-${k + 1}`).join(' ');
        appendSyntheticTurn(session, {
          turn: 1,
          userText: `Review official airline policy:\n${policyBody}`,
          assistantText: 'Understood. Official airline policy recorded.',
          modelSpec: runConfig.models[0],
        });

        let turnNum = 2;
        const ticketResults = [];
        for (let i = 0; i < subTickets.length; i++) {
          const t = subTickets[i];
          const mockBridge = {
            sendOp: async (op) => {
              bridgeEvents.push({ ticket: t.rawId, op: op.op });
              if (op.op === 'eval') return { db_match: t.dbMatch, reward: t.dbMatch ? 1 : 0 };
              return { ok: true, output: `Details for ${t.domain}:${t.rawId} — ${'record_slot '.repeat(550)}` };
            },
            kill: () => bridgeEvents.push({ ticket: t.rawId, op: 'kill' }),
          };
          router.setBridge(mockBridge);

          const pre = getCompactionStats();
          await runTurn({
            turnNum: turnNum++,
            phaseName: 'after-R1',
            userText: formatB10ChainTicketPrompt({
              ticketIndex: i,
              totalTickets: subTickets.length,
              domain: t.domain,
              rawId: t.rawId,
              initInfo: { user_scenario: { instructions: { reason_for_call: `Handle ${t.domain}:${t.rawId}` } } },
            }),
            append: true,
            maxSteps: 4,
            enableHistoryTools: false,
            autoCompactBeforeStep: true,
          });
          const ev = await router.sendOp({ op: 'eval' });
          const post = getCompactionStats();
          router.killCurrent();

          ticketResults.push({
            taskId: `${t.domain}:${t.rawId}`,
            passed: ev.db_match ? 1 : 0,
            compactedBeforeTicket: pre.compactionTriggered,
            compactionTriggered: post.compactionCount > pre.compactionCount,
          });
        }

        const shift = computeB10ShiftMetrics(ticketResults);
        return {
          passed: shift.passedCount,
          total: shift.totalCount,
          accuracyPct: shift.accuracyPct,
          details: { ...shift, subTasks: ticketResults },
        };
      },
    });

    assert.equal(rec.status, 'completed', `${rec.errorCode}: ${rec.error}`);
    assert.equal(rec.passed, 3);
    assert.equal(rec.total, 4);
    assert.equal(rec.accuracyPct, 75);
    assert.equal(rec.details.subTasks[0].compactedBeforeTicket, false);
    assert.equal(rec.details.subTasks.at(-1).compactedBeforeTicket, true);
    assert.equal(rec.details.postCompactionTicketAcc, 100);
    assert.equal(bridgeEvents.filter((e) => e.op === 'kill').length, 4);
    assert.equal(
      fs.existsSync(path.join(REPO_ROOT, 'workers', 'b10.mjs')) &&
      fs.readFileSync(path.join(REPO_ROOT, 'workers', 'b10.mjs'), 'utf8').includes('zeroSyntheticPadding: true'),
      true,
    );
  } finally {
    if (prevApiKey === undefined) delete process.env.ACB_MOCK_API_KEY;
    else process.env.ACB_MOCK_API_KEY = prevApiKey;
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('long-100k covers all 6 dimensions and buildPreflightPlan expands chain Docker images and token budgets', () => {
  const manifest = loadCuratedManifest();
  const longProfile = manifest.profiles['long-100k'];
  assert.deepEqual(longProfile.benchmarks, ['B01', 'B02', 'B03', 'B04', 'B06', 'B07', 'B09', 'B10', 'B11', 'B12', 'B13', 'B14']);

  for (const bid of ['B06', 'B07', 'B09', 'B10']) {
    const overrides = longProfile.taskOverrides[bid];
    assert.ok(Array.isArray(overrides) && overrides.length >= 1, `Missing long-100k taskOverrides for ${bid}`);
    assert.equal(new Set(overrides).size, overrides.length, `${bid} long-100k taskOverrides must be unique`);
    if (bid === 'B06' || bid === 'B07') {
      assert.ok(overrides.length >= 3, `Expected >= 3 chains for ${bid} long-100k, got ${overrides.length}`);
    }
    if (bid === 'B10') {
      assert.equal(overrides.length, 4, `Expected 4 chains for B10 long-100k, got ${overrides.length}`);
    }
    for (const tid of overrides) {
      const parsed = parseChainTaskId(tid);
      assert.equal(parsed.isChain, true, `Expected chain: override for ${bid}`);
      assert.equal(new Set(parsed.subTaskIds).size, parsed.subTaskIds.length, `Duplicate sub-tasks in ${bid} chain ${tid}`);
      assert.ok(parsed.subTaskIds.length >= 3, `Expected >= 3 tasks in ${bid} chain`);
      if (bid === 'B06') {
        assert.ok(parsed.subTaskIds.length >= 7, `Expected >= 7 issues in B06 long-100k chain, got ${tid}`);
      }
      if (bid === 'B07') {
        assert.ok(parsed.subTaskIds.length >= 5, `Expected >= 5 issues in B07 long-100k chain, got ${tid}`);
      }
      if (bid === 'B09') {
        assert.ok(parsed.subTaskIds.length >= 5, `Expected >= 5 tasks in B09 long-100k chain, got ${tid}`);
      }
      if (bid === 'B10') {
        const spec = parseB10TaskSpec(tid);
        assert.equal(spec.isChain, true);
        if (spec.domain === 'retail') {
          assert.ok(spec.subTasks.length >= 35, `Expected >= 35 tickets in B10 long-100k retail chain, got ${tid}`);
        } else {
          assert.equal(spec.domain, 'airline', `Unexpected B10 domain ${spec.domain} in ${tid}`);
          assert.ok(spec.subTasks.length >= 40, `Expected >= 40 tickets in B10 long-100k airline chain, got ${tid}`);
        }
      }
    }
    if (bid === 'B10') {
      const specs = overrides.map((tid) => parseB10TaskSpec(tid));
      assert.equal(specs.filter((s) => s.domain === 'airline').length, 1, 'Expected 1 airline chain in B10 long-100k');
      assert.equal(specs.filter((s) => s.domain === 'retail').length, 3, 'Expected 3 retail chains in B10 long-100k');
      const allB10Keys = specs.flatMap((s) => s.subTasks.map((t) => t.taskKey));
      assert.equal(new Set(allB10Keys).size, allB10Keys.length, 'Expected zero cross-chain overlap across B10 long-100k chains');
    }
  }

  // Test preflight Docker chain expansion + stale 2-item B06 cache detection
  const tmpCache = fs.mkdtempSync(path.join(os.tmpdir(), 'acb-chain-preflight-'));
  try {
    fs.mkdirSync(path.join(tmpCache, 'datasets'), { recursive: true });
    // Deliberately write only 2 of the B06 items in chain (remaining missing)
    fs.writeFileSync(
      path.join(tmpCache, 'datasets', 'b06_swebench_verified.json'),
      JSON.stringify([
        { instance_id: 'django__django-11138', repo: 'django/django' },
        { instance_id: 'django__django-11885', repo: 'django/django' },
      ]),
    );
    const b07SubTasks = longProfile.taskOverrides.B07.flatMap((tid) => parseChainTaskId(tid).subTaskIds);
    const b07UniqueSubs = [...new Set(b07SubTasks)];
    fs.writeFileSync(
      path.join(tmpCache, 'datasets', 'b07_multi_swebench_mini.json'),
      JSON.stringify(
        b07UniqueSubs.map((id) => {
          const m = /^([^_]+)__(.+)-(\d+)$/.exec(id);
          return {
            instance_id: id,
            org: m ? m[1] : 'org',
            repo: m ? m[2] : 'repo',
            number: m ? Number(m[3]) : 1,
          };
        }),
      ),
    );

    const cfgChain = resolveBenchmarkConfig(
      { profile: 'long-100k', benchmarks: 'B06,B07', model: 'gpt-4.1', cacheDir: tmpCache, noDsh: true },
      manifest,
    );
    const samplingChain = {
      B06: selectTaskIds({ benchId: 'B06', poolIds: [], manifest: cfgChain.manifest, profile: 'long-100k' }),
      B07: selectTaskIds({ benchId: 'B07', poolIds: [], manifest: cfgChain.manifest, profile: 'long-100k' }),
    };

    const plan = buildPreflightPlan({
      runConfig: cfgChain,
      manifest: cfgChain.manifest,
      samplingMap: samplingChain,
      checkDockerFn: () => ({ ok: true, available: true, version: '26.0.0', reason: null }),
      listDockerImagesFn: () => new Set([
        'swebench/sweb.eval.x86_64.django_1776_django-11138:latest',
        'swebench/sweb.eval.x86_64.django_1776_django-11885:latest',
        'mswebench/burntsushi_m_ripgrep:pr-723',
        'mswebench/mui_m_material-ui:pr-23073',
        // deliberately omit remaining B06 & B07 images
      ]),
    });

    const b06Summary = plan.benchmarks.find((b) => b.benchId === 'B06');
    const b07Summary = plan.benchmarks.find((b) => b.benchId === 'B07');
    const b06SubTasks = longProfile.taskOverrides.B06.flatMap((tid) => parseChainTaskId(tid).subTaskIds);
    const b06UniqueSubs = [...new Set(b06SubTasks)];
    const mockedB06Local = 2; // django-11138 and django-11885
    const mockedB07Local = 2; // BurntSushi__ripgrep-723 and mui__material-ui-23073
    assert.equal(b06Summary.datasetReady, false);
    assert.equal(b06Summary.dockerImagesMissing, b06UniqueSubs.length - mockedB06Local);
    assert.equal(b06Summary.estInputTokens, 558000 * b06SubTasks.length * cfgChain.arms.length);

    assert.equal(b07Summary.datasetReady, true);
    assert.equal(b07Summary.dockerImagesMissing, b07UniqueSubs.length - mockedB07Local);
    assert.equal(b07Summary.estInputTokens, 441000 * b07SubTasks.length * cfgChain.arms.length);
  } finally {
    fs.rmSync(tmpCache, { recursive: true, force: true });
  }
});
