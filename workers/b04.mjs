import { performance } from 'node:perf_hooks';
import { B04_SESSIONS } from '../lib/b04-fixtures.mjs';
import { appendSyntheticTurn, runIsolatedArm } from '../lib/session-runner.mjs';
import { extractJsonObject, parseWorkerArgs, printWorkerSummary } from './_common.mjs';

const { runConfig, taskId, modelSpec, armName, armSpec } = parseWorkerArgs('B04');
const spec = B04_SESSIONS[taskId];
if (!spec) {
  throw new Error(`Unknown B04 session: ${taskId}`);
}

const rec = await runIsolatedArm({
  runConfig,
  benchId: 'B04',
  taskId,
  modelSpec,
  armName,
  armSpec,
  systemPrompt:
    'You are a senior software engineer working through a continuous multi-stage codebase audit. ' +
    'Retain exact configuration constants, bounds, and error codes across all compaction cycles, ' +
    'and always reply strictly in valid JSON when requested.',
  episodeFn: async ({ session, runTurn, beforeProbe, wire }) => {
    let turnNum = 1;
    let totalPassed = 0;
    let totalChecks = 0;
    const cycles = [];

    for (let sIdx = 0; sIdx < spec.stages.length; sIdx++) {
      const st = spec.stages[sIdx];
      const codeSnippets = st.sourceText;
      const diagLog = Array.from({ length: 160 }, (_, i) =>
        `[stage-${st.stage} test-${i + 1}] PASS assertion #${i + 1} (${st.files[0]}) case=${st.factKey}_${i} latency=${12 + i}ms mem=${120 + i}MB sha=${(st.stage * 1000 + i).toString(16)}`
      ).join('\n');

      appendSyntheticTurn(session, {
        turn: turnNum++,
        userText: `${st.goal}\nInspect the following source excerpts and record key parameters:\n${codeSnippets.slice(0, 32000)}`,
        toolCalls: [
          {
            name: 'read_repo_slice',
            arguments: { file: st.files[0], stage: st.stage },
            result: `${codeSnippets}\n\n${diagLog}`,
          },
        ],
        assistantText: `Completed audit of ${st.files.join(', ')}. Recorded key constants: ${JSON.stringify(st.expected)}.\n${codeSnippets.slice(0, 8000)}`,
        modelSpec,
      });

      appendSyntheticTurn(session, {
        turn: turnNum++,
        userText: `Continue recording Stage ${st.stage} boundary test logs while retaining all earlier stage constants:\n${codeSnippets.slice(0, 16000)}\n${diagLog}`,
        assistantText: `Stage ${st.stage} boundary verification passed; retained ${JSON.stringify(st.expected)} and prior stage invariants.`,
        modelSpec,
      });

      await beforeProbe?.();

      const stageStartCalls = wire.wireCalls.length;
      const r1 = await runTurn({
        turnNum: turnNum++,
        phaseName: 'after-R1',
        userText: st.prompt,
        append: true,
        maxSteps: 4,
        enableHistoryTools: true,
        autoCompactBeforeStep: true,
      });

      await runTurn({
        turnNum: turnNum++,
        phaseName: 'after-R2',
        userText: `Briefly confirm Stage ${st.stage} verification is complete (1 sentence).`,
        append: true,
        maxSteps: 2,
        enableHistoryTools: true,
        autoCompactBeforeStep: true,
      });

      const obj = extractJsonObject(r1.text);
      let stagePassed = 0;
      const keys = Object.keys(st.expected);
      for (const k of keys) {
        if (obj && obj[k] === st.expected[k]) stagePassed += 1;
      }
      totalPassed += stagePassed;
      totalChecks += keys.length;

      const stageCalls = wire.wireCalls.slice(stageStartCalls);
      const compCalls = stageCalls.filter((c) => c.phase === 'compaction');
      const r1Call = stageCalls.find((c) => c.phase === 'after-R1');
      const r2Call = stageCalls.find((c) => c.phase === 'after-R2');

      cycles.push({
        cycle: st.stage,
        passed: stagePassed,
        total: keys.length,
        compactionSummaryCallsInCycle: compCalls.length,
        compactionSelfPct: compCalls.length && compCalls[0].usage?.cacheHitRate != null ? compCalls[0].usage.cacheHitRate * 100 : null,
        compactionWallMs: compCalls.reduce((s, c) => s + (c.ms ?? 0), 0),
        r1CachePct: r1Call?.usage?.cacheHitRate != null ? Math.round(r1Call.usage.cacheHitRate * 10000) / 100 : null,
        r2CachePct: r2Call?.usage?.cacheHitRate != null ? Math.round(r2Call.usage.cacheHitRate * 10000) / 100 : null,
        wallMs: Math.round(performance.now()),
      });
    }

    return {
      passed: totalPassed,
      total: totalChecks,
      accuracyPct: totalChecks > 0 ? Math.round((totalPassed / totalChecks) * 1000) / 10 : 0,
      details: {
        title: spec.title,
        cycles,
      },
    };
  },
});

printWorkerSummary(rec);
