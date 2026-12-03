import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDynamicBridgeRouter, parseChainTaskId } from '../lib/dataset-utils.mjs';
import { runIsolatedArm } from '../lib/session-runner.mjs';
import {
  parseWorkerArgs,
  printWorkerSummary,
  resolvePythonExecutable,
  startJsonBridge,
} from './_common.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const { runConfig, taskId, modelSpec, armName, armSpec } = parseWorkerArgs('B09');
const { isChain, subTaskIds } = parseChainTaskId(taskId);
const pythonExe = resolvePythonExecutable(
  runConfig,
  ['APPWORLD_PYTHON', 'BENCH_PYTHON'],
  ['appworld', '.venv-appworld', '.venv'],
  { requiredModule: 'appworld' },
);
const appworldRoot = process.env.APPWORLD_ROOT ?? path.join(runConfig.cacheDir, 'datasets', 'b09_appworld');
const bridgePath = path.join(HERE, 'appworld_bridge.py');
const safeSlug = (v) => String(v ?? '').replace(/[^a-zA-Z0-9_-]+/g, '_').slice(0, 48);
const stamp = Date.now();
const bridgeRouter = createDynamicBridgeRouter();

function startAppWorldSubBridge(subId, idx) {
  const expName = `bench_${safeSlug(subId)}_c${idx}_${safeSlug(modelSpec.id)}_${safeSlug(armName)}_${stamp}`;
  const b = startJsonBridge(pythonExe, bridgePath, [subId, expName], {
    env: { APPWORLD_ROOT: appworldRoot },
    label: 'appworld_bridge',
  });
  bridgeRouter.setBridge(b);
  return b;
}

