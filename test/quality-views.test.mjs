import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { collapseTrials, leaderboardViews, qualityViews } from '../lib/quality-views.mjs';
import { indexArms, qualityStability } from '../lib/paired-analysis.mjs';
import { analyzeStudy, loadStudy } from '../lib/study.mjs';
import { compareStudies } from '../lib/regression.mjs';
import { analyzeSeries } from '../lib/series.mjs';
import { renderStudy } from '../lib/study-report.mjs';
import { qualityViewTables } from '../lib/comparison-tables.mjs';

// Score vectors only. No benchmark prompts, additional tasks or calls.
const row = (benchId, taskId, ...scores) => ({ benchId, taskId, scores });
const names = ['uncompressed','a','b'];
const board = names.slice(1).map(armName => ({armName}));
const observations = rows => rows.flatMap(r => r.scores.map((accuracyPct,i) => ({
  benchId: r.benchId, taskId: r.taskId, accuracyPct, status: 'completed', arm: names[i], modelId: 'm', modelRouteUsed: 'm',
})));
const mixed = [
  row('B09','50e1ac9_1',100,100,10),
  row('B10','retail:0_t1',100,0,60),
  row('B10','retail:0_t2',100,0,60),
  row('B01','71315a70',100,100,80),
];
const view = (data,mode) => data.views.find(v => v.mode === mode);

test('lost reference points cannot be cancelled by improvements or multiplied by repeated trials', () => {
  const risk = qualityViews(mixed,names).risks;
  assert.equal(risk[0].lostReferencePct,33.3333);
  assert.equal(risk[1].lostReferencePct,50);
  const reversed = qualityViews(mixed.map(r => ({...r,scores:[r.scores[1],r.scores[2]]})),['base','candidate']);
  assert.equal(reversed.risks[0].lostReferencePct,55);
  assert.equal(qualityViews(mixed.map(r => ({...r,scores:[0,100]})),['base','candidate']).risks[0].lostReferencePct,null);
});

test('record, task, benchmark and capability weighting use one paired cohort and identify actual reversals', () => {
  const d = qualityViews(mixed,names);
  assert.deepEqual([d.records,d.tasks,d.repeated],[4,3,1]);
  assert.deepEqual(view(d,'record').leaders,['b']);
  assert.deepEqual(view(d,'task').leaders,['a']);
  assert.deepEqual(view(d,'task').flips,[{a:'a',b:'b',before:-1,after:1,kind:'reversed'}]);
  assert.equal(view(d,'benchmark').leaderChanged,true);
  assert.equal(view(d,'task').scores[0].accuracyPct,66.6667);
  assert.deepEqual(view(d,'category').weights,{B09:0.25,B10:0.25,B01:0.5});
  assert.equal(view(d,'category').scores[0].accuracyPct,75);
  const more = [...mixed,row('B10','retail:0_t3',100,0,60)];
  for (const mode of ['task','benchmark','category']) {
    const other = view(qualityViews(more,names),mode);
    assert.deepEqual(other.scores,view(d,mode).scores);
    assert.deepEqual(other.weights,view(d,mode).weights);
  }
});

test('one suite with more tasks and multiple suites in one capability have separate denominators', () => {
  const d = qualityViews([...mixed,row('B09','530b157_1',0,0,0)],names);
  assert.equal(view(d,'task').weights.B09,0.5);
  assert.equal(view(d,'benchmark').weights.B09,1/3);
  assert.equal(view(d,'category').weights.B09,0.25);
  assert.equal(view(d,'task').referencePct,75);
  assert.equal(view(d,'task').scores[0].retentionPct,66.6667);
  const zero = qualityViews([row('B09','50e1ac9_1',0,100,0)],names);
  assert.equal(zero.views[0].scores[0].retentionPct,null);
  assert.equal(zero.risks[0].zeroToPerfect.pct,100);
  assert.equal(zero.risks[0].perfectToZero.pct,null);
});

