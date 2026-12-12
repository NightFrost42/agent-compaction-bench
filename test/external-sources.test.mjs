import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFile, spawnSync } from 'node:child_process';
import { readContextInstance } from '../lib/source-audit.mjs';
import { promisify } from 'node:util';
import { BENCHMARKS_ROOT, loadCuratedManifest } from '../lib/config.mjs';
import { buildSplit, sourceGroups } from '../lib/holdout.mjs';
import { buildPaper } from '../lib/paper.mjs';
import { sourceScenario } from '../lib/preflight.mjs';
import { externalCoverage } from '../lib/quality-views.mjs';
import { DATASET_CANDIDATES } from '../lib/dataset-paths.mjs';
import { parseChoice, documentChunks, configureExternal, prepareSource } from '../lib/external-sources.mjs';

function temporary(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'acb-opt-in-'));
  t.after(() => fs.rmSync(dir,{recursive:true,force:true}));
  return dir;
}

test('external adapters require explicit selection, original inputs and preflight-compatible budgets', t => {
  const cacheDir = temporary(t);
  const manifest = loadCuratedManifest();
  for (const bid of ['B15','B16']) {
    assert.ok(manifest.benchmarks[bid].optIn);
    assert.ok(!Object.values(manifest.profiles).some(p => p.benchmarks?.includes(bid)));
    const base = {manifest,cacheDir,benchmarks:[bid],models:[],sampling:{mode:'random'}};
    assert.throws(() => configureExternal(base,{}),/EXTERNAL_SELECTION/);
    assert.throws(() => configureExternal({...base,models:[{contextWindow:2048,maxTokens:2048}]},{}),/INVALID_BUDGET/);
    const {files,source} = DATASET_CANDIDATES[bid];
    assert.throws(() => prepareSource({source,'cache-dir':cacheDir,'dry-run':true}),/MISSING_SOURCE_FILE/);
    assert.ok(!fs.existsSync(path.join(cacheDir,'datasets')));
    fs.writeFileSync(path.join(cacheDir,files[0]),'{}');
    assert.throws(() => configureExternal(base,{split:true}),/SOURCE_INDEX_MISMATCH/);
    assert.throws(() => buildSplit({cacheDir,benchmarks:[bid]}),/SOURCE_INDEX_MISMATCH/);
  }
  assert.throws(() => configureExternal({benchmarks:['B15']},{'document-mode':'native'}),/requires B16/);
  assert.throws(() => configureExternal({benchmarks:['B16']},{'document-mode':'truncate'}),/requires B16/);
});

test('choice scoring rejects contradictions, explanations and blank replies', () => {
  for (const s of [' B ','(B)','**B**','The answer is (B).','Final answer: b']) assert.equal(parseChoice(s),'B');
  for (const s of ['B or D','Answer is B. Answer is C.','ABC','A\nA','B because','',null,'(E)']) assert.equal(parseChoice(s),null);
});

test('material grouping connects shared seed, prefix and stream across unselected variants', () => {
  const groups = sourceGroups('B15',[
    {id:'a',seedBlock:1,firstBodySha256:1,streamSha256:1},
    {id:'b',seedBlock:1,firstBodySha256:2,streamSha256:2},
    {id:'c',seedBlock:2,firstBodySha256:2,streamSha256:3},
    {id:'d',seedBlock:3,firstBodySha256:3,streamSha256:3},
    {id:'e',seedBlock:4,firstBodySha256:4,streamSha256:4},
  ]);
  assert.equal(groups.a,groups.d);
  assert.notEqual(groups.d,groups.e);
});

test('document transport is lossless across surrogate pairs, whitespace and chunk boundaries', () => {
  const value = ' \n系😀\t\r\n'.repeat(9000);
  for (const step of [2,3,8192]) {
    const parts = [...documentChunks(value,step)];
    assert.equal(parts.join(''),value);
    assert.ok(parts.every(s => Buffer.from(s).toString() === s && s.length <= step));
  }
  assert.throws(() => [...documentChunks(value,1)],/chunk size/);
  assert.equal(sourceScenario('B15',{operations:4,streamedTokens:100}).input,250+4096+192);
  assert.deepEqual(sourceScenario('B16',{contextBytes:300}),{input:612,output:16});
  assert.equal(sourceScenario('B14',{}),null);
});

