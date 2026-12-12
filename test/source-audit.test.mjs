import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { scanDataset } from '../lib/dataset-index.mjs';
import { decodeDenseListLeaf } from '../lib/parquet-mini.mjs';
import { auditSource, contextMetadata, longBenchMetadata, sourceCatalog } from '../lib/source-audit.mjs';
import { loadCuratedManifest } from '../lib/config.mjs';
import { renderStudy } from '../lib/study-report.mjs';

const run = (...args) => spawnSync(process.execPath,['cli.mjs',...args],{ encoding:'utf8',windowsHide:true });
function workspace(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'acb-sources-'));
  t.after(() => fs.rmSync(root,{ recursive:true,force:true }));
  return root;
}

test('source catalog pins all five files without enabling suites or network preparation', () => {
  const list = run('audit-source','--list');
  assert.equal(list.status,0,list.stderr);
  const catalog = JSON.parse(list.stdout);
  assert.deepEqual(catalog,sourceCatalog());
  assert.deepEqual(catalog.map(s => s.files.reduce((n,f) => n + f.rows,0)),[256,503]);
  const manifest = loadCuratedManifest();
  for (const s of catalog) {
    assert.match(s.revision,/^[a-f0-9]{40}$/);
    assert.ok(!Object.hasOwn(manifest.benchmarks,s.source));
    for (const f of s.files) {
      assert.match(f.sha256,/^[a-f0-9]{64}$/);
      assert.ok(f.url.includes('/' + s.revision + '/' + f.name));
    }
  }
  assert.match(run('run','--source','contextbench','--dry-run').stderr,/audit-source only/);
});

test('wrong revisions, partial downloads and absent snapshots fail before decoding or writing', t => {
  const root = workspace(t);
  const file = path.join(root,'data.json');
  assert.throws(() => auditSource('other',root),/--source/);
  assert.throws(() => auditSource('contextbench',root),/MISSING_SOURCE_FILE/);
  fs.writeFileSync(file,'[]');
  const result = run('audit-source','--source','longbench-v2','--source-dir',root,'--out-dir',path.join(root,'out'));
  assert.match(result.stderr,/SOURCE_DIGEST_MISMATCH/);
  assert.deepEqual(fs.readdirSync(root),['data.json']);
  assert.equal(fs.readFileSync(file,'utf8'),'[]');
});

// Parquet data pages containing integer counters, including a list that
// continues across two page boundaries. No benchmark content is needed.
function intPage(repetitions, values, definition = 4) {
  const n = values.length;
  const payload = Buffer.alloc(12 + 4*n);
  payload.writeUInt32LE(2,0);
  payload[4] = 3;
  payload[5] = repetitions;
  payload.writeUInt32LE(2,6);
  payload[10] = 2*n;
  payload[11] = definition;
  values.forEach((v,i) => payload.writeInt32LE(v,12+4*i));
  const header = Buffer.from([0x15,0,0x15,2*payload.length,0x15,2*payload.length,0x2c,
    0x15,2*n,0x15,0,0x15,6,0x15,6,0,0]);
  return Buffer.concat([header,payload]);
}

test('dense list decoding preserves boundaries across pages and rejects nulls and truncation', () => {
  const bytes = Buffer.concat([intPage(2,[0,1]),intPage(1,[2]),intPage(1,[3,0])]);
  const read = data => decodeDenseListLeaf(data,2,{physType:1,codec:0,values:5});
  assert.deepEqual(read(bytes),[[0,1,2,3],[0]]);
  assert.throws(() => read(bytes.subarray(0,-2)),/page size/);
  assert.throws(() => read(intPage(0,[0],3)),/non-null/);
  assert.throws(() => read(intPage(1,[1,2])),/row count/);
});

test('operation metadata validates order, tracks cross-seed overlap and discards bodies, headers and gold', () => {
  const r = { family:'kv_store', level:'R130', seed:42, task_id:'kv-store-R130-seed42',
    budget:32768, reserve:2048, streamed_tokens:7358, n_ops:2,
    'chunks.list.element.index':[0,1],'chunks.list.element.header':['PRIVATE_H','PRIVATE_H'],
    'chunks.list.element.body':['PRIVATE_B','PRIVATE_C'], gold:'PRIVATE_GOLD' };
  const seen = new Map(), read = data => contextMetadata(data,r.family,seen);
  const a = read(r), b = read({...r,seed:43,task_id:'kv-store-R130-seed43'});
  assert.equal(a.streamSha256,b.streamSha256);
  assert.notEqual(a.seedBlock,b.seedBlock);
  assert.equal(seen.get(a.firstBodySha256).size,2);
  assert.doesNotMatch(JSON.stringify([a,b]),/PRIVATE_|gold|chunks/);
  assert.throws(() => read({...r,'chunks.list.element.index':[1,0]}),/INVALID_SOURCE_STREAM/);
  assert.throws(() => read({...r,n_ops:3}),/INVALID_SOURCE_ROW/);
  assert.throws(() => read({...r,reserve:0}),/INVALID_SOURCE_ROW/);
});

test('external JSON is visited one row at a time without retaining options, answers or context', t => {
  const file = path.join(workspace(t),'data.json');
  const r = { _id:'66fa208bbb02136c067c5fc1',domain:'Code Repository Understanding',sub_domain:'Code repo QA',
    difficulty:'easy',length:'long',context:'PRIVATE_FIELD \n\t X',question:'PRIVATE_FIELD',
    choice_A:'PRIVATE_A',choice_B:'PRIVATE_B',choice_C:'PRIVATE_C',choice_D:'PRIVATE_D',answer:'D' };
  fs.writeFileSync(file,JSON.stringify([r,{...r,context:'PRIVATE_FIELD X'}]));
  const meta = [];
  const index = scanDataset(file,'_id',item => meta.push(longBenchMetadata(item)));
  assert.equal(index.rows.length,2);
  assert.notEqual(meta[0].contextSha256,meta[1].contextSha256);
  assert.equal(meta[0].normalizedContextSha256,meta[1].normalizedContextSha256);
  assert.doesNotMatch(JSON.stringify([index,meta]),/PRIVATE_|"answer"|choice_|"question"|"context"/);
  assert.throws(() => longBenchMetadata({...r,answer:'AB'}),/INVALID_SOURCE_ROW/);
  assert.throws(() => longBenchMetadata({...r,choice_B:null}),/INVALID_SOURCE_ROW/);
  assert.equal(fs.existsSync(file+'.acb-index.json'),false);
});

test('source reports label pressure and normalized contexts separately from performance', () => {
  for (const spec of sourceCatalog()) {
    const data = {kind:'source-audit',...spec,checksum:'0'.repeat(64),totals:{tasks:spec.files[0].rows},
      ...(spec.source === 'contextbench' ? {families:[]} : {domains:[]})};
    const zh = renderStudy(data,true), en = renderStudy(data,false);
    assert.match(zh.md,/未计入榜单/);
    assert.match(en.html,/No leaderboard scores/);
    assert.ok(zh.html.includes(spec.revision));
    assert.match(en.md,spec.source === 'contextbench' ? /host verifier and snapshots/ : /whitespace normalization/);
  }
});
