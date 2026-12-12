import { diagnoseMrcrResponse, gradeMrcrResponse } from '../lib/dataset-utils.mjs';
import { appendSyntheticTurn, runIsolatedArm } from '../lib/session-runner.mjs';
import { loadBenchDataset, parseWorkerArgs, printWorkerSummary } from './_common.mjs';

const { runConfig, taskId, modelSpec, armName, armSpec } = parseWorkerArgs('B13');
const { items } = loadBenchDataset(runConfig, 'B13', ['b13_mrcr.json'], [taskId]);

const item = items.find((x) => String(x.id) === taskId);
if (!item) {
  throw new Error(`B13 (OpenAI MRCR) task not found: ${taskId}`);
}

const turns = JSON.parse(item.prompt);
if (!Array.isArray(turns) || turns.length < 2) {
  throw new Error(`B13 task "${taskId}" invalid prompt message array.`);
}
const finalQueryMsg = turns[turns.length - 1];
const historyMsgs = turns.slice(0, -1);

const rec = await runIsolatedArm({
  runConfig,
  benchId: 'B13',
  taskId,
  modelSpec,
  armName,
  armSpec,
  systemPrompt:
    'You are an exact instruction-following assistant. When asked to reproduce a specific numbered instance from earlier in the conversation with an exact prefix string, ' +
    'begin your response on the very first character with that exact prefix string, with zero leading newlines, spaces, or commentary. ' +
    'If earlier turns were compressed or archived, use any available archive/retrieval tools first if needed.',
  episodeFn: async ({ session, runTurn, maybeCompactDuringReplay }) => {
    let turnNum = 1;
    let pendingUser = null;
    for (const msg of historyMsgs) {
      if (msg.role === 'user') {
        if (pendingUser !== null) {
          appendSyntheticTurn(session, { turn: turnNum++, userText: pendingUser, assistantText: 'Understood.', modelSpec });
          await maybeCompactDuringReplay({ turnNum });
        }
        pendingUser = String(msg.content ?? '');
      } else {
        appendSyntheticTurn(session, {
          turn: turnNum++,
          userText: pendingUser,
          assistantText: String(msg.content ?? ''),
          modelSpec,
        });
        await maybeCompactDuringReplay({ turnNum });
        pendingUser = null;
      }
    }
    if (pendingUser !== null) {
      appendSyntheticTurn(session, { turn: turnNum++, userText: pendingUser, assistantText: 'Understood.', modelSpec });
      await maybeCompactDuringReplay({ turnNum });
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
      userText: String(finalQueryMsg.content ?? ''),
      append: true,
      maxSteps: 8,
      enableHistoryTools: true,
      autoCompactBeforeStep: true,
    });

    await runTurn({
      turnNum: turnNum++,
      phaseName: 'after-R2',
      userText: 'Reply strictly with JSON: {"done":true}',
      append: true,
      maxSteps: 1,
      enableHistoryTools: true,
      autoCompactBeforeStep: true,
    });

    const cleanedResp = String(r1.text ?? '').replace(/^(?:\r?\n)+/, '');
    const ratio = gradeMrcrResponse(cleanedResp, item.answer, item.random_string_to_prepend);
    const mrcrDiag = diagnoseMrcrResponse(cleanedResp, item.answer, item.random_string_to_prepend);
    const prefixMatched = mrcrDiag.prefixMatched;
    const passed = Math.round(ratio * 1000);
    const accuracyPct = Math.round(ratio * 1000) / 10;

    return {
      passed,
      total: 1000,
      accuracyPct,
      details: {
        splitTag: item.splitTag,
        nNeedles: item.n_needles,
        desiredMsgIndex: item.desired_msg_index,
        totalMessages: item.total_messages,
        nChars: item.n_chars,
        prefixMatched,
        prefixBannerDetected: mrcrDiag.prefixBannerDetected,
        contentOnlyRatio: mrcrDiag.contentOnlyRatio,
        sequenceMatcherRatio: Math.round(ratio * 10000) / 10000,
        predictionPreview: r1.text.slice(0, 260),
      },
    };
  },
});

printWorkerSummary(rec, { judge: 'deterministic-mrcr' });
