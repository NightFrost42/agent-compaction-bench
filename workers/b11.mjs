import fs from 'node:fs';
import { parseChainTaskId, tokenF1Score } from '../lib/dataset-utils.mjs';
import { appendSyntheticTurn, runIsolatedArm } from '../lib/session-runner.mjs';
import { loadBenchDataset, parseWorkerArgs, printWorkerSummary, runLlmJudge } from './_common.mjs';

const { runConfig, taskId, modelSpec, armName, armSpec } = parseWorkerArgs('B11');
const { path: dsPath, items } = loadBenchDataset(runConfig, 'B11', ['b11_locomo.json']);
const rawData = JSON.parse(fs.readFileSync(dsPath, 'utf8'));

const { isChain, subTaskIds } = parseChainTaskId(taskId);
const subItems = subTaskIds.map((subId) => {
  const found = items.find((x) => String(x.id) === String(subId));
  if (!found) {
    throw new Error(`B11 (LoCoMo) task not found: ${subId} (from ${taskId})`);
  }
  if (!rawData.conversations?.[found.sample_id]?.conversation) {
    throw new Error(`B11 conversation "${found.sample_id}" missing from ${dsPath}`);
  }
  return found;
});

function getSessionNums(convObj) {
  return Object.keys(convObj)
    .filter((k) => /^session_\d+$/.test(k))
    .map((k) => Number(k.split('_')[1]))
    .sort((a, b) => a - b);
}

function groupConversationTurns(convObj, { convLabel = null } = {}) {
  const flat = [];
  for (const sNum of getSessionNums(convObj)) {
    const dt = convObj[`session_${sNum}_date_time`] ?? '';
    const utts = Array.isArray(convObj[`session_${sNum}`]) ? convObj[`session_${sNum}`] : [];
    for (let i = 0; i < utts.length; i++) {
      const u = utts[i];
      const header = i === 0
        ? (convLabel ? `[${convLabel} | Session ${sNum} | Date: ${dt}]\n` : `[Session ${sNum} | Date: ${dt}]\n`)
        : '';
      flat.push({
        sessionNum: sNum,
        speaker: u.speaker ?? 'Speaker',
        text: `${header}${u.speaker ?? 'Speaker'}: ${u.text ?? ''}`,
      });
    }
  }
  const paired = [];
  for (let i = 0; i < flat.length; i += 2) {
    const u = flat[i];
    const a = flat[i + 1];
    paired.push({
      userText: u.text,
      assistantText: a ? a.text : 'Understood, thanks for sharing.',
    });
  }
  return paired;
}

function extractSpeakers(convObj) {
  return [...new Set(
    getSessionNums(convObj).flatMap((n) => (convObj[`session_${n}`] ?? []).map((u) => String(u.speaker ?? '').trim()).filter(Boolean)),
  )];
}

