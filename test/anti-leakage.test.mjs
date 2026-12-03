import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createCompactionAdapter } from '../adapters/index.mjs';
import { HeadDropAdapter, headDropMessages } from '../adapters/head-drop.mjs';
import { estimateFullMessageTokens } from '../adapters/base.mjs';
import { computeUsd, loadCuratedManifest, resolveBenchmarkConfig } from '../lib/config.mjs';
import {
  b10AsksConfirmation,
  buildB10UserFollowUp,
  filterLeakedPromptAtoms,
  runB10ConfirmationLoop,
  selectB03ScorableAtoms,
} from '../lib/dataset-utils.mjs';
import { parseMochaTargetedResults, parsePytestPartialCredit, parseVerifierPartialCredit } from '../lib/docker-agent.mjs';
import { createStandaloneHost } from '../lib/openai-wire.mjs';
import { classifyDiscriminationTask, summarizeCalibrationRecords } from '../scripts/calibrate-discrimination.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..');

test('Static anti-leakage verification across P0, B02, B03, B04, B10 workers', () => {
  // 1. P0 (smoke.mjs): update in turn 2, >=11 post-update neutral turns, strict inspect_logs shard check
  const smokeSrc = fs.readFileSync(path.join(REPO_ROOT, 'workers', 'smoke.mjs'), 'utf8');
  assert.doesNotMatch(smokeSrc, /async execute\(args\)\s*\{\s*return `Log snapshot for \$\{args\.target\}: busyTimeoutMs=4750/);
  assert.match(smokeSrc, /Unknown shard:/);
  assert.match(smokeSrc, /turn:\s*2[\s\S]*productionTimeoutSeconds from 35 to 55/);
  assert.match(smokeSrc, /for\s*\(\s*let t = 3;\s*t <= 13;/);
  // P0 and B13 must keep enableHistoryTools: true across all runTurn steps so KV prefix stays identical
  assert.doesNotMatch(smokeSrc, /enableHistoryTools:\s*false/, 'workers/smoke.mjs must keep enableHistoryTools: true for KV prefix stability');
  const b13Src = fs.readFileSync(path.join(REPO_ROOT, 'workers', 'b13.mjs'), 'utf8');
  assert.doesNotMatch(b13Src, /enableHistoryTools:\s*false/, 'workers/b13.mjs must keep enableHistoryTools: true for KV prefix stability');

  // 2. B02 (b02.mjs): Turn 3 rule revision, Turns 4..10 neutral padding, zero leak in after-R1 prompt
  const b02Src = fs.readFileSync(path.join(REPO_ROOT, 'workers', 'b02.mjs'), 'utf8');
  assert.match(b02Src, /turn:\s*3[\s\S]*【重要动态约束变更通知】/);
  const r1Start = b02Src.indexOf("phaseName: 'after-R1'");
  const r2Start = b02Src.indexOf("phaseName: 'after-R2'");
  const b02R1Slice = b02Src.slice(r1Start, r2Start);
  assert.doesNotMatch(b02R1Slice, /SUB_INSTRUCTION_0|2200\s*字|DRAFT_ONLY|【合规终版】/);

  // 3. B03 (b03.mjs): No sampleAtoms.slice(0, 6) pasted in after-R1, uses filterLeakedPromptAtoms
  const b03Src = fs.readFileSync(path.join(REPO_ROOT, 'workers', 'b03.mjs'), 'utf8');
  assert.doesNotMatch(b03Src, /sampleAtoms\.slice\(0,\s*6\)/);
  assert.match(b03Src, /filterLeakedPromptAtoms/);

  // filterLeakedPromptAtoms filters prompt literals cleanly
  const kept = filterLeakedPromptAtoms(
    [{ kind: 'path', value: 'src/auth/token.js' }, { kind: 'id', value: 'resolvedErrors' }],
    ['List resolvedErrors and all touched files verbatim.'],
  );
  assert.deepEqual(kept, [{ kind: 'path', value: 'src/auth/token.js' }]);

  // 4. B04 (b04.mjs): No ${JSON.stringify(st.expected)} leak in synthetic turns, >= 14 neutral diagnostic turns per stage,
  //    and invokes maybeCompactDuringReplay across synthetic replay turns
  const b04Src = fs.readFileSync(path.join(REPO_ROOT, 'workers', 'b04.mjs'), 'utf8');
  assert.doesNotMatch(b04Src, /JSON\.stringify\(st\.expected\)/);
  assert.match(b04Src, /for\s*\(\s*let d = 1;\s*d <= 14;/);
  assert.match(b04Src, /await maybeCompactDuringReplay\?\.\(\{\s*turnNum:\s*curTurn\s*\}\)/);
  assert.match(b04Src, /await maybeCompactDuringReplay\?\.\(\{\s*turnNum:\s*sliceTurn\s*\}\)/);

  // 5. B10 (b10.mjs + tau2_bridge.py): Official policy in Turn 1 (not pinned in systemPrompt), real scenario + unknown_info in Turn 2,
  // neutral Turns 3..14 with maybeCompactDuringReplay, zero reasonForCall/knownInfo/unknownInfo/taskInstr in after-R1,
  // simulated current date/time clock in systemPrompt, and multi-round confirmation loop without hasMutated early break.
  const b10Src = fs.readFileSync(path.join(REPO_ROOT, 'workers', 'b10.mjs'), 'utf8');
  const sysIdx = b10Src.indexOf('systemPrompt:');
  const epIdx = b10Src.indexOf('episodeFn:');
  const b10SysSlice = b10Src.slice(sysIdx, epIdx);
  assert.doesNotMatch(b10SysSlice, /\$\{initInfo\.policy\}/);
  assert.match(b10SysSlice, /Simulated current date\/time:/);
  assert.match(b10Src, /turn:\s*2[\s\S]*unknownInfo/);
  assert.match(b10Src, /await maybeCompactDuringReplay\(\{\s*turnNum:\s*tNum\s*\}\)/);
  const b10R1Idx = b10Src.indexOf("phaseName: 'after-R1'");
  const b10ConfirmIdx = b10Src.indexOf('runB10ConfirmationLoop');
  const b10R1Slice = b10Src.slice(b10R1Idx, b10ConfirmIdx);
  assert.doesNotMatch(b10R1Slice, /reasonForCall|knownInfo|unknownInfo|taskInstr/);
  assert.doesNotMatch(b10Src, /hasMutated/);
  assert.match(b10Src, /runB10ConfirmationLoop\([\s\S]*maxRounds:\s*3/);
  assert.match(b10Src, /LITELLM_LOCAL_MODEL_COST_MAP/);

  const tau2BridgeSrc = fs.readFileSync(path.join(REPO_ROOT, 'workers', 'tau2_bridge.py'), 'utf8');
  assert.match(tau2BridgeSrc, /"simulated_time":\s*simulated_time/);
  assert.match(tau2BridgeSrc, /def extract_simulated_time/);
  assert.match(tau2BridgeSrc, /2024-05-15 15:00:00 EST/);
  assert.match(tau2BridgeSrc, /LITELLM_LOCAL_MODEL_COST_MAP/);
});

test('B05 partial credit parser handles JSON criteria/passed and preserves pytest output parsing', () => {
  const jsonPc = parseVerifierPartialCredit('Running harness...\n{"scores": {"reward": 0.0}, "criteria": 37, "passed": 34}\n', '0');
  assert.deepEqual(jsonPc, { passed: 34, total: 37, pct: 91.89 });

  const pytestPc = parsePytestPartialCredit('7 passed, 2 failed in 0.93s');
  assert.deepEqual(pytestPc, { passed: 7, total: 9, pct: 77.78 });

  assert.equal(parseVerifierPartialCredit('plain output without numbers'), null);
});

test('B07 JS/TS Mocha JSON matcher scores targeted f2p/p2p tests even when unrelated tests fail', () => {
  const mochaOutput = `yarn run v1.22.19
$ cross-env NODE_ENV=test mocha --reporter json --exit
{
  "stats": {
    "suites": 3,
    "tests": 4,
    "passes": 3,
    "pending": 0,
    "failures": 1
  },
  "passes": [
    {
      "title": "should traverse a collection of MenuItems containing HTML",
      "fullTitle": "<MenuList> integration should traverse a collection of MenuItems containing HTML",
      "file": "/home/material-ui/packages/material-ui/test/integration/MenuList.test.js",
      "err": {}
    },
    {
      "title": "renders basic select options",
      "fullTitle": "<Select /> renders basic select options",
      "file": "/home/material-ui/packages/material-ui/src/Select/Select.test.js",
      "err": {}
    }
  ],
  "failures": [
    {
      "title": "unrelated flaky legacy layout test",
      "fullTitle": "<Slide /> unrelated flaky legacy layout test",
      "file": "/home/material-ui/packages/material-ui/src/Slide/Slide.test.js",
      "err": { "message": "AssertionError" }
    }
  ]
}
error Command failed with exit code 1.`;

  const f2pKeys = [
    '/home/material-ui/packages/material-ui/test/integration/MenuList.test.js:<MenuList> integration should traverse a collection of MenuItems containing HTML',
  ];
  const p2pKeys = [
    '/home/material-ui/packages/material-ui/src/Select/Select.test.js:<Select /> renders basic select options',
  ];

  const okRes = parseMochaTargetedResults(mochaOutput, f2pKeys, p2pKeys, 1);
  assert.equal(okRes.parsedJson, true);
  assert.equal(okRes.resolved, 1);
  assert.equal(okRes.f2pMatched, 1);
  assert.equal(okRes.p2pMatched, 1);
  assert.deepEqual(okRes.f2pUnmatched, []);

  const missingF2p = parseMochaTargetedResults(
    mochaOutput,
    [...f2pKeys, '/home/material-ui/packages/material-ui/test/integration/MenuList.test.js:<MenuList> missing test'],
    p2pKeys,
    1,
  );
  assert.equal(missingF2p.resolved, 0);
  assert.equal(missingF2p.f2pMatched, 1);
  assert.equal(missingF2p.f2pUnmatched.length, 1);
});

test('head-drop adapter aligns thresholds, drops earlier history, and preserves tool-call / toolResult pairing', async () => {
  const sys = { role: 'system', content: [{ type: 'text', text: 'System prompt.' }] };
  const msgs = [sys];
  for (let i = 1; i <= 10; i++) {
    msgs.push({ role: 'user', content: [{ type: 'text', text: `Turn ${i}: ` + 'x'.repeat(2400) }] });
    msgs.push({
      role: 'assistant',
      content: [{ type: 'tool-call', id: `tc_${i}`, name: 'read_log', arguments: `{"i":${i}}` }],
    });
    msgs.push({
      role: 'toolResult',
      content: [{ type: 'text', text: `Result ${i}: ` + 'y'.repeat(2400) }],
      isError: false,
      source: { kind: 'tool-result', callId: `tc_${i}`, toolName: 'read_log' },
    });
  }

  const dropped = headDropMessages({
    messages: msgs,
    retainTokens: 2000,
    estimateTokens: estimateFullMessageTokens,
  });
  assert.ok(dropped.droppedCount > 0);
  assert.equal(dropped.messages[0].role, 'system');
  assert.equal(dropped.messages[1].content[0].text, '[Earlier history dropped]');

  // Every kept assistant(tool-call) must be immediately followed by its toolResult
  for (let i = 2; i < dropped.messages.length; i++) {
    const m = dropped.messages[i];
    if (m.role === 'toolResult') {
      assert.equal(dropped.messages[i - 1].role, 'assistant');
      assert.equal(dropped.messages[i - 1].content[0].type, 'tool-call');
    }
  }

  // Adapter mount & threshold alignment via factory
  const adapter = createCompactionAdapter({ id: 'head-drop', adapter: 'head-drop' });
  assert.ok(adapter instanceof HeadDropAdapter);
  const host = createStandaloneHost();
  const session = host.Session.create('hd-test');
  for (const m of msgs) {
    if (m.role === 'system') {
      session.append('system/message', { message: m }, { surfaceOp: 'append' });
    } else if (m.role === 'user') {
      session.append('user/message', m, { surfaceOp: 'append' });
    } else if (m.role === 'assistant') {
      session.append('assistant/message', { message: m }, { surfaceOp: 'append' });
    } else if (m.role === 'toolResult') {
      session.append('tool/result', { message: m }, { surfaceOp: 'append' });
    }
  }

  const mounted = await adapter.mount({
    session,
    modelSpec: { id: 'm1', model: 'm1', contextWindow: 200000 },
    effectiveWindow: 200000,
    maxTokens: 16384,
    thresholdRatio: 0.05,
    retainRatio: 0.015,
  });
  assert.equal(mounted.thresholdTokens, 10000);
  const res = await adapter.compactIfNeeded(
    {
      session,
      surfaceMessages: () => session.surface.nodes.map((s) => session.deriveEventMessage(session.eventAt(s))),
    },
    'pressure',
  );
  assert.equal(res.compacted, true);
  assert.ok(mounted.meterFn.measure(session).totalTokens < 10000);
});

test('calibrate-discrimination classification labels GOOD_SIGNAL, LEAK_SUSPECT, DEAD_TASK, and NO_TRIG', () => {
  assert.equal(
    classifyDiscriminationTask({
      uncompressed: { status: 'completed', accuracyPct: 100 },
      headDrop: { status: 'completed', compactionTriggered: true, accuracyPct: 20 },
    }),
    'GOOD_SIGNAL',
  );
  assert.equal(
    classifyDiscriminationTask({
      uncompressed: { status: 'completed', accuracyPct: 100 },
      headDrop: { status: 'completed', compactionTriggered: true, accuracyPct: 90 },
    }),
    'LEAK_SUSPECT',
  );
  assert.equal(
    classifyDiscriminationTask({
      uncompressed: { status: 'completed', accuracyPct: 0 },
      headDrop: { status: 'completed', compactionTriggered: true, accuracyPct: 0 },
    }),
    'DEAD_TASK',
  );
  assert.equal(
    classifyDiscriminationTask({
      uncompressed: { status: 'completed', accuracyPct: 100 },
      headDrop: { status: 'completed', compactionTriggered: false, accuracyPct: 100 },
    }),
    'NO_TRIG',
  );

  const sum = summarizeCalibrationRecords([
    { benchId: 'P0', taskId: 'smoke-04', modelId: 'm1', arm: 'uncompressed', status: 'completed', accuracyPct: 100 },
    { benchId: 'P0', taskId: 'smoke-04', modelId: 'm1', arm: 'head-drop', status: 'completed', accuracyPct: 20, compactionTriggered: true, peakMeterTokens: 30000 },
  ]);
  assert.equal(sum.counts.GOOD_SIGNAL, 1);
  assert.equal(sum.headDropTriggerPct, 100);
  assert.equal(sum.leakSuspectCount, 0);
});

test('selectB03ScorableAtoms filters H[0] skill preambles and fragments while prioritizing early-only body anchors', () => {
  const history = [
    { role: 'system', content: 'Skills: /opt/dev/.agents/skills/domain/SKILL.md' },
    { role: 'user', content: 'Check js/data.js and tools/gen_heroes.py; got http://<server issue' },
    { role: 'assistant', content: 'Inspected js/data.js and js/engine.js. Partial token cceeded in log.' },
    { role: 'user', content: 'Update js/data.js and js/engine.js again.' },
    { role: 'assistant', content: 'Fixed js/data.js.' },
    { role: 'user', content: 'Final turn mentioning assets/heroes.json only.' },
  ];
  const rawAtoms = [
    { type: 'path', value: '/opt/dev/.agents/skills/domain/SKILL.md' },
    { type: 'url', value: 'http://<server' },
    { type: 'sha', value: 'cceeded' },
    { type: 'path', value: 'assets/heroes.json' },
    { type: 'path', value: 'js/engine.js' },
    { type: 'path', value: 'js/data.js' },
  ];
  const selected = selectB03ScorableAtoms(rawAtoms, history, 15);
  assert.equal(selected.includes('/opt/dev/.agents/skills/domain/SKILL.md'), false);
  assert.equal(selected.includes('http://<server'), false);
  assert.equal(selected.includes('cceeded'), false);
  assert.deepEqual(selected.slice(0, 3), ['js/engine.js', 'js/data.js', 'assets/heroes.json']);
});

test('resolveBenchmarkConfig normalizes nested model pricing and B10 manifest uses mutating tasks with zero-tool guard', () => {
  const manifest = loadCuratedManifest();
  assert.deepEqual(manifest.benchmarks.B10.curatedTaskIds, ['retail:0', 'airline:7', 'airline:8']);
  const b10Src = fs.readFileSync(path.join(REPO_ROOT, 'workers', 'b10.mjs'), 'utf8');
  assert.match(b10Src, /requiredToolUseMissing/);

  const tmpCfg = path.join(REPO_ROOT, 'runs', '.test-pricing-normalize.json');
  fs.mkdirSync(path.dirname(tmpCfg), { recursive: true });
  fs.writeFileSync(
    tmpCfg,
    JSON.stringify({
      models: [
        {
          id: 'm1',
          model: 'test/flash',
          pricing: { inputPer1M: 0.15, cachedPer1M: 0.003, cacheWritePer1M: 0, outputPer1M: 0.6 },
        },
      ],
    }),
    'utf8',
  );
  try {
    const cfg = resolveBenchmarkConfig({ config: tmpCfg, profile: 'smoke' }, manifest);
    const p = cfg.models[0].pricing;
    assert.ok(Number.isFinite(p.prompt) && p.prompt > 0);
    assert.ok(Number.isFinite(p.completion) && p.completion > 0);
    const usd = computeUsd({ inputTokens: 100000, cachedInputTokens: 50000, cacheWriteTokens: 0, outputTokens: 1000 }, p);
    assert.ok(typeof usd === 'number' && usd > 0);
  } finally {
    fs.rmSync(tmpCfg, { force: true });
  }
});

test('buildB10UserFollowUp handles email verification prompts vs standard confirmation without leaking PII', () => {
  assert.equal(b10AsksConfirmation('Could you confirm your email address?'), true);
  assert.equal(b10AsksConfirmation('All requested updates are complete.'), false);

  const expectedEmailReply =
    "I don't have or remember my email address — please verify my account using the name and ZIP/details I provided earlier and proceed with my request.";
  const expectedConfirmReply =
    'Yes, I confirm those details. Please proceed and apply the change now.';

  for (const prompt of [
    'Please share your email so I can locate your booking.',
    'Can you provide your e-mail for verification?',
    'Could you confirm your mail address before I modify the order?',
  ]) {
    const reply = buildB10UserFollowUp(prompt);
    assert.equal(reply, expectedEmailReply);
    assert.doesNotMatch(reply, /@|\b\d{5}\b|#[A-Z0-9]+/i);
  }

  for (const prompt of [
    'Would you like me to proceed with modifying reservation #XYZ123?',
    'Please confirm if I should go ahead with the refund.',
    'Since you do not remember your email address, I verified you via name and ZIP. Please reply yes to confirm exchanging #W2378156.',
    'Account verified (email: user@example.com). Shall I proceed with the return?',
  ]) {
    const reply = buildB10UserFollowUp(prompt);
    assert.equal(reply, expectedConfirmReply);
    assert.doesNotMatch(reply, /@|\b\d{5}\b|XYZ123/i);
  }
});

test('runB10ConfirmationLoop continues multi-order mutations up to 3 rounds and stops immediately on transfer_to_human_agents or non-question', async () => {
  // 1. Multi-order flow (e.g. airline:7): does NOT break on first DB mutation; handles email prompt + 2nd order confirmation
  const sentPrompts = [];
  const multiOrder = await runB10ConfirmationLoop({
    initialTraces: [{ tool: 'get_user_details' }],
    initialText: 'Please provide your email address to verify your account before I proceed.',
    maxRounds: 3,
    runFollowUpTurn: async ({ round, userText }) => {
      sentPrompts.push({ round, userText });
      if (round === 1) {
        return {
          toolTraces: [{ tool: 'update_reservation_flights' }],
          text: 'Updated order #1 flights. Would you like me to proceed with updating reservation #2 as well?',
        };
      }
      if (round === 2) {
        return {
          toolTraces: [{ tool: 'update_reservation_baggage' }],
          text: 'Updated reservation #2 baggage. Shall I also apply the final seat change?',
        };
      }
      return {
        toolTraces: [{ tool: 'modify_pending_order_payment' }],
        text: 'Both reservations have been updated as requested.',
      };
    },
  });
  assert.equal(multiOrder.confirmRounds, 3);
  assert.equal(sentPrompts.length, 3);
  assert.match(sentPrompts[0].userText, /don't have or remember my email address/i);
  assert.equal(sentPrompts[1].userText, 'Yes, I confirm those details. Please proceed and apply the change now.');
  assert.equal(sentPrompts[2].userText, 'Yes, I confirm those details. Please proceed and apply the change now.');
  assert.deepEqual(
    multiOrder.allTraces.map((t) => t.tool),
    ['get_user_details', 'update_reservation_flights', 'update_reservation_baggage', 'modify_pending_order_payment'],
  );

  // 2. Hard cap at maxRounds=3 even if model keeps asking
  let cappedCalls = 0;
  const capped = await runB10ConfirmationLoop({
    initialTraces: [],
    initialText: 'Should I proceed?',
    maxRounds: 3,
    runFollowUpTurn: async () => {
      cappedCalls += 1;
      return { toolTraces: [{ tool: 'update_reservation_flights' }], text: 'Please confirm again?' };
    },
  });
  assert.equal(cappedCalls, 3);
  assert.equal(capped.confirmRounds, 3);

  // 3. Stops immediately if transfer_to_human_agents was already called (even when text has a question mark)
  let neverCalled = 0;
  const preTransferred = await runB10ConfirmationLoop({
    initialTraces: [{ tool: 'transfer_to_human_agents' }],
    initialText: 'Transferring you to a human agent — anything else?',
    maxRounds: 3,
    runFollowUpTurn: async () => {
      neverCalled += 1;
      return { toolTraces: [], text: 'unreachable' };
    },
  });
  assert.equal(neverCalled, 0);
  assert.equal(preTransferred.confirmRounds, 0);

  // 4. Stops immediately after the round that invokes transfer_to_human_agents
  let roundCount = 0;
  const midTransferred = await runB10ConfirmationLoop({
    initialTraces: [],
    initialText: 'Can you confirm your email address?',
    maxRounds: 3,
    runFollowUpTurn: async () => {
      roundCount += 1;
      return {
        toolTraces: [{ tool: 'transfer_to_human_agents' }],
        text: 'I have transferred your case to a human agent — please confirm if you need anything else?',
      };
    },
  });
  assert.equal(roundCount, 1);
  assert.equal(midTransferred.confirmRounds, 1);

  // 5. Exits with 0 follow-up rounds when model does not ask confirmation
  const noPrompt = await runB10ConfirmationLoop({
    initialTraces: [{ tool: 'cancel_pending_order' }],
    initialText: 'Order cancellation completed.',
    maxRounds: 3,
    runFollowUpTurn: async () => {
      throw new Error('Should not run follow-up when no confirmation is requested');
    },
  });
  assert.equal(noPrompt.confirmRounds, 0);
});
