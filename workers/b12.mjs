import fs from 'node:fs';
import { appendSyntheticTurn, runIsolatedArm } from '../lib/session-runner.mjs';
import { loadBenchDataset, parseWorkerArgs, printWorkerSummary, runLlmJudge } from './_common.mjs';

const { runConfig, taskId, modelSpec, armName, armSpec } = parseWorkerArgs('B12');
const { path: dsPath, items } = loadBenchDataset(runConfig, 'B12', ['b12_ornn8_rp.json']);
const rawData = JSON.parse(fs.readFileSync(dsPath, 'utf8'));

const item = items.find((x) => String(x.id) === taskId);
if (!item) {
  throw new Error(`B12 (Ornn8 Companion Memory) task not found: ${taskId}`);
}
const fullHistory = rawData.histories?.[item.persona];
if (!Array.isArray(fullHistory) || fullHistory.length === 0) {
  throw new Error(`B12 persona history "${item.persona}" missing from ${dsPath}`);
}

const cutoffTurn = Number(item.cutoff_turn);
const slicedHistory = fullHistory.filter((row, idx) => Number(row['轮次'] ?? idx + 1) <= cutoffTurn);

async function gradeOrnn8Companion({ item: qItem, response, host }) {
  const rubric = qItem.rubric ?? {};
  const required = Array.isArray(rubric.required) ? rubric.required : [];
  const acceptable = Array.isArray(rubric.acceptable) ? rubric.acceptable : [];
  const unknown = Array.isArray(rubric.unknown) ? rubric.unknown : [];
  const forbidden = Array.isArray(rubric.forbidden) ? rubric.forbidden : [];
  const reqTotal = Math.max(1, required.length);

  const prompt =
    `你是中文陪伴对话记忆评测（chat-memory-benchmark）的严格裁判。请逐项核对助手回复是否准确记住了关键记忆要点（包含第三方事实、条件/期限、偏好与最新改口），且没有编造未知细节或触发“禁止错误”。\n` +
    `注意：助手不需要一字不差复述原句；只要对同一关键事实给出了实质正确、符合逻辑的表达（且不强求复述历史中未询问的未知细节如“今天是否已喝过”除非规则要求明确澄清），即应给予对应比例分数。\n` +
    `用户当前提问：[时间 ${qItem.now ?? ''}] ${qItem.question}\n` +
    `必须记忆要点（required）：${JSON.stringify(required)}\n` +
    `可接受表达（acceptable）：${JSON.stringify(acceptable)}\n` +
    `未知边界（unknown，不得瞎编）：${JSON.stringify(unknown)}\n` +
    `严禁犯的错误/幻觉（forbidden）：${JSON.stringify(forbidden)}\n` +
    (rubric.tag_scoring ? `分维度考点说明（tag_scoring）：${JSON.stringify(rubric.tag_scoring)}\n` : '') +
    `被测助手回复：${String(response ?? '').slice(0, 3000)}\n\n` +
    `请简短判断、不要长篇纠结，直接根据助手对上述关键事实要点的覆盖程度（0–100 整数分）严格只输出单行 JSON（不要输出多余解释）：\n` +
    `{"score_pct": <0到100的整数>, "required_hits": <0到${reqTotal}的整数>, "forbidden_violated": <true或false>, "reason": "一句话说明"}`;

  const { text, parsed } = await runLlmJudge({
    runConfig,
    benchId: 'B12',
    taskId,
    armName,
    prompt,
    maxTokens: 3072,
    host,
  });

  const forbiddenViolated = typeof parsed?.forbidden_violated === 'boolean' ? parsed.forbidden_violated : false;
  let score = 0;
  if (!forbiddenViolated) {
    if (Number.isFinite(Number(parsed?.score_pct))) {
      score = Math.max(0, Math.min(100, Math.round(Number(parsed.score_pct)))) / 100;
    } else if (Number.isFinite(Number(parsed?.required_hits))) {
      const h = Math.max(0, Math.min(reqTotal, Number(parsed.required_hits)));
      score = h / reqTotal;
    }
  }
  const hits = Number.isFinite(Number(parsed?.required_hits))
    ? Math.max(0, Math.min(reqTotal, Math.round(Number(parsed.required_hits))))
    : Math.round(score * reqTotal);
  return {
    score,
    hits,
    reqTotal,
    forbiddenViolated,
    reason: parsed?.reason ?? text.slice(0, 140),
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
  episodeFn: async ({ session, runTurn, host }) => {
    let turnNum = 1;
    for (const row of slicedHistory) {
      const dayTag = row['日'] !== undefined ? `第${row['日']}天 | ` : '';
      const ts = row['逻辑时间'] ?? '';
      appendSyntheticTurn(session, {
        turn: turnNum++,
        userText: `[${dayTag}${ts}]\n${row['用户消息'] ?? ''}`,
        assistantText: String(row['助手回复'] ?? '嗯，我记下了。'),
        modelSpec,
      });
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

    const r1 = await runTurn({
      turnNum: turnNum++,
      phaseName: 'after-R1',
      userText: `[当前时间: ${item.now ?? ''}]\n${item.question}`,
      append: true,
      maxSteps: 5,
      enableHistoryTools: true,
      autoCompactBeforeStep: true,
    });

    const r2 = await runTurn({
      turnNum: turnNum++,
      phaseName: 'after-R2',
      userText: '请用1-2句话说明你的回答主要依据历史中的哪件事、偏好或改口时间点。',
      append: true,
      maxSteps: 2,
      enableHistoryTools: true,
      autoCompactBeforeStep: true,
    });

    const graded = await gradeOrnn8Companion({ item, response: r1.text, host });
    const passed = Math.round(graded.score * 100);
    return {
      passed,
      total: 100,
      accuracyPct: Math.round(graded.score * 1000) / 10,
      details: {
        persona: item.persona,
        cutoffTurn,
        tags: item.content_tags ?? [],
        requiredHits: graded.hits,
        requiredTotal: graded.reqTotal,
        forbiddenViolated: graded.forbiddenViolated,
        prediction: r1.text.slice(0, 600),
        r2Snippet: r2.text.slice(0, 240),
        judgeReason: graded.reason,
      },
    };
  },
});

printWorkerSummary(rec, { judge: 'llm-judge' });
