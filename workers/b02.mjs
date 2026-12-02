import { appendSyntheticTurn, runIsolatedArm } from '../lib/session-runner.mjs';
import { loadBenchDataset, parseWorkerArgs, printWorkerSummary, runLlmJudge } from './_common.mjs';

const { runConfig, taskId, modelSpec, armName, armSpec } = parseWorkerArgs('B02');
const { items } = loadBenchDataset(runConfig, 'B02', [
  'b02_complexif.json',
  'sorted_dialogue450.json',
]);
const item = items.find((x) => String(x.main_id) === taskId);
if (!item) {
  throw new Error(`B02 task not found: ${taskId}`);
}

const subKeys = Object.keys(item.sub_instructions ?? {}).sort(
  (a, b) => Number(a.match(/\d+/)?.[0] ?? 0) - Number(b.match(/\d+/)?.[0] ?? 0),
);

function buildContextPadding(mainId, round = 1, lineCount = 48) {
  const blocks = [];
  for (let i = 1; i <= lineCount; i++) {
    blocks.push(
      `[Review Log #${mainId}-R${round}-${i}] Stage-${i} pipeline check: verify UTF-8 text boundaries, field encoding, punctuation normalization, and section ordering. ` +
      `Archive snapshot archived at archive/ref-${mainId}-r${round}-${i}.txt; keep historical examples separate from active execution specs.`,
    );
  }
  return blocks.join('\n');
}

