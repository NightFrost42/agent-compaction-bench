import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { resolveBenchmarkConfig } from '../lib/config.mjs';
import { attachSplit, buildSplit, hash } from '../lib/holdout.mjs';
import { buildPaper, paperIdentity, readPaper } from '../lib/paper.mjs';
import { experimentIdentity } from '../lib/run-integrity.mjs';
import { qualityViews, paperBoard } from '../lib/quality-views.mjs';
import { qualityViewTables } from '../lib/comparison-tables.mjs';
import { renderStudy } from '../lib/study-report.mjs';

const cli = (...args) => spawnSync(process.execPath, ['cli.mjs', ...args], { encoding: 'utf8', windowsHide: true });
const write = (f,v) => fs.writeFileSync(f,JSON.stringify(v));
const list = (n,fn) => Array.from({ length:n },(_,i) => fn(i));
const groups = paper => paper.tasks.map(r => r.group);

// Source identifiers and counters only. No question text or model requests.
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'acb-paper-'));
  t.after(() => fs.rmSync(root,{ recursive:true,force:true }));
  const cacheDir = path.join(root,'cache'), historyDir = path.join(root,'history');
  fs.mkdirSync(cacheDir);
  fs.mkdirSync(historyDir);
  const files = {
    'b11_locomo.json': { items: list(40,i => ({ id:'conv-' + (100+i%20) + ':q' + i, sample_id:'conv-' + (100+i%20),
      evidence:['PRIVATE_FIELD'] })).concat({ id:'unmapped' }) },
    'b12_ornn8_rp.json': { items:list(20,i => ({ id:'case-' + i, persona:'p' + i })) },
    'b14_memory_agent_bench.json': { items:list(20,i => ({ id:'q' + i, contextKey:'doc' + i })) },
    'b03_compact_bench.json': { items:list(20,i => ({ sample_id:'s' + i, sess:'s' + i, H:list(i+1,j => j) })) },
    'b06_swebench_verified.json': list(20,i => ({ instance_id:'v-' + i, repo:'org/p' + i })),
    'b07_multi_swebench_mini.json': { items:list(30,i => ({ instance_id:'m-' + i, org:'ORG',repo:'p' + i,
      difficulty:['easy','medium','hard'][i%3] })) },
  };
  for (const [file,data] of Object.entries(files)) write(path.join(cacheDir,file),data);
  const split = buildSplit({cacheDir,historyDir});
  const splitFile = path.join(root,'split.json');
  write(splitFile,split);
  return {root,cacheDir,historyDir,splitFile,split,partition:'development',size:16};
}

test('fixed papers balance capabilities then sources and exclude cross-suite repeats', t => {
  const opts = fixture(t);
  const p = buildPaper(opts);
  assert.deepEqual(buildPaper({ ...opts, benchmarks:Object.keys(p.sources).reverse() }),p);
  assert.equal(new Set(groups(p)).size,16);
  assert.deepEqual(p.coverage.map(c => c.selected),[4,4,0,4,0,4]);
  assert.equal(p.sources.B11.selected,2);
  assert.equal(p.sources.B11.unknownSource,1);
  assert.equal(p.sources.B12.selected,2);
  assert.ok(p.sources.B06.groups + p.sources.B07.groups > p.sources.B06.capacity + p.sources.B07.capacity);
  assert.equal(new Set(p.tasks.filter(r => r.benchId === 'B03').map(t => t.lengthBand)).size,3);
  assert.ok(p.tasks.filter(r => r.benchId === 'B11').every(r => r.lengthBand === 'unknown' && r.difficulty === 'unknown'));
  assert.equal(new Set(buildPaper({...opts,benchmarks:['B07'],size:3}).tasks.map(t => t.difficulty)).size,3);
  assert.doesNotMatch(JSON.stringify([p,renderStudy(p,true)]),/PRIVATE_FIELD|evidence|org\/p/);
  assert.match(renderStudy(p,true).html,/能力覆盖/);
  assert.throws(() => buildPaper({...opts,round:1}),/Fixed papers/);
  assert.throws(() => buildPaper({...opts,benchmarks:['B04']}),/PAPER_SOURCE_UNAVAILABLE/);
  assert.throws(() => buildPaper({...opts,categories:['memory'],benchmarks:['B06']}),/PAPER_SOURCE_UNAVAILABLE/);
});

