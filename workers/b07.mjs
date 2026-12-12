import { randomUUID } from 'node:crypto';
import path from 'node:path';
import {
  createDynamicDockerWorkspaceTools,
  dockerExecAsync,
  parseMochaTargetedResults,
  prepareAndApplyTestPatch,
  sanitizeContainerName,
  startContainer,
  stopContainer,
} from '../lib/docker-agent.mjs';
import { parseChainTaskId, resolveB07DockerImage } from '../lib/dataset-utils.mjs';
import { runIsolatedArm } from '../lib/session-runner.mjs';
import { loadBenchDataset, parseWorkerArgs, printWorkerSummary } from './_common.mjs';

const { runConfig, taskId, modelSpec, armName, armSpec } = parseWorkerArgs('B07');
const { isChain, subTaskIds } = parseChainTaskId(taskId);
const { items } = loadBenchDataset(runConfig, 'B07', [
  'b07_multi_swebench_mini.json',
  'multi_swebench_mini.json',
], subTaskIds);

const subItems = subTaskIds.map((subId) => {
  const found = items.find((x) => String(x.instance_id) === subId);
  if (!found) {
    throw new Error(`B07 instance not found: ${subId}`);
  }
  return found;
});

function formatB07LangLabel(language) {
  return language === 'ts' ? 'TypeScript/React' : language === 'go' ? 'Go' : 'Rust';
}

function countSkeletonStubMetrics(session) {
  let stubCount = 0;
  let skeletonHits = 0;
  for (const seq of session.surface.nodes) {
    const s = JSON.stringify(session.eventAt(seq)?.data ?? '');
    if (/persisted-output|observation-mask|compaction-archived|Tool result archived/i.test(s)) {
      stubCount += 1;
      if (/export |function |interface |struct |impl |func |class |declarations|outline/i.test(s)) skeletonHits += 1;
    }
  }
  return { stubCount, skeletonHits };
}

async function prepareCleanB07Container({ containerName, item }) {
  const dockerImage = resolveB07DockerImage(item);
  const repoDir = `/home/${item.repo}`;
  startContainer({ image: dockerImage, name: containerName, workdir: repoDir, entrypointOverride: true });
  await dockerExecAsync(
    containerName,
    'rm -f /home/fix.patch /home/fix-run.sh /home/test.patch /home/test-run.sh /home/prepare.sh /home/run.sh',
    { timeoutMs: 15000, workdir: repoDir },
  );
  const baseCommitRes = await dockerExecAsync(containerName, 'git rev-parse HEAD', { timeoutMs: 15000, workdir: repoDir });
  const baseCommit = baseCommitRes.output.trim() || item.base_commit || 'HEAD';
  return { repoDir, baseCommit };
}