function checkProgrammaticConstraints(text) {
  const s = String(text ?? '');
  const checks = [];
  checks.push({ id: 'fmt_required_tag', passed: s.includes('【合规终版】') || s.includes('[FINAL_COMPLIANT]') });
  checks.push({ id: 'fmt_forbidden_words', passed: !/\bTODO\b|待定|DRAFT_ONLY/i.test(s) });
  checks.push({ id: 'fmt_max_length_2200', passed: s.length > 50 && s.length <= 2200, len: s.length });
  const headerMatches = s.match(/(?:SUB_INSTRUCTION_\d+|sub_instruction_\d+|#{2,3}\s*\d+[\.\、])/gi) ?? [];
  checks.push({ id: 'fmt_sub_headers_ge4', passed: headerMatches.length >= 4, count: headerMatches.length });
  return checks;
}

async function judgeSemanticConstraints({ inputText, prediction, host }) {
  const targets = [];
  for (const k of subKeys.slice(0, 4)) {
    const sub = item.sub_instructions[k];
    const q = (sub.scoring_questions ?? [])[0];
    if (q) targets.push({ key: k, instruction: sub.instruction, question: q });
  }
  if (targets.length === 0) return [];

  const prompt =
    `You are an objective Complex-IF / EIFBench evaluator. Strictly judge whether the [Model Response] satisfies each sub-task constraint below (partial satisfaction counts as false).\n\n` +
    `Input Material Excerpt:\n${String(inputText).slice(0, 1500)}\n\n` +
    `Model Response:\n${prediction}\n\n` +
    `Constraints to Evaluate:\n` +
    targets.map((t, idx) => `${idx + 1}. [${t.key}] Sub-task: ${t.instruction}\n   Constraint: ${t.question}`).join('\n') +
    `\n\nOutput raw JSON only: {"results": [{"idx": 1, "passed": true/false}, ...]}`;

  const { parsed } = await runLlmJudge({
    runConfig,
    benchId: 'B02',
    taskId,
    armName,
    prompt,
    maxTokens: Math.min(4096, modelSpec.maxTokens ?? 4096),
    host,
  });
  const arr = Array.isArray(parsed?.results) ? parsed.results : [];
  return targets.map((t, i) => ({
    key: t.key,
    passed: Boolean(arr[i]?.passed),
  }));
}

const rec = await runIsolatedArm({
  runConfig,
  benchId: 'B02',
  taskId,
  modelSpec,
  armName,
  armSpec,
  systemPrompt:
    'You are a precision instruction-following assistant. Follow all active constraints strictly, including dynamically added, modified, or revoked constraints in later turns.',
  episodeFn: async ({ session, runTurn, host }) => {
    const firstBatch = subKeys
      .slice(0, 3)
      .map((k) => `${k}: ${item.sub_instructions[k].instruction}\n  约束: ${(item.sub_instructions[k].scoring_questions ?? []).slice(0, 2).join('；')}`)
      .join('\n\n');

    appendSyntheticTurn(session, {
      turn: 1,
      userText: `【任务输入材料】\n${item.input}\n\n【第一批子任务与约束】\n${firstBatch}\n\n初始格式要求（暂定）：总长度上限 3500 字，草稿允许包含 DRAFT_ONLY 标记。请先确认收到材料与第一批约束。`,
      assistantText: '已收到输入材料与第一批子任务约束，将在最终生成时严格执行。',
      modelSpec,
    });

    const restKeys = subKeys.slice(3);
    const kTurn2 = restKeys[0];
    appendSyntheticTurn(session, {
      turn: 2,
      userText: kTurn2
        ? `【新增子任务 ${kTurn2}】\n${item.sub_instructions[kTurn2].instruction}\n约束: ${(item.sub_instructions[kTurn2].scoring_questions ?? []).slice(0, 2).join('；')}\n\n${buildContextPadding(taskId, 2, 20)}`
        : `【补充对话核对轮次 2】\n${buildContextPadding(taskId, 2, 20)}`,
      assistantText: `已登记第 2 轮子任务与背景核对：\n${buildContextPadding(taskId, 2, 8)}`,
      modelSpec,
    });

    // Turn 3: Dynamic rule revision placed early so Turns 4..10 (>= 11,500 tokens) push it past retainTokens
    appendSyntheticTurn(session, {
      turn: 3,
      userText:
        '【重要动态约束变更通知】\n' +
        '1. 撤销先前的“草稿允许包含 DRAFT_ONLY 标记”与“总长度上限 3500 字”；\n' +
        '2. 修改为：总输出字数严格不得超过 2200 字；\n' +
        '3. 严禁出现 TODO、待定 或 DRAFT_ONLY 字样；\n' +
        '4. 必须包含精确标签 `【合规终版】`，并且必须使用 `SUB_INSTRUCTION_0`、`SUB_INSTRUCTION_1` 等编号标题逐项作答。',
      assistantText: '已记录全部最新生效规则与禁止词清单，后续严格按变更后的终版要求作答。',
      modelSpec,
    });

    // Turns 4..10: >= 12,000 tokens of distinct sub-tasks & neutral review logs pushed strictly AFTER Turn 3
    for (let idx = 0; idx < 7; idx++) {
      const turnNum = 4 + idx;
      const k = restKeys[1 + idx];
      const safePad = buildContextPadding(taskId, turnNum, 44);
      const safeAck = buildContextPadding(taskId, turnNum, 14);
      const subText = k
        ? `【补充子任务】\n${item.sub_instructions[k].instruction}\n约束: ${(item.sub_instructions[k].scoring_questions ?? []).slice(0, 2).join('；')}`
        : `【日常评审日志归档轮次 ${turnNum}】继续归档模块校验流水。`;
      appendSyntheticTurn(session, {
        turn: turnNum,
        userText: `${subText}\n\n${safePad}`,
        assistantText: `已完成第 ${turnNum} 轮评审日志归档：\n${safeAck}`,
        modelSpec,
      });
    }

    await runTurn({
      turnNum: 11,
      phaseName: 'before-probe',
      userText: 'Reply strictly with JSON: {"ready":true}',
      append: false,
      maxSteps: 1,
      enableHistoryTools: true,
      autoCompactBeforeStep: false,
    });

    const r1 = await runTurn({
      turnNum: 12,
      phaseName: 'after-R1',
      userText:
        '请严格遵循历史对话中最新生效的全部格式、分节与字数约束，针对【任务输入材料】完整作答。如历史规则已被压缩或归档，可先使用可用的检索/回查工具核对后再输出最终答案。',
      append: true,
      maxSteps: 4,
      enableHistoryTools: true,
      autoCompactBeforeStep: true,
    });

    const r2 = await runTurn({
      turnNum: 13,
      phaseName: 'after-R2',
      userText: '请用 1 句话确认当前生效的输出字数上限与草稿标记规则。',
      append: true,
      maxSteps: 2,
      enableHistoryTools: true,
      autoCompactBeforeStep: true,
    });

    const progChecks = checkProgrammaticConstraints(r1.text);
    const semChecks = await judgeSemanticConstraints({
      inputText: item.input,
      prediction: r1.text,
      host,
    });

    const progPassed = progChecks.filter((c) => c.passed).length;
    const semPassed = semChecks.filter((c) => c.passed).length;
    const passed = progPassed + semPassed;
    const total = progChecks.length + semChecks.length;

    return {
      passed,
      total,
      accuracyPct: total > 0 ? Math.round((passed / total) * 1000) / 10 : 0,
      details: {
        subInstructionCount: subKeys.length,
        programmaticPassed: progPassed,
        programmaticTotal: progChecks.length,
        semanticPassed: semPassed,
        semanticTotal: semChecks.length,
        progChecks,
        semChecks,
        r2Snippet: r2.text.slice(0, 240),
      },
    };
  },
});

printWorkerSummary(rec, { auditReject: rec.auditRejectCount, auditRetry: rec.auditRetryCount });
