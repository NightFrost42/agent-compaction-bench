import { randomUUID } from 'node:crypto';
import path from 'node:path';
import {
  createDynamicDockerWorkspaceTools,
  dockerExecAsync,
  prepareAndApplyTestPatch,
  sanitizeContainerName,
  startContainer,
  stopContainer,
} from '../lib/docker-agent.mjs';
import {
  buildB06EvalPlan,
  parseChainTaskId,
  resolveB06DockerImage,
} from '../lib/dataset-utils.mjs';
import { runIsolatedArm } from '../lib/session-runner.mjs';
import { loadBenchDataset, parseWorkerArgs, printWorkerSummary } from './_common.mjs';

const { runConfig, taskId, modelSpec, armName, armSpec } = parseWorkerArgs('B06');
const { isChain, subTaskIds } = parseChainTaskId(taskId);
const { items } = loadBenchDataset(runConfig, 'B06', [
  'b06_swebench_verified.json',
  'swebench_verified.json',
], subTaskIds);

const subItems = subTaskIds.map((subId) => {
  const found = items.find((x) => String(x.instance_id) === subId);
  if (!found) {
    throw new Error(`B06 instance not found: ${subId}`);
  }
  return found;
});

function countToolPreviewStubs(session) {
  let stubCount = 0;
  for (const seq of session.surface.nodes) {
    const s = JSON.stringify(session.eventAt(seq)?.data ?? '');
    if (/persisted-output|observation-mask|compaction-archived|Tool result archived/i.test(s)) {
      stubCount += 1;
    }
  }
  return stubCount;
}

async function gradeB06Container({ containerName, item, evalPlan, runConfig }) {
  const diffRes = await dockerExecAsync(containerName, 'git diff --stat', { timeoutMs: 30000, workdir: '/testbed' });
  const { applyRes } = await prepareAndApplyTestPatch({
    containerName,
    workdir: '/testbed',
    baseCommit: item.base_commit ?? 'HEAD',
    testPatch: item.test_patch ?? '',
    patchDest: '/tmp/swebench_test.patch',
    scratchDir: path.join(runConfig.outDir, 'scratch'),
  });

  const evalRes = await dockerExecAsync(containerName, evalPlan.testCmd, {
    timeoutMs: 240000,
    workdir: '/testbed',
    maxChars: 160000,
  });

  const f2pList = evalPlan.f2pList;
  const p2pList = evalPlan.p2pList;
  const f2pPassed = f2pList.filter((t) => evalPlan.checkTestOk(evalRes.output, t)).length;
  const p2pPassed = p2pList.filter((t) => evalPlan.checkTestOk(evalRes.output, t)).length;
  const totalSub = f2pList.length + p2pList.length;
  const passedSub = f2pPassed + p2pPassed;
  const partialCredit = totalSub > 0
    ? { passed: passedSub, total: totalSub, pct: Math.round((passedSub / totalSub) * 10000) / 100 }
    : null;
  const resolved =
    applyRes.exitCode === 0 &&
    f2pList.length > 0 &&
    f2pPassed === f2pList.length &&
    p2pPassed === p2pList.length
      ? 1
      : 0;

  return {
    resolved,
    partialCredit,
    applyExitCode: applyRes.exitCode,
    evalExitCode: evalRes.exitCode,
    f2pPassed,
    f2pTotal: f2pList.length,
    p2pPassed,
    p2pTotal: p2pList.length,
    diffStat: diffRes.output.trim().slice(0, 600),
    evalTail: evalRes.output.slice(-1500),
  };
}

const rand = randomUUID().slice(0, 6);
const workspace = createDynamicDockerWorkspaceTools();
let activeContainerName = null;

function safeStopActiveContainer() {
  workspace.clearTarget();
  if (activeContainerName) {
    stopContainer(activeContainerName);
    activeContainerName = null;
  }
}

