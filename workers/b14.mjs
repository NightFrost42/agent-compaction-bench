import fs from 'node:fs';
import { chunkLongContextToTurns, normalizeMabText, parseChainTaskId } from '../lib/dataset-utils.mjs';
import { appendSyntheticTurn, runIsolatedArm } from '../lib/session-runner.mjs';
import { loadBenchDataset, parseWorkerArgs, printWorkerSummary, runLlmJudge } from './_common.mjs';

const { runConfig, taskId, modelSpec, armName, armSpec } = parseWorkerArgs('B14');
const { path: dsPath, items } = loadBenchDataset(runConfig, 'B14', ['b14_memory_agent_bench.json']);
const rawData = JSON.parse(fs.readFileSync(dsPath, 'utf8'));

const { isChain, subTaskIds } = parseChainTaskId(taskId);
const subItems = subTaskIds.map((subId) => {
  const found = items.find((x) => String(x.id) === String(subId));
  if (!found) {
    throw new Error(`B14 (MemoryAgentBench) task not found: ${subId} (from ${taskId})`);
  }
  const ctxObj = rawData.contexts?.[found.contextKey];
  if (!ctxObj || !ctxObj.context) {
    throw new Error(`B14 context "${found.contextKey}" missing from ${dsPath}`);
  }
  return found;
});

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
  episodeFn: async ({ session, runTurn, maybeCompactDuringReplay, host }) => {
    const uniqueContextKeys = [];
    const docNumByKey = new Map();
    const docChunksByKey = new Map();
    for (const subItem of subItems) {
      const cKey = String(subItem.contextKey);
      if (!docChunksByKey.has(cKey)) {
        uniqueContextKeys.push(cKey);
        docNumByKey.set(cKey, uniqueContextKeys.length);
        docChunksByKey.set(cKey, chunkLongContextToTurns(rawData.contexts[cKey].context, 9000));
      }
    }

    let turnNum = 1;
    let totalSegments = 0;
    for (const cKey of uniqueContextKeys) {
      const chunks = docChunksByKey.get(cKey);
      const docNum = docNumByKey.get(cKey);
      totalSegments += chunks.length;
      for (let i = 0; i < chunks.length; i++) {
        const segHeader = isChain
          ? `[Document #${docNum} (${cKey}) | Memory Segment ${i + 1}/${chunks.length}]`
          : `[Memory Segment ${i + 1}/${chunks.length}]`;
        appendSyntheticTurn(session, {
          turn: turnNum++,
          userText: `${segHeader}\n${chunks[i]}`,
          assistantText: isChain
            ? `Recorded document #${docNum} memory segment ${i + 1}/${chunks.length}.`
            : `Recorded memory segment ${i + 1}/${chunks.length}.`,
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
      const docNum = docNumByKey.get(String(subItem.contextKey));
      const docPrefix = isChain
        ? `[Question ${idx + 1}/${subItems.length} — Document #${docNum} (${subItem.contextKey})]\n`
        : '';
      const r1UserText =
        subItem.split === 'Conflict_Resolution'
          ? `${docPrefix}Answer the following question using the most up-to-date facts across the memory segments above (later updates override conflicting earlier statements). Provide a concise, direct answer.\n\nQuestion: ${subItem.question}`
          : `${docPrefix}${String(subItem.question ?? '')}`;

      const r = await runTurn({
        turnNum: turnNum++,
        phaseName: 'after-R1',
        userText: r1UserText,
        append: true,
        maxSteps: 8,
        enableHistoryTools: true,
        autoCompactBeforeStep: true,
      });

      const judged = await gradeMab({ item: subItem, response: r.text, host });
      subResults.push({
        subTaskId: String(subItem.id),
        contextKey: subItem.contextKey,
        split: subItem.split,
        source: subItem.source,
        segmentCount: docChunksByKey.get(String(subItem.contextKey)).length,
        goldAnswers: subItem.answers,
        prediction: r.text.slice(0, 600),
        judge: judged,
      });
    }

    const r2 = await runTurn({
      turnNum: turnNum++,
      phaseName: 'after-R2',
      userText: 'Briefly state which memory segment number(s) support your answer (1 sentence).',
      append: true,
      maxSteps: 1,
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
            segmentCount: totalSegments,
            subTasks: subResults,
            r2Snippet: r2.text.slice(0, 200),
            judge: { method: subResults.map((s) => s.judge.method).join(',') },
          }
        : {
            split: subResults[0].split,
            source: subResults[0].source,
            segmentCount: subResults[0].segmentCount,
            goldAnswers: subResults[0].goldAnswers,
            prediction: subResults[0].prediction,
            r2Snippet: r2.text.slice(0, 200),
            judge: subResults[0].judge,
          },
    };
  },
});

printWorkerSummary(rec, { judge: rec.details?.judge?.method });
