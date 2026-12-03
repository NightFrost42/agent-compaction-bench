import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { GenericFnAdapter } from '../adapters/generic-fn.mjs';
import { compact as naiveSummaryCompact } from '../adapters/examples/naive-summary.mjs';
import { estimateFullMessageTokens } from '../adapters/base.mjs';
import { loadCuratedManifest, normalizeArmSpec, resolveBenchmarkConfig } from '../lib/config.mjs';
import {
  chunkLongContextToTurns,
  gradeMrcrResponse,
  normalizeMabText,
  sequenceMatcherRatio,
  tokenF1Score,
} from '../lib/dataset-utils.mjs';
import { decodeRleBitPacked, parseThriftStruct, snappyUncompress } from '../lib/parquet-mini.mjs';
import { buildPreflightPlan } from '../lib/preflight.mjs';
import { createStandaloneHost } from '../lib/openai-wire.mjs';
import { assertNoTruncatedCells, fetchHfRows } from '../scripts/prepare-datasets.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..');

test('naive-summary (~5x single-turn LLM summarizer) runs DSH-free, respects ~5x cap, and preserves tool pairing', async () => {
  const shorthand = normalizeArmSpec('naive-summary');
  assert.deepEqual(shorthand, { id: 'naive-summary', adapter: 'generic-fn', entry: 'naive-summary' });

  const cfg = resolveBenchmarkConfig({ model: 'gpt-4.1', arms: 'uncompressed,naive-summary', noDsh: true });
  assert.deepEqual(cfg.arms.map((a) => a.id), ['uncompressed', 'naive-summary']);

  const msgs = [
    { role: 'system', content: [{ type: 'text', text: 'You are a helpful coding assistant.' }] },
  ];
  for (let i = 1; i <= 8; i++) {
    msgs.push({ role: 'user', content: [{ type: 'text', text: `Old step ${i}: ${'payload '.repeat(350)}` }] });
    msgs.push({
      role: 'assistant',
      content: [{ type: 'tool-call', id: `tc_${i}`, name: 'read_log', arguments: `{"step":${i}}` }],
    });
    msgs.push({
      role: 'toolResult',
      content: [{ type: 'text', text: `Tool output ${i}: ${'detail '.repeat(250)}` }],
      isError: false,
      source: { kind: 'tool-result', callId: `tc_${i}`, toolName: 'read_log' },
    });
  }

  let capturedCall = null;
  const out = await naiveSummaryCompact({
    messages: msgs,
    thresholdTokens: 6000,
    retainTokens: 2500,
    estimateTokens: estimateFullMessageTokens,
    callModel: async (req) => {
      capturedCall = req;
      return { text: 'Summary of earlier steps 1..6.' };
    },
  });

  assert.equal(out.compacted, true);
  assert.ok(out.droppedTokens > 4000);
  const expectedTarget = Math.max(256, Math.round(out.droppedTokens / 5));
  const expectedMax = Math.max(4096, expectedTarget * 3);
  assert.equal(out.targetSummaryTokens, expectedTarget);
  assert.equal(capturedCall.maxTokens, expectedMax);
  assert.match(String(capturedCall.messages?.[1]?.content?.[0]?.text ?? ''), new RegExp(`~${expectedTarget} tokens`));
  assert.equal(out.messages[0].role, 'system');
  assert.match(out.messages[1].content[0].text, /Summary of earlier steps 1\.\.6\./);

  // Verify tool-call / toolResult pairing is preserved on all retained messages
  for (let i = 1; i < out.messages.length; i++) {
    if (out.messages[i].role === 'toolResult') {
      assert.equal(out.messages[i - 1].role, 'assistant');
      assert.ok(out.messages[i - 1].content.some((p) => p.type === 'tool-call'));
    }
  }

  // Mount through GenericFnAdapter end-to-end with standalone session & mock llmCtxObj
  const adapter = new GenericFnAdapter({ id: 'naive-summary', adapter: 'generic-fn', entry: 'naive-summary' });
  const host = createStandaloneHost();
  const session = host.Session.create('ns-adapter-test');
  for (const m of msgs) {
    if (m.role === 'system') session.append('system/message', { message: m }, { surfaceOp: 'append' });
    else if (m.role === 'user') session.append('user/message', m, { surfaceOp: 'append' });
    else if (m.role === 'assistant') session.append('assistant/message', { message: m }, { surfaceOp: 'append' });
    else if (m.role === 'toolResult') session.append('tool/result', { message: m }, { surfaceOp: 'append' });
  }
  let adapterStreamCalled = false;
  try {
    await adapter.mount({
      session,
      modelSpec: { id: 'm1', model: 'gpt-4.1', contextWindow: 200000 },
      effectiveWindow: 200000,
      maxTokens: 16384,
      thresholdRatio: 0.03,
      retainRatio: 0.015,
    });
    const compRes = await adapter.compactIfNeeded(
      {
        session,
        modelSpec: { id: 'm1', model: 'gpt-4.1' },
        surfaceMessages: () => session.surface.nodes.map((s) => session.deriveEventMessage(session.eventAt(s))),
        llmCtxObj: {
          async resolveModelInfo() { return { defaultMaxTokens: 1024 }; },
          async *stream() {
            adapterStreamCalled = true;
            yield { type: 'text-delta', index: 0, text: 'Mock stream summary.' };
            yield { type: 'finish', reason: { kind: 'stop' } };
          },
        },
      },
      'pressure',
    );
    assert.equal(adapterStreamCalled, true);
    assert.equal(compRes.compacted, true);
    assert.equal(adapter.registeredTools.size, 0);
  } finally {
    await adapter.dispose();
  }
});

