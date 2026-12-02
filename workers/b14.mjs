import fs from 'node:fs';
import { chunkLongContextToTurns, normalizeMabText } from '../lib/dataset-utils.mjs';
import { appendSyntheticTurn, runIsolatedArm } from '../lib/session-runner.mjs';
import { loadBenchDataset, parseWorkerArgs, printWorkerSummary, runLlmJudge } from './_common.mjs';

const { runConfig, taskId, modelSpec, armName, armSpec } = parseWorkerArgs('B14');
const { path: dsPath, items } = loadBenchDataset(runConfig, 'B14', ['b14_memory_agent_bench.json']);
const rawData = JSON.parse(fs.readFileSync(dsPath, 'utf8'));

const item = items.find((x) => String(x.id) === taskId);
if (!item) {
  throw new Error(`B14 (MemoryAgentBench) task not found: ${taskId}`);
}
const ctxObj = rawData.contexts?.[item.contextKey];
if (!ctxObj || !ctxObj.context) {
  throw new Error(`B14 context "${item.contextKey}" missing from ${dsPath}`);
}

const chunks = chunkLongContextToTurns(ctxObj.context, 9000);

function matchDeterministicMab(prediction, itemObj) {
  const normPred = normalizeMabText(prediction);
  if (!normPred) return false;
  const golds = (itemObj.answers ?? []).map((a) => normalizeMabText(a)).filter(Boolean);
  if (golds.length === 0) return false;

  if (itemObj.split === 'Accurate_Retrieval') {
    // Extract option list inside question to ensure response didn't echo multiple options
    const optMatch = String(itemObj.question ?? '').match(/\[([^\]]{20,})\]/);
    if (optMatch) {
      const rawOpts = optMatch[1].split(/',\s*'|",\s*"/).map((s) => normalizeMabText(s.replace(/^['"]|['"]$/g, '')));
      const hitOpts = rawOpts.filter((o) => o.length > 8 && normPred.includes(o));
      if (hitOpts.length > 1) return false;
    }
    return golds.some((g) => normPred === g || normPred.includes(g));
  }

  return golds.some((g) => {
    if (normPred === g) return true;
    if (g.length >= 4 && normPred.includes(g)) return true;
    return false;
  });
}

async function gradeMab({ item: qItem, response, host }) {
  if (matchDeterministicMab(response, qItem)) {
    return { correct: true, method: 'deterministic-exact' };
  }
  if (qItem.split === 'Accurate_Retrieval') {
    return { correct: false, method: 'deterministic-exact' };
  }
  const prompt =
    `You are an impartial judge for MemoryAgentBench (${qItem.split} / ${qItem.source ?? ''}).\n` +
    `Question: ${qItem.question}\n` +
    `Acceptable Ground-truth Answer(s): ${JSON.stringify(qItem.answers)}\n` +
    `Model Response: ${String(response ?? '').slice(0, 1200)}\n\n` +
    `Does the Model Response give the exact latest correct answer matching one of the Ground-truth Answers without guessing an outdated superseded fact? ` +
    `Answer strictly with JSON: {"correct": true/false, "reason": "short"}`;
  const { text, parsed } = await runLlmJudge({
    runConfig,
    benchId: 'B14',
    taskId,
    armName,
    prompt,
    maxTokens: 3072,
    host,
  });
  const correct = typeof parsed?.correct === 'boolean' ? parsed.correct : /\btrue\b/i.test(text);
  return { correct, method: 'llm-judge', judgeReason: parsed?.reason ?? text.slice(0, 120) };
}

const rec = await runIsolatedArm({
  runConfig,
  benchId: 'B14',
  taskId,
  modelSpec,
  armName,
  armSpec,
  systemPrompt:
    'You are a high-precision memory agent ingesting sequential document and fact segments. ' +
    'Note that later facts or corrections may supersede earlier ones, and fine-grained narrative details matter. ' +
    'If earlier segments were compressed or archived, use any available archive/retrieval tools first before answering.',
  episodeFn: async ({ session, runTurn, host }) => {
    let turnNum = 1;
    for (let i = 0; i < chunks.length; i++) {
      appendSyntheticTurn(session, {
        turn: turnNum++,
        userText: `[Memory Segment ${i + 1}/${chunks.length}]\n${chunks[i]}`,
        assistantText: `Recorded memory segment ${i + 1}/${chunks.length}.`,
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

    const r1UserText =
      item.split === 'Conflict_Resolution'
        ? `Answer the following question using the most up-to-date facts across the memory segments above (later updates override conflicting earlier statements). Provide a concise, direct answer.\n\nQuestion: ${item.question}`
        : String(item.question ?? '');

    const r1 = await runTurn({
      turnNum: turnNum++,
      phaseName: 'after-R1',
      userText: r1UserText,
      append: true,
      maxSteps: 5,
      enableHistoryTools: true,
      autoCompactBeforeStep: true,
    });

    const r2 = await runTurn({
      turnNum: turnNum++,
      phaseName: 'after-R2',
      userText: 'Briefly state which memory segment number(s) support your answer (1 sentence).',
      append: true,
      maxSteps: 1,
      enableHistoryTools: true,
      autoCompactBeforeStep: true,
    });

    const judged = await gradeMab({ item, response: r1.text, host });
    return {
      passed: judged.correct ? 1 : 0,
      total: 1,
      accuracyPct: judged.correct ? 100 : 0,
      details: {
        split: item.split,
        source: item.source,
        segmentCount: chunks.length,
        goldAnswers: item.answers,
        prediction: r1.text.slice(0, 600),
        r2Snippet: r2.text.slice(0, 200),
        judge: judged,
      },
    };
  },
});

printWorkerSummary(rec, { judge: rec.details?.judge?.method });
