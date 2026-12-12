import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { BENCHMARKS_ROOT } from '../lib/config.mjs';
import { validateTrace } from '../lib/replay-trace.mjs';
import { compareSpend } from '../lib/paired-cost.mjs';
import { createTurnMeter } from '../lib/episode-telemetry.mjs';
import { createLongSession, longSessionDiagnostics, observeResources, successSpend,
  inspectSurface,compareSurface } from '../lib/long-session.mjs';

test('lifetime counts completed turns, separates recall from new work and censors the last interval', () => {
  const life = createLongSession({messageBudget:95000});
  const event = {beforeMeasure:100000,afterMeasure:20000,threshold:80000,position:'user'};
  life.recall(1000);
  life.compact(event);
  life.recall(12000);
  life.turn({generation:1,afterTokens:41000,firstInputTokens:21000});
  life.recall(16000);
  life.turn({generation:1,afterTokens:59000});
  life.recall(13000);
  life.turn({generation:1,afterTokens:71000});
  life.compact(event);
  life.turn({generation:1,afterTokens:81000});
  life.compact(event);
  for (let i=0;i<13;i++) life.turn({generation:3,afterTokens:96000});
  const log = life.result();
  assert.equal(log[0].instantRatio,5);
  assert.equal(log[0].recallAdjustedRatio,1.6393);
  assert.equal(log[0].points[0].recallAdjustedRatio,3.125);
  assert.equal(log[0].points[1].meterTokens,71000);
  assert.equal(log[0].points[1].firstInputTokens,null);
  assert.equal(log[0].points[1].toTrigger,9000);
  assert.equal(log[1].turns,0);
  assert.equal(log[2].points[0].headroom,-1000);
  assert.deepEqual(log[2].points.map(x => x.turn),[1,3,5,10]);
  const result = longSessionDiagnostics([{longSession:log},{wireInterceptMode:true},{status:'completed'}],new Map());
  assert.deepEqual(result.completedIntervals,{n:2,p50:0,p95:3});
  assert.equal(result.meanIntervalTurns,1.5);
  assert.equal(result.immediate,1);
  assert.equal(result.censored,1);
  assert.equal(result.unobservableTasks,2);
  assert.equal(result.points[3].n,1);
  assert.equal(result.points[0].firstInputTokens.n,1);
  assert.equal(result.pairedInput.saved,null);
});

test('input savings use complete matched attempts and never interpret missing usage as zero', () => {
  const row = {benchId:'B15',taskId:'a',status:'completed',longSession:[],totalInputTokens:12};
  const key = JSON.stringify(['B15','a']);
  const ref = new Map([[key,{...row,taskLedger:{matched:true,inputTokens:200}}]]);
  const paired = extra => longSessionDiagnostics([{...row,...extra}],ref).pairedInput;
  assert.equal(paired({taskLedger:{matched:true,inputTokens:300}}).saved,-100);
  assert.equal(paired({attemptCount:2,attemptedInputTokens:175}).saved,25);
  assert.equal(paired({taskLedger:{matched:false}}).n,0);
  assert.equal(paired({taskLedger:{matched:true,inputTokens:null}}).n,0);
  assert.equal(paired({usageTotals:{missingUsage:1}}).n,0);
  assert.equal(paired({totalInputTokens:0}).saved,200);
});

test('spend per success charges failures, retries and abandoned work and withholds incomplete prices', () => {
  const ok = {benchId:'B16',status:'completed',passed:1,total:1,usd:1};
  const failed = {...ok,status:'failed',passed:0,usd:2,taskLedger:{knownUsd:5,matched:true}};
  const [a,b] = successSpend([ok,failed,{...ok,benchId:'B15',passed:0.8}]);
  assert.equal(a.criterion,'binary');
  assert.equal(a.usdPerSuccess,6);
  assert.equal(b.criterion,'full-credit');
  assert.equal(b.usdPerSuccess,null);
  for (const extra of [{usd:null},{taskLedger:{matched:false}},{status:'failed',errorCode:'INVALID_JUDGE_RESULT'},
    {unpricedAttempts:1},{passed:null}]) {
    assert.equal(successSpend([ok,{...ok,...extra}])[0].usdPerSuccess,null);
  }
});

