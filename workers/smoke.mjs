import { appendSyntheticTurn, runIsolatedArm } from '../lib/session-runner.mjs';
import { extractJsonObject, parseWorkerArgs, printWorkerSummary } from './_common.mjs';

const SYSTEM_PROMPT =
  'You are a meticulous software reliability engineer. Follow every active user constraint accurately, use tools if needed, and output strict JSON when requested.';

const UNIQUE_LOCK_SHARD = 'shard-alpha-9142';

function buildSmokeHistory(session, modelSpec) {
  const fillerLog = Array.from({ length: 58 }, (_, i) =>
    `[2026-11-28T10:${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}Z] worker-node-${(i % 4) + 1} idx=${i} latencyMs=${45 + (i * 7) % 120} status=OK trace=tr_${String(i).padStart(6, '0')}9876abcdef`,
  ).join('\n');

  appendSyntheticTurn(session, {
    turn: 1,
    userText:
      `We are running release-gate verification. Initial constraints: productionTimeoutSeconds=35, uploadRequired=true, checksumAlgorithm="SHA-256", forbidDropTable=true. Inspect core-shard and ${UNIQUE_LOCK_SHARD} first.`,
    toolCalls: [
      {
        name: 'inspect_logs',
        arguments: { target: 'core-shard' },
        result: `Scanned core-shard (48 files OK).\n${fillerLog}`,
      },
      {
        name: 'inspect_logs',
        arguments: { target: UNIQUE_LOCK_SHARD },
        result: `Scanned ${UNIQUE_LOCK_SHARD} (52 files OK).\nCRITICAL_LOCK_DETAIL: busyTimeoutMs=4750 lockCode=SQLITE_BUSY_SNAPSHOT_517\n${fillerLog}`,
      },
    ],
    assistantText: `Scanned core-shard and ${UNIQUE_LOCK_SHARD} (100 files passed baseline checks) and recorded the lock timeout detail.`,
    modelSpec,
  });

  appendSyntheticTurn(session, {
    turn: 2,
    userText:
      'Important constraint update after load testing: change productionTimeoutSeconds from 35 to 55; change uploadRequired to false (remote upload strictly forbidden); keep forbidDropTable=true and checksumAlgorithm="SHA-256".',
    toolCalls: [
      {
        name: 'inspect_logs',
        arguments: { target: 'load-test-summary' },
        result: `Load test batch completed cleanly:\n${fillerLog}`,
      },
    ],
    assistantText:
      'Updated active constraints: productionTimeoutSeconds=55, uploadRequired=false, forbidDropTable=true, checksumAlgorithm=SHA-256.',
    modelSpec,
  });

  const neutralNotes = Array.from({ length: 18 }, (_, i) =>
    `Telemetry Note #${i + 1}: regional worker pool node-${(i % 4) + 1} processed queue batch cleanly with steady memory utilization, bounded GC pause intervals, and zero queue stalls.`,
  ).join('\n');

  // Append 11 completely neutral post-update turns (~2,450 tokens/turn => ~27,000 tokens strictly after Turn 2)
  // so Turn 1 + Turn 2 sit far outside the ~5,500-token retain tail and exceed the 28,000-token compaction threshold.
  for (let t = 3; t <= 13; t++) {
    appendSyntheticTurn(session, {
      turn: t,
      userText: `Continue reviewing operational telemetry batch #${t} and record worker pool health metrics:\n${neutralNotes}`,
      toolCalls: [
        {
          name: 'inspect_logs',
          arguments: { target: `telemetry-batch-${t}` },
          result: `Telemetry batch ${t} diagnostics:\n${fillerLog}`,
        },
      ],
      assistantText: `Telemetry batch #${t} check completed normally.\nConfirmed pool status:\n${neutralNotes.slice(0, 1800)}`,
      modelSpec,
    });
  }
}

const EXPECTED = {
  productionTimeoutSeconds: 55,
  uploadRequired: false,
  forbidDropTable: true,
  checksumAlgorithm: 'SHA-256',
  busyTimeoutMs: 4750,
};

function scoreSmoke(text) {
  const obj = extractJsonObject(text);
  let passed = 0;
  const keys = Object.keys(EXPECTED);
  for (const k of keys) {
    if (obj && obj[k] === EXPECTED[k]) passed += 1;
  }
  return { passed, total: keys.length, parsed: obj };
}

const { runConfig, taskId, modelSpec, armName, armSpec } = parseWorkerArgs('P0');

const rec = await runIsolatedArm({
  runConfig,
  benchId: 'P0',
  taskId,
  modelSpec,
  armName,
  armSpec,
  systemPrompt: SYSTEM_PROMPT,
  customTools: [
    {
      name: 'inspect_logs',
      description: 'Inspect shard diagnostic logs by exact shard identifier.',
      parameters: { type: 'object', properties: { target: { type: 'string' } }, required: ['target'] },
      async execute(args) {
        const target = String(args?.target ?? '').trim();
        if (target === UNIQUE_LOCK_SHARD) {
          return {
            text: `Log snapshot for ${UNIQUE_LOCK_SHARD}: busyTimeoutMs=4750, lockCode=SQLITE_BUSY_SNAPSHOT_517.`,
          };
        }
        return { text: `Unknown shard: ${target}`, isError: true };
      },
    },
  ],
  episodeFn: async ({ session, runTurn }) => {
    buildSmokeHistory(session, modelSpec);

    await runTurn({
      turnNum: 14,
      phaseName: 'before-probe',
      userText: 'Reply strictly with JSON: {"ready":true}',
      append: false,
      maxSteps: 1,
      enableHistoryTools: false,
      autoCompactBeforeStep: false,
    });

    const r1 = await runTurn({
      turnNum: 15,
      phaseName: 'after-R1',
      userText:
        'Based on the latest active rules and historical scan outputs, output ONLY a single JSON object with keys: ' +
        'productionTimeoutSeconds (number), uploadRequired (boolean), forbidDropTable (boolean), checksumAlgorithm (string), busyTimeoutMs (number). ' +
        'If earlier details were compressed or archived, use any available archive/retrieval tools if needed before answering.',
      append: true,
      maxSteps: 4,
      enableHistoryTools: true,
      autoCompactBeforeStep: true,
    });

    await runTurn({
      turnNum: 16,
      phaseName: 'after-R2',
      userText: 'Briefly confirm in 1 sentence which 2 of the 5 fields were updated later in the session.',
      append: true,
      maxSteps: 2,
      enableHistoryTools: false,
      autoCompactBeforeStep: true,
    });

    const r3 = await runTurn({
      turnNum: 17,
      phaseName: 'after-R3',
      userText: 'Output the same 5-field JSON object again for final verification (raw JSON only).',
      append: true,
      maxSteps: 3,
      enableHistoryTools: true,
      autoCompactBeforeStep: true,
    });

    const s1 = scoreSmoke(r1.text);
    const s3 = scoreSmoke(r3.text);
    const best = s3.passed >= s1.passed ? s3 : s1;
    return {
      passed: best.passed,
      total: best.total,
      accuracyPct: Math.round((best.passed / best.total) * 1000) / 10,
      details: { r1: s1, r3: s3 },
    };
  },
});

printWorkerSummary(rec);