test('equal trial means can generate or break a tie without counting a reversal', () => {
  const rows = [row('B09','50e1ac9_1',100,100,0),row('B10','retail:0_t1',100,0,100),row('B10','retail:0_t2',100,0,100)];
  const d = qualityViews(rows,names);
  assert.deepEqual(view(d,'task').leaders,['a','b']);
  assert.equal(view(d,'task').flips[0].kind,'tied');
  rows[1].scores[2] = rows[2].scores[2] = 50;
  assert.equal(view(qualityViews(rows,names),'task').flips[0].kind,'tie-broken');
});

test('loss thresholds include boundaries, separate any-trial loss and use explicit tail counts', () => {
  const rows = [
    row('B10','retail:0_t1',100,0),row('B10','retail:0_t2',100,100),
    row('B01','71315a70',80,60),row('B11','conv-26:q0',100,20),row('B13','mrcr-2n-101',100,0),
  ];
  const r = qualityViews(rows,['base','candidate'],{pairedVersions:true}).risks[0];
  assert.deepEqual(r.thresholds.map(t => [t.pp,t.n,t.anyTrial.n]),[[20,4,4],[50,3,3],[80,2,3]]);
  assert.deepEqual(r.perfectToZero,{n:1,total:3,pct:33.3333});
  assert.deepEqual(r.worst5,{n:1,meanDeltaPp:-100});
  assert.deepEqual(r.worst10,{n:1,meanDeltaPp:-100});
  assert.equal(r.losses.length,4);
  const repeated = r.losses.find(l => l.records === 2);
  assert.deepEqual([repeated.worstRecord,repeated.worstDeltaPp,repeated.deltaPp],['retail:0_t1',-100,-50]);
  const tail = qualityViews(Array.from({length:21},(_,i) => row('B11',String(i),100,i)),['base','candidate']);
  assert.deepEqual(tail.risks[0].worst5,{n:2,meanDeltaPp:-99.5});
  assert.deepEqual(tail.risks[0].worst10,{n:3,meanDeltaPp:-99});
});

test('only B10 trial suffixes collapse, chains and benchmark identities remain intact', () => {
  const key = 'chain:airline:7+airline:8';
  const data = collapseTrials([
    row('B10',key+'_t1',100,0),row('B10',key+'_t2',0,100),
    row('B09',key+'_t1',100,0),row('B09',key+'_t2',100,0),
  ]);
  assert.equal(data.length,3);
  assert.equal(data[0].taskId,key);
  assert.deepEqual(data[0].scores,[50,50]);
});

test('unknown and incomplete arms stay out, real failures count zero, custom scope is respected', () => {
  const records = observations(mixed);
  const ref = records.find(r => r.arm === 'a' && r.benchId === 'B01');
  const weights = {mode:'custom',weightsByBench:{B01:0.8,B09:0.2,B10:0}};
  const filtered = [{armName:'a'},{armName:'b',isPartial:true}];
  ref.status = 'failed';
  const result = leaderboardViews(indexArms(records),filtered,weights);
  assert.equal(result.records,2);
  assert.equal(result.risks.length,1);
  assert.equal(result.risks[0].perfectToZero.n,1);
  assert.equal(view(result,'custom').scores[0].accuracyPct,20);
  assert.equal(view(result,'task').scores[0].accuracyPct,50);
  ref.errorCode = 'INVALID_JUDGE_RESULT';
  assert.equal(leaderboardViews(indexArms(records),filtered,weights),null);
  assert.equal(leaderboardViews(indexArms([]),board),null);
});

test('task bootstrap collapses trials before making material blocks and keeps raw report intact', () => {
  const index = indexArms(observations(mixed));
  const raw = qualityStability(index,board);
  const byTask = qualityStability(index,board,null,{averageTrials:true});
  assert.deepEqual([raw.tasks,byTask.tasks,raw.blocks,byTask.blocks],[4,3,3,3]);
  assert.equal(raw.pairs[0].losses,2);
  assert.equal(byTask.pairs[0].losses,1);
  assert.equal(byTask.pairs[0].accuracyDeltaPp,16.67);
  assert.deepEqual(qualityStability(index,board),raw);
});

