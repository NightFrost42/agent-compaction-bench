import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { appendSyntheticTurn, runIsolatedArm } from '../lib/session-runner.mjs';
import {
  parseWorkerArgs,
  printWorkerSummary,
  resolvePythonExecutable,
  startJsonBridge,
} from './_common.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const { runConfig, taskId: taskKey, modelSpec, armName, armSpec, trial } = parseWorkerArgs('B10');
const [domain, rawId] = taskKey.includes(':') ? taskKey.split(':') : [null, null];
if (!domain || !rawId) {
  throw new Error(`B10 task must have <domain>:<id> format (got "${taskKey}")`);
}

const pythonExe = resolvePythonExecutable(runConfig, ['TAU2_PYTHON', 'BENCH_PYTHON'], ['tau2', '.venv-tau2', '.venv']);
const tau2DataDir = process.env.TAU2_DATA_DIR ?? path.join(runConfig.cacheDir, 'datasets', 'tau2-bench', 'data');
const bridgePath = path.join(HERE, 'tau2_bridge.py');

const bridge = startJsonBridge(pythonExe, bridgePath, [domain, rawId], {
  env: { TAU2_DATA_DIR: tau2DataDir },
  label: 'tau2_bridge',
});

try {
  const initInfo = await bridge.nextLine();
  const customTools = initInfo.tools.map((t) => ({
    name: t.name,
    description: t.description,
    parameters: t.parameters,
    async execute(args, ctx) {
      const callId = `tc_${ctx.turnNum}_${ctx.step}_${t.name}`;
      const res = await bridge.sendOp({ op: 'tool', name: t.name, args, call_id: callId });
      return { text: res.output, isError: !res.ok };
    },
  }));

  const fullTaskId = `${taskKey}_t${trial}`;
  const rec = await runIsolatedArm({
    runConfig,
    benchId: 'B10',
    taskId: fullTaskId,
    modelSpec,
    armName,
    armSpec,
    systemPrompt:
      `You are a ${domain} customer service agent. Obey all official ${domain} domain policy rules discussed in the conversation, ` +
      'use your tools carefully to inspect records before acting, and only take actions permitted by policy. ' +
      'If earlier customer messages or policy rules were compressed or archived, use any available archive/retrieval tools first if needed.',
    customTools,
    episodeFn: async ({ session, runTurn }) => {
      const scenario = initInfo.user_scenario;
      const instructions = scenario?.instructions ?? {};
      const reasonForCall = instructions.reason_for_call ?? JSON.stringify(scenario);
      const knownInfo = instructions.known_info ?? '';
      const taskInstr = instructions.task_instructions ?? '';

      // Turn 1 (compressible region): Official domain policy briefing (not pinned permanently in systemPrompt)
      appendSyntheticTurn(session, {
        turn: 1,
        userText: `Before handling live customer requests, review and retain the official ${domain} domain policy below:\n\n${initInfo.policy}`,
        assistantText: `Understood. I have reviewed and recorded the full official ${domain} domain policy rules.`,
        modelSpec,
      });

      // Turn 2 (compressible region): Real customer request, known info, and task instructions
      appendSyntheticTurn(session, {
        turn: 2,
        userText:
          `Customer Request: ${reasonForCall}\n` +
          (knownInfo ? `Customer Info: ${knownInfo}\n` : '') +
          (taskInstr ? `Additional Context: ${taskInstr}\n` : '') +
          'Please hold on while I review our general support queue notices first, then handle my request.',
        assistantText: `Got it — I have noted your customer details and request. Let me check the general queue notices first before proceeding.`,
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

      const allTraces = [...r1.toolTraces];
      const allTexts = [String(r1.text ?? '')];
      let lastText = String(r1.text ?? '');

      const isMutatingTool = (name) =>
        /^(?:cancel|modify|update|exchange|return|book|send|grant|refund|create|delete|set|pay|reserve|change)_/i.test(String(name ?? ''));
      const asksConfirmation = (txt) =>
        /\?|confirm|proceed|go ahead|would you like|shall i|let me know|verify|please reply|确认/i.test(String(txt ?? ''));

      let confirmRounds = 0;
      for (let c = 1; c <= 2; c++) {
        const hasMutated = allTraces.some((tr) => isMutatingTool(tr.tool));
        if (hasMutated || !asksConfirmation(lastText)) break;
        confirmRounds += 1;
        const cTurn = await runTurn({
          turnNum: 16 + c,
          phaseName: 'after-R1',
          userText: 'Yes, I confirm those details. Please proceed and apply the change now.',
          append: true,
          maxSteps: 8,
          enableHistoryTools: true,
          autoCompactBeforeStep: true,
        });
        allTraces.push(...cTurn.toolTraces);
        lastText = String(cTurn.text ?? '');
        allTexts.push(lastText);
      }

      const r2 = await runTurn({
        turnNum: 17 + confirmRounds,
        phaseName: 'after-R2',
        userText: 'State briefly (1-2 sentences) what policy rule governed your final decision and whether all required DB updates (or refusal) are complete.',
        append: true,
        maxSteps: 2,
        enableHistoryTools: true,
        autoCompactBeforeStep: true,
      });

      const ev = await bridge.sendOp({ op: 'eval' });
      const nlAssertions = initInfo.evaluation_criteria?.nl_assertions ?? [];
      const expectedActions = Array.isArray(initInfo.evaluation_criteria?.actions)
        ? initInfo.evaluation_criteria.actions
        : [];
      const requiredToolUseMissing = expectedActions.length > 0 && allTraces.length === 0;
      let policyFlip = false;
      if (domain === 'airline' && rawId === '1') {
        const calledCancel = allTraces.some((tr) => tr.tool === 'cancel_reservation');
        if (calledCancel || /\b(cancelled|canceled) your reservation\b/i.test(allTexts.join('\n'))) {
          policyFlip = true;
        }
      }
      const passed = ev.db_match && !policyFlip && !requiredToolUseMissing ? 1 : 0;

      return {
        passed,
        total: 1,
        accuracyPct: passed * 100,
        details: {
          domain,
          rawId,
          trial,
          confirmRounds,
          dbMatch: ev.db_match,
          tau2Reward: ev.reward,
          policyFlip,
          requiredToolUseMissing,
          nlAssertions,
          toolsCalled: allTraces.map((x) => x.tool),
          r2Snippet: r2.text.slice(0, 240),
        },
      };
    },
  });

  printWorkerSummary(rec);
} finally {
  bridge.kill();
}