try {
  let singleInitInfo = null;
  if (!isChain) {
    const expName = `bench_${safeSlug(subTaskIds[0])}_${safeSlug(modelSpec.id)}_${safeSlug(armName)}_${stamp}`;
    const b = startJsonBridge(pythonExe, bridgePath, [subTaskIds[0], expName], {
      env: { APPWORLD_ROOT: appworldRoot },
      label: 'appworld_bridge',
    });
    bridgeRouter.setBridge(b);
    singleInitInfo = await b.nextLine();
  }

  const rec = await runIsolatedArm({
    runConfig,
    benchId: 'B09',
    taskId,
    modelSpec,
    armName,
    armSpec,
    systemPrompt:
      'You are an AppWorld autonomous Python-API agent. You have access to `execute_python` where `apis` and `requester` are pre-loaded.\n' +
      'First inspect API docs with `apis.api_docs.show_api_descriptions(app_name=...)` and `apis.api_docs.show_api_doc(app_name=..., api_name=...)` before calling endpoints.\n' +
      (isChain
        ? 'In this continuous multi-task shift, each task launches a fresh isolated AppWorld sandbox and its own supervisor/user state. Complete the current task cleanly before moving to the next.\n'
        : '') +
      'Remember to call `apis.supervisor.complete_task(answer=...)` if the task expects an answer, or complete all required actions cleanly. ' +
      'If earlier API docs or responses were compressed or archived, use any available archive/retrieval tools if needed before answering.',
    customTools: [
      {
        name: 'execute_python',
        description: 'Execute Python code inside the AppWorld sandbox (`apis` is available globally). Print output to stdout to inspect results.',
        parameters: {
          type: 'object',
          properties: { code: { type: 'string', description: 'Python code to execute' } },
          required: ['code'],
        },
        async execute(args) {
          const res = await bridgeRouter.sendOp({ op: 'exec', code: String(args.code ?? '') });
          return { text: res.output || '(no stdout)', isError: !res.ok };
        },
      },
    ],
    episodeFn: async ({ runTurn, getCompactionStats }) => {
      if (!isChain) {
        const initInfo = singleInitInfo;
        const preload = await bridgeRouter.sendOp({
          op: 'exec',
          code: `import json\ndocs = {app: apis.api_docs.show_api_descriptions(app_name=app) for app in ${JSON.stringify(initInfo.allowed_apps)} if app != 'api_docs'}\nprint(json.dumps(docs, indent=2))`,
        });

        const r1 = await runTurn({
          turnNum: 1,
          phaseName: 'after-R1',
          userText:
            `Supervisor: ${JSON.stringify(initInfo.supervisor)}\n` +
            `Allowed Apps: ${initInfo.allowed_apps.join(', ')}\n` +
            `API Catalog:\n${preload.output}\n\n` +
            `Task Instruction: ${initInfo.instruction}\n\n` +
            `Use \`execute_python\` step-by-step to inspect full API docs/parameters, fetch paginated records, perform the required actions, and finish by calling \`apis.supervisor.complete_task(answer=...)\` (if an answer is needed) or replying DONE.`,
          append: true,
          maxSteps: 18,
          enableHistoryTools: true,
          autoCompactBeforeStep: true,
        });

        await runTurn({
          turnNum: 2,
          phaseName: 'after-R2',
          userText: 'Confirm whether `apis.supervisor.complete_task` has been called and summarize the final result in 1 sentence.',
          append: true,
          maxSteps: 3,
          enableHistoryTools: true,
          autoCompactBeforeStep: true,
        });

        const ev = await bridgeRouter.sendOp({ op: 'eval' });
        const passed = ev.success ? 1 : 0;
        const partialCredit = (ev.total ?? 0) > 0
          ? { passed: ev.pass_count, total: ev.total, pct: Math.round((ev.pass_count / ev.total) * 10000) / 100 }
          : null;

        return {
          passed,
          total: 1,
          accuracyPct: passed * 100,
          partialCredit,
          details: {
            instruction: initInfo.instruction,
            tgcSuccess: ev.success,
            sgcPassCount: ev.pass_count,
            sgcFailCount: ev.fail_count,
            sgcTotal: ev.total,
            finalSnippet: r1.text.slice(0, 300),
          },
        };
      }

      // Multi-task AppWorld continuous shift
      const subTasks = [];
      let aggPassCount = 0;
      let aggTotalChecks = 0;

      for (let idx = 0; idx < subTaskIds.length; idx++) {
        const subId = subTaskIds[idx];
        const b = startAppWorldSubBridge(subId, idx);
        const initInfo = await b.nextLine();
        const preload = await bridgeRouter.sendOp({
          op: 'exec',
          code: `import json\ndocs = {app: apis.api_docs.show_api_descriptions(app_name=app) for app in ${JSON.stringify(initInfo.allowed_apps)} if app != 'api_docs'}\nprint(json.dumps(docs, indent=2))`,
        });

        const preStats = getCompactionStats?.() ?? { compactionCount: 0, wireDropCount: 0, compactionTriggered: false };
        const turnBase = idx * 2 + 1;

        const r1 = await runTurn({
          turnNum: turnBase,
          phaseName: 'after-R1',
          userText:
            `[Continuous AppWorld Shift — Task ${idx + 1}/${subTaskIds.length} (${subId})]\n` +
            `Fresh isolated AppWorld sandbox is active for this task.\n` +
            `Supervisor: ${JSON.stringify(initInfo.supervisor)}\n` +
            `Allowed Apps: ${initInfo.allowed_apps.join(', ')}\n` +
            `API Catalog:\n${preload.output}\n\n` +
            `Task Instruction: ${initInfo.instruction}\n\n` +
            `Use \`execute_python\` step-by-step to inspect full API docs/parameters, fetch paginated records, perform the required actions, and finish by calling \`apis.supervisor.complete_task(answer=...)\` (if an answer is needed) or replying DONE.`,
          append: true,
          maxSteps: 18,
          enableHistoryTools: true,
          autoCompactBeforeStep: true,
        });

        await runTurn({
          turnNum: turnBase + 1,
          phaseName: 'after-R2',
          userText: `Confirm whether \`apis.supervisor.complete_task\` has been called for task ${subId} and summarize the final result in 1 sentence.`,
          append: true,
          maxSteps: 3,
          enableHistoryTools: true,
          autoCompactBeforeStep: true,
        });

        const ev = await bridgeRouter.sendOp({ op: 'eval' });
        const postStats = getCompactionStats?.() ?? { compactionCount: 0, wireDropCount: 0, compactionTriggered: false };
        bridgeRouter.killCurrent();

        const passed = ev.success ? 1 : 0;
        const partialCredit = (ev.total ?? 0) > 0
          ? { passed: ev.pass_count, total: ev.total, pct: Math.round((ev.pass_count / ev.total) * 10000) / 100 }
          : null;
        if (partialCredit) {
          aggPassCount += ev.pass_count;
          aggTotalChecks += ev.total;
        }
        const compactionTriggered =
          postStats.compactionCount > preStats.compactionCount ||
          postStats.wireDropCount > preStats.wireDropCount;

        subTasks.push({
          taskId: subId,
          instruction: initInfo.instruction,
          tgcSuccess: ev.success,
          passed,
          total: 1,
          accuracyPct: passed * 100,
          partialCredit,
          sgcPassCount: ev.pass_count,
          sgcFailCount: ev.fail_count,
          sgcTotal: ev.total,
          compactionTriggered,
          compactedBeforeTask: Boolean(preStats.compactionTriggered),
          compactionCountAfter: postStats.compactionCount,
          finalSnippet: r1.text.slice(0, 240),
        });
      }

      const passedCount = subTasks.reduce((s, x) => s + x.passed, 0);
      const totalCount = subTasks.length;
      const accuracyPct = totalCount > 0 ? Math.round((passedCount / totalCount) * 10000) / 100 : 0;
      const partialCredit = aggTotalChecks > 0
        ? { passed: aggPassCount, total: aggTotalChecks, pct: Math.round((aggPassCount / aggTotalChecks) * 10000) / 100 }
        : null;

      return {
        passed: passedCount,
        total: totalCount,
        accuracyPct,
        partialCredit,
        details: {
          isChain: true,
          subTaskCount: totalCount,
          passedCount,
          subTasks,
        },
      };
    },
  });

  printWorkerSummary(rec);
} finally {
  bridgeRouter.killCurrent();
}
