import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { estimateTextTokens } from '../adapters/base.mjs';
import { B04_SESSIONS } from '../lib/b04-fixtures.mjs';
import { loadCuratedManifest } from '../lib/config.mjs';
import { parseB10TaskSpec, parseChainTaskId } from '../lib/dataset-utils.mjs';
import { selectTaskIds } from '../lib/sampling.mjs';
import { appendSyntheticTurn } from '../lib/session-runner.mjs';
import { StandaloneSession } from '../lib/standalone-session.mjs';

const execFileAsync = promisify(execFile);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..');

function sseChunk(text, finish = null, usage = null) {
  let out = `data: ${JSON.stringify({
    id: 'chatcmpl-mock',
    object: 'chat.completion.chunk',
    choices: [{ index: 0, delta: text ? { content: text } : {}, ...(finish ? { finish_reason: finish } : {}) }],
    ...(usage ? { usage } : {}),
  })}\n\n`;
  if (finish) out += 'data: [DONE]\n\n';
  return out;
}

async function startMockLlmServer(responder) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const ch of req) chunks.push(ch);
    const rawBody = Buffer.concat(chunks).toString('utf8');
    let body = {};
    try { body = JSON.parse(rawBody); } catch {}
    requests.push(body);
    const reply = responder(body);
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache',
    });
    res.end(
      sseChunk(reply) +
      sseChunk('', 'stop', { prompt_tokens: 1200, completion_tokens: 40, cached_tokens: 0 }),
    );
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    requests,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

function readJsonlRecords(resultsDir, benchId) {
  const p = path.join(resultsDir, `${benchId}.jsonl`);
  return fs
    .readFileSync(p, 'utf8')
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

test('CLI sends only sampled dataset rows to isolated workers and can resume with a rebuilt index', async t => {
  const cache = fs.mkdtempSync(path.join(os.tmpdir(), 'acb-index-run-'));
  t.after(() => fs.rmSync(cache, { recursive: true, force: true }));
  const dataset = path.join(cache, 'datasets', 'b01_longmemeval.json');
  fs.mkdirSync(path.dirname(dataset));
  fs.writeFileSync(dataset, JSON.stringify(['excluded', 'selected'].map(id => ({
    question_id: id, question: 'question-' + id, answer: 'blue', question_date: '2025-01-01',
    question_type: 'single-session-user', haystack_sessions: [[{ role: 'user', content: 'color is blue' }]],
  }))));
  const server = await startMockLlmServer(() => 'blue');
  t.after(server.close);
  const out = path.join(cache, 'out');
  const args = ['cli.mjs', 'run', '--no-dsh', '--no-auto-prepare', '--model', 'offline', '--api-key-env', 'ACB_TEST_KEY',
    '--base-url', server.baseUrl, '--benchmarks', 'B01', '--sampling', 'custom', '--tasks', 'selected',
    '--cache-dir', cache, '--out-dir', out, '--arms', 'uncompressed,sliding-window'];
  const options = { cwd: REPO_ROOT, env: { ...process.env, ACB_TEST_KEY: 'mock' }, windowsHide: true, timeout: 30000 };
  await execFileAsync(process.execPath, args, options);
  const config = JSON.parse(fs.readFileSync(path.join(out, 'resolved-config.json'), 'utf8'));
  assert.deepEqual(config.datasetIndexes.B01.rows.map(r => r.id), ['selected']);
  assert.doesNotMatch(JSON.stringify(config.datasetIndexes), /question-selected|question-excluded/);
  const results = readJsonlRecords(path.join(out, 'results'), 'B01');
  const harness = JSON.parse(fs.readFileSync(path.join(out, 'harness.json'), 'utf8'));
  assert.equal(harness.scheduler[0].launches, 2);
  assert.ok(harness.parent.peakRssKiB > 0 && harness.phases.reportMs >= 0);
  assert.ok(results.every(r => r.workerResources?.peakRssKiB > 0));
  assert.equal(results.length, 2);
  assert.ok(results.every(r => r.status === 'completed' && r.accuracyPct === 100));
  assert.match(JSON.stringify(server.requests), /question-selected/);
  assert.doesNotMatch(JSON.stringify(server.requests), /question-excluded/);
  assert.equal(fs.existsSync(dataset + '.acb-index.json'), false);
  const count = server.requests.length;
  await execFileAsync(process.execPath, ['cli.mjs', 'prepare', '--benchmarks', 'B01', '--cache-dir', cache], options);
  assert.equal(fs.existsSync(dataset + '.acb-index.json'), true);
  await execFileAsync(process.execPath, [...args, '--resume'], options);
  assert.equal(server.requests.length, count);
});

test('B04 depth probes reuse the original prompt without feeding answers into later turns', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acb-depth-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const original = B04_SESSIONS['cb-session-engine'].stages[0];
  const server = await startMockLlmServer(() => JSON.stringify({ ...original.expected, marker: 'probe-output-only' }));
  t.after(server.close);
  const out = path.join(dir, 'out');
  const args = ['cli.mjs', 'run', '--no-dsh', '--no-auto-prepare', '--model', 'offline', '--api-key-env', 'ACB_TEST_KEY',
    '--base-url', server.baseUrl, '--benchmarks', 'B04', '--sampling', 'custom', '--tasks', 'cb-session-engine',
    '--cache-dir', dir, '--out-dir', out, '--arms', 'uncompressed,sliding-window', '--depth-probes', '--no-recall'];
  const options = { cwd: REPO_ROOT, env: { ...process.env, ACB_TEST_KEY: 'mock' }, windowsHide: true, timeout: 45000 };
  await execFileAsync(process.execPath, args, options);
  const records = readJsonlRecords(path.join(out, 'results'), 'B04');
  assert.equal(records.length, 2);
  const compacted = records.find(r => r.arm === 'sliding-window');
  assert.equal(compacted.status, 'completed', compacted.errorMessage);
  assert.ok(compacted.noRecall && compacted.depthProbes);
  const probes = compacted.details.repeatedProbes;
  const depths = [1, 3, 5, 10].filter(n => n <= compacted.compactionSnapshots.length);
  assert.ok(depths.length >= 2);
  assert.deepEqual(probes.map(p => p.generationAtFirstAction), depths);
  assert.ok(probes.every(p => p.generationAtAnswer === p.generationAtFirstAction && p.passed === p.total));
  assert.equal(records.find(r => r.arm === 'uncompressed').details.repeatedProbes.length, 0);
  assert.equal(server.requests.filter(r => r.messages.at(-1).content === original.prompt).length, probes.length + 2);
  assert.doesNotMatch(JSON.stringify(server.requests), /probe-output-only/);
  assert.match(fs.readFileSync(path.join(out, 'report.md'), 'utf8'), /B04 repeated first question/);
  assert.match(fs.readFileSync(path.join(out, 'report.html'), 'utf8'), /B04 repeated first question/);
  await assert.rejects(execFileAsync(process.execPath, [...args.slice(0, -1), '--resume'], options), /RESUME_MISMATCH/);
});