test('coverage keeps failures, unavailable verdicts, untriggered arms and different protocols distinct', () => {
  const row = {benchId:'B15',arm:'uncompressed',windowBudget:{protocol:'reply',effectiveWindow:32768,reservedOutput:2048}};
  const [a,b] = externalCoverage([
    {...row,status:'completed',accuracyPct:100,compactionTriggered:true,details:{tokensVerified:true,snapshots:2}},
    {...row,status:'failed',errorCode:'CONTEXT_LENGTH_EXCEEDED',compactionTriggered:false,hardWindowRejectCount:1},
    {...row,status:'failed',errorCode:'INVALID_JUDGE_RESULT'},
    {...row,benchId:'B16',status:'completed',accuracyPct:0,details:{validChoice:false},windowBudget:{protocol:'native'}},
    {...row,benchId:'B14'},
  ]);
  assert.deepEqual([a.completed,a.failed,a.unresolved,a.triggered,a.notTriggered,a.unknown,a.overflow,a.verified],Array(8).fill(1));
  assert.equal(a.accuracyPct,50);
  assert.equal(a.triggeredAccuracyPct,100);
  assert.equal(b.triggeredAccuracyPct,null);
  assert.equal(b.invalidChoices,1);
  assert.equal(b.mode,'native');
});