test('prepare-datasets enforces zero truncated_cells rejection before caching', async () => {
  assert.throws(
    () => assertNoTruncatedCells([{ row_idx: 3, truncated_cells: ['context'], row: {} }], { dataset: 'test/ds', split: 'train' }),
    /truncated_cells=\[context\]/,
  );

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acb-trunc-'));
  const destPath = path.join(tmpDir, 'b14_test.json');
  try {
    await assert.rejects(
      () =>
        fetchHfRows(
          {
            benchId: 'B14',
            dataset: 'ai-hyz/MemoryAgentBench',
            config: 'default',
            split: 'Conflict_Resolution',
            fetchImpl: async () => ({
              ok: true,
              json: async () => ({
                rows: [
                  { row_idx: 0, truncated_cells: [], row: { context: 'ok' } },
                  { row_idx: 1, truncated_cells: ['context'], row: { context: '...' } },
                ],
              }),
            }),
          },
          destPath,
        ),
      /Refusing silently truncated HF datasets-server response/,
    );
    assert.equal(fs.existsSync(destPath), false, 'Must never write partial/truncated cache file');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('lib/parquet-mini decodes Snappy blocks, Thrift compact structs, and RLE/bit-packed streams', () => {
  // Snappy block: uncompLen=10 (0x0a), literal "abcde" (len=5 -> tag=(5-1)<<2 = 0x10), copy len=5 offset=5 (tag=(5-4)<<2 | 1 = 0x05, byte 5)
  const snappyBuf = Buffer.from([0x0a, 0x10, 0x61, 0x62, 0x63, 0x64, 0x65, 0x05, 0x05]);
  assert.equal(snappyUncompress(snappyBuf).toString('utf8'), 'abcdeabcde');

  // Thrift compact struct: field 1=I32(150 => zigzag 300 => 0xac 0x02), field 2=string("ok" => 0x02 0x6f 0x6b), stop(0x00)
  const thriftBuf = Buffer.from([0x15, 0xac, 0x02, 0x18, 0x02, 0x6f, 0x6b, 0x00]);
  const parsed = parseThriftStruct(thriftBuf, { p: 0 });
  assert.equal(parsed[1], 150);
  assert.equal(parsed[2], 'ok');

  // RLE run of 4 twos with bitWidth=3: header=(4<<1)=8, val=2
  const rle = decodeRleBitPacked(Buffer.from([0x08, 0x02]), 0, 3, 4);
  assert.deepEqual(rle.vals, [2, 2, 2, 2]);
});

test('OpenAI MRCR SequenceMatcher grading, LoCoMo tokenF1, and MemoryAgentBench helpers are exact', () => {
  const prefix = 'aYooSG8CQg';
  const poem = 'In golden dawn the rivers run,\nBeneath the quiet morning sun.';
  assert.equal(gradeMrcrResponse(`${prefix}${poem}`, `${prefix}${poem}`, prefix), 1);
  assert.equal(gradeMrcrResponse(poem, `${prefix}${poem}`, prefix), 0); // missing prefix -> strict 0

  // Cross-checked against Python difflib.SequenceMatcher(None, 'abcdef', 'abxdef', autojunk=False).ratio() = 10/12
  assert.ok(Math.abs(sequenceMatcherRatio('abcdef', 'abxdef') - 10 / 12) < 1e-9);
  assert.ok(Math.abs(sequenceMatcherRatio('tide is high', 'the tide runs high') - (2 * 11) / 30) < 1e-9);

  assert.equal(tokenF1Score('The 7 May 2023!', '7 May 2023'), 1);
  assert.ok(Math.abs(tokenF1Score('On the 7 May 2023!', '7 May 2023') - 6 / 7) < 1e-9);
  assert.equal(normalizeMabText('Zeki Öztürk.'), 'zeki ozturk');

  const longPara = Array.from({ length: 12 }, (_, i) => `Paragraph ${i}: ${'fact '.repeat(25)}`).join('\n\n');
  const chunks = chunkLongContextToTurns(longPara, 500);
  assert.ok(chunks.length >= 2);
});

test('Stage-2 manifest presets (core, roleplay, b01-b14, full), B01 16 tasks, preflight, and worker anti-leakage', () => {
  const manifest = loadCuratedManifest();
  assert.equal(manifest.benchmarks.B01.curatedTaskIds.length, 16);
  for (const bid of ['B11', 'B12', 'B13', 'B14']) {
    assert.ok(manifest.benchmarks[bid], `Missing ${bid}`);
    assert.ok(manifest.benchmarks[bid].curatedTaskIds.length >= 15);
    const workerFile = path.join(REPO_ROOT, 'workers', `${bid.toLowerCase()}.mjs`);
    assert.equal(fs.existsSync(workerFile), true);
    const src = fs.readFileSync(workerFile, 'utf8');
    // Workers must never leak answer fields into after-R1 userText
    assert.doesNotMatch(src, /phaseName:\s*'after-R1'[\s\S]{0,400}(?:adversarial_answer|item\.answer|item\.rubric|item\.answers)/);
  }
  assert.deepEqual(manifest.profiles.roleplay.benchmarks, ['B01', 'B11', 'B12']);
  assert.deepEqual(manifest.profiles.core.benchmarks, ['P0', 'B01', 'B02', 'B03', 'B04', 'B11', 'B12', 'B13', 'B14']);

  const tmpCache = fs.mkdtempSync(path.join(os.tmpdir(), 'acb-stage2-pf-'));
  try {
    const plan = buildPreflightPlan({
      runConfig: {
        profile: 'roleplay',
        benchmarks: ['B01', 'B11', 'B12'],
        cacheDir: tmpCache,
        arms: [{ id: 'uncompressed' }, { id: 'naive-summary' }],
        models: [{ id: 'm1', model: 'm1' }],
      },
      manifest,
    });
    assert.equal(plan.needsDocker, false);
    assert.equal(plan.needsPython, false);
    assert.deepEqual(plan.missingBenchIds, ['B01', 'B11', 'B12']);
  } finally {
    fs.rmSync(tmpCache, { recursive: true, force: true });
  }
});

test('naive-summary bounds maxTokens <= 16384 and modelSpec.maxTokens at 100K scale while GenericFnAdapter clamps excess maxTokens', async () => {
  // 1) droppedTokens >= 72,000 (~75K): naive-summary must cap apiMaxTokens & retry maxTokens to <= min(16384, modelSpec.maxTokens)
  //    AND expand buildTranscriptText beyond 120,000 chars adaptively.
  const hugeMsgs = [
    { role: 'system', content: [{ type: 'text', text: 'System rules.' }] },
  ];
  // ~70 turns x ~5,000 chars (~1,400 tokens each) => ~90K+ tokens dropped after retaining 8K
  const bigChunk = 'alpha beta gamma delta epsilon '.repeat(145);
  for (let i = 1; i <= 70; i++) {
    hugeMsgs.push({ role: 'user', content: [{ type: 'text', text: `Turn ${i}: ${bigChunk}` }] });
    hugeMsgs.push({ role: 'assistant', content: [{ type: 'text', text: `Reply ${i}.` }] });
  }

  const seenReqs = [];
  const out = await naiveSummaryCompact({
    messages: hugeMsgs,
    retainTokens: 8000,
    estimateTokens: estimateFullMessageTokens,
    modelSpec: { id: 'gpt-big', model: 'mock-gpt', maxTokens: 32768 },
    callModel: async (req) => {
      seenReqs.push(req);
      if (seenReqs.length === 1) return { text: '', finishReason: 'length' };
      return { text: 'Compressed 100K summary.', finishReason: 'stop' };
    },
  });

  assert.equal(out.compacted, true);
  assert.ok(out.droppedTokens >= 72000, `Expected droppedTokens >= 72000, got ${out.droppedTokens}`);
  assert.equal(seenReqs.length, 2);
  assert.ok(seenReqs[0].maxTokens <= 16384 && seenReqs[0].maxTokens <= 32768, `Initial maxTokens=${seenReqs[0].maxTokens}`);
  assert.ok(seenReqs[1].maxTokens <= 16384 && seenReqs[1].maxTokens <= 32768, `Retry maxTokens=${seenReqs[1].maxTokens}`);
  assert.ok(out.summaryMaxTokens <= 16384);
  const promptText = String(seenReqs[0].messages?.[1]?.content?.[0]?.text ?? '');
  assert.ok(promptText.length > 130000, `Expected adaptive transcript > 130000 chars, got ${promptText.length}`);

  // Small modelSpec.maxTokens=2048 clamps both initial and retry calls strictly <= 2048
  const smallReqs = [];
  await naiveSummaryCompact({
    messages: hugeMsgs,
    retainTokens: 8000,
    estimateTokens: estimateFullMessageTokens,
    modelSpec: { id: 'small-m', model: 'mock-small', maxTokens: 2048 },
    callModel: async (req) => {
      smallReqs.push(req);
      if (smallReqs.length === 1) return { text: '', finishReason: 'length' };
      return { text: 'Short summary.', finishReason: 'stop' };
    },
  });
  assert.equal(smallReqs[0].maxTokens, 2048);
  assert.equal(smallReqs[1].maxTokens, 2048);

  // 2) GenericFnAdapter.callModel clamps any excessive requested maxTokens (e.g. 86400) to ctx.modelSpec.maxTokens (32768)
  const tmpPluginDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acb-gen-clamp-'));
  try {
    const compPath = path.join(tmpPluginDir, 'oversized-comp.mjs');
    fs.writeFileSync(
      compPath,
      `export async function compact({ messages, callModel }) {
        await callModel({ messages, maxTokens: 86400 });
        return { messages: messages.slice(0, 1), compacted: true };
      }`,
      'utf8',
    );
    const adapter = new GenericFnAdapter({ id: 'oversized-comp', adapter: 'generic-fn', entry: compPath, config: { callBelowThreshold: true } });
    const host = createStandaloneHost();
    const session = host.Session.create('clamp-test');
    session.append('system/message', { message: { role: 'system', content: [{ type: 'text', text: 'Sys' }] } }, { surfaceOp: 'append' });
    session.append('user/message', { role: 'user', content: [{ type: 'text', text: 'Hello world' }] }, { surfaceOp: 'append' });
    await adapter.mount({
      session,
      modelSpec: { id: 'm1', model: 'mock', contextWindow: 100000, maxTokens: 32768 },
      effectiveWindow: 100000,
      maxTokens: 20000,
      thresholdRatio: 0.80,
      retainRatio: 0.10,
    });
    let streamedMaxTokens = null;
    await adapter.compactIfNeeded(
      {
        session,
        modelSpec: { id: 'm1', model: 'mock', maxTokens: 32768 },
        surfaceMessages: () => session.surface.nodes.map((s) => session.deriveEventMessage(session.eventAt(s))),
        llmCtxObj: {
          async resolveModelInfo() { return { defaultMaxTokens: 16384 }; },
          async *stream(opts) {
            streamedMaxTokens = opts.maxTokens;
            yield { type: 'text-delta', index: 0, text: 'ok' };
            yield { type: 'finish', reason: { kind: 'stop' } };
          },
        },
      },
      'pressure',
    );
    assert.equal(streamedMaxTokens, 32768);
    await adapter.dispose();
  } finally {
    fs.rmSync(tmpPluginDir, { recursive: true, force: true });
  }
});