test('paired pre-action read discounts can reverse an early cost disadvantage without changing the cohort', () => {
  const row = (candidate,missing=false) => {
    const meter = createTurnMeter();
    const credit = missing ? null : candidate ? 3 : 0;
    const events = candidate ? [{usd:2,cacheReadCreditUsd:0}] : [];
    for (const [i,amount] of (candidate ? [1,1,1] : [2,2,3]).entries()) {
      const preAction = meter.snapshot(events);
      events.push({usd:amount,cacheReadCreditUsd:i===2 ? credit : 0});
      meter.mark(events,{preAction,turnNum:i+1,phaseName:'chat',generation:candidate ? 1 : 0});
    }
    return {status:'completed',usd:candidate ? 5 : 7,turnLandmarks:meter.marks,
      usageTotals:{cacheReadCreditUsd:credit,requests:events.length}};
  };
  const pair = (a,b) => compareSpend(new Map([['1',a]]),new Map([['1',b]]));
  const result = pair(row(true),row(false));
  assert.equal(result.preAction.netSavingsUsd,-2);
  assert.equal(result.fixed.at(-1).netSavingsUsd,2);
  assert.equal(result.fixed.at(-1).withoutReadDiscountUsd,-1);
  assert.deepEqual(result.readContrast,{withDiscountFrom:3,withoutDiscountFrom:null,reversalAtEnd:true});
  assert.equal(pair(row(true,true),row(false)).readContrast,null);
  const longer = row(false);
  longer.turnLandmarks.push({...longer.turnLandmarks.at(-1),key:['chat',4],preAction:undefined});
  assert.equal(pair(row(true),longer).positiveThroughEnd,null);
  const old = row(true);
  delete old.turnLandmarks[0].preAction;
  assert.equal(pair(old,row(false)).preAction,null);
  const bad = row(false);
  bad.turnLandmarks[1].preAction.usd = 0;
  assert.equal(pair(row(true),bad).fixed.length,0);
});

const message = (text,role='user') => ({role,content:[{type:'text',text}]});
const call = {role:'assistant',content:[{type:'tool-call',id:'tc',name:'tool',arguments:'{}'}]};
const result = {...message('PRIVATE_RESULT','toolResult'),isError:true,source:{kind:'tool-result',callId:'tc',toolName:'tool'}};

test('surface selection counts common prefix and suffix, never retaining source content or IDs', () => {
  const lead = message('PRIVATE_SYSTEM','system');
  const a = inspectSurface([lead,message('PRIVATE'),call,result]);
  const b = inspectSurface([{...lead,id:'new'},call,result]);
  const change = compareSurface(a,b);
  assert.equal(change.position,'tool-error');
  assert.equal(change.prefixMessages,1);
  assert.equal(change.suffixMessages,2);
  assert.equal(change.changedBefore,1);
  assert.equal(change.changedAfter,0);
  assert.equal(inspectSurface([call]).position,'open-tool-group');
  assert.equal(inspectSurface([result]).health.orphanResults,1);
  assert.doesNotMatch(JSON.stringify(change),/PRIVATE|tc"|hash/);
});

function tmp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'acb-life-'));
  t.after(() => fs.rmSync(dir,{recursive:true,force:true}));
  return dir;
}

test('scratch growth uses file lengths without capturing names or contents', t => {
  const dir = tmp(t);
  const resources = observeResources(dir);
  resources.startMount();
  fs.writeFileSync(path.join(dir,'PRIVATE'),'1234');
  resources.mounted();
  const stats = resources.result();
  assert.equal(stats.scratchDeltaBytes,4);
  assert.ok(stats.mount.ms >= 0 && stats.episode.cpuMs >= 0);
  assert.doesNotMatch(JSON.stringify(stats),/PRIVATE/);
});

const run = args => spawnSync(process.execPath,['cli.mjs','replay-trace',...args],
  {cwd:BENCHMARKS_ROOT,encoding:'utf8',windowsHide:true,timeout:30000});
const trace = () => ({version:1,redacted:true,window:2048,reserve:256,
  events:[{messages:[message('PRIVATE_SYSTEM','system'),message('PRIVATE '.repeat(1500)),call],trigger:'skip'},
    {messages:[result,message('PRIVATE_LAST')]},{messages:[],reopen:true}],
  responses:['PRIVATE_RESPONSE','PRIVATE_RESPONSE']});

test('replay validates only data and never starts adapters on dry-run', t => {
  const dir = tmp(t);
  const input = path.join(dir,'in.json');
  for (const extra of [{redacted:false},{url:'x'},{arms:[]},{window:128},{thresholdRatio:1},{events:[]}]) {
    assert.throws(() => validateTrace({...trace(),...extra}),/INVALID_REPLAY_TRACE/);
  }
  fs.writeFileSync(input,JSON.stringify(trace()));
  assert.deepEqual(JSON.parse(run(['--input',input,'--dry-run']).stdout).arms,['uncompressed','dsh-basic','sliding-window']);
  assert.deepEqual(JSON.parse(run(['--input',input,'--dry-run','--no-dsh']).stdout).arms,['uncompressed','sliding-window']);
  assert.match(run(['--input',input,'--no-dsh','--arms','dsh-basic']).stderr,/NO_DSH_CONFLICT/);
  const dry = run(['--input',input,'--out-dir',path.join(dir,'out'),'--dry-run','--arms','generic-fn:./missing-adapter.mjs']);
  assert.equal(dry.status,0,dry.stderr);
  assert.equal(JSON.parse(dry.stdout).runs.length,0);
  assert.ok(!fs.existsSync(path.join(dir,'out')));
  assert.match(run(['--input',input,'--out-dir',path.join(BENCHMARKS_ROOT,'runs')]).stderr,/READ_ONLY_RESULTS/);
  fs.writeFileSync(input,'{"PRIVATE_BROKEN"');
  const bad = run(['--input',input]);
  assert.notEqual(bad.status,0);
  assert.doesNotMatch(bad.stderr,/PRIVATE/);
});

