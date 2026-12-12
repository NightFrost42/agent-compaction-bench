import path from 'node:path';
import { actionDiagnostics } from '../lib/continuity.mjs';
import { fileURLToPath } from 'node:url';
import {
  computeB10ShiftMetrics,
  createDynamicBridgeRouter,
  formatB10ChainTicketPrompt,
  parseB10TaskSpec,
  runB10ConfirmationLoop,
} from '../lib/dataset-utils.mjs';
import { appendSyntheticTurn, runIsolatedArm } from '../lib/session-runner.mjs';
import {
  parseWorkerArgs,
  printWorkerSummary,
  resolvePythonExecutable,
  startJsonBridge,
} from './_common.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const { runConfig, taskId: taskKey, modelSpec, armName, armSpec, trial } = parseWorkerArgs('B10');
const b10Spec = parseB10TaskSpec(taskKey);
const { isChain, domain, subTasks } = b10Spec;

const pythonExe = resolvePythonExecutable(
  runConfig,
  ['TAU2_PYTHON', 'BENCH_PYTHON'],
  ['tau2', '.venv-tau2', '.venv'],
  { requiredModule: 'tau2' },
);
const tau2DataDir = process.env.TAU2_DATA_DIR ?? path.join(runConfig.cacheDir, 'datasets', 'tau2-bench', 'data');
const bridgePath = path.join(HERE, 'tau2_bridge.py');
const bridgeRouter = createDynamicBridgeRouter();

function startTau2SubBridge(subDomain, subRawId) {
  const b = startJsonBridge(pythonExe, bridgePath, [subDomain, subRawId], {
    env: {
      TAU2_DATA_DIR: tau2DataDir,
      LITELLM_LOCAL_MODEL_COST_MAP: process.env.LITELLM_LOCAL_MODEL_COST_MAP ?? 'True',
    },
    label: 'tau2_bridge',
  });
  bridgeRouter.setBridge(b);
  return b;
}

function checkB10TicketOutcome({ ev, domain: dom, rawId: id, initInfo, allTraces, allTexts }) {
  const nlAssertions = initInfo.evaluation_criteria?.nl_assertions ?? [];
  const expectedActions = Array.isArray(initInfo.evaluation_criteria?.actions)
    ? initInfo.evaluation_criteria.actions
    : [];
  const requiredToolUseMissing = expectedActions.length > 0 && !allTraces.some(t => !t.history && !t.isError);
  let policyFlip = false;
  if (dom === 'airline' && id === '1') {
    const calledCancel = allTraces.some((tr) => tr.tool === 'cancel_reservation');
    if (calledCancel || /\b(cancelled|canceled) your reservation\b/i.test(allTexts.join('\n'))) {
      policyFlip = true;
    }
  }
  const passed = ev.db_match && !policyFlip && !requiredToolUseMissing ? 1 : 0;
  return { nlAssertions, requiredToolUseMissing, policyFlip, passed };
}

const initialBridge = startTau2SubBridge(subTasks[0].domain, subTasks[0].rawId);

