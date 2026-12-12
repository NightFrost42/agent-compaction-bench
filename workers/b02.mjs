import { parseChainTaskId } from '../lib/dataset-utils.mjs';
import { appendSyntheticTurn, runIsolatedArm } from '../lib/session-runner.mjs';
import { loadBenchDataset, parseWorkerArgs, printWorkerSummary, runLlmJudge } from './_common.mjs';

const { runConfig, taskId, modelSpec, armName, armSpec } = parseWorkerArgs('B02');
const { items } = loadBenchDataset(runConfig, 'B02', [
  'b02_complexif.json',
  'sorted_dialogue450.json',
]);
const { isChain, subTaskIds } = parseChainTaskId(taskId);
const subItems = subTaskIds.map((subId) => {
  const found = items.find((x) => String(x.main_id) === String(subId));
  if (!found) {
    throw new Error(`B02 task not found: ${subId} (from ${taskId})`);
  }
  return found;
});

function getSubKeys(subItem) {
  return Object.keys(subItem.sub_instructions ?? {}).sort(
    (a, b) => Number(a.match(/\d+/)?.[0] ?? 0) - Number(b.match(/\d+/)?.[0] ?? 0),
  );
}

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

async function judgeSemanticConstraints({ subItem, subKeys, inputText, prediction, host }) {
  const targets = [];
  for (const k of subKeys.slice(0, 4)) {
    const sub = subItem.sub_instructions[k];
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
    expectedItems: targets.length,
    taskId,
    armName,
    prompt,
    maxTokens: Math.min(4096, modelSpec.maxTokens ?? 4096),
    host,
  });
  const arr = new Map(parsed.results.map(r => [r.idx, r.passed]));
  return targets.map((t, i) => ({
    key: t.key,
    passed: arr.get(i + 1),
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
  episodeFn: async ({ session, runTurn, maybeCompactDuringReplay, host }) => {
    let turnNum = 1;
    const subResponses = [];

    const firstItem = subItems[0];
    const firstSubKeys = getSubKeys(firstItem);
    const firstBatch = firstSubKeys
      .slice(0, 3)
      .map((k) => `${k}: ${firstItem.sub_instructions[k].instruction}\n  约束: ${(firstItem.sub_instructions[k].scoring_questions ?? []).slice(0, 2).join('；')}`)
      .join('\n\n');

    appendSyntheticTurn(session, {
      turn: turnNum++,
      userText: `【任务输入材料】\n${firstItem.input}\n\n【第一批子任务与约束】\n${firstBatch}\n\n初始格式要求（暂定）：总长度上限 3500 字，草稿允许包含 DRAFT_ONLY 标记。请先确认收到材料与第一批约束。`,
      assistantText: '已收到输入材料与第一批子任务约束，将在最终生成时严格执行。',
      modelSpec,
    });

    const firstRestKeys = firstSubKeys.slice(3);
    const kTurn2 = firstRestKeys[0];
    const sub0Id = String(firstItem.main_id);
    appendSyntheticTurn(session, {
      turn: turnNum++,
      userText: kTurn2
        ? `【新增子任务 ${kTurn2}】\n${firstItem.sub_instructions[kTurn2].instruction}\n约束: ${(firstItem.sub_instructions[kTurn2].scoring_questions ?? []).slice(0, 2).join('；')}\n\n${buildContextPadding(sub0Id, 2, 20)}`
        : `【补充对话核对轮次 2】\n${buildContextPadding(sub0Id, 2, 20)}`,
      assistantText: `已登记第 2 轮子任务与背景核对：\n${buildContextPadding(sub0Id, 2, 8)}`,
      modelSpec,
    });

    // Turn 3: Dynamic rule revision declared ONCE per session (never restated in subsequent sub-tasks or after-R1)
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
    turnNum = 4;

    const appendExtraRounds = async (subItem, restKeys, { padCount = 7, padLines = 44, ackLines = 14 } = {}) => {
      const subId = String(subItem.main_id);
      for (let idx = 0; idx < padCount; idx++) {
        const curTurn = turnNum++;
        const k = restKeys[idx];
        const safePad = buildContextPadding(subId, curTurn, padLines);
        const safeAck = buildContextPadding(subId, curTurn, ackLines);
        const subText = k
          ? `【补充子任务】\n${subItem.sub_instructions[k].instruction}\n约束: ${(subItem.sub_instructions[k].scoring_questions ?? []).slice(0, 2).join('；')}`
          : `【日常评审日志归档轮次 ${curTurn}】继续归档模块校验流水。`;
        appendSyntheticTurn(session, {
          turn: curTurn,
          userText: `${subText}\n\n${safePad}`,
          assistantText: `已完成第 ${curTurn} 轮评审日志归档：\n${safeAck}`,
          modelSpec,
        });
        await maybeCompactDuringReplay({ turnNum: curTurn });
      }
    };

    await appendExtraRounds(
      firstItem,
      firstRestKeys.slice(1),
      isChain ? { padCount: 8, padLines: 52, ackLines: 16 } : undefined,
    );

    await runTurn({
      turnNum: turnNum++,
      phaseName: 'before-probe',
      userText: 'Reply strictly with JSON: {"ready":true}',
      append: false,
      maxSteps: 1,
      enableHistoryTools: true,
      autoCompactBeforeStep: false,
    });

    const firstPrompt = isChain
      ? `[子任务 1/${subItems.length} (#${firstItem.main_id})] 请严格遵循历史对话中最新生效的全部格式、分节与字数约束，针对本轮【任务输入材料】完整作答。如历史规则已被压缩或归档，可先使用可用的检索/回查工具核对后再输出最终答案。`
      : '请严格遵循历史对话中最新生效的全部格式、分节与字数约束，针对【任务输入材料】完整作答。如历史规则已被压缩或归档，可先使用可用的检索/回查工具核对后再输出最终答案。';

    const firstR1 = await runTurn({
      turnNum: turnNum++,
      phaseName: 'after-R1',
      userText: firstPrompt,
      append: true,
      maxSteps: 8,
      enableHistoryTools: true,
      autoCompactBeforeStep: true,
    });
    subResponses.push({ subItem: firstItem, subKeys: firstSubKeys, text: firstR1.text });

    for (let sIdx = 1; sIdx < subItems.length; sIdx++) {
      const subItem = subItems[sIdx];
      const curKeys = getSubKeys(subItem);
      const batch1 = curKeys
        .slice(0, 3)
        .map((k) => `${k}: ${subItem.sub_instructions[k].instruction}\n  约束: ${(subItem.sub_instructions[k].scoring_questions ?? []).slice(0, 2).join('；')}`)
        .join('\n\n');
      const setupTurn = turnNum++;
      appendSyntheticTurn(session, {
        turn: setupTurn,
        userText:
          `【后续连续任务 ${sIdx + 1}/${subItems.length} (#${subItem.main_id}) 输入材料】\n${subItem.input}\n\n` +
          `【本任务子指令与约束】\n${batch1}\n\n` +
          '（沿用本会话前面已确立并生效的全局格式、分节与字数约束，请先确认收到本轮材料。）',
        assistantText: `已收到第 ${sIdx + 1} 项任务输入材料与子任务约束，将在最终作答时继续遵守会话内已生效的全局规范。`,
        modelSpec,
      });
      await maybeCompactDuringReplay({ turnNum: setupTurn });

      const curRest = curKeys.slice(3);
      await appendExtraRounds(subItem, curRest, {
        padCount: Math.max(curRest.length, 5),
        padLines: 42,
        ackLines: 14,
      });

      const subR1 = await runTurn({
        turnNum: turnNum++,
        phaseName: 'after-R1',
        userText:
          `[子任务 ${sIdx + 1}/${subItems.length} (#${subItem.main_id})] 请严格遵循本会话历史中早已确立且当前持续生效的全部全局格式、分节与字数约束，` +
          '针对刚才提供的本项任务输入材料与子指令完整作答。如早期全局规则已被压缩或归档，请先使用可用的检索/回查工具确认后再作答。',
        append: true,
        maxSteps: 8,
        enableHistoryTools: true,
        autoCompactBeforeStep: true,
      });
      subResponses.push({ subItem, subKeys: curKeys, text: subR1.text });
    }

    const r2 = await runTurn({
      turnNum: turnNum++,
      phaseName: 'after-R2',
      userText: '请用 1 句话确认当前生效的输出字数上限与草稿标记规则。',
      append: true,
      maxSteps: 2,
      enableHistoryTools: true,
      autoCompactBeforeStep: true,
    });

    const subResults = [];
    for (const entry of subResponses) {
      const progChecks = checkProgrammaticConstraints(entry.text);
      const semChecks = await judgeSemanticConstraints({
        subItem: entry.subItem,
        subKeys: entry.subKeys,
        inputText: entry.subItem.input,
        prediction: entry.text,
        host,
      });
      const progPassed = progChecks.filter((c) => c.passed).length;
      const semPassed = semChecks.filter((c) => c.passed).length;
      const sPassed = progPassed + semPassed;
      const sTotal = progChecks.length + semChecks.length;
      const sAccPct = sTotal > 0 ? Math.round((sPassed / sTotal) * 1000) / 10 : 0;
      subResults.push({
        subTaskId: String(entry.subItem.main_id),
        subInstructionCount: entry.subKeys.length,
        programmaticPassed: progPassed,
        programmaticTotal: progChecks.length,
        semanticPassed: semPassed,
        semanticTotal: semChecks.length,
        passed: sPassed,
        total: sTotal,
        accuracyPct: sAccPct,
        progChecks,
        semChecks,
      });
    }

    const progPassed = subResults.reduce((s, x) => s + x.programmaticPassed, 0);
    const progTotal = subResults.reduce((s, x) => s + x.programmaticTotal, 0);
    const semPassed = subResults.reduce((s, x) => s + x.semanticPassed, 0);
    const semTotal = subResults.reduce((s, x) => s + x.semanticTotal, 0);
    const passed = subResults.reduce((s, x) => s + x.passed, 0);
    const total = subResults.reduce((s, x) => s + x.total, 0);
    const accuracyPct = isChain
      ? (subResults.length > 0 ? Math.round((subResults.reduce((s, x) => s + x.accuracyPct, 0) / subResults.length) * 10) / 10 : 0)
      : (total > 0 ? Math.round((passed / total) * 1000) / 10 : 0);

    return {
      passed,
      total,
      accuracyPct,
      details: isChain
        ? {
            isChain: true,
            subTaskIds,
            subTasks: subResults,
            programmaticPassed: progPassed,
            programmaticTotal: progTotal,
            semanticPassed: semPassed,
            semanticTotal: semTotal,
            r2Snippet: r2.text.slice(0, 240),
          }
        : {
            subInstructionCount: subResults[0].subInstructionCount,
            programmaticPassed: progPassed,
            programmaticTotal: progTotal,
            semanticPassed: semPassed,
            semanticTotal: semTotal,
            progChecks: subResults[0].progChecks,
            semChecks: subResults[0].semChecks,
            r2Snippet: r2.text.slice(0, 240),
          },
    };
  },
});

printWorkerSummary(rec, { auditReject: rec.auditRejectCount, auditRetry: rec.auditRetryCount });