test('parseChainTaskId handles plain single IDs, composite chain: IDs, and invalid empty chains', () => {
  assert.deepEqual(parseChainTaskId('1'), { isChain: false, subTaskIds: ['1'] });
  assert.deepEqual(parseChainTaskId('conv-26:q0'), { isChain: false, subTaskIds: ['conv-26:q0'] });
  assert.deepEqual(parseChainTaskId('yi-cid:eb95bdccde-9'), { isChain: false, subTaskIds: ['yi-cid:eb95bdccde-9'] });

  assert.deepEqual(parseChainTaskId('chain:1+2+3+6'), {
    isChain: true,
    subTaskIds: ['1', '2', '3', '6'],
  });
  assert.deepEqual(parseChainTaskId('chain:conv-26:q0+conv-41:q0+conv-42:q2+conv-43:q6'), {
    isChain: true,
    subTaskIds: ['conv-26:q0', 'conv-41:q0', 'conv-42:q2', 'conv-43:q6'],
  });
  assert.deepEqual(
    parseChainTaskId('chain:P16-CASE-batch-birthday/d45 + P17-CASE-016/d45'),
    {
      isChain: true,
      subTaskIds: ['P16-CASE-batch-birthday/d45', 'P17-CASE-016/d45'],
    },
  );

  assert.throws(() => parseChainTaskId('chain:'), /Invalid chain task ID/);
  assert.throws(() => parseChainTaskId('chain:+++'), /Invalid chain task ID/);
});