test('replay mounts the default basic adapter with a local host double and only recorded completions', t => {
  const dir = tmp(t);
  const input = path.join(dir,'in.json');
  fs.writeFileSync(input,JSON.stringify(trace()));
  const sessionUrl = pathToFileURL(path.join(BENCHMARKS_ROOT,'lib','standalone-session.mjs')).href;
  const modules = {
    'dsh-session':`export { StandaloneSession as Session } from '${sessionUrl}'; export class SessionStore {}`,
    'dsh-llm':'export class BlockAssembler {}',
    'dsh-compaction-tool-result-pruner':'export class ToolResultPruner {}',
    'dsh-compaction-basic':`export class BasicCompactionEngine {
      static apply(c) {
        c.provide('compaction',{async compactIfNeeded(agent) {
          const options = {messages:[agent.session.deriveEventMessage(agent.session.eventAt(1))]};
          for await (const chunk of c.get('llm').stream(options)) {
            if (chunk.type === 'text-delta' && chunk.text !== 'PRIVATE_RESPONSE') throw Error();
          }
          return {compacted:false};
        }});
      }
    }`,
    cordis:`export class Context {
      plugin(p) { const result = typeof p.apply === 'function' && Object.hasOwn(p,'apply') ? p.apply(this) : null;
        return {await: async () => result}; }
      provide(k,v) { this[k] = v; }
      get(k) { return this[k]; }
      async stop() {}
    }`,
  };
  for (const [name,source] of Object.entries(modules)) {
    const root = path.join(dir,'@deepseek-ai',name);
    fs.mkdirSync(path.join(root,'lib'),{recursive:true});
    fs.writeFileSync(path.join(root,'package.json'),JSON.stringify({type:'module',main:'lib/index.js'}));
    fs.writeFileSync(path.join(root,'lib','index.js'),source);
  }
  const replay = run(['--input',input,'--host-modules',dir]);
  assert.equal(replay.status,0,replay.stderr);
  assert.doesNotMatch(replay.stdout,/PRIVATE/);
  const basic = JSON.parse(replay.stdout).runs[1];
  assert.equal(basic.arm,'dsh-basic');
  assert.equal(basic.requests.length,2);
  assert.equal(basic.requests[1].repeat,true);
});

test('offline replay isolates arms, inspects tool groups and remounts with fixed responses, without exporting bodies', t => {
  const dir = tmp(t);
  const input = path.join(dir,'in.json');
  const out = path.join(dir,'out');
  fs.writeFileSync(input,JSON.stringify(trace()));
  const args = ['--input',input,'--arms','uncompressed,sliding-window,naive-summary','--idle-ms','10','--out-dir',out];
  const record = run(args);
  assert.equal(record.status,0,record.stderr);
  const read = ext => fs.readFileSync(path.join(out,'trace-replay.'+ext),'utf8');
  for (const ext of ['json','md','html']) assert.doesNotMatch(read(ext),/PRIVATE|PRIVATE_RESPONSE|in\.json/);
  const report = JSON.parse(read('json'));
  assert.equal(report.eligibleForLeaderboard,false);
  const [baseline,sliding,summary] = report.runs;
  assert.equal(baseline.generations,0);
  assert.equal(sliding.generations,1);
  assert.equal(sliding.checks[0].selection.beforeGroups.openGroups,1);
  assert.equal(sliding.checks[1].selection.afterGroups.orphanResults,0);
  assert.ok(sliding.checks[2].remountMs >= 0 && sliding.idle.rssBytes > 0);
  assert.ok(summary.requests.length > 0);
  assert.match(run(args).stderr,/fresh destination/);
  fs.writeFileSync(input,JSON.stringify({...trace(),responses:[]}));
  const missing = run(['--input',input,'--arms','naive-summary']);
  assert.notEqual(missing.status,0);
  assert.match(missing.stderr,/FIXED_RESPONSE_EXHAUSTED/);
});