// Optional end-to-end regression. Only pinned upstream development IDs can be used.
// There is no remote endpoint or judge fallback. Do not interpret fixed replies as scores.
const cache = process.env.ACB_EXTERNAL_TEST_CACHE;
if (cache) test('pinned development tasks through the isolated workers and a loopback-only fixed responder', async t => {
  const cacheDir = path.resolve(cache);
  const out = temporary(t);
  const benchmarks = ['B15','B16'];
  for (const source of ['contextbench','longbench-v2']) prepareSource({source,'cache-dir':cacheDir,'dry-run':true});
  const split = buildSplit({cacheDir,benchmarks});
  const paper = buildPaper({split,cacheDir,partition:'development',size:16});
  assert.equal(new Set(paper.tasks.map(r => r.group)).size,16);
  const rolling = buildPaper({split,cacheDir,partition:'development',size:16,board:'rolling',round:1,exclude:paper});
  assert.ok(rolling.tasks.every(r => !paper.tasks.some(s => r.group === s.group)));
  const partitions = new Map();
  for (const d of Object.values(split.datasets)) for (const r of d.tasks) {
    if (partitions.has(r.group)) assert.equal(partitions.get(r.group),r.partition);
    partitions.set(r.group,r.partition);
  }
  let reply, requests = 0;
  const server = http.createServer((req,res) => {
    req.resume();
    req.on('end',() => {
      requests++;
      res.writeHead(200,{'content-type':'text/event-stream'});
      const chunk = (delta,finish_reason) => 'data: '+JSON.stringify({id:'local',object:'chat.completion.chunk',
        model:'offline-static',choices:[{index:0,delta,finish_reason}]})+'\n\n';
      res.end(chunk({role:'assistant',content:reply},null)+chunk({},'stop')+'data: [DONE]\n\n');
    });
  });
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
  t.after(() => server.close());
  const run = async (name,bid,ids,opts=[],arms='uncompressed,sliding-window') => {
    for (const id of ids) assert.ok(split.datasets[bid].tasks.some(r => r.id === id && r.partition === 'development'));
    reply = bid === 'B15' ? 'READY_FOR_NEXT_OP' : '(A)';
    const dest = path.join(out,name);
    const args = ['cli.mjs','run','--cache-dir',cacheDir,'--no-dsh','--no-auto-prepare','--arms',arms,
      '--model','offline-static','--api-key-env','ACB_TEST_TOKEN','--base-url','http://127.0.0.1:'+server.address().port+'/v1',
      '--job-retries','0','--benchmarks',bid,'--sampling','custom','--tasks',ids.join(','),'--yes','--out-dir',dest,...opts];
    const exec = more => promisify(execFile)(process.execPath,[...args,...more],{cwd:BENCHMARKS_ROOT,windowsHide:true,
      env:{...process.env,ACB_TEST_TOKEN:'loopback-only',OPENAI_API_KEY:'',NO_PROXY:'127.0.0.1',HTTP_PROXY:'',HTTPS_PROXY:'',ALL_PROXY:''}});
    await exec([]);
    const rows = fs.readFileSync(path.join(dest,'results',bid+'.jsonl'),'utf8').trim().split(/\r?\n/).map(JSON.parse);
    assert.equal(rows.length,arms.split(',').length*ids.length);
    assert.ok(rows.every(r => split.datasets[bid].tasks.find(t => t.id === r.taskId).group === r.materialGroup));
    assert.ok(rows.every(r => r.windowBudget.messageBudget === r.controlledContextWindow - 2048));
    assert.match(fs.readFileSync(path.join(dest,'report.md'),'utf8'),/Adapted public tasks and trigger coverage/);
    assert.match(fs.readFileSync(path.join(dest,'report.html'),'utf8'),/externalCoverage/);
    if (name === 'native') {
      const prior = requests;
      await exec(['--resume']);
      assert.equal(requests,prior);
      await assert.rejects(exec(['--resume','--document-mode','replay']),/RESUME/);
    }
    return rows;
  };
  const short = await run('families','B15',['sudoku-sketchpad-t4-seed45','kv-store-R130-seed43',
    'log-triage-L160-seed42','needle-retention-K4-C4-seed42'],[],'uncompressed');
  for (const r of short) {
    assert.equal(r.details.terminatedBy,'stream_exhausted');
    assert.equal(r.details.snapshots,r.details.operations*2);
    assert.ok(r.details.tokensVerified);
    assert.deepEqual(r.details.steps.map(s => s.op),Array.from({length:r.details.operations},(_,i)=>i+1));
  }
  const index = JSON.parse(fs.readFileSync(path.join(cacheDir,'datasets','b15_contextbench.json')));
  const reference = spawnSync(process.env.ACB_CONTEXTBENCH_PYTHON || 'python',[
    '-I','-B','-X','utf8',path.join(BENCHMARKS_ROOT,'test','contextbench-reference.py'),cacheDir],
    {encoding:'utf8',windowsHide:true,timeout:30000,input:JSON.stringify(short.map(r =>
      readContextInstance(path.join(cacheDir,'contextbench'),index.items.find(t => t.id === r.taskId))))});
  assert.equal(reference.status,0,reference.stderr);
  assert.deepEqual(reference.stdout.trim().split(/\r?\n/).map(JSON.parse),
    short.map(({details:r}) => [r.terminatedBy,r.delivered,r.verifierReward,r.peakTokens]));
  const pressure = ['needle-retention-K4-C24-seed42'];
  const compact = await run('compact','B15',pressure);
  const rejected = compact.find(r => r.arm === 'uncompressed');
  assert.equal(rejected.errorCode,'CONTEXT_LENGTH_EXCEEDED');
  assert.equal(rejected.accuracyPct,0);
  assert.equal(rejected.details.snapshots,2*rejected.details.delivered);
  assert.deepEqual(rejected.details.steps.at(-1).sentFrames,[]);
  assert.ok(rejected.details.steps.at(-1).rejectedTokens > 30720);
  const sliding = compact.find(r => r.arm === 'sliding-window');
  assert.ok(sliding.compactionTriggered && sliding.details.delivered === 24);
  assert.ok(sliding.details.steps.some(s => s.after > s.before));
  assert.ok(sliding.compactionSnapshots.some(s => s.beforeState.verbatimOps > s.afterState.verbatimOps));
  assert.ok(sliding.details.steps.every(s => s.sentFrames[0].currentVerbatim));
  assert.equal(sliding.longSession.length,sliding.compactionSnapshots.length);
  assert.equal(sliding.longSession.at(-1).endedBy,'observation-end');
  assert.ok(sliding.longSession.slice(0,-1).every(g => g.endedBy === 'next-compaction'));
  assert.ok(sliding.longSession.every(g => g.points[0].firstInputTokens == null));
  assert.ok(sliding.turnLandmarks.every(m => m.preAction && m.preAction.requests < m.requests));
  assert.ok(sliding.localResources.mount.ms >= 0);
  const long = await run('long','B15',pressure,['--window-scale','100k']);
  assert.ok(long.every(r => r.details.budgetMode === 'adapted' && r.details.delivered === 24));
  const doc = ['66ed3148821e116aacb1f2ce'];
  const replay = await run('replay','B16',doc);
  assert.ok(replay.some(r => r.compactionTriggered && r.details.validChoice));
  const before = requests;
  const overflow = await run('overflow','B16',doc,['--document-mode','native']);
  assert.ok(overflow.every(r => r.errorCode === 'CONTEXT_LENGTH_EXCEEDED'));
  assert.equal(requests,before);
  const native = await run('native','B16',doc,['--document-mode','native','--window-scale','100k']);
  assert.ok(native.every(r => r.details.chunks === 0 && r.details.validChoice && !r.compactionTriggered));
  assert.equal(requests,before+2);
});