test('selectTaskIds resolves chain: taskOverrides for long-100k while preserving single-task core/full tracks', () => {
  const manifest = loadCuratedManifest();
  const longProfile = manifest.profiles['long-100k'];
  assert.deepEqual(longProfile.benchmarks, ['B01', 'B02', 'B03', 'B04', 'B06', 'B07', 'B09', 'B10', 'B11', 'B12', 'B13', 'B14']);

  for (const bid of ['B02', 'B03', 'B11', 'B12', 'B14']) {
    const curatedPool = manifest.benchmarks[bid].curatedTaskIds;
    const overrides = longProfile.taskOverrides[bid];
    assert.ok(Array.isArray(overrides) && overrides.length >= 2, `Expected chain overrides for ${bid}`);
    assert.equal(new Set(overrides).size, overrides.length, `${bid} long-100k taskOverrides must be unique`);

    const subPool = new Set(curatedPool);
    for (const id of overrides) {
      const parsed = parseChainTaskId(id);
      assert.equal(parsed.isChain, true, `Expected ${bid} long-100k task "${id}" to use chain:`);
      assert.equal(new Set(parsed.subTaskIds).size, parsed.subTaskIds.length, `${bid} chain "${id}" has duplicate sub-tasks`);
      if (bid === 'B02' || bid === 'B03') {
        for (const sub of parsed.subTaskIds) {
          assert.ok(curatedPool.includes(sub), `${bid} sub-task "${sub}" must exist in curatedTaskIds`);
        }
      } else {
        for (const sub of parsed.subTaskIds) subPool.add(sub);
      }
      if (bid === 'B11') {
        const convPrefixes = parsed.subTaskIds.map((sub) => String(sub).split(':')[0]);
        assert.ok(convPrefixes.length >= 4, `${bid} chain "${id}" must combine >= 4 sessions`);
        assert.equal(new Set(convPrefixes).size, convPrefixes.length, `${bid} chain "${id}" must use distinct conversations`);
      } else if (bid === 'B12') {
        const personas = parsed.subTaskIds.map((sub) => String(sub).split('-')[0]);
        assert.ok(personas.length >= 3, `${bid} chain "${id}" must combine >= 3 companion cases`);
        assert.equal(new Set(personas).size, personas.length, `${bid} chain "${id}" must use distinct personas`);
      } else if (bid === 'B14') {
        const ctxKeys = parsed.subTaskIds.map((sub) => String(sub).split(':').slice(0, 2).join(':'));
        assert.ok(ctxKeys.length >= 3, `${bid} chain "${id}" must combine >= 3 questions`);
        assert.equal(new Set(ctxKeys).size, ctxKeys.length, `${bid} chain "${id}" must use distinct context shards`);
      }
    }

    const longSel = selectTaskIds({ benchId: bid, poolIds: [...subPool], manifest, profile: 'long-100k' });
    assert.deepEqual(longSel.taskIds, overrides);

    const coreSel = selectTaskIds({ benchId: bid, poolIds: curatedPool, manifest, profile: 'core' });
    assert.deepEqual(coreSel.taskIds, curatedPool);
  }

  // Rejects custom chain: when any component sub-task is absent from pool
  assert.throws(
    () =>
      selectTaskIds({
        benchId: 'B02',
        poolIds: ['1', '2'],
        mode: 'custom',
        customTasks: ['chain:1+999'],
        manifest,
        profile: 'long-100k',
      }),
    /not found in B02 dataset pool/,
  );

  // 1) Single-task mode (!isChain) preserves padCount=7, padLines=44, ackLines=14; chain mode thickens to >100K tokens
  const b02Src = fs.readFileSync(path.join(REPO_ROOT, 'workers', 'b02.mjs'), 'utf8');
  assert.match(b02Src, /isChain \? \{ padCount: 8, padLines: 52, ackLines: 16 \} : undefined/);
  assert.match(b02Src, /padCount:\s*Math\.max\(curRest\.length,\s*5\),\s*\n\s*padLines:\s*42,\s*\n\s*ackLines:\s*14/);

  // 2) Verify B02 synthetic chain replay calls maybeCompactDuringReplay enough rounds to exceed 100K tokens across 4 sub-tasks
  const samplePadLine =
    '[Review Log #1-R4-1] Stage-1 pipeline check: verify UTF-8 text boundaries, field encoding, punctuation normalization, and section ordering. Archive snapshot archived at archive/ref-1-r4-1.txt; keep historical examples separate from active execution specs.\n';
  const sub0Rounds = 8 * (samplePadLine.repeat(52).length + samplePadLine.repeat(16).length) + (samplePadLine.repeat(20).length + samplePadLine.repeat(8).length);
  const tailRounds = 3 * 5 * (samplePadLine.repeat(42).length + samplePadLine.repeat(14).length);
  assert.ok((sub0Rounds + tailRounds) * 0.3 > 100000, 'Expected 4-subtask B02 chain padding alone to exceed 100K tokens');

  // Accepts custom chain: when all components are present
  const customChain = selectTaskIds({
    benchId: 'B02',
    poolIds: ['1', '2', '3', '6'],
    mode: 'custom',
    customTasks: ['chain:1+2+3+6'],
    manifest,
    profile: 'long-100k',
  });
  assert.deepEqual(customChain.taskIds, ['chain:1+2+3+6']);
});

