import { externalTask, documentChunks, parseChoice } from '../lib/external-sources.mjs';
import { sourceCatalog } from '../lib/source-audit.mjs';
import { readIndexedItems } from '../lib/dataset-index.mjs';
import { appendSyntheticTurn, runIsolatedArm } from '../lib/session-runner.mjs';
import { parseWorkerArgs, printWorkerSummary } from './_common.mjs';

const args = parseWorkerArgs('B16');
const {runConfig,taskId,modelSpec} = args;
const {item,entry,protocol} = externalTask(runConfig,'B16',taskId);
const {bytes:size} = sourceCatalog().find(s => s.source === 'longbench-v2').files[0];
const [row] = readIndexedItems(entry.files[0],{size,field:'_id',rows:[item.record]},[taskId]);
const options = ['A','B','C','D'].map(letter => '(' + letter + ') ' + row['choice_' + letter]).join('\n');
const question = row.question + '\n' + options;
const rec = await runIsolatedArm({...args,benchId:'B16',
  systemPrompt:'Answer the multiple-choice question using the supplied document. Reply with only the letter A, B, C or D.',
  episodeFn:async ({session,runTurn,wire,maybeCompactDuringReplay,episodeBudget}) => {
    const replay = protocol.mode === 'replay';
    const limit = episodeBudget.window - episodeBudget.reserve;
    let chunks = 0;
    if (replay) {
      for (const userText of documentChunks(row.context)) {
        appendSyntheticTurn(session,{turn:++chunks,userText,modelSpec});
        await maybeCompactDuringReplay({turnNum:chunks});
      }
    }
    // Apply the same estimate to both the uncompressed and compacting arms.
    // A single full document that does not fit must never be silently truncated.
    wire.setEpisodeMeasurement((req,estimate) => ({tokens:estimate(),limit,method:'wire-estimate'}));
    const answer = await runTurn({turnNum:chunks+1,phaseName:'after-R1',maxTokens:episodeBudget.outputLimit,
      userText:replay ? question : row.context + '\n\n' + question,
      autoCompactBeforeStep:replay,enableTools:replay,maxSteps:replay ? 8 : 1});
    const choice = parseChoice(answer.text);
    const passed = Number(choice === row.answer);
    return {passed,total:1,accuracyPct:passed*100,details:{
      sourceRevision:entry.revision,grading:'exact-choice',documentMode:protocol.mode,
      contextBytes:item.contextBytes,domain:item.domain,lengthBand:item.lengthBand,difficulty:item.difficulty,
      chunks,validChoice:choice !== null,firstActionGeneration:answer.generationAtFirstAction,
    }};
  }});
printWorkerSummary(rec,{judge:'deterministic-choice'});