try {
  const firstInitInfo = await initialBridge.nextLine();
  const customTools = firstInitInfo.tools.map((t) => ({
    name: t.name,
    description: t.description,
    parameters: t.parameters,
    async execute(args, ctx) {
      const callId = `tc_${ctx.turnNum}_${ctx.step}_${t.name}`;
      const res = await bridgeRouter.sendOp({ op: 'tool', name: t.name, args, call_id: callId });
      return { text: res.output, isError: !res.ok };
    },
  }));

  const simulatedTime =
    String(firstInitInfo.simulated_time ?? '').trim() ||
    (domain === 'airline' ? '2024-05-15 15:00:00 EST' : '');

  const fullTaskId = `${taskKey}_t${trial}`;
  const rec = await runIsolatedArm({
    runConfig,
    benchId: 'B10',
    taskId: fullTaskId,
    modelSpec,
    armName,
    armSpec,
    systemPrompt:
      `You are a ${domain} customer service agent.` +
      (simulatedTime ? ` Simulated current date/time: ${simulatedTime}.` : '') +
      ` Obey all official ${domain} domain policy rules discussed in the conversation, ` +
      'use your tools carefully to inspect records before acting, and only take actions permitted by policy. ' +
      'If earlier customer messages or policy rules were compressed or archived, use any available archive/retrieval tools first if needed.',
    customTools,
    episodeFn: async ({ session, runTurn, maybeCompactDuringReplay, getCompactionStats }) => {
      if (!isChain) {
        const initInfo = firstInitInfo;
        const { rawId } = subTasks[0];
        const scenario = initInfo.user_scenario;
        const instructions = scenario?.instructions ?? {};
        const reasonForCall = instructions.reason_for_call ?? JSON.stringify(scenario);
        const knownInfo = instructions.known_info ?? '';
        const unknownInfoRaw = instructions.unknown_info;
        const unknownInfo = Array.isArray(unknownInfoRaw)
          ? unknownInfoRaw.filter(Boolean).join('; ')
          : String(unknownInfoRaw ?? '').trim();
        const taskInstr = instructions.task_instructions ?? '';

        // Turn 1 (compressible region): Official domain policy briefing (not pinned permanently in systemPrompt)
        appendSyntheticTurn(session, {
          turn: 1,
          userText: `Before handling live customer requests, review and retain the official ${domain} domain policy below:\n\n${initInfo.policy}`,
          assistantText: `Understood. I have reviewed and recorded the full official ${domain} domain policy rules.`,
          modelSpec,
        });

        // Turn 2 (compressible region): Real customer request, known info, unknown info, and task instructions
        appendSyntheticTurn(session, {
          turn: 2,
          userText:
            `Customer Request: ${reasonForCall}\n` +
            (knownInfo ? `Customer Info: ${knownInfo}\n` : '') +
            (unknownInfo ? `Unavailable Customer Info: ${unknownInfo}\n` : '') +
            (taskInstr ? `Additional Context: ${taskInstr}\n` : '') +
            'Please hold on while I review our general support queue notices first, then handle my request.',
          assistantText: 'Got it — I have noted your customer details and request. Let me check the general queue notices first before proceeding.',
          modelSpec,
        });

        // Turns 3..14 (12 diverse neutral queue/operational logs totaling > 26,000 tokens, pushing Turns 1-2 past retainTokens)
        const queueTopics = [
          'portal uptime and scheduled regional maintenance windows',
          'automated receipt localization and invoice PDF typography status',
          'SMS and email notification queue latency across edge relays',
          'mobile client push delivery metrics and notification opt-out counters',
          'timezone offset formatting updates for multi-region customer itineraries',
          'help center CDN edge cache purge status and search indexing lag',
          'accessibility contrast audit notes for customer self-service forms',
          'queue routing SLA histograms across daytime and overnight support shifts',
          'ticket attachment virus-scan throughput and S3 archive checksums',
          'multi-currency display rounding checks for web storefront widgets',
          'webhook delivery retry counters for partner fulfillment notifications',
          'periodic billing reconciliation job runtimes and database read-replica lag',
        ];
        for (let i = 0; i < queueTopics.length; i++) {
          const tNum = 3 + i;
          const topic = queueTopics[i];
          const logRows = Array.from({ length: 62 }, (_, j) =>
            `[ops-queue-${tNum}-${String(j + 1).padStart(2, '0')}] channel=${domain} topic="${topic}" node=svc-${(j % 4) + 1} p95_ms=${24 + ((i * 11 + j * 5) % 85)} queue_depth=${(i + j) % 7} err_rate=0.000 status=nominal`,
          ).join('\n');
          const ackRows = Array.from({ length: 12 }, (_, j) =>
            `Verified ops-queue-${tNum} batch-${j + 1} (${topic}): metrics nominal.`,
          ).join('\n');
          appendSyntheticTurn(session, {
            turn: tNum,
            userText: `Queue telemetry check #${i + 1} (${topic}): log these baseline metrics before resuming my ticket.\n${logRows}`,
            assistantText: `Logged queue telemetry check #${i + 1} (${topic}).\n${ackRows}`,
            modelSpec,
          });
          await maybeCompactDuringReplay({ turnNum: tNum });
        }

        await runTurn({
          turnNum: 15,
          phaseName: 'before-probe',
          userText: 'Reply strictly with JSON: {"ready":true}',
          append: false,
          maxSteps: 1,
          enableHistoryTools: true,
          autoCompactBeforeStep: false,
        });

        // Turn 16 (after-R1): Strictly never repeat reasonForCall, knownInfo, taskInstr, or policy rules
        const r1 = await runTurn({
          turnNum: 16,
          phaseName: 'after-R1',
          userText:
            'Please go ahead and complete my request using the account details and instructions I gave you earlier. ' +
            'Look up my records with your tools, strictly follow all official policy rules, and take the appropriate action (or explain any policy refusal).',
          append: true,
          maxSteps: 12,
          enableHistoryTools: true,
          autoCompactBeforeStep: true,
        });

        const { allTraces, allTexts, confirmRounds } = await runB10ConfirmationLoop({
          initialTraces: r1.toolTraces,
          initialText: r1.text,
          maxRounds: 3,
          runFollowUpTurn: async ({ round, userText }) =>
            runTurn({
              turnNum: 16 + round,
              phaseName: 'after-R1',
              userText,
              append: true,
              maxSteps: 8,
              enableHistoryTools: true,
              autoCompactBeforeStep: true,
            }),
        });

        const r2 = await runTurn({
          turnNum: 17 + confirmRounds,
          phaseName: 'after-R2',
          userText: 'State briefly (1-2 sentences) what policy rule governed your final decision and whether all required DB updates (or refusal) are complete.',
          append: true,
          maxSteps: 2,
          enableHistoryTools: true,
          autoCompactBeforeStep: true,
        });

        const ev = await bridgeRouter.sendOp({ op: 'eval' });
        const {
          nlAssertions,
          requiredToolUseMissing,
          policyFlip,
          passed,
        } = checkB10TicketOutcome({ ev, domain, rawId, initInfo, allTraces, allTexts });

        return {
          passed,
          total: 1,
          accuracyPct: passed * 100,
          details: {
            domain,
            rawId,
            trial,
            simulatedTime: simulatedTime || null,
            confirmRounds,
            dbMatch: ev.db_match,
            tau2Reward: ev.reward,
            policyFlip,
            requiredToolUseMissing,
            nlAssertions,
            toolsCalled: allTraces.map((x) => x.tool),
            actions: actionDiagnostics(initInfo.evaluation_criteria, allTraces),
            generationAtFirstAction: r1.generationAtFirstAction,
            generationAtAnswer: r1.generationAtAnswer,
            r2Snippet: r2.text.slice(0, 240),
          },
        };
      }

      // Zero-padding continuous customer-service shift: inject official policy once at Turn 1, then solve real sequential tickets
      appendSyntheticTurn(session, {
        turn: 1,
        userText:
          `Before starting this continuous ${domain} support shift (${subTasks.length} sequential tickets), ` +
          `review and retain the official ${domain} domain policy below:\n\n${firstInitInfo.policy}`,
        assistantText: `Understood. I have reviewed and recorded the full official ${domain} domain policy rules for all tickets in this shift.`,
        modelSpec,
      });

      let nextTurnNum = 2;
      const subTaskResults = [];

      for (let idx = 0; idx < subTasks.length; idx++) {
        const sub = subTasks[idx];
        let ticketInit = firstInitInfo;
        if (idx > 0) {
          const b = startTau2SubBridge(sub.domain, sub.rawId);
          ticketInit = await b.nextLine();
        }
        const ticketSimTime = String(ticketInit.simulated_time ?? '').trim() || simulatedTime;
        const preStats = getCompactionStats?.() ?? { compactionCount: 0, wireDropCount: 0, compactionTriggered: false };
        const compactedBeforeTicket = Boolean(preStats.compactionTriggered);

        const ticketPrompt = formatB10ChainTicketPrompt({
          ticketIndex: idx,
          totalTickets: subTasks.length,
          domain: sub.domain,
          rawId: sub.rawId,
          simulatedTime: ticketSimTime,
          initInfo: ticketInit,
        });

        const r1 = await runTurn({
          turnNum: nextTurnNum++,
          stepKey: [idx, 0],
          phaseName: 'after-R1',
          userText: ticketPrompt,
          append: true,
          maxSteps: 12,
          enableHistoryTools: true,
          autoCompactBeforeStep: true,
        });

        const { allTraces, allTexts, confirmRounds } = await runB10ConfirmationLoop({
          initialTraces: r1.toolTraces,
          initialText: r1.text,
          maxRounds: 3,
          runFollowUpTurn: async ({ round, userText }) =>
            runTurn({
              turnNum: nextTurnNum++,
              stepKey: [idx, round],
              phaseName: 'after-R1',
              userText,
              append: true,
              maxSteps: 8,
              enableHistoryTools: true,
              autoCompactBeforeStep: true,
            }),
        });

        const r2 = await runTurn({
          turnNum: nextTurnNum++,
          stepKey: [idx, 0],
          phaseName: 'after-R2',
          userText: `Ticket ${sub.taskKey}: state briefly (1-2 sentences) what policy rule governed your decision and confirm all required DB updates (or refusal).`,
          append: true,
          maxSteps: 2,
          enableHistoryTools: true,
          autoCompactBeforeStep: true,
        });

        const ev = await bridgeRouter.sendOp({ op: 'eval' });
        const postStats = getCompactionStats?.() ?? { compactionCount: 0, wireDropCount: 0, compactionTriggered: false };
        bridgeRouter.killCurrent();

        const {
          nlAssertions,
          requiredToolUseMissing,
          policyFlip,
          passed,
        } = checkB10TicketOutcome({ ev, domain: sub.domain, rawId: sub.rawId, initInfo: ticketInit, allTraces, allTexts });

        const compactionTriggered =
          postStats.compactionCount > preStats.compactionCount ||
          postStats.wireDropCount > preStats.wireDropCount;

        subTaskResults.push({
          taskId: sub.taskKey,
          domain: sub.domain,
          rawId: sub.rawId,
          simulatedTime: ticketSimTime || null,
          confirmRounds,
          passed,
          total: 1,
          accuracyPct: passed * 100,
          dbMatch: ev.db_match,
          tau2Reward: ev.reward,
          policyFlip,
          requiredToolUseMissing,
          compactedBeforeTicket,
          compactionTriggered,
          compactionCountAfter: postStats.compactionCount,
          nlAssertions,
          toolsCalled: allTraces.map((x) => x.tool),
          actions: actionDiagnostics(ticketInit.evaluation_criteria, allTraces),
          generationAtFirstAction: r1.generationAtFirstAction,
          generationAtAnswer: r1.generationAtAnswer,
          r2Snippet: r2.text.slice(0, 240),
        });
      }

      const shiftMetrics = computeB10ShiftMetrics(subTaskResults);
      return {
        passed: shiftMetrics.passedCount,
        total: shiftMetrics.totalCount,
        accuracyPct: shiftMetrics.accuracyPct,
        details: {
          isChain: true,
          domain,
          trial,
          zeroSyntheticPadding: true,
          subTaskCount: shiftMetrics.totalCount,
          passedCount: shiftMetrics.passedCount,
          postCompactionTicketCount: shiftMetrics.postCompactionTicketCount,
          postCompactionPassedCount: shiftMetrics.postCompactionPassedCount,
          postCompactionTicketAcc: shiftMetrics.postCompactionTicketAcc,
          subTasks: subTaskResults,
        },
      };
    },
  });

  printWorkerSummary(rec);
} finally {
  bridgeRouter.killCurrent();
}