test('rolling advances through material before reuse, rotates tasks and can exclude a complete fixed board', t => {
  const opts = fixture(t);
  const fixed = buildPaper(opts);
  const next = round => buildPaper({...opts,board:'rolling',round,exclude:fixed});
  const a = next(1), b = next(2);
  assert.deepEqual(next(2),b);
  assert.notEqual(a.checksum,b.checksum);
  assert.equal(new Set([...groups(fixed),...groups(a),...groups(b)]).size,48);
  assert.equal(a.excludedPaper,fixed.checksum);
  const roll = round => buildPaper({...opts,benchmarks:['B11'],size:5,board:'rolling',round});
  const turns = [1,2,3,4].flatMap(n => roll(n).tasks);
  assert.equal(new Set(turns.map(r => r.id)).size,20);
  assert.equal(new Set(turns.slice(0,12).map(r => r.group)).size,12);
  assert.equal(turns[12].visit,2);
  assert.equal(turns[0].group,turns[12].group);
  assert.equal(roll(1000000).tasks.length,5);
  assert.throws(() => buildPaper({...opts,board:'rolling'}),/--round/);
  assert.throws(() => buildPaper({...opts,board:'rolling',round:1,partition:'holdout'}),/HOLDOUT_REUSE/);
  assert.throws(() => buildPaper({...opts,board:'rolling',round:1,partition:'validation',exclude:fixed}),/PAPER_EXCLUSION_MISMATCH/);
});

test('uneven rolling quotas rotate untaken seats and never overdraw a small source', t => {
  const opts = fixture(t);
  const draw = (size,round) => buildPaper({...opts,size,board:'rolling',round});
  const four = [1,2,3,4].flatMap(n => draw(1,n).tasks);
  assert.equal(new Set(four.map(r => r.benchId)).size,4);
  for (const n of [1,2,3,19,100]) for (const size of [1,7,47,49,60,80]) {
    const p = draw(size,n);
    assert.equal(new Set(groups(p)).size,Math.min(p.capacity,size));
    assert.ok(Object.values(p.sources).every(s => s.selected <= s.capacity));
    assert.equal(p.shortfall,Math.max(0,size-p.capacity));
  }
  const short = draw(80,3);
  const f = path.join(opts.root,'paper.json');
  write(f,short);
  assert.throws(() => readPaper(f),/PAPER_SHORTFALL/);
  assert.match(renderStudy(short,true).md,/禁止执行/);
});

test('paper CLI freezes exact IDs, respects a window profile, and leaves input and preview paths untouched', t => {
  const o = fixture(t);
  const out = path.join(o.root,'out'), preview = path.join(o.root,'preview');
  const args = ['paper','--split',o.splitFile,'--partition','development','--cache-dir',o.cacheDir,
    '--history-dir',o.historyDir,'--size','6','--seed','81','--categories','memory,precision','--lang','zh'];
  const create = cli(...args,'--out-dir',out);
  assert.equal(create.status,0,create.stderr);
  const file = path.join(out,'paper.json');
  const p = readPaper(file);
  const dry = cli(...args,'--dry-run','--out-dir',preview);
  assert.deepEqual(JSON.parse(dry.stdout),p);
  assert.equal(fs.existsSync(preview),false);
  assert.match(cli(...args,'--out-dir',o.historyDir).stderr,/READ_ONLY_RESULTS/);
  assert.match(cli(...args,'--out-dir',o.cacheDir).stderr,/READ_ONLY_RESULTS/);
  assert.match(cli(...args,'--out-dir',out,'--size','7').stderr,/PAPER_EXISTS/);
  const configFile = path.join(o.root,'cfg.json');
  write(configFile,{sampling:'curated',seed:42});
  const run = ['run','--paper',file,'--split',o.splitFile,'--config',configFile,'--cache-dir',o.cacheDir,
    '--profile','long-100k','--no-dsh','--model','offline','--dry-run','--out-dir',preview];
  const plan = cli(...run);
  assert.equal(plan.status,0,plan.stderr);
  assert.match(plan.stdout,new RegExp(p.checksum));
  assert.match(plan.stdout,/100K/i);
  assert.doesNotMatch(plan.stdout,/B06|B07/);
  for (const [bid,s] of Object.entries(p.sources)) assert.match(plan.stdout,new RegExp(bid + '.*tasks=' + s.selected));
  assert.equal(fs.existsSync(preview),false);
  assert.match(cli(...run,'--limit','1').stderr,/PAPER_CONFLICT/);
  assert.match(cli(...run,'--benchmarks','B11').stderr,/PAPER_CONFLICT/);
  assert.match(cli(...run,'--partition','validation').stderr,/PAPER_SPLIT_MISMATCH/);
  assert.match(cli(...args,'--size').stderr,/Invalid --size/);
  assert.equal(fs.readdirSync(o.cacheDir).length,6);
  const config = resolveBenchmarkConfig({profile:'long-100k','cache-dir':o.cacheDir},undefined,p);
  attachSplit(config,{split:o.splitFile},p);
  for (const id of config.benchmarks) {
    assert.deepEqual(config.splitTasks[id].taskIds,p.tasks.filter(t => t.benchId === id).map(t => t.id));
    assert.equal(config.manifest.benchmarks[id].contextWindow,100000);
  }
  write(file,{...p,seed:5});
  assert.throws(() => readPaper(file),/INVALID_PAPER/);
  const {checksum,...changed} = p;
  changed.tasks[0].id = 'unmapped';
  write(file,{...changed,checksum:hash(changed)});
  assert.match(cli(...run).stderr,/PAPER_TASK_MISMATCH/);
  fs.appendFileSync(path.join(o.cacheDir,'b11_locomo.json'),' ');
  assert.throws(() => buildPaper(o),/SPLIT_SOURCE_MISMATCH/);
});

