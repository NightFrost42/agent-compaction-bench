import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { analyzeStudy, loadStudy, assignBlocks, describeTask, sensitivity } from '../lib/study.mjs';
import { indexArms } from '../lib/paired-analysis.mjs';
import { compareStudies } from '../lib/regression.mjs';
import { analyzeSeries, seriesPlan } from '../lib/series.mjs';
import { renderStudy } from '../lib/study-report.mjs';
import { attachSplit, buildSplit } from '../lib/holdout.mjs';
import { paperPlanFingerprint } from '../lib/run-integrity.mjs';
import { recordJudgeInput, withEpisodeTiming } from '../lib/episode-telemetry.mjs';

function workspace(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acb-study-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const write = (f, x) => fs.writeFileSync(f, JSON.stringify(x));
const cli = (...args) => spawnSync(process.execPath, ['cli.mjs', ...args], { encoding: 'utf8', windowsHide: true });
const pair = { baseArm: 'dsh-basic', candidateArm: 'candidate' };
const armIds = ['uncompressed', 'dsh-basic', 'candidate'];
// Metadata only. These rows are never passed to a worker.
function archive(dir, name, adapt = () => {}, change = () => {}) {
  const root = path.join(dir, name);
  fs.mkdirSync(path.join(root, 'results'), { recursive: true });
  const ids = ['conv-26:q0','conv-26:q1','conv-30:q0','conv-41:q0'];
  const config = {
    models: [{ id: 'model' }], arms: armIds.map(id => ({ id })),
    samplingMap: { B11: { taskIds: ids, seed: 42 } },
    experimentIdentity: { version: 2, base: 'base', controls: { runner: 'a' }, arms: Object.fromEntries(armIds.map(id => [id,id])) },
  };
  change(config);
  write(path.join(root, 'resolved-config.json'), config);
  const rows = ids.flatMap((taskId,i) => armIds.map(arm => {
    const row = { arm, taskId, benchId: 'B11', modelId: 'model', status: 'completed',
      accuracyPct: arm === 'uncompressed' ? 100 : arm === 'dsh-basic' ? 75 : [73,75,76,78][i],
      jobAttemptId: [name, arm, i].join('-'), modelRouteUsed: 'model', usd: 0,
      compactionTriggered: arm !== 'uncompressed' && i !== 0, compactionCount: i ? 1 : 0,
      details: { prediction: 'PRIVATE_FIELD', generationAtFirstAction: i, actions: { firstReferenceMatch: i !== 0 } },
      judgeInputHash: 'b'.repeat(64), endToEndWallMs: 100 + i };
    adapt(row,i);
    return row;
  }));
  fs.writeFileSync(path.join(root,'results','B11.jsonl'),rows.filter(r => !r.skip).map(r => JSON.stringify(r)).join('\n') + '\n');
  return root;
}

test('analysis pairs all eligible arms, groups sources, and keeps the failure denominator', t => {
  const root = archive(workspace(t),'run',(r,i) => {
    if (i === 1 && r.arm === 'candidate') Object.assign(r,{ status: 'failed',errorCode:'CONTEXT_LENGTH_EXCEEDED' });
  });
  const study = loadStudy(root);
  const result = analyzeStudy(study);
  const m = result.models[0];
  assert.equal(m.stability.blocks,3);
  assert.equal(m.stability.tasks,4);
  assert.ok(m.stability.contenders.includes('dsh-basic'));
  assert.equal(m.stability.validDraws,2000);
  const c = m.coverage.find(r => r.arm === 'candidate');
  assert.equal(c.commonTriggered,3);
  assert.equal(c.failures,1);
  assert.equal(c.overflow,1);
  assert.equal(c.accuracyPct,56.75);
  assert.equal(m.tasks[1].spreadPp,75);
  assert.equal(m.sensitivity.omissions.filter(o => o.kind === 'material').length,3);
  assert.equal(JSON.stringify(result).includes('PRIVATE_FIELD'),false);
  assert.deepEqual(result,analyzeStudy(study));
});

test('chains, repeated trials and shared repositories never split within a stratum', () => {
  const rows = ['chain:conv-26:q0+conv-30:q0','conv-26:q1','conv-30:q2'].map(taskId => ({benchId:'B11',taskId}));
  const trials = ['ticket_t1','ticket_t2'].map(taskId => ({benchId:'B10',taskId}));
  const repo = ['project-1','project-2'].map(taskId => ({benchId:'B06',taskId}));
  const personas = ['P12-CASE-001/d45','P12-NEW-002/d45'].map(taskId => ({benchId:'B12',taskId}));
  assignBlocks([...rows,...trials,...repo,...personas]);
  for (const set of [rows,trials,repo,personas]) assert.equal(new Set(set.map(r => r.studyBlock)).size,1);
  const ref = { status: 'completed', arm:'uncompressed', accuracyPct: 85 };
  const drop = { status: 'completed', arm:'head-drop', accuracyPct: 10 };
  assert.equal(describeTask([ref,drop]).historyGapPp,null);
  assert.equal(describeTask([ref,{ ...drop, compactionTriggered:true }]).historyGapPp,75);
});

test('material mapping is labeled and cannot silently overwrite a conflicting source digest', t => {
  const dir = workspace(t);
  const groups = {checksum:'map',datasets:{B11:{sha256:'digest',tasks:[
    {id:'conv-26:q0',group:'same'}, {id:'conv-26:q1',group:'same'}, {id:'conv-30:q0',group:'same'},
  ]}}};
  const a = loadStudy(archive(dir,'mapped'),{groups});
  assert.equal(a.integrity.material.mapped,3);
  assert.equal(a.integrity.material.inferred,1);
  assert.equal(analyzeStudy(a).models[0].stability.blocks,2);
  assert.equal(compareStudies(a,a,pair).compatibility.level,'descriptive-only');
  const changed = archive(dir,'changed',undefined,c => {c.samplingMap.B11.sourceSha256 = 'old';});
  assert.throws(() => loadStudy(changed,{groups}),/GROUP_SOURCE_MISMATCH/);
});

test('omission detects leader changes and discloses custom versus equal benchmark weights', () => {
  const rows = ['B01','B03'].flatMap((benchId,i) => armIds.map((arm,j) => ({
    arm,benchId,taskId:benchId,status:'completed',accuracyPct:[[100,75,40],[100,10,60]][i][j],
  })));
  assignBlocks(rows);
  const x = sensitivity(indexArms(rows),armIds.slice(1),{mode:'custom',weightsByBench:{B01:0.8,B03:0.2}},['B03']);
  assert.deepEqual(x.full.leaders,['dsh-basic']);
  assert.deepEqual(x.official.leaders,['candidate']);
  assert.deepEqual(x.equalBenchmark.leaders,['candidate']);
  assert.ok(x.omissions.find(o => o.kind === 'benchmark' && o.benchId === 'B01').changed);
});

test('matched conditions require a declared margin and interval before engineering comparisons', t => {
  const dir = workspace(t);
  const a = loadStudy(archive(dir,'a'));
  const b = loadStudy(archive(dir,'b', (r,i) => {
    if (i === 1 && r.arm === 'candidate') r.usd = null;
  }));
  const report = compareStudies(a,b,{ ...pair,marginPp:5 });
  assert.equal(report.compatibility.level,'matched-controls');
  const m = report.models[0];
  assert.equal(m.quality.groups,3);
  assert.equal(m.quality.deltaPp,0.5);
  assert.equal(m.engineering.qualityGate,true);
  const plot = renderStudy(report).html;
  assert.match(plot,/Within declared margin/);
  assert.match(plot,/class="whisker"/);
  assert.match(plot,/class="tolerance"/);
  assert.equal(m.engineering.firstActionPct.delta.n,3);
  assert.equal(m.engineering.endToEndMs.base.p95,103);
  assert.equal(m.bothTriggered.tasks,3);
  assert.equal(m.cost.unpriced,1);
  assert.equal(m.cost.scored.n,3);
  assert.equal(m.cost.scored.netSavingsUsd,0);
  assert.equal(compareStudies(a,b,pair).models[0].engineering.qualityGate,false);
  assert.throws(() => compareStudies(a,b,{ ...pair,marginPp:-2 }),/margin-pp/);
  assert.equal(compareStudies(a,a,{...pair,candidateArm:pair.baseArm,marginPp:5}).models[0].quality.ci95Pp,null);
});

test('identical observed tasks from different paper rounds cannot be paired or pooled', t => {
  const dir = workspace(t);
  const study = round => loadStudy(archive(dir,'paper-' + round,undefined,c => {
    c.paperIdentity = { checksum: String(round).repeat(64), board:'rolling', round, partition:'development',
      seed:42, size:4, coverage:[{category:'memory',selected:4}] };
    c.experimentIdentity.paperPlan = paperPlanFingerprint(c);
  }));
  const a = study(1), b = study(2);
  const result = compareStudies(a,b,pair);
  assert.ok(result.compatibility.mismatches.includes('paperIdentity'));
  assert.equal(result.models[0].quality.interpretation,'incompatible');
  assert.equal(result.models[0].cost,null);
  assert.throws(() => analyzeSeries([a,b]),/SERIES_MISMATCH/);
  const analysis = analyzeStudy(a);
  assert.equal(analysis.models[0].paperBoard.status,'complete');
  assert.match(renderStudy(analysis,true).html,/滚动卷 #1/);
  const out = path.join(dir,'review');
  const report = cli('report','--run-dir',a.root,'--out-dir',out,'--lang','zh');
  assert.equal(report.status,0,report.stderr);
  const summary = JSON.parse(fs.readFileSync(path.join(out,'summary.json'),'utf8'));
  assert.deepEqual(summary.comparisons.model.paperBoard,analysis.models[0].paperBoard);
  const {decision,paperBoard} = summary.comparisons.model;
  assert.equal(decision.partition,'development');
  assert.equal(decision.leadingPair,null);
  assert.deepEqual(decision.rows.filter(r => r.rank != null).map(r => [r.arm,r.rank,r.retentionPct]),
    paperBoard.scores.map(r => [r.arm,r.rank,r.retentionPct]));
  assert.equal(summary.runConfig.paperIdentity.checksum,a.config.paperIdentity.checksum);
  assert.match(fs.readFileSync(path.join(out,'report.md'),'utf8'),/滚动卷 #1/);
  assert.match(fs.readFileSync(path.join(out,'report.html'),'utf8'),/paperBoard/);
  a.config.samplingMap.B11.taskIds.reverse();
  write(path.join(a.root,'resolved-config.json'),a.config);
  assert.throws(() => loadStudy(a.root),/PAPER_PLAN_MISMATCH/);
  assert.match(cli('report','--run-dir',a.root,'--out-dir',out).stderr,/PAPER_PLAN_MISMATCH/);
});

test('incompatible, incomplete and legacy evidence cannot pass the quality gate', t => {
  const dir = workspace(t);
  const a = loadStudy(archive(dir,'main'));
  const b = loadStudy(archive(dir,'changed',undefined,c => { c.samplingMap.B11.seed = 21; }));
  const different = compareStudies(a,b,pair);
  assert.equal(different.compatibility.level,'incompatible');
  assert.equal(different.models[0].engineering,null);
  assert.equal(different.models[0].cost,null);
  const blocked = renderStudy(different,true);
  assert.doesNotMatch(blocked.html,/class="plot-row combined"|data-suite="/);
  assert.match(blocked.md,/对照条件不兼容/);
  assert.ok(different.models[0].cases.every(c => c.deltaPp === null));
  const missing = loadStudy(archive(dir,'missing',(r,i) => { r.skip = i === 0 && r.arm === 'candidate'; }));
  assert.equal(compareStudies(a,missing,pair).compatibility.level,'incompatible');
  const legacy = loadStudy(archive(dir,'legacy',undefined,c => { delete c.experimentIdentity; }));
  assert.equal(compareStudies(a,legacy,pair).compatibility.level,'descriptive-only');
  const invalid = loadStudy(archive(dir,'invalid',(r,i) => {
    if (i === 1 && r.arm === 'candidate') Object.assign(r,{status:'failed',errorCode:'INVALID_JUDGE_RESULT'});
  }));
  const result = compareStudies(a,invalid,pair);
  assert.equal(result.compatibility.level,'descriptive-only');
  assert.equal(result.models[0].quality.tasks,3);
  assert.equal(result.models[0].unresolved,1);
  const view = renderStudy(result);
  assert.match(view.html,/Descriptive only/);
  assert.match(view.html,/data-outcome="unresolved"/);
});

test('new CLI reports protect inputs, escape identifiers, omit bodies and support both output modes', t => {
  const dir = workspace(t);
  const root = archive(dir,'run');
  const dest = path.join(dir,'report');
  const raw = cli('analyze','--run-dir',root);
  assert.equal(raw.status,0,raw.stderr);
  const r = JSON.parse(raw.stdout);
  r.models[0].model = '<script>alert(1)</script>';
  const {html,md} = renderStudy(r,true);
  assert.ok(!html.includes('<script>alert') && !md.includes('<script>'));
  assert.doesNotThrow(() => new Function(html.match(/<script>([\s\S]+?)<\/script>/)[1]));
  assert.match(cli('stability','--run-dir',root,'--out-dir',path.join(root,'bad')).stderr,/READ_ONLY_RESULTS/);
  const c = cli('compare','--base-run',root,'--candidate-run',root,'--base-arm','dsh-basic','--candidate-arm','candidate','--out-dir',dest,'--lang','zh');
  assert.equal(c.status,0,c.stderr);
  for (const ext of ['html','md','json']) {
    assert.ok(!fs.readFileSync(path.join(dest,'comparison.' + ext),'utf8').includes('PRIVATE_FIELD'));
  }
  assert.deepEqual(fs.readdirSync(root).sort(),['resolved-config.json','results']);
});

function pool(dir) {
  const historyDir = path.join(dir,'history');
  fs.mkdirSync(path.join(historyDir,'old','results'),{recursive:true});
  const file = path.join(dir,'b11_locomo.json');
  const items = Array.from({length:12},(_,i) => ({id:'conv-' + (i>>1) + ':q' + i, sample_id:'conv-' + (i>>1)}));
  write(file,{items});
  write(path.join(historyDir,'old','results','B11.jsonl'),{taskId:'chain:conv-0:q0+conv-1:q2',status:'failed'});
  const manifest = { benchmarks:{ B11:{curatedTaskIds:['conv-2:q4']} }, profiles:{} };
  const opts = {manifest,cacheDir:dir,historyDir};
  const config = {manifest,benchmarks:['B11'],cacheDir:dir,sampling:{mode:'curated',customTasks:[]}};
  return { opts, file, config, historyDir };
}

test('public split freezes whole sources and refuses exposure, source drift and tampering', t => {
  const dir = workspace(t);
  const {opts,config,file,historyDir} = pool(dir);
  const split = buildSplit(opts);
  assert.deepEqual(buildSplit(opts),split);
  assert.equal(split.counts[0].restricted,6);
  assert.equal(split.counts[0].holdout.tasks,2);
  const flags = {split:path.join(dir,'split.json'),partition:'holdout','history-dir':historyDir};
  write(flags.split,split);
  const cfg = {...config};
  attachSplit(cfg,flags);
  assert.equal(cfg.splitTasks.B11.taskIds.length,2);
  assert.equal(new Set(Object.values(cfg.splitTasks.B11.materialGroups)).size,1);
  assert.throws(() => attachSplit({...config},{...flags,seed:7}),/SPLIT_CONFLICT/);
  write(path.join(historyDir,'old','resolved-config.json'),{samplingMap:{B11:{taskIds:[cfg.splitTasks.B11.taskIds[0]]}}});
  assert.throws(() => attachSplit({...config},flags),/HOLDOUT_EXPOSED/);
  fs.appendFileSync(file,' ');
  assert.throws(() => attachSplit({...config},flags),/SPLIT_SOURCE_MISMATCH/);
  write(flags.split,{...split,seed:9});
  assert.throws(() => attachSplit({...config},flags),/INVALID_SPLIT/);
});

test('dataset audit publishes counts only, excludes missing sources, and does not mutate the cache', t => {
  const dir = workspace(t);
  const {historyDir} = pool(dir);
  const before = fs.readdirSync(dir);
  const a = cli('audit-dataset','--cache-dir',dir,'--history-dir',historyDir,'--benchmarks','B11,B04,B03');
  assert.equal(a.status,0,a.stderr);
  const data = JSON.parse(a.stdout);
  assert.equal(data.skipped.length,2);
  assert.ok(!a.stdout.includes('conv-'));
  assert.deepEqual(fs.readdirSync(dir),before);
});

test('judge input hashes include the entire prompt, route and retries without storing text', () => {
  const digest = (suffix,route = 'm',n = 1) => {
    const t = {};
    withEpisodeTiming(t, () => {
      for (let i=0;i<n;i++) recordJudgeInput('x'.repeat(601)+suffix,100,'high',route);
    });
    assert.match(t.judgeInputHash,/^[0-9a-f]{64}$/);
    return t.judgeInputHash;
  };
  const first = digest('old');
  assert.notEqual(first,digest('new'));
  assert.notEqual(first,digest('old','fallback'));
  assert.notEqual(first,digest('old','m',2));
});

test('series separates sampling variation from repeated tasks and rejects cloned attempts', t => {
  const dir = workspace(t);
  const a = loadStudy(archive(dir,'a'));
  const b = loadStudy(archive(dir,'b',(r,i) => {
    if (i === 1 && r.arm === 'candidate') r.accuracyPct = 50;
    if (i === 0) delete r.judgeInputHash;
  }));
  const s = analyzeSeries([a,b]);
  const candidate = s.models[0].arms.find(a => a.arm === 'candidate');
  assert.equal(candidate.changed,1);
  assert.equal(candidate.repeated,4);
  assert.equal(candidate.judgeGroups,3);
  assert.equal(candidate.judgeDisagreements,1);
  assert.throws(() => analyzeSeries([a,a]),/distinct/);
  assert.throws(() => analyzeSeries([a,{...a,root:'copy'}]),/duplicate/);
  b.config.experimentIdentity.controls.runner = 'x';
  assert.throws(() => analyzeSeries([a,b]),/SERIES_MISMATCH/);
});

test('series preflight isolates repetitions, shares one budget and never dispatches in dry-run', t => {
  const dir = workspace(t);
  const config = {outDir:dir,sampling:{mode:'random',seed:42},budget:{totalUsd:2}};
  const flags = {'out-dir':dir,seeds:'2,3',repeats:'2'};
  const jobs = seriesPlan(config,flags);
  assert.equal(jobs.length,4);
  assert.equal(new Set(jobs.map(j => j['out-dir'])).size,4);
  assert.equal(jobs.reduce((n,j) => n+j['budget-usd'],0),2);
  assert.throws(() => seriesPlan(config,{...flags,partition:'holdout'}),/HOLDOUT_REUSE/);
  assert.throws(() => seriesPlan(config,{...flags,seeds:'3,3'}),/unique/);
  const res = cli('run','--dry-run','--no-dsh','--benchmarks','B13','--cache-dir',dir,'--sampling','random','--model','demo',
    '--limit','1','--seeds','3,9','--repeats','2','--out-dir',dir);
  assert.equal(res.status,0,res.stderr);
  assert.equal(res.stdout.match(/\[DRY-RUN\]/g)?.length,4);
  assert.deepEqual(fs.readdirSync(dir),[]);
});