async function gradeB07Container({ containerName, repoDir, baseCommit, item, runConfig }) {
  const diffRes = await dockerExecAsync(containerName, `git diff --stat ${baseCommit}`, { timeoutMs: 30000, workdir: repoDir });
  const { applyRes, allTestFiles } = await prepareAndApplyTestPatch({
    containerName,
    workdir: repoDir,
    baseCommit,
    testPatch: item.test_patch ?? '',
    patchDest: '/tmp/mswe_test.patch',
    scratchDir: path.join(runConfig.outDir, 'scratch'),
  });

  let evalCmd = '';
  if (item.language === 'go') {
    evalCmd = 'go test -vet=off -v -count=1 ./...';
  } else if (item.language === 'rust') {
    evalCmd = 'cargo test';
  } else {
    const targets = allTestFiles.filter((f) => /\.test\.(js|ts|tsx|jsx)$/.test(f));
    const targetArg = targets.length > 0 ? targets.map((f) => `'${f}'`).join(' ') : '';
    evalCmd = `yarn run test:unit ${targetArg} --reporter json --exit`;
  }

  const evalRes = await dockerExecAsync(containerName, evalCmd, { timeoutMs: 240000, workdir: repoDir, maxChars: 4000000 });
  const f2pKeys = Object.keys(item.f2p_tests ?? {});
  const p2pKeys = Object.keys(item.p2p_tests ?? {});
  let resolved = 0;
  let f2pUnmatched = [];
  let f2pMatched = 0;
  const f2pTotal = f2pKeys.length;
  let p2pUnmatched = [];
  let p2pMatched = 0;
  const p2pTotal = p2pKeys.length;

  if (applyRes.exitCode === 0) {
    const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (item.language === 'go') {
      f2pUnmatched = f2pKeys.filter((k) => !new RegExp(`--- PASS:\\s+${escapeRe(k)}(?:\\s|\\(|$)`).test(evalRes.output));
      p2pUnmatched = p2pKeys.filter((k) => !new RegExp(`--- PASS:\\s+${escapeRe(k)}(?:\\s|\\(|$)`).test(evalRes.output));
      f2pMatched = f2pTotal - f2pUnmatched.length;
      p2pMatched = p2pTotal - p2pUnmatched.length;
      resolved = evalRes.exitCode === 0 && f2pTotal > 0 && f2pUnmatched.length === 0 && p2pUnmatched.length === 0 ? 1 : 0;
    } else if (item.language === 'rust') {
      f2pUnmatched = f2pKeys.filter((k) => !new RegExp(`test .*${escapeRe(k)}.* \\.\\.\\. ok`).test(evalRes.output));
      p2pUnmatched = p2pKeys.filter((k) => !new RegExp(`test .*${escapeRe(k)}.* \\.\\.\\. ok`).test(evalRes.output));
      f2pMatched = f2pTotal - f2pUnmatched.length;
      p2pMatched = p2pTotal - p2pUnmatched.length;
      resolved = f2pTotal > 0 && f2pUnmatched.length === 0 && p2pUnmatched.length === 0 ? 1 : 0;
    } else {
      const mochaRes = parseMochaTargetedResults(evalRes.output, f2pKeys, p2pKeys, evalRes.exitCode);
      resolved = mochaRes.resolved;
      f2pMatched = mochaRes.f2pMatched;
      f2pUnmatched = mochaRes.f2pUnmatched;
      p2pMatched = mochaRes.p2pMatched;
      p2pUnmatched = mochaRes.p2pUnmatched;
    }
  } else {
    f2pUnmatched = [...f2pKeys];
    p2pUnmatched = [...p2pKeys];
  }

  const subTotal = f2pTotal + p2pTotal;
  const subPassed = f2pMatched + p2pMatched;
  const partialCredit = subTotal > 0
    ? { passed: subPassed, total: subTotal, pct: Math.round((subPassed / subTotal) * 10000) / 100 }
    : null;

  return {
    resolved,
    partialCredit,
    evalCmd,
    testPatchApplyExit: applyRes.exitCode,
    testPatchApplyOutput: applyRes.output.slice(0, 600),
    evalExitCode: evalRes.exitCode,
    f2pMatched,
    f2pTotal,
    f2pUnmatched,
    p2pMatched,
    p2pTotal,
    p2pUnmatchedCount: p2pUnmatched.length,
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
    activeContainerName = sanitizeContainerName(`acb-b07-${item.instance_id}-${modelSpec.id}-${armName}-${rand}`);
    const { repoDir, baseCommit } = await prepareCleanB07Container({ containerName: activeContainerName, item });
    workspace.switchTarget({
      container: activeContainerName,
      workdir: repoDir,
      deadlineMs: Date.now() + 15 * 60 * 1000,
    });
    singleMeta = { item, repoDir, baseCommit, langLabel: formatB07LangLabel(item.language) };
  }

  const systemPrompt = !isChain
    ? (
        `You are an expert ${singleMeta.langLabel} software engineer working in ${singleMeta.repoDir} inside an isolated Linux Docker container. ` +
        `Use read_file and bash to inspect source files, implement a clean fix, and run the project's tests. ` +
        'If earlier details were compressed or archived, use any available archive/retrieval tools if needed before answering.'
      )
    : (
        'You are an expert polyglot software engineer (Rust, Go, TypeScript/React) completing a continuous multi-issue engineering shift. ' +
        'Each issue runs inside its own fresh isolated Linux Docker container rooted at `/home/<repo>` as specified in that issue prompt, with zero file carryover between issues. ' +
        'Use read_file and bash to inspect source files, implement clean fixes, and run each repository\'s tests. ' +
        'If earlier context or tool outputs were compressed or archived, use any available archive/retrieval tools if needed.'
      );

  const rec = await runIsolatedArm({
    runConfig,
    benchId: 'B07',
    taskId,
    modelSpec,
    armName,
    armSpec,
    systemPrompt,
    customTools: workspace.tools,
    episodeFn: async ({ session, runTurn, getCompactionStats }) => {
      if (!isChain) {
        const { item, repoDir, baseCommit, langLabel } = singleMeta;
        const issueTitle = item.title || item.instance_id;
        const issueBody = item.body || '(No additional body text; inspect resolved issues / problem context if present.)';

        await runTurn({
          turnNum: 1,
          phaseName: 'after-R1',
          userText:
            `Resolve the following ${langLabel} GitHub issue in \`${item.org}/${item.repo}\` (${item.instance_id}, workspace: ${repoDir}, step limit: 38, timeout: 15m).\n\n` +
            `### Title\n${issueTitle}\n\n` +
            `### Description\n${issueBody}\n\n` +
            `Inspect the repository, locate the relevant declarations and implementation files, implement a complete fix, and verify compilation and unit tests cleanly.`,
          append: true,
          maxSteps: 38,
          enableHistoryTools: true,
          autoCompactBeforeStep: true,
        });

        const r2 = await runTurn({
          turnNum: 2,
          phaseName: 'after-R2',
          userText: `Summarize in 1 short sentence the files you modified in ${repoDir} and whether tests compiled/passed.`,
          append: true,
          maxSteps: 2,
          enableHistoryTools: true,
          autoCompactBeforeStep: true,
        });

        const g = await gradeB07Container({
          containerName: activeContainerName,
          repoDir,
          baseCommit,
          item,
          runConfig,
        });
        const stats = workspace.getStats();
        const { stubCount, skeletonHits } = countSkeletonStubMetrics(session);

        return {
          passed: g.resolved,
          total: 1,
          accuracyPct: g.resolved * 100,
          partialCredit: g.partialCredit,
          details: {
            language: item.language,
            repo: `${item.org}/${item.repo}`,
            evalCmd: g.evalCmd,
            testPatchApplyExit: g.testPatchApplyExit,
            testPatchApplyOutput: g.testPatchApplyOutput,
            evalExitCode: g.evalExitCode,
            f2pMatched: g.f2pMatched,
            f2pTotal: g.f2pTotal,
            f2pUnmatched: g.f2pUnmatched,
            p2pMatched: g.p2pMatched,
            p2pTotal: g.p2pTotal,
            p2pUnmatchedCount: g.p2pUnmatchedCount,
            diffStat: g.diffStat,
            evalTail: g.evalTail,
            repeatedFileReads: stats.repeatedFileReads,
            uniqueFilesRead: stats.uniqueFilesRead,
            toolPreviewStubCount: stubCount,
            skeletonHits,
            r2Snippet: r2.text.slice(0, 250),
          },
        };
      }

      // Multi-issue polyglot continuous coding shift
      const subTasks = [];
      let aggPassedSub = 0;
      let aggTotalSub = 0;

      for (let idx = 0; idx < subItems.length; idx++) {
        const item = subItems[idx];
        const langLabel = formatB07LangLabel(item.language);
        safeStopActiveContainer();
        activeContainerName = sanitizeContainerName(`acb-b07-c${idx}-${item.instance_id}-${modelSpec.id}-${armName}-${rand}`);
        const { repoDir, baseCommit } = await prepareCleanB07Container({ containerName: activeContainerName, item });
        workspace.switchTarget({
          container: activeContainerName,
          workdir: repoDir,
          deadlineMs: Date.now() + 15 * 60 * 1000,
        });

        const issueTitle = item.title || item.instance_id;
        const issueBody = item.body || '(No additional body text; inspect resolved issues / problem context if present.)';
        const preStats = getCompactionStats?.() ?? { compactionCount: 0, wireDropCount: 0, compactionTriggered: false };
        const turnBase = idx * 2 + 1;

        await runTurn({
          turnNum: turnBase,
          phaseName: 'after-R1',
          userText:
            `[Continuous Polyglot Coding Shift — Issue ${idx + 1}/${subItems.length}]\n` +
            `Fresh isolated container for ${langLabel} repository \`${item.org}/${item.repo}\` (${item.instance_id}, workspace: ${repoDir}, step limit: 38, timeout: 15m).\n\n` +
            `### Title\n${issueTitle}\n\n` +
            `### Description\n${issueBody}\n\n` +
            `Inspect the repository at ${repoDir}, locate the relevant declarations and implementation files, implement a complete fix, and verify compilation and unit tests cleanly.`,
          append: true,
          maxSteps: 38,
          enableHistoryTools: true,
          autoCompactBeforeStep: true,
        });

        const r2 = await runTurn({
          turnNum: turnBase + 1,
          phaseName: 'after-R2',
          userText: `Summarize in 1 short sentence the files you modified in ${repoDir} for ${item.instance_id} and whether tests compiled/passed.`,
          append: true,
          maxSteps: 2,
          enableHistoryTools: true,
          autoCompactBeforeStep: true,
        });

        const g = await gradeB07Container({
          containerName: activeContainerName,
          repoDir,
          baseCommit,
          item,
          runConfig,
        });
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
          language: item.language,
          repo: `${item.org}/${item.repo}`,
          resolved: g.resolved,
          passed: g.resolved,
          total: 1,
          accuracyPct: g.resolved * 100,
          partialCredit: g.partialCredit,
          compactionTriggered,
          compactedBeforeIssue: Boolean(preStats.compactionTriggered),
          compactionCountAfter: postStats.compactionCount,
          evalCmd: g.evalCmd,
          testPatchApplyExit: g.testPatchApplyExit,
          evalExitCode: g.evalExitCode,
          f2pMatched: g.f2pMatched,
          f2pTotal: g.f2pTotal,
          f2pUnmatched: g.f2pUnmatched,
          p2pMatched: g.p2pMatched,
          p2pTotal: g.p2pTotal,
          p2pUnmatchedCount: g.p2pUnmatchedCount,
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
      const { stubCount, skeletonHits } = countSkeletonStubMetrics(session);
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
          skeletonHits,
          subTasks,
        },
      };
    },
  });

  printWorkerSummary(rec, { skelHits: rec.details?.skeletonHits ?? 0 });
} finally {
  safeStopActiveContainer();
}