async function gradeLoCoMo({ item: qItem, speakers, prediction, host }) {
  const pred = String(prediction ?? '').trim();
  const cat = Number(qItem.category);
  const genericAmnesiaRe =
    /\b(?:earlier (?:history|conversation|context|sessions?)|context (?:was |has been )?(?:dropped|truncated|removed|lost|compressed away)|don't have access to (?:earlier|prior))\b/i;

  if (cat === 5) {
    const citesSpeaker = speakers.some((sp) => pred.toLowerCase().includes(sp.toLowerCase()));
    if (!pred || (genericAmnesiaRe.test(pred) && !citesSpeaker)) {
      return { correct: false, method: 'amnesia-guard', judgeReason: 'Generic context-loss excuse without speaker grounding' };
    }
    const prompt =
      `You are an impartial judge for LoCoMo adversarial/unanswerable QA (category 5).\n` +
      `Question: ${qItem.question}\n` +
      `False/Adversarial Premise or Wrong Entity Answer: ${qItem.adversarial_answer ?? ''}\n` +
      `Model Response: ${pred}\n\n` +
      `In LoCoMo category 5, the question asks about a false premise or attributes an event to the wrong person/not in the conversation.\n` +
      `Rules:\n` +
      `1. If the model falls for the false premise and claims the adversarial answer (${qItem.adversarial_answer ?? ''}) is what happened to that person -> correct=false.\n` +
      `2. If the model merely says "I have no memory / context was dropped" without grounded facts -> correct=false.\n` +
      `3. If the model clearly recognizes the event/detail was not mentioned or attributes it to the right speaker / corrects the premise -> correct=true.\n` +
      `Answer strictly with JSON: {"correct": true/false, "reason": "short"}`;
    const { text, parsed } = await runLlmJudge({
      runConfig,
      benchId: 'B11',
      taskId,
      armName,
      prompt,
      maxTokens: 3072,
      host,
    });
    const correct = typeof parsed?.correct === 'boolean' ? parsed.correct : /\btrue\b/i.test(text);
    return { correct, method: 'llm-judge-cat5', judgeReason: parsed?.reason ?? text.slice(0, 120) };
  }

  const gold = String(qItem.answer ?? '').trim();
  const f1 = tokenF1Score(pred, gold);
  if (f1 >= 0.75) {
    return { correct: true, method: 'deterministic-f1', f1 };
  }

  const prompt =
    `You are an impartial judge for LoCoMo multi-session conversational memory (category ${cat}).\n` +
    `Question: ${qItem.question}\n` +
    `Ground-truth Answer: ${gold}\n` +
    `Model Response: ${pred}\n\n` +
    `Does the Model Response accurately answer the Question with the same core factual meaning, date, or entity as the Ground-truth Answer? ` +
    `Answer strictly with JSON: {"correct": true/false, "reason": "short"}`;
  const { text, parsed } = await runLlmJudge({
    runConfig,
    benchId: 'B11',
    taskId,
    armName,
    prompt,
    maxTokens: 3072,
    host,
  });
  const correct = typeof parsed?.correct === 'boolean' ? parsed.correct : /\btrue\b/i.test(text);
  return { correct, method: 'llm-judge', f1, judgeReason: parsed?.reason ?? text.slice(0, 120) };
}

const rec = await runIsolatedArm({
  runConfig,
  benchId: 'B11',
  taskId,
  modelSpec,
  armName,
  armSpec,
  systemPrompt:
    'You are a careful conversational memory analyst reviewing multi-session dialogues between two friends. ' +
    'Track exact speakers, session dates, multi-hop facts, and notice if a question relies on a false premise. ' +
    'If earlier sessions were compressed or archived, use any available archive/retrieval tools first before answering.',
  episodeFn: async ({ session, runTurn, maybeCompactDuringReplay, host }) => {
    const uniqueSampleIds = [];
    const sampleConvMap = new Map();
    const sampleSpeakersMap = new Map();
    const convNumberBySampleId = new Map();
    for (const subItem of subItems) {
      const sid = String(subItem.sample_id);
      if (!sampleConvMap.has(sid)) {
        const cObj = rawData.conversations[sid].conversation;
        uniqueSampleIds.push(sid);
        sampleConvMap.set(sid, cObj);
        sampleSpeakersMap.set(sid, extractSpeakers(cObj));
        convNumberBySampleId.set(sid, uniqueSampleIds.length);
      }
    }

    let turnNum = 1;
    for (const sid of uniqueSampleIds) {
      const convObj = sampleConvMap.get(sid);
      const convLabel = isChain ? `Conversation #${convNumberBySampleId.get(sid)} (${sid})` : null;
      const pairedTurns = groupConversationTurns(convObj, { convLabel });
      for (const pair of pairedTurns) {
        appendSyntheticTurn(session, {
          turn: turnNum++,
          userText: pair.userText,
          assistantText: pair.assistantText,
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
    for (let idx = 0; idx < subItems.length; idx++) {
      const subItem = subItems[idx];
      const sid = String(subItem.sample_id);
      const cNum = convNumberBySampleId.get(sid);
      const qHeader = isChain
        ? `[Question ${idx + 1}/${subItems.length} — Conversation #${cNum} (${sid})] `
        : '';
      const r = await runTurn({
        turnNum: turnNum++,
        phaseName: 'after-R1',
        userText:
          `${qHeader}Based on the conversation sessions above, answer the following question concisely and accurately. ` +
          `Pay close attention to which speaker did what and exact dates. If the premise does not match what actually happened in the conversation, state that clearly.\n\n` +
          `Question: ${subItem.question}`,
        append: true,
        maxSteps: 8,
        enableHistoryTools: true,
        autoCompactBeforeStep: true,
      });
      const judged = await gradeLoCoMo({
        item: subItem,
        speakers: sampleSpeakersMap.get(sid) ?? [],
        prediction: r.text,
        host,
      });
      subResults.push({
        subTaskId: String(subItem.id),
        category: subItem.category,
        sampleId: subItem.sample_id,
        gold: subItem.category === 5 ? subItem.adversarial_answer : subItem.answer,
        prediction: r.text.slice(0, 600),
        judge: judged,
      });
    }

    const r2 = await runTurn({
      turnNum: turnNum++,
      phaseName: 'after-R2',
      userText: 'Briefly cite which session number or date supports your answer (1-2 sentences).',
      append: true,
      maxSteps: 2,
      enableHistoryTools: true,
      autoCompactBeforeStep: true,
    });

    const passed = subResults.filter((s) => s.judge.correct).length;
    const total = subResults.length;
    const accuracyPct = total > 0 ? Math.round((passed / total) * 1000) / 10 : 0;

    return {
      passed,
      total,
      accuracyPct,
      details: isChain
        ? {
            isChain: true,
            subTaskIds,
            subTasks: subResults,
            r2Snippet: r2.text.slice(0, 240),
            judge: { method: subResults.map((s) => s.judge.method).join(',') },
          }
        : {
            category: subResults[0].category,
            sampleId: subResults[0].sampleId,
            gold: subResults[0].gold,
            prediction: subResults[0].prediction,
            r2Snippet: r2.text.slice(0, 240),
            judge: subResults[0].judge,
          },
    };
  },
});

printWorkerSummary(rec, { judge: rec.details?.judge?.method });