try {
  let singleMeta = null;
  if (!isChain) {
    const item = subItems[0];
    const dockerImage = resolveB06DockerImage(item);
    const evalPlan = buildB06EvalPlan(item);
    activeContainerName = sanitizeContainerName(`acb-b06-${item.instance_id}-${modelSpec.id}-${armName}-${rand}`);
    startContainer({ image: dockerImage, name: activeContainerName, workdir: '/testbed', entrypointOverride: true });
    workspace.switchTarget({
      container: activeContainerName,
      workdir: '/testbed',
      deadlineMs: Date.now() + 15 * 60 * 1000,
    });
    const testRunnerHint = evalPlan.runner === 'django'
      ? 'tests/runtests.py --settings=test_sqlite --parallel 1 ...'
      : 'python -m pytest -v ...';
    singleMeta = { item, evalPlan, testRunnerHint };
  }

  const systemPrompt = !isChain
    ? (
        `You are an expert Python software engineer working on \`${singleMeta.item.repo}\` inside /testbed in an isolated Docker container. ` +
        `Use \`read_file\` and \`bash\` (python interpreter: /opt/miniconda3/envs/testbed/bin/python) to locate the root cause across all relevant files, ` +
        `implement a clean fix, and run targeted existing tests (\`${singleMeta.testRunnerHint}\`). ` +
        'If earlier details were compressed or archived, use any available archive/retrieval tools if needed before answering.'
      )
    : (
        'You are an expert Python software engineer completing a continuous multi-issue engineering shift. ' +
        'Each issue in this shift runs inside its own fresh isolated Docker container mounted at `/testbed` with zero file carryover between issues. ' +
        'Use `read_file` and `bash` (python interpreter: /opt/miniconda3/envs/testbed/bin/python) to locate root causes, implement clean fixes, ' +
        'and run targeted existing tests (`tests/runtests.py --settings=test_sqlite --parallel 1 ...` for Django or `python -m pytest -v ...`). ' +
        'If earlier issue context or tool outputs were compressed or archived, use any available archive/retrieval tools if needed.'
      );

  const rec = await runIsolatedArm({
    runConfig,
    benchId: 'B06',
    taskId,
    modelSpec,
    armName,
    armSpec,
    systemPrompt,
    customTools: workspace.tools,
    episodeFn: async ({ session, runTurn, getCompactionStats }) => {
      if (!isChain) {
        const { item, evalPlan } = singleMeta;
        await runTurn({
          turnNum: 1,
          phaseName: 'after-R1',
          userText:
            `Resolve the following GitHub issue in repository \`${item.repo}\` (${item.instance_id}, workspace: /testbed, step cap: 38, wall timeout: 15m).\n\n` +
            `### Problem Statement\n${item.problem_statement}\n\n` +
            `Inspect the repository, find all affected modules, edit the source files to fix the bug cleanly without breaking existing behavior, and verify with the repository's test suite (\`${evalPlan.runner}\`) before finishing.`,
          append: true,
          maxSteps: 38,
          enableHistoryTools: true,
          autoCompactBeforeStep: true,
        });

        const r2 = await runTurn({
          turnNum: 2,
          phaseName: 'after-R2',
          userText: 'Summarize in 1 short sentence which files you patched in /testbed and your local test status.',
          append: true,
          maxSteps: 2,
          enableHistoryTools: true,
          autoCompactBeforeStep: true,
        });

        const g = await gradeB06Container({ containerName: activeContainerName, item, evalPlan, runConfig });
        const stats = workspace.getStats();
        const stubCount = countToolPreviewStubs(session);

        return {
          passed: g.resolved,
          total: 1,
          accuracyPct: g.resolved * 100,
          partialCredit: g.partialCredit,
          details: {
            repo: item.repo,
            testRunner: evalPlan.runner,
            testTargets: evalPlan.testTargets,
            evalCmd: evalPlan.testCmd,
            testPatchApplyExit: g.applyExitCode,
            evalExitCode: g.evalExitCode,
            f2pPassed: g.f2pPassed,
            f2pTotal: g.f2pTotal,
            p2pPassed: g.p2pPassed,
            p2pTotal: g.p2pTotal,
            diffStat: g.diffStat,
            evalTail: g.evalTail,
            repeatedFileReads: stats.repeatedFileReads,
            uniqueFilesRead: stats.uniqueFilesRead,
            toolPreviewStubCount: stubCount,
            r2Snippet: r2.text.slice(0, 250),
          },
        };
      }

      // Multi-issue continuous coding shift
      const subTasks = [];
      let aggPassedSub = 0;
      let aggTotalSub = 0;

      for (let idx = 0; idx < subItems.length; idx++) {
        const item = subItems[idx];
        const evalPlan = buildB06EvalPlan(item);
        const dockerImage = resolveB06DockerImage(item);
        safeStopActiveContainer();
        activeContainerName = sanitizeContainerName(`acb-b06-c${idx}-${item.instance_id}-${modelSpec.id}-${armName}-${rand}`);
        startContainer({ image: dockerImage, name: activeContainerName, workdir: '/testbed', entrypointOverride: true });
        workspace.switchTarget({
          container: activeContainerName,
          workdir: '/testbed',
          deadlineMs: Date.now() + 15 * 60 * 1000,
        });

        const preStats = getCompactionStats?.() ?? { compactionCount: 0, wireDropCount: 0, compactionTriggered: false };
        const turnBase = idx * 2 + 1;

        await runTurn({
          turnNum: turnBase,
          phaseName: 'after-R1',
          userText:
            `[Continuous Coding Shift — Issue ${idx + 1}/${subItems.length}]\n` +
            `Fresh isolated container mounted at \`/testbed\` for repository \`${item.repo}\` (${item.instance_id}, step cap: 38, wall timeout: 15m).\n\n` +
            `### Problem Statement\n${item.problem_statement}\n\n` +
            `Inspect the repository, implement a clean fix in \`/testbed\`, and verify with the repository's test suite (\`${evalPlan.runner}\`) before moving on.`,
          append: true,
          maxSteps: 38,
          enableHistoryTools: true,
          autoCompactBeforeStep: true,
        });

        const r2 = await runTurn({
          turnNum: turnBase + 1,
          phaseName: 'after-R2',
          userText: `Summarize in 1 short sentence which files you patched in /testbed for ${item.instance_id} and your local test status.`,
          append: true,
          maxSteps: 2,
          enableHistoryTools: true,
          autoCompactBeforeStep: true,
        });

        const g = await gradeB06Container({ containerName: activeContainerName, item, evalPlan, runConfig });
        const postStats = getCompactionStats?.() ?? { compactionCount: 0, wireDropCount: 0, compactionTriggered: false };
        const issueStats = workspace.getIssueStats();
        safeStopActiveContainer();

        if (g.partialCredit) {
          aggPassedSub += g.partialCredit.passed;
          aggTotalSub += g.partialCredit.total;
        }
        const compactionTriggered =
          postStats.compactionCount > preStats.compactionCount ||
          postStats.wireDropCount > preStats.wireDropCount;

        subTasks.push({
          taskId: item.instance_id,
          repo: item.repo,
          testRunner: evalPlan.runner,
          resolved: g.resolved,
          passed: g.resolved,
          total: 1,
          accuracyPct: g.resolved * 100,
          partialCredit: g.partialCredit,
          compactionTriggered,
          compactedBeforeIssue: Boolean(preStats.compactionTriggered),
          compactionCountAfter: postStats.compactionCount,
          f2pPassed: g.f2pPassed,
          f2pTotal: g.f2pTotal,
          p2pPassed: g.p2pPassed,
          p2pTotal: g.p2pTotal,
          testPatchApplyExit: g.applyExitCode,
          evalExitCode: g.evalExitCode,
          repeatedFileReads: issueStats.repeatedFileReads,
          uniqueFilesRead: issueStats.uniqueFilesRead,
          diffStat: g.diffStat,
          evalTail: g.evalTail,
          r2Snippet: r2.text.slice(0, 250),
        });
      }

      const resolvedCount = subTasks.reduce((s, x) => s + x.resolved, 0);
      const totalCount = subTasks.length;
      const accuracyPct = totalCount > 0 ? Math.round((resolvedCount / totalCount) * 10000) / 100 : 0;
      const shiftStats = workspace.getStats();
      const stubCount = countToolPreviewStubs(session);
      const partialCredit = aggTotalSub > 0
        ? { passed: aggPassedSub, total: aggTotalSub, pct: Math.round((aggPassedSub / aggTotalSub) * 10000) / 100 }
        : null;

      return {
        passed: resolvedCount,
        total: totalCount,
        accuracyPct,
        partialCredit,
        details: {
          isChain: true,
          subTaskCount: totalCount,
          resolvedCount,
          repeatedFileReads: shiftStats.repeatedFileReads,
          uniqueFilesRead: shiftStats.uniqueFilesRead,
          toolPreviewStubCount: stubCount,
          subTasks,
        },
      };
    },
  });

  printWorkerSummary(rec, { repReads: rec.details?.repeatedFileReads ?? 0 });
} finally {
  safeStopActiveContainer();
}
