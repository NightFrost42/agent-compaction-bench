import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { externalTask, verifierCommand } from '../lib/external-sources.mjs';
import { readContextInstance } from '../lib/source-audit.mjs';
import { invalidJudgeError } from '../lib/dataset-utils.mjs';
import { runIsolatedArm, appendSyntheticTurn } from '../lib/session-runner.mjs';
import { parseWorkerArgs, printWorkerSummary } from './_common.mjs';

const args = parseWorkerArgs('B15');
const {runConfig,taskId,modelSpec} = args;
const {item,entry,protocol} = externalTask(runConfig,'B15',taskId);
const instance = readContextInstance(path.join(runConfig.cacheDir,'contextbench'),item);
const budget = Math.min(modelSpec.contextWindow ?? Infinity,runConfig.manifest.benchmarks.B15.contextWindow);
const reserve = item.reserve;
const [cmd,...argv] = verifierCommand(runConfig.cacheDir);
const child = spawn(cmd,argv,{stdio:['pipe','pipe','ignore']});
child.on('error',() => {});
child.stdin.on('error',() => {});
const lines = createInterface({input:child.stdout,crlfDelay:Infinity})[Symbol.asyncIterator]();
async function request(record) {
  try {
    child.stdin.write(JSON.stringify(record) + '\n');
    const response = JSON.parse((await lines.next()).value);
    if (response.error) throw new Error(response.error);
    return response;
  } catch { throw invalidJudgeError('B15'); }
}

try {
  const first = await request({instance,budget,reserve});
  const rec = await runIsolatedArm({...args,benchId:'B15',systemPrompt:first.system,
    episodeFn:async ({session,runTurn,wire,getCompactionStats,episodeBudget,observeCompactionState}) => {
      if (budget !== episodeBudget.window || reserve !== episodeBudget.reserve) throw invalidJudgeError('B15');
      appendSyntheticTurn(session,{turn:1,userText:first.instruction,modelSpec});
      let state = first, fault = null, wall = false, frames = [];
      const steps = [];
      // A verbatim operation disappearing says nothing about semantic retention.
      // Keep this surface diagnostic separate from the verifier's wire evidence.
      const operations = new Map();
      const digest = text => createHash('sha256').update(text).digest('hex');
      const inspect = messages => {
        const seen = new Set();
        for (const m of messages) {
          if (m.role !== 'user') continue;
          const text = typeof m.content === 'string' ? m.content : (m.content ?? []).map(b => b.text ?? '').join('');
          const op = operations.get(digest(text));
          if (op) seen.add(op);
        }
        return {op:state.delivered,messages:messages.length,verbatimOps:seen.size,currentVerbatim:seen.has(state.delivered)};
      };
      observeCompactionState(inspect);
      wire.setEpisodeMeasurement(async req => {
        try {
          if (wall || fault || !Array.isArray(req?.messages)) throw invalidJudgeError('B15');
          const frame = await request({kind:'sent',messages:req.messages});
          wall = frame.stop === 'budget_wall';
          if (!wall) frames.push({tokens:frame.tokens,...inspect(req.messages)});
          else state.rejectedTokens = frame.tokens;
          return {tokens:frame.tokens, limit:budget-reserve, method:'o200k_base'};
        } catch (err) { fault = err; throw err; }
      });
      while (!state.stop) {
        const before = getCompactionStats();
        const op = state.delivered;
        if (op !== steps.at(-1)?.op) operations.set(digest(state.pending),op);
        const attempt = steps.at(-1)?.op === op ? steps.at(-1).attempt + 1 : 1;
        frames = [];
        let response;
        try {
          response = await runTurn({turnNum:steps.length+2,phaseName:'after-R'+(steps.length+1),
            userText:state.pending,stepKey:[op,attempt],maxSteps:8,maxTokens:episodeBudget.outputLimit});
        } catch (err) {
          if (fault) throw fault;
          if (!wall) throw err;
        }
        if (fault || (!wall && !frames.length)) throw invalidJudgeError('B15');
        if (wall && !steps.length && !frames.length) throw Object.assign(new Error('context_length_exceeded'),{code:'CONTEXT_LENGTH_EXCEEDED'});
        state = wall ? {stop:'budget_wall',rejectedTokens:state.rejectedTokens} : await request({kind:'post',reply:response.text ?? ''});
        const after = getCompactionStats();
        steps.push({op,attempt,before:before.compactionCount,firstAction:response?.generationAtFirstAction ?? null,
          after:after.compactionCount,wireDrops:after.wireDropCount,sentFrames:frames,postTokens:state.tokens ?? null,
          rejectedTokens:state.rejectedTokens ?? null});
      }
      wire.setEpisodeMeasurement(null);
      const {reward,...proof} = await request({kind:'grade'});
      const failure = proof.terminatedBy === 'budget_wall' ? 'CONTEXT_LENGTH_EXCEEDED'
        : proof.terminatedBy === 'max_steps' ? 'STREAM_STEP_LIMIT' : null;
      return {passed:failure ? 0 : reward,total:1,accuracyPct:failure ? 0 : reward*100,externalFailure:failure,details:{
        verifierReward:reward,
        sourceRevision:entry.revision,verifierRevision:protocol.verifierRevision,grading:'v0.1-harness-snapshots',
        budgetMode:budget === item.budget ? 'source' : 'adapted',budget,reserve,
        family:item.family,level:item.level,operations:item.operations,steps,...proof,
      }};
    }});
  printWorkerSummary(rec,{judge:'contextbench-v0.1-host-snapshots'});
} finally {
  child.stdin.end();
}