test('split-time exposure follows material across benchmarks even when filtering the paper', t => {
  const o = fixture(t);
  write(path.join(o.historyDir,'resolved-config.json'),{samplingMap:{B06:{ taskIds:['v-0'] }}});
  const split = buildSplit(o);
  const p = buildPaper({...o,split,benchmarks:['B07'],size:30});
  assert.equal(p.tasks.find(t => t.id === 'm-0').exposure,'same-material');
  const direct = buildPaper({...o,split,benchmarks:['B06'],size:20});
  assert.equal(direct.tasks.find(t => t.id === 'v-0').exposure,'direct');
});

test('a single holdout selection guards its entire material group and rejects repeat series', t => {
  const o = fixture(t);
  const opts = {...o,partition:'holdout',size:1,benchmarks:['B11']};
  const p = buildPaper(opts);
  const file = path.join(o.root,'paper.json');
  write(file,p);
  const flags = {split:o.splitFile,'history-dir':o.historyDir,'cache-dir':o.cacheDir};
  const cfg = () => resolveBenchmarkConfig(flags,undefined,p);
  attachSplit(cfg(),flags,p);
  assert.match(cli('run','--split',o.splitFile,'--paper',file,'--repeats','2','--dry-run').stderr,/HOLDOUT_REUSE/);
  const sibling = o.split.datasets.B11.tasks.find(t => t.group === p.tasks[0].group && t.id !== p.tasks[0].id);
  write(path.join(o.historyDir,'resolved-config.json'),{samplingMap:{B11:{taskIds:[sibling.id]}}});
  assert.throws(() => attachSplit(cfg(),flags,p),/HOLDOUT_EXPOSED/);
  assert.throws(() => buildPaper(opts),/HOLDOUT_EXPOSED/);
});

test('round identity changes resume controls even for identical selected IDs', t => {
  const o = fixture(t);
  const p = buildPaper({...o,size:1,benchmarks:['B11']});
  const c = resolveBenchmarkConfig({'no-dsh':true,model:'offline'},undefined,p);
  const plan = {B11:{taskIds:[p.tasks[0].id],seed:p.seed}};
  const identity = round => experimentIdentity({...c,paperIdentity:paperIdentity({...p,board:'rolling',round})},plan);
  assert.notEqual(identity(1).controls.protocol,identity(2).controls.protocol);
});

test('mixed board gives equal shares to capabilities then sources and withholds incomplete ranks', () => {
  const rows = ['B11','B11','B12','B14'].map((benchId,i) => ({benchId,taskId:String(i),scores:[100,i === 3 ? 100 : 0]}));
  const paper = {checksum:'c'.repeat(64),size:4,partition:'development',board:'fixed',round:null,
    coverage:[{category:'memory',selected:3},{category:'precision',selected:1}]};
  const data = qualityViews(rows,['uncompressed','candidate']);
  const board = paperBoard(data,paper);
  assert.equal(board.scores[0].accuracyPct,50);
  assert.equal(data.views.find(v => v.mode === 'record').scores[0].accuracyPct,25);
  assert.deepEqual(board.weights,{B11:0.25,B12:0.25,B14:0.5});
  assert.ok(qualityViewTables(data,true,null,true,board).some(x => x.title === '分题库明细'));
  const partial = paperBoard(data,{...paper,size:5});
  assert.deepEqual(partial.scores,[]);
  assert.match(qualityViewTables(null,true,null,true,partial)[0].note,/未覆盖整卷/);
});