function study(t, run, change = () => {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'acb-weight-'));
  t.after(() => fs.rmSync(dir,{recursive:true,force:true}));
  fs.mkdirSync(path.join(dir,'results'));
  const plan = { B01:['71315a70'], B09:['50e1ac9_1'], B10:['retail:0'] };
  const config = { models:[{id:'m'}], arms:names.map(id => ({id})),
    samplingMap:Object.fromEntries(Object.entries(plan).map(([id,taskIds]) => [id,{taskIds,seed:7}])),
    experimentIdentity:{version:2,base:'one',controls:{runner:'same'},arms:{uncompressed:'ref',a:'a',b:'b'}} };
  fs.writeFileSync(path.join(dir,'resolved-config.json'),JSON.stringify(config));
  for (const bid of Object.keys(plan)) {
    const rows = observations(mixed.filter(r => r.benchId === bid));
    rows.forEach((r,i) => {r.jobAttemptId = [run,bid,i].join('-'); change(r);});
    fs.writeFileSync(path.join(dir,'results',bid+'.jsonl'),rows.map(r => JSON.stringify(r)).join('\n')+'\n');
  }
  return loadStudy(dir);
}

test('version comparison uses task means for differences and bootstrap and preserves billing counts', t => {
  const s = study(t,'one');
  const comparison = compareStudies(s,s,{baseArm:'a',candidateArm:'b'});
  const m = comparison.models[0];
  assert.deepEqual([m.quality.records,m.quality.tasks,m.quality.deltaPp],[4,3,-16.6667]);
  assert.equal(m.cost.common,4);
  assert.equal(m.qualityViews.views[0].scores[1].deltaPp,2.5);
  assert.equal(m.qualityViews.views[1].leaderChanged,true);
  assert.equal(m.qualityViews.risks[0].losses[0].taskId,'50e1ac9_1');
  assert.equal(m.engineering.qualityGate,false);
  const different = study(t,'another');
  different.config.samplingMap.B10.seed = 2;
  assert.equal(compareStudies(s,different,{baseArm:'a',candidateArm:'b'}).models[0].qualityViews,null);
  const {md,html} = renderStudy(comparison,true);
  assert.match(html,/data-suite="B10"/);
  assert.match(html,/data-outcome="regressed"/);
  assert.match(html,/同题准确率 -16.67 pp/);
  assert.match(md,/同题准确率 -16.67 pp/);
  assert.match(html,/data-cases/);
  assert.ok(html.indexOf('data-suite="B09"') < html.indexOf('data-suite="B10"'));
  for (const content of [md,html]) {
    assert.match(content,/严重退化与尾部表现/);
    assert.match(content,/任一试次出现退化/);
    assert.match(content,/最差试次题号/);
    assert.match(content,/任务等权/);
  }
});

test('analysis keeps original rank and alerts to a pair reversal in each report format', t => {
  const result = analyzeStudy(study(t,'first'));
  const m = result.models[0];
  assert.equal(m.stability.tasks,4);
  assert.equal(m.taskStability.tasks,3);
  assert.equal(m.qualityViews.tasks,3);
  const {md,html} = renderStudy(result);
  for (const content of [md,html]) assert.match(content,/Changed pairs/);
  assert.ok(qualityViewTables(m.qualityViews,true).some(t => t.title === '排名翻转检查'));
});

test('series first averages trials within each run, then measures variation across runs', t => {
  const first = study(t,'first');
  const second = study(t,'second',r => {
    if (r.arm === 'a' && r.taskId === 'retail:0_t2') r.accuracyPct = 100;
  });
  const series = analyzeSeries([first,second]);
  const a = series.models[0].arms.find(a => a.arm === 'a');
  assert.equal(a.tasks.length,3);
  assert.equal(a.repeated,3);
  assert.equal(a.changed,1);
  assert.equal(a.runs[0].recordAccuracyPct,50);
  assert.equal(a.runs[0].accuracyPct,66.6667);
  assert.equal(a.tasks.find(t => t.taskId === 'retail:0').rangePp,50);
});