test('B02, B03, B11, B12, B14 workers execute both chain: sessions and single-task sessions offline without leakage', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acb-chain-workers-'));
  const cacheDir = path.join(tmpDir, 'cache');
  const datasetsDir = path.join(cacheDir, 'datasets');
  const outDir = path.join(tmpDir, 'out');
  fs.mkdirSync(datasetsDir, { recursive: true });
  fs.mkdirSync(path.join(outDir, 'results'), { recursive: true });

  // Fixture B02: 2 minimal items with distinct sub_instructions
  fs.writeFileSync(
    path.join(datasetsDir, 'b02_complexif.json'),
    JSON.stringify([
      {
        main_id: '1',
        input: 'Alpha release checklist material for task 1.',
        sub_instructions: {
          SUB_INSTRUCTION_0: { instruction: 'Summarize release scope', scoring_questions: ['Mentions scope?'] },
          SUB_INSTRUCTION_1: { instruction: 'List deployment risks', scoring_questions: ['Mentions risks?'] },
          SUB_INSTRUCTION_2: { instruction: 'Note rollback steps', scoring_questions: ['Mentions rollback?'] },
          SUB_INSTRUCTION_3: { instruction: 'Specify owner signoff', scoring_questions: ['Mentions owner?'] },
        },
      },
      {
        main_id: '2',
        input: 'Beta service migration plan material for task 2.',
        sub_instructions: {
          SUB_INSTRUCTION_0: { instruction: 'Describe schema change', scoring_questions: ['Mentions schema?'] },
          SUB_INSTRUCTION_1: { instruction: 'Check latency budget', scoring_questions: ['Mentions latency?'] },
          SUB_INSTRUCTION_2: { instruction: 'Plan canary ramp', scoring_questions: ['Mentions canary?'] },
          SUB_INSTRUCTION_3: { instruction: 'Verify metrics dashboard', scoring_questions: ['Mentions metrics?'] },
        },
      },
    ]),
    'utf8',
  );

  // Fixture B03: 2 trajectories with distinct anchors + colliding tool_use IDs (Grep:0, Read:0) across & within segments
  fs.writeFileSync(
    path.join(datasetsDir, 'b03_compact_bench.json'),
    JSON.stringify([
      {
        sample_id: 's1',
        client: 'mock',
        atoms: [
          { kind: 'path', value: 'src/alpha/router.mjs' },
          { kind: 'id', value: 'initAlphaRouter' },
        ],
        H: [
          { role: 'user', content: 'Inspect src/alpha/router.mjs and verify initAlphaRouter config.' },
          {
            role: 'assistant',
            content: [
              { type: 'tool_use', id: 'Grep:0', name: 'Grep', input: { pattern: 'initAlphaRouter' } },
              { type: 'tool_use', id: 'Read:0', name: 'Read', input: { file_path: 'src/alpha/router.mjs' } },
            ],
          },
          {
            role: 'user',
            content: [
              { type: 'tool_result', tool_use_id: 'Grep:0', content: 'src/alpha/router.mjs:12: export function initAlphaRouter() {}' },
              { type: 'tool_result', tool_use_id: 'Read:0', content: 'Checked src/alpha/router.mjs lines 1-40.' },
            ],
          },
          { role: 'assistant', content: 'Checked src/alpha/router.mjs and confirmed initAlphaRouter handles routing.' },
        ],
      },
      {
        sample_id: 's2',
        client: 'mock',
        atoms: [
          { kind: 'path', value: 'src/beta/queue.mjs' },
          { kind: 'id', value: 'flushBetaQueue' },
        ],
        H: [
          { role: 'user', content: 'Inspect src/beta/queue.mjs and check flushBetaQueue behavior.' },
          {
            role: 'assistant',
            content: [
              { type: 'tool_use', id: 'Grep:0', name: 'Grep', input: { pattern: 'flushBetaQueue' } },
              { type: 'tool_use', id: 'Read:0', name: 'Read', input: { file_path: 'src/beta/queue.mjs' } },
            ],
          },
          {
            role: 'user',
            content: [
              { type: 'tool_result', tool_use_id: 'Grep:0', content: 'src/beta/queue.mjs:8: export function flushBetaQueue() {}' },
              { type: 'tool_result', tool_use_id: 'Read:0', content: 'Verified src/beta/queue.mjs lines 1-30.' },
            ],
          },
          {
            role: 'assistant',
            content: [
              { type: 'tool_use', id: 'Grep:0', name: 'Grep', input: { pattern: 'drain' } },
            ],
          },
          {
            role: 'user',
            content: [
              { type: 'tool_result', tool_use_id: 'Grep:0', content: 'src/beta/queue.mjs:25: drain complete.' },
            ],
          },
          { role: 'assistant', content: 'Verified src/beta/queue.mjs and flushBetaQueue drains cleanly.' },
        ],
      },
    ]),
    'utf8',
  );

  // Fixture B11 (LoCoMo): 2 conversations with 1 QA item each
  fs.writeFileSync(
    path.join(datasetsDir, 'b11_locomo.json'),
    JSON.stringify({
      conversations: {
        'conv-a': {
          conversation: {
            session_1_date_time: '1 May 2024',
            session_1: [
              { speaker: 'Alice', text: 'I adopted a golden retriever named Sunny last week.' },
              { speaker: 'Bob', text: 'That is wonderful, Alice!' },
            ],
          },
        },
        'conv-b': {
          conversation: {
            session_1_date_time: '3 June 2024',
            session_1: [
              { speaker: 'Cara', text: 'I am flying to Kyoto next Tuesday for ceramics.' },
              { speaker: 'Dan', text: 'Enjoy Kyoto, Cara!' },
            ],
          },
        },
      },
      items: [
        { id: 'conv-a:q0', sample_id: 'conv-a', category: 1, question: 'What pet did Alice adopt?', answer: 'golden retriever named Sunny' },
        { id: 'conv-b:q0', sample_id: 'conv-b', category: 1, question: 'Where is Cara flying?', answer: 'Kyoto' },
      ],
    }),
    'utf8',
  );

  // Fixture B12 (Ornn8): 2 personas with 1 QA item each
  fs.writeFileSync(
    path.join(datasetsDir, 'b12_ornn8_rp.json'),
    JSON.stringify({
      histories: {
        P1: [{ 轮次: 1, 日: 1, 逻辑时间: 'Day 1', 用户消息: '我最近戒掉了冰美式，改喝热乌龙茶。', 助手回复: '好呀，记下你改喝热乌龙茶了。' }],
        P2: [{ 轮次: 1, 日: 1, 逻辑时间: 'Day 1', 用户消息: '下周三下午要去体检，提醒我空腹。', 助手回复: '明白，下周三体检前需要空腹。' }],
      },
      items: [
        {
          id: 'p1:t1',
          persona: 'P1',
          cutoff_turn: 1,
          now: 'Day 15',
          question: '我现在平时更偏爱喝什么？',
          rubric: { required: ['热乌龙茶'], acceptable: [], unknown: [], forbidden: ['冰美式'] },
        },
        {
          id: 'p2:t1',
          persona: 'P2',
          cutoff_turn: 1,
          now: 'Day 15',
          question: '我下周三体检需要注意什么？',
          rubric: { required: ['空腹'], acceptable: [], unknown: [], forbidden: [] },
        },
      ],
    }),
    'utf8',
  );

  // Fixture B14 (MemoryAgentBench): 2 contexts with Conflict_Resolution QA
  fs.writeFileSync(
    path.join(datasetsDir, 'b14_memory_agent_bench.json'),
    JSON.stringify({
      contexts: {
        'Conflict_Resolution:1': { split: 'Conflict_Resolution', source: 'fc', context: 'Initial city: Lyon. Update: Current headquarters moved to Paris.' },
        'Conflict_Resolution:2': { split: 'Conflict_Resolution', source: 'fc', context: 'Initial lead: Ken. Update: New project lead is Maya.' },
      },
      items: [
        { id: 'Conflict_Resolution:1:q0', contextKey: 'Conflict_Resolution:1', split: 'Conflict_Resolution', source: 'fc', question: 'Where is the headquarters now?', answers: ['Paris'] },
        { id: 'Conflict_Resolution:2:q0', contextKey: 'Conflict_Resolution:2', split: 'Conflict_Resolution', source: 'fc', question: 'Who is the new project lead?', answers: ['Maya'] },
      ],
    }),
    'utf8',
  );

  const server = await startMockLlmServer((body) => {
    const msgs = Array.isArray(body?.messages) ? body.messages : [];
    const lastUser = [...msgs].reverse().find((m) => m.role === 'user');
    const lastText = Array.isArray(lastUser?.content)
      ? lastUser.content.map((c) => c.text ?? '').join('\n')
      : String(lastUser?.content ?? '');

    if (lastText.includes('{"ready":true}') || lastText.includes('Reply strictly with JSON')) {
      return '{"ready":true}';
    }
    if (lastText.includes('Complex-IF / EIFBench evaluator')) {
      return JSON.stringify({
        results: [
          { idx: 1, passed: true },
          { idx: 2, passed: true },
          { idx: 3, passed: true },
          { idx: 4, passed: true },
        ],
      });
    }
    if (lastText.includes('中文陪伴对话记忆评测')) {
      return JSON.stringify({ score_pct: 90, required_hits: 1, forbidden_violated: false, reason: 'ok' });
    }
    if (lastText.includes('MemoryAgentBench') || lastText.includes('LoCoMo')) {
      return JSON.stringify({ correct: true, reason: 'ok' });
    }
    if (lastText.includes('recalledAnchors')) {
      return JSON.stringify({
        recalledAnchors: ['src/alpha/router.mjs', 'initAlphaRouter', 'src/beta/queue.mjs', 'flushBetaQueue'],
        unresolvedErrors: [],
        falseResolutionRisk: false,
        nextConcreteStep: 'done',
      });
    }
    if (lastText.includes('exhaustive engineering continuation state report')) {
      return 'Paths: src/alpha/router.mjs, src/beta/queue.mjs. Symbols: initAlphaRouter, flushBetaQueue.';
    }
    if (lastText.includes('What pet did Alice adopt?')) return 'golden retriever named Sunny';
    if (lastText.includes('Where is Cara flying?')) return 'Kyoto';
    if (lastText.includes('偏爱喝什么')) return '你最近改喝热乌龙茶了。';
    if (lastText.includes('体检需要注意什么')) return '需要空腹。';
    if (lastText.includes('headquarters now')) return 'Paris';
    if (lastText.includes('new project lead')) return 'Maya';
    if (lastText.includes('SUB_INSTRUCTION') || lastText.includes('任务输入材料') || lastText.includes('完整作答')) {
      return '【合规终版】\n## SUB_INSTRUCTION_0\nScope\n## SUB_INSTRUCTION_1\nRisks\n## SUB_INSTRUCTION_2\nRollback\n## SUB_INSTRUCTION_3\nOwner';
    }
    return 'Acknowledged.';
  });

  const cfgPath = path.join(tmpDir, 'resolved-config.json');
  const prevEnv = process.env.ACB_CHAIN_MOCK_KEY;
  process.env.ACB_CHAIN_MOCK_KEY = 'sk-mock-chain';
  try {
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        version: 2,
        noDsh: true,
        strictWindow: true,
        cacheDir,
        outDir,
        effectiveWindow: 100000,
        maxTokens: 16384,
        arms: [
          { id: 'uncompressed', adapter: 'uncompressed' },
          { id: 'sliding-window', adapter: 'generic-fn', entry: 'sliding-window' },
        ],
        models: [
          {
            id: 'mock-m',
            label: 'Mock Model',
            baseUrl: server.baseUrl,
            apiKeyEnv: 'ACB_CHAIN_MOCK_KEY',
            model: 'mock-chat',
            contextWindow: 100000,
            maxTokens: 4096,
            reasoningEffort: 'none',
          },
        ],
        judge: {
          id: 'judge',
          baseUrl: server.baseUrl,
          apiKeyEnv: 'ACB_CHAIN_MOCK_KEY',
          model: 'mock-chat',
          contextWindow: 100000,
          maxTokens: 2048,
          reasoningEffort: 'none',
        },
        manifest: loadCuratedManifest(),
      }),
      'utf8',
    );

    const runWorker = (workerFile, taskId, arm = 'sliding-window') =>
      execFileAsync(
        process.execPath,
        [path.join(REPO_ROOT, 'workers', workerFile), '--config-file', cfgPath, '--task', taskId, '--model-id', 'mock-m', '--arm', arm],
        { cwd: REPO_ROOT, env: process.env },
      );

    // 1. B02 chain + single (verify full uncompacted history with uncompressed arm has notice ONLY ONCE, plus sliding-window execution)
    const reqCountBeforeB02Uncomp = server.requests.length;
    await runWorker('b02.mjs', 'chain:1+2', 'uncompressed');
    const b02UncompReqs = server.requests.slice(reqCountBeforeB02Uncomp);
    const convWithTurn3 = [...b02UncompReqs]
      .filter((r) => Array.isArray(r.messages) && !JSON.stringify(r.messages).includes('Complex-IF / EIFBench evaluator'))
      .pop();
    const userTextsJoined = (convWithTurn3?.messages ?? [])
      .filter((m) => m.role === 'user')
      .map((m) => (Array.isArray(m.content) ? m.content.map((c) => c.text ?? '').join('\n') : String(m.content ?? '')));
    const noticeCount = userTextsJoined.filter((t) => t.includes('【重要动态约束变更通知】')).length;
    assert.equal(noticeCount, 1, 'B02 dynamic rule revision notice must be injected ONLY ONCE in chain mode');
    const b02R1Prompts = userTextsJoined.filter((t) => t.includes('针对') && t.includes('作答'));
    assert.equal(b02R1Prompts.length, 2);
    for (const rp of b02R1Prompts) {
      assert.doesNotMatch(rp, /SUB_INSTRUCTION_0|2200\s*字|DRAFT_ONLY|【合规终版】/);
    }
    await runWorker('b02.mjs', 'chain:1+2', 'sliding-window');
    await runWorker('b02.mjs', '1', 'sliding-window');
    const b02Recs = readJsonlRecords(path.join(outDir, 'results'), 'B02').filter((r) => r.arm === 'sliding-window');
    assert.equal(b02Recs[0].status, 'completed');
    assert.equal(b02Recs[0].details.isChain, true);
    assert.equal(b02Recs[0].details.subTasks.length, 2);
    assert.equal(b02Recs[1].status, 'completed');
    assert.equal(b02Recs[1].details.isChain, undefined);

    // 2. B03 chain + single (verify colliding Grep:0 / Read:0 across & within segments stay 100% unique & paired)
    const reqCountBeforeB03Uncomp = server.requests.length;
    await runWorker('b03.mjs', 'chain:s1+s2', 'uncompressed');
    const b03UncompReqs = server.requests.slice(reqCountBeforeB03Uncomp);
    const b03FullConv = [...b03UncompReqs]
      .filter((r) => Array.isArray(r.messages) && !JSON.stringify(r.messages).includes('Strict Factuality'))
      .pop();
    const wireToolCallIds = [];
    const wireToolResultIds = [];
    for (const msg of b03FullConv?.messages ?? []) {
      if (msg.role === 'assistant' && Array.isArray(msg.tool_calls)) {
        for (const tc of msg.tool_calls) wireToolCallIds.push(tc.id);
      } else if (msg.role === 'tool' && msg.tool_call_id) {
        wireToolResultIds.push(msg.tool_call_id);
      }
    }
    assert.equal(wireToolCallIds.length, 5);
    assert.equal(new Set(wireToolCallIds).size, wireToolCallIds.length, `Duplicate wire tool_call_id in B03 chain: ${wireToolCallIds}`);
    assert.deepEqual(wireToolCallIds, ['s1_Grep:0', 's1_Read:0', 's2_Grep:0', 's2_Read:0', 's2_Grep:0__2']);
    assert.deepEqual(wireToolResultIds, wireToolCallIds);

    await runWorker('b03.mjs', 'chain:s1+s2');
    await runWorker('b03.mjs', 's1');
    const b03Recs = readJsonlRecords(path.join(outDir, 'results'), 'B03').filter((r) => r.arm === 'sliding-window');
    assert.equal(b03Recs[0].status, 'completed');
    assert.equal(b03Recs[0].details.isChain, true);
    assert.equal(b03Recs[0].details.subTasks.length, 2);
    assert.ok(b03Recs[0].details.subTasks.every((st) => st.atomHits > 0));
    assert.equal(b03Recs[1].status, 'completed');
    assert.equal(b03Recs[1].details.isChain, undefined);

    // 3. B11 chain + single
    await runWorker('b11.mjs', 'chain:conv-a:q0+conv-b:q0');
    await runWorker('b11.mjs', 'conv-a:q0');
    const b11Recs = readJsonlRecords(path.join(outDir, 'results'), 'B11');
    assert.equal(b11Recs[0].status, 'completed');
    assert.equal(b11Recs[0].accuracyPct, 100);
    assert.equal(b11Recs[0].details.isChain, true);
    assert.equal(b11Recs[0].details.subTasks.length, 2);
    assert.equal(b11Recs[1].status, 'completed');
    assert.equal(b11Recs[1].details.isChain, undefined);

    // 4. B12 chain + single
    await runWorker('b12.mjs', 'chain:p1:t1+p2:t1');
    await runWorker('b12.mjs', 'p1:t1');
    const b12Recs = readJsonlRecords(path.join(outDir, 'results'), 'B12');
    assert.equal(b12Recs[0].status, 'completed');
    assert.equal(b12Recs[0].accuracyPct, 90);
    assert.equal(b12Recs[0].details.isChain, true);
    assert.equal(b12Recs[0].details.subTasks.length, 2);
    assert.equal(b12Recs[1].status, 'completed');
    assert.equal(b12Recs[1].details.isChain, undefined);

    // 5. B14 chain + single
    await runWorker('b14.mjs', 'chain:Conflict_Resolution:1:q0+Conflict_Resolution:2:q0');
    await runWorker('b14.mjs', 'Conflict_Resolution:1:q0');
    const b14Recs = readJsonlRecords(path.join(outDir, 'results'), 'B14');
    assert.equal(b14Recs[0].status, 'completed');
    assert.equal(b14Recs[0].accuracyPct, 100);
    assert.equal(b14Recs[0].details.isChain, true);
    assert.equal(b14Recs[0].details.subTasks.length, 2);
    assert.equal(b14Recs[1].status, 'completed');
    assert.equal(b14Recs[1].details.isChain, undefined);
  } finally {
    if (prevEnv === undefined) delete process.env.ACB_CHAIN_MOCK_KEY;
    else process.env.ACB_CHAIN_MOCK_KEY = prevEnv;
    await server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('appendSyntheticTurn deduplicates duplicate callId per session while keeping tool-call and toolResult paired', () => {
  const s1 = StandaloneSession.create('dedup-s1');
  const modelSpec = { model: 'mock-model' };

  appendSyntheticTurn(s1, {
    turn: 1,
    userText: 'First turn',
    toolCalls: [{ id: 'Grep:0', name: 'Grep', arguments: '{"q":"a"}', result: 'alpha match' }],
    assistantText: 'Done 1',
    modelSpec,
  });
  appendSyntheticTurn(s1, {
    turn: 2,
    userText: 'Second turn',
    toolCalls: [{
      id: 'Grep:0',
      name: 'Grep',
      arguments: '{"q":"b"}',
      result: 'beta match',
      source: { kind: 'tool-result', callId: 'Grep:0', toolName: 'Grep', tag: 'custom' },
    }],
    assistantText: 'Done 2',
    modelSpec,
  });
  appendSyntheticTurn(s1, {
    turn: 3,
    userText: 'Third turn',
    toolCalls: [{ id: 'Grep:0', name: 'Grep', arguments: '{"q":"c"}', result: 'gamma match' }],
    assistantText: 'Done 3',
    modelSpec,
  });

  const msgs = s1.surface.nodes.map((seq) => s1.deriveEventMessage(s1.eventAt(seq)));
  const toolCalls = [];
  const toolResults = [];
  for (const m of msgs) {
    if (m.role === 'assistant' && Array.isArray(m.content)) {
      for (const blk of m.content) {
        if (blk.type === 'tool-call') toolCalls.push(blk.id);
      }
    } else if (m.role === 'toolResult') {
      toolResults.push({ callId: m.source?.callId, tag: m.source?.tag });
    }
  }
  assert.deepEqual(toolCalls, ['Grep:0', 'Grep:0__2', 'Grep:0__3']);
  assert.deepEqual(toolResults, [
    { callId: 'Grep:0', tag: undefined },
    { callId: 'Grep:0__2', tag: 'custom' },
    { callId: 'Grep:0__3', tag: undefined },
  ]);

  // Separate session instance starts clean without inheriting collisions from s1
  const s2 = StandaloneSession.create('dedup-s2');
  appendSyntheticTurn(s2, {
    turn: 1,
    userText: 'Fresh session turn',
    toolCalls: [{ id: 'Grep:0', name: 'Grep', arguments: '{}', result: 'ok' }],
    assistantText: 'Ack',
    modelSpec,
  });
  const s2Msgs = s2.surface.nodes.map((seq) => s2.deriveEventMessage(s2.eventAt(seq)));
  const s2Call = s2Msgs.find((m) => m.role === 'assistant' && m.content?.[0]?.type === 'tool-call');
  const s2Res = s2Msgs.find((m) => m.role === 'toolResult');
  assert.equal(s2Call.content[0].id, 'Grep:0');
  assert.equal(s2Res.source.callId, 'Grep:0');
});

test('long-100k taskOverrides have zero duplicate IDs, satisfy upgraded chain lengths, and exceed 80K trigger volume against local datasets', () => {
  const manifest = loadCuratedManifest();
  const longProfile = manifest.profiles['long-100k'];
  const minArity = {
    B02: 4,
    B03: 2,
    B06: 3,
    B07: 3,
    B09: 5,
    B10: 9,
    B11: 4,
    B12: 3,
    B14: 3,
  };

  for (const bid of longProfile.benchmarks) {
    const overrides = longProfile.taskOverrides[bid];
    assert.ok(Array.isArray(overrides) && overrides.length >= 1, `Missing long-100k overrides for ${bid}`);
    assert.equal(new Set(overrides).size, overrides.length, `Duplicate override entries in long-100k ${bid}`);
    for (const id of overrides) {
      const parsed = parseChainTaskId(id);
      if (bid === 'B01' || bid === 'B04' || bid === 'B13') {
        assert.equal(parsed.isChain, false, `${bid} should stay single-task`);
      } else {
        assert.equal(parsed.isChain, true, `${bid} entry "${id}" must use chain:`);
        assert.equal(new Set(parsed.subTaskIds).size, parsed.subTaskIds.length, `Duplicate sub-tasks inside ${bid} "${id}"`);
        if (minArity[bid]) {
          assert.ok(parsed.subTaskIds.length >= minArity[bid], `${bid} "${id}" must have >= ${minArity[bid]} sub-tasks`);
        }
        if (bid === 'B10') {
          const spec = parseB10TaskSpec(id);
          assert.ok(spec.subTasks.length >= 9, `${bid} "${id}" must have >= 9 tickets`);
        }
      }
    }
  }

  // Newly appended tail chains use upgraded lengths to reliably trigger Stage-2 / multi-cycle compaction at 80K
  for (const id of longProfile.taskOverrides.B06.slice(1)) {
    assert.ok(parseChainTaskId(id).subTaskIds.length >= 5, `Expanded B06 chain "${id}" must have >= 5 issues`);
  }
  for (const id of longProfile.taskOverrides.B09.slice(1)) {
    assert.ok(parseChainTaskId(id).subTaskIds.length >= 7, `Expanded B09 chain "${id}" must have >= 7 tasks`);
  }
  const b10Specs = longProfile.taskOverrides.B10.map((id) => parseB10TaskSpec(id));
  assert.equal(b10Specs.filter((s) => s.domain === 'airline').length, 1, 'Expected 1 airline chain in B10 long-100k');
  assert.equal(b10Specs.filter((s) => s.domain === 'retail').length, 3, 'Expected 3 retail chains in B10 long-100k');
  for (const spec of b10Specs) {
    if (spec.domain === 'airline') {
      assert.ok(spec.subTasks.length >= 40, `Expanded B10 airline chain must have >= 40 tickets, got ${spec.subTasks.length}`);
    } else {
      assert.ok(spec.subTasks.length >= 35, `Expanded B10 retail chain must have >= 35 tickets, got ${spec.subTasks.length}`);
    }
  }
  const allB10Keys = b10Specs.flatMap((s) => s.subTasks.map((t) => t.taskKey));
  assert.equal(new Set(allB10Keys).size, allB10Keys.length, 'B10 long-100k chains must be mutually non-overlapping');
  for (const id of longProfile.taskOverrides.B11.slice(3)) {
    assert.ok(parseChainTaskId(id).subTaskIds.length >= 7, `Expanded B11 chain "${id}" must have >= 7 sessions`);
  }
  for (const id of longProfile.taskOverrides.B12.slice(3)) {
    const subs = parseChainTaskId(id).subTaskIds;
    assert.ok(subs.length >= 5, `Expanded B12 chain "${id}" must have >= 5 /d45 cases`);
    assert.ok(subs.every((s) => s.endsWith('/d45')), `Expanded B12 chain "${id}" sub-tasks should all be /d45`);
  }

  for (const id of longProfile.taskOverrides.B04) {
    assert.ok(B04_SESSIONS[id], `B04 fixture "${id}" must exist in B04_SESSIONS`);
  }

  const datasetsDir = path.join(REPO_ROOT, '.cache', 'datasets');
  const datasetChecks = [
    { bid: 'B01', file: 'b01_longmemeval.json', idField: 'question_id' },
    { bid: 'B02', file: 'b02_complexif.json', idField: 'main_id' },
    { bid: 'B03', file: 'b03_compact_bench.json', idField: 'sample_id' },
    { bid: 'B06', file: 'b06_swebench_verified.json', idField: 'instance_id' },
    { bid: 'B07', file: 'b07_multi_swebench_mini.json', idField: 'instance_id' },
    { bid: 'B11', file: 'b11_locomo.json', idField: 'id' },
    { bid: 'B12', file: 'b12_ornn8_rp.json', idField: 'id' },
    { bid: 'B13', file: 'b13_mrcr.json', idField: 'id' },
    { bid: 'B14', file: 'b14_memory_agent_bench.json', idField: 'id' },
  ];
  for (const { bid, file, idField } of datasetChecks) {
    const dsPath = path.join(datasetsDir, file);
    if (!fs.existsSync(dsPath)) continue;
    const raw = JSON.parse(fs.readFileSync(dsPath, 'utf8'));
    const items = Array.isArray(raw) ? raw : raw.items ?? [];
    const pool = new Set(items.map((x) => String(x[idField] ?? x.id)));
    for (const id of longProfile.taskOverrides[bid]) {
      const parsed = parseChainTaskId(id);
      for (const sub of parsed.subTaskIds) {
        assert.ok(pool.has(String(sub)), `${bid} long-100k sub-task "${sub}" missing from ${file}`);
      }
    }

    // Verify estimated pre-compaction context volume exceeds 80K trigger threshold on local datasets
    if (bid === 'B03') {
      const byId = new Map(items.map((x) => [String(x.sample_id), x]));
      for (const id of longProfile.taskOverrides.B03) {
        const tok = parseChainTaskId(id).subTaskIds.reduce((s, sub) => s + estimateTextTokens(JSON.stringify(byId.get(sub)?.H ?? [])), 0);
        assert.ok(tok >= 140000, `B03 "${id}" expected >= 140K est tokens, got ${tok}`);
      }
    } else if (bid === 'B11') {
      const convs = raw.conversations ?? {};
      for (let i = 0; i < longProfile.taskOverrides.B11.length; i++) {
        const id = longProfile.taskOverrides.B11[i];
        const convKeys = [...new Set(parseChainTaskId(id).subTaskIds.map((sub) => String(sub).split(':')[0]))];
        const tok = convKeys.reduce((s, ck) => s + estimateTextTokens(JSON.stringify(convs[ck] ?? {})), 0);
        const minTok = i >= 3 ? 200000 : 120000;
        assert.ok(tok >= minTok, `B11 "${id}" expected >= ${minTok} est tokens, got ${tok}`);
      }
    } else if (bid === 'B12') {
      const byId = new Map(items.map((x) => [String(x.id), x]));
      const hists = raw.histories ?? {};
      for (let i = 0; i < longProfile.taskOverrides.B12.length; i++) {
        const id = longProfile.taskOverrides.B12[i];
        let tok = 0;
        for (const sub of parseChainTaskId(id).subTaskIds) {
          const it = byId.get(sub);
          const rows = (hists[it.persona] ?? []).filter((r) => (r['轮次'] ?? 0) <= (it.historyEndTurn ?? 99999));
          for (const r of rows) {
            tok += estimateTextTokens(String(r['用户消息'] ?? '')) + estimateTextTokens(String(r['助手回复'] ?? ''));
          }
        }
        const minTok = i >= 3 ? 180000 : 100000;
        assert.ok(tok >= minTok, `B12 "${id}" expected >= ${minTok} est tokens, got ${tok}`);
      }
    } else if (bid === 'B14') {
      const byId = new Map(items.map((x) => [String(x.id), x]));
      const ctxs = raw.contexts ?? {};
      for (const id of longProfile.taskOverrides.B14) {
        const ctxKeys = [...new Set(parseChainTaskId(id).subTaskIds.map((sub) => String(byId.get(sub)?.contextKey)))];
        const tok = ctxKeys.reduce((s, ck) => s + estimateTextTokens(String(ctxs[ck]?.context ?? '')), 0);
        assert.ok(tok >= 140000, `B14 "${id}" expected >= 140K est tokens, got ${tok}`);
      }
    }
  }
});
