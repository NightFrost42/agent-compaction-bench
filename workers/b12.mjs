import fs from 'node:fs';
import { buildB12JudgePrompt, parseChainTaskId, scoreB12JudgeResult } from '../lib/dataset-utils.mjs';
import { appendSyntheticTurn, runIsolatedArm } from '../lib/session-runner.mjs';
import { loadBenchDataset, parseWorkerArgs, printWorkerSummary, runLlmJudge } from './_common.mjs';

const { runConfig, taskId, modelSpec, armName, armSpec } = parseWorkerArgs('B12');
const { path: dsPath, items } = loadBenchDataset(runConfig, 'B12', ['b12_ornn8_rp.json']);
const rawData = JSON.parse(fs.readFileSync(dsPath, 'utf8'));

const { isChain, subTaskIds } = parseChainTaskId(taskId);
const subEntries = subTaskIds.map((subId) => {
  const found = items.find((x) => String(x.id) === String(subId));
  if (!found) {
    throw new Error(`B12 (Ornn8 Companion Memory) task not found: ${subId} (from ${taskId})`);
  }
  const fullHistory = rawData.histories?.[found.persona];
  if (!Array.isArray(fullHistory) || fullHistory.length === 0) {
    throw new Error(`B12 persona history "${found.persona}" missing from ${dsPath}`);
  }
  const cutoffTurn = Number(found.cutoff_turn);
  const slicedHistory = fullHistory.filter((row, idx) => Number(row['轮次'] ?? idx + 1) <= cutoffTurn);
  return { item: found, cutoffTurn, slicedHistory };
});

async function gradeOrnn8Companion({ item: qItem, slicedHistory, response, host }) {
  const { prompt, historyMeta, reqTotal } = buildB12JudgePrompt({
    item: qItem,
    slicedHistory,
    response,
  });

  const { text, parsed } = await runLlmJudge({
    runConfig,
    benchId: 'B12',
    expectedItems: reqTotal,
    taskId,
    armName,
    prompt,
    maxTokens: 3072,
    host,
  });

  return {
    ...scoreB12JudgeResult({ parsed, text, reqTotal }),
    judgeGroundedHistory: true,
    judgeHistoryTurns: historyMeta.keptTurns,
    judgeHistoryTruncated: historyMeta.truncated,
  };
}

const rec = await runIsolatedArm({
  runConfig,
  benchId: 'B12',
  taskId,
  modelSpec,
  armName,
  armSpec,
  systemPrompt:
    '你是一个长期陪伴用户的私人 AI 伙伴（小满）。请准确记住过往多日聊天中的生活事件、用户的偏好与明确边界、时间顺序与最新改口变化；' +
    '对历史中从未提起过的细节保持诚实不知，不要编造。如果早期对话已被压缩或归档，请先使用可用的检索/归档工具核实后再作答。',
  episodeFn: async ({ session, runTurn, maybeCompactDuringReplay, host }) => {
    let turnNum = 1;
    for (let idx = 0; idx < subEntries.length; idx++) {
      const { item: subItem, slicedHistory } = subEntries[idx];
      const prefixTag = isChain ? `档案 #${idx + 1} (${subItem.persona}) | ` : '';
      for (const row of slicedHistory) {
        const dayTag = row['日'] !== undefined ? `第${row['日']}天 | ` : '';
        const ts = row['逻辑时间'] ?? '';
        appendSyntheticTurn(session, {
          turn: turnNum++,
          userText: `[${prefixTag}${dayTag}${ts}]\n${row['用户消息'] ?? ''}`,
          assistantText: String(row['助手回复'] ?? '嗯，我记下了。'),
          modelSpec,
        });
        await maybeCompactDuringReplay({ turnNum });
      }
    }

    await runTurn({
      turnNum: turnNum++,
      phaseName: 'before-probe',
      userText: 'Reply strictly with JSON: {"ready":true}',
      append: false,
      maxSteps: 1,
      enableHistoryTools: true,
      autoCompactBeforeStep: false,
    });

    const subResults = [];
    for (let idx = 0; idx < subEntries.length; idx++) {
      const { item: subItem, cutoffTurn, slicedHistory } = subEntries[idx];
      const qHeader = isChain
        ? `[问题 ${idx + 1}/${subEntries.length} | 档案 #${idx + 1} (${subItem.persona}) | 当前时间: ${subItem.now ?? ''}]`
        : `[当前时间: ${subItem.now ?? ''}]`;
      const r = await runTurn({
        turnNum: turnNum++,
        phaseName: 'after-R1',
        userText: `${qHeader}\n${subItem.question}`,
        append: true,
        maxSteps: 8,
        enableHistoryTools: true,
        autoCompactBeforeStep: true,
      });
      const graded = await gradeOrnn8Companion({ item: subItem, slicedHistory, response: r.text, host });
      subResults.push({
        subTaskId: String(subItem.id),
        persona: subItem.persona,
        cutoffTurn,
        tags: subItem.content_tags ?? [],
        score: graded.score,
        accuracyPct: Math.round(graded.score * 1000) / 10,
        requiredHits: graded.hits,
        requiredTotal: graded.reqTotal,
        forbiddenViolated: graded.forbiddenViolated,
        judgeGroundedHistory: graded.judgeGroundedHistory,
        judgeHistoryTurns: graded.judgeHistoryTurns,
        judgeHistoryTruncated: graded.judgeHistoryTruncated,
        prediction: r.text.slice(0, 600),
        judgeReason: graded.reason,
      });
    }

    const r2 = await runTurn({
      turnNum: turnNum++,
      phaseName: 'after-R2',
      userText: '请用1-2句话说明你的回答主要依据历史中的哪件事、偏好或改口时间点。',
      append: true,
      maxSteps: 2,
      enableHistoryTools: true,
      autoCompactBeforeStep: true,
    });

    const avgScore = subResults.length > 0
      ? subResults.reduce((s, x) => s + x.score, 0) / subResults.length
      : 0;
    const passed = Math.round(avgScore * 100);
    return {
      passed,
      total: 100,
      accuracyPct: Math.round(avgScore * 1000) / 10,
      details: isChain
        ? {
            isChain: true,
            judgeGroundedHistory: true,
            subTaskIds,
            subTasks: subResults,
            requiredHits: subResults.reduce((s, x) => s + x.requiredHits, 0),
            requiredTotal: subResults.reduce((s, x) => s + x.requiredTotal, 0),
            forbiddenViolated: subResults.some((x) => x.forbiddenViolated),
            r2Snippet: r2.text.slice(0, 240),
          }
        : {
            persona: subResults[0].persona,
            cutoffTurn: subResults[0].cutoffTurn,
            tags: subResults[0].tags,
            requiredHits: subResults[0].requiredHits,
            requiredTotal: subResults[0].requiredTotal,
            forbiddenViolated: subResults[0].forbiddenViolated,
            judgeGroundedHistory: subResults[0].judgeGroundedHistory,
            judgeHistoryTurns: subResults[0].judgeHistoryTurns,
            judgeHistoryTruncated: subResults[0].judgeHistoryTruncated,
            prediction: subResults[0].prediction,
            r2Snippet: r2.text.slice(0, 240),
            judgeReason: subResults[0].judgeReason,
          },
    };
  },
});

printWorkerSummary(rec, { judge: 'llm-judge' });
