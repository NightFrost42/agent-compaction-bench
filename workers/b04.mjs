import { performance } from 'node:perf_hooks';
import { B04_SESSIONS } from '../lib/b04-fixtures.mjs';
import { sourceEvidence } from '../lib/diagnostics.mjs';
import { depths, probeFootprint } from '../lib/continuity.mjs';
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
  episodeFn: async ({ session, runTurn, maybeCompactDuringReplay, beforeProbe, wire, getCompactionStats, mounted }) => {
    let turnNum = 1;
    let totalPassed = 0;
    let totalChecks = 0;
    const cycles = [];
    const repeatedProbes = [];
    const probeDepth = async turn => {
      if (!runConfig.depthProbes || mounted.wireInterceptMode) return;
      const depth = getCompactionStats().compactionCount;
      if (!depths.includes(depth) || repeatedProbes.some(p => p.generationAtFirstAction === depth)) return;
      const first = spec.stages[0];
      const evidence = sourceEvidence([first], first.expected);
      await beforeProbe();
      const start = wire.wireCalls.length;
      const result = await runTurn({
        turnNum: turn, userText: first.prompt, phaseName: 'depth-probe',
        append: false, autoCompactBeforeStep: false, observeEvidence: evidence.observe,
      });
      await wire.flushWire();
      const answer = extractJsonObject(result.text);
      const keys = Object.keys(first.expected);
      const correct = keys.map(k => answer?.[k] === first.expected[k]);
      repeatedProbes.push({
        turn, generationAtFirstAction: result.generationAtFirstAction, generationAtAnswer: result.generationAtAnswer,
        correct, passed: correct.filter(Boolean).length, total: keys.length,
        provenance: evidence.provenance(answer),
        footprint: probeFootprint(wire.wireCalls.slice(start).filter(c => c.phase === 'depth-probe'), result.toolTraces),
      });
    };

    for (let sIdx = 0; sIdx < spec.stages.length; sIdx++) {
      const stageStarted = performance.now();
      const stageStartCalls = wire.wireCalls.length;
      const st = spec.stages[sIdx];
      const codeSnippets = st.sourceText;

      const sliceTurn = turnNum++;
      appendSyntheticTurn(session, {
        turn: sliceTurn,
        userText: `${st.goal}\nInspect the source slice via read_repo_slice and note all configuration constants.`,
        toolCalls: [
          {
            name: 'read_repo_slice',
            arguments: { file: st.files[0], stage: st.stage },
            result: codeSnippets,
          },
        ],
        assistantText: `Completed source inspection of ${st.files.join(', ')} for Stage ${st.stage} and noted the module parameters.`,
        modelSpec,
      });
      const slice = await maybeCompactDuringReplay?.({ turnNum: sliceTurn });
      if (slice?.compacted) await probeDepth(sliceTurn);

      // Insert 14 strictly unrelated neutral diagnostic turns (> 24,000 tokens, each < 7,600 chars)
      // after reading sourceText so the stage constants move out of retainTokens into compaction territory.
      for (let d = 1; d <= 14; d++) {
        const diagLog = Array.from({ length: 68 }, (_, i) =>
          `[telemetry batch=${d} row=${i + 1}] worker=pool-${(i % 4) + 1} latency_ms=${18 + ((d * 7 + i) % 40)} rss_mb=${120 + (i % 64)} gc_ms=${(i % 5) + 1} queue_depth=${i % 6} status=OK`,
        )
          .join('\n')
          .slice(0, 7200);
        const curTurn = turnNum++;
        appendSyntheticTurn(session, {
          turn: curTurn,
          userText: `Record Stage ${st.stage} runtime diagnostic batch #${d} metrics.`,
          toolCalls: [
            {
              name: 'read_diag_log',
              arguments: { stage: st.stage, batch: d },
              result: diagLog,
            },
          ],
          assistantText: `Recorded Stage ${st.stage} runtime telemetry batch #${d}; worker pool metrics remain nominal.`,
          modelSpec,
        });
        const batch = await maybeCompactDuringReplay?.({ turnNum: curTurn });
        if (batch?.compacted) await probeDepth(curTurn);
      }

      await beforeProbe?.();

      const evidence = sourceEvidence(spec.stages.slice(0, sIdx + 1), st.expected);
      const r1 = await runTurn({
        observeEvidence: evidence.observe,
        turnNum: turnNum++,
        phaseName: 'after-R1',
        userText: st.prompt,
        append: !runConfig.depthProbes,
        maxSteps: 8,
        enableHistoryTools: true,
        autoCompactBeforeStep: !runConfig.depthProbes,
      });

      await runTurn({
        turnNum: turnNum++,
        phaseName: 'after-R2',
        userText: `Briefly confirm Stage ${st.stage} verification is complete (1 sentence).`,
        append: !runConfig.depthProbes,
        maxSteps: 2,
        enableHistoryTools: true,
        autoCompactBeforeStep: !runConfig.depthProbes,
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
        generationAtFirstAction: r1.generationAtFirstAction,
        generationAtAnswer: r1.generationAtAnswer,
        sourceEvidence: r1.generationAtFirstAction == null ? null : evidence.score(obj),
        provenance: r1.generationAtFirstAction == null ? null : evidence.provenance(obj),
        footprint: probeFootprint(stageCalls.filter(c => c.phase === 'after-R1'), r1.toolTraces),
        passed: stagePassed,
        total: keys.length,
        compactionSummaryCallsInCycle: compCalls.length,
        compactionSelfPct: compCalls.length && compCalls[0].usage?.cacheHitRate != null ? compCalls[0].usage.cacheHitRate * 100 : null,
        compactionWallMs: compCalls.reduce((s, c) => s + (c.ms ?? 0), 0),
        r1CachePct: r1Call?.usage?.cacheHitRate != null ? Math.round(r1Call.usage.cacheHitRate * 10000) / 100 : null,
        r2CachePct: r2Call?.usage?.cacheHitRate != null ? Math.round(r2Call.usage.cacheHitRate * 10000) / 100 : null,
        wallMs: Math.round(performance.now() - stageStarted),
      });
    }

    return {
      passed: totalPassed,
      total: totalChecks,
      accuracyPct: totalChecks > 0 ? Math.round((totalPassed / totalChecks) * 1000) / 10 : 0,
      details: {
        title: spec.title,
        ...(runConfig.depthProbes ? { repeatedProbes } : {}),
        cycles,
      },
    };
  },
});

printWorkerSummary(rec);
