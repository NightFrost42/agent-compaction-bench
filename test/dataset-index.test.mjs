import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { BENCHMARKS_ROOT } from '../lib/config.mjs';
import { datasetIndex, readIndexedItems, selectIndexRows } from '../lib/dataset-index.mjs';
import { parseChainTaskId } from '../lib/dataset-utils.mjs';
import { experimentIdentity, fileDigest } from '../lib/run-integrity.mjs';
import { prepareDatasets } from '../scripts/prepare-datasets.mjs';
import { loadBenchDataset } from '../workers/_common.mjs';

function fixture(t, filename, data) {
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acb-index-'));
  t.after(() => fs.rmSync(cacheDir, { recursive: true, force: true }));
  const file = path.join(cacheDir, 'datasets', filename);
  fs.mkdirSync(path.dirname(file));
  fs.writeFileSync(file, typeof data === 'string' ? data : JSON.stringify(data));
  return { cacheDir, file, sidecar: file + '.acb-index.json' };
}

test('byte ranges preserve UTF-8, nested content, escaped quotes and chunk boundaries', t => {
  const filename = 'b01_longmemeval.json';
  const start = '[{"question_id":"q1","text":"';
  const text = start + 'a'.repeat(1024 * 1024 - start.length - 1) +
    String.raw`\"中文🎯[]},\\"},` + JSON.stringify({ question_id: 2, nested: [{ x: ['\n\t', '{}'] }] }) + '\r\n]';
  const records = JSON.parse(text);
  const { cacheDir, file, sidecar } = fixture(t, filename, text);
  const index = datasetIndex(file, 'B01');
  assert.equal(index.sha256, fileDigest(file));
  assert.deepEqual(index.rows.map(r => r.id), ['q1', '2']);
  assert.deepEqual(readIndexedItems(file, index, ['q1', '2']), records);
  assert.equal(fs.existsSync(sidecar), false);
  assert.doesNotMatch(JSON.stringify(index), /中文/);
  const selected = selectIndexRows(index, ['2']);
  const config = { cacheDir, datasetIndexes: { B01: selected } };
  assert.deepEqual(loadBenchDataset(config, 'B01', [filename], ['2']).items, [records[1]]);
  assert.deepEqual(loadBenchDataset({ cacheDir }, 'B01', [filename], ['2']).items, records);
});

test('prepared envelopes preserve source order, repeated chain members and legacy lookup semantics', async t => {
  const filename = 'b07_multi_swebench_mini.json';
  const items = ['x', 'y', 'z', 'x'].map((instance_id, i) => ({ instance_id, n: i, text: '中é' }));
  const { file, sidecar, cacheDir } = fixture(t, filename, { count: 4, items, metadata: { note: 'ok' } });
  const options = { benchmarks: 'B07', cacheDir, fetchImpl: () => assert.fail('cached dataset must not download') };
  await prepareDatasets({ ...options, listOnly: true });
  assert.equal(fs.existsSync(sidecar), false);
  const [result] = await prepareDatasets(options);
  assert.equal(result.indexedRows, 4);
  assert.equal(result.status, 'cached');
  const before = fs.statSync(sidecar).mtimeMs;
  const index = datasetIndex(file, 'B07', { persist: true });
  assert.equal(fs.statSync(sidecar).mtimeMs, before);
  const { subTaskIds } = parseChainTaskId('chain:z+x+z');
  const selected = selectIndexRows(index, subTaskIds);
  const config = { cacheDir, datasetIndexes: { B07: selected } };
  const loaded = loadBenchDataset(config, 'B07', [filename], subTaskIds).items;
  assert.deepEqual(loaded, [items[0], items[2], items[3]]);
  assert.deepEqual(subTaskIds.map(id => loaded.find(r => r.instance_id === id)), [items[2], items[0], items[2]]);
  assert.deepEqual(readIndexedItems(file, index, ['missing']), []);
});

test('one preparation session reuses the scan and invalidates a replaced input', t => {
  const { file, sidecar } = fixture(t, 'b13_mrcr.json', [{ id: 'a' }]);
  const session = new Map();
  const index = datasetIndex(file, 'B13', { session });
  assert.equal(fs.existsSync(sidecar), false);
  assert.equal(datasetIndex(file, 'B13', { session, persist: true }), index);
  assert.equal(fs.existsSync(sidecar), true);
  fs.writeFileSync(file, JSON.stringify([{ id: 'changed' }]));
  assert.equal(datasetIndex(file, 'B13', { session }).rows[0].id, 'changed');
});

test('same-size input changes invalidate indexes, verify selected rows and block preflight drift', t => {
  const { file, sidecar } = fixture(t, 'b13_mrcr.json', [{ id: 'a', text: 'old' }]);
  const index = datasetIndex(file, 'B13', { persist: true });
  const old = fs.statSync(file);
  fs.writeFileSync(file, JSON.stringify([{ id: 'a', text: 'new' }]));
  fs.utimesSync(file, old.atime, old.mtime);
  assert.throws(() => readIndexedItems(file, index, ['a']), /DATASET_CHANGED/);
  const config = { benchmarks: ['B13'], manifest: { benchmarks: { B13: {} } }, models: [], arms: [] };
  const identity = datasetIndexes => experimentIdentity({ ...config, datasetIndexes }, { B13: { taskIds: ['a'] } }, { B13: [file] });
  assert.throws(() => identity({ B13: index }), /DATASET_CHANGED/);
  const updated = datasetIndex(file, 'B13', { persist: true });
  assert.notEqual(updated.sha256, index.sha256);
  assert.deepEqual(identity({ B13: updated }), identity({}));
  assert.equal(readIndexedItems(file, updated, ['a'])[0].text, 'new');
  const broken = JSON.parse(fs.readFileSync(sidecar));
  broken.index.rows[0].offset++;
  fs.writeFileSync(sidecar, JSON.stringify(broken));
  assert.deepEqual(datasetIndex(file, 'B13', { persist: true }), updated);
  fs.writeFileSync(sidecar, '{');
  assert.deepEqual(datasetIndex(file, 'B13'), updated);
  assert.equal(fs.readFileSync(sidecar, 'utf8'), '{');
  fs.appendFileSync(file, ' ');
  assert.throws(() => readIndexedItems(file, updated, ['a']), /DATASET_CHANGED/);
});

test('unsupported layouts fall back, malformed arrays cannot silently drop records', t => {
  const { file } = fixture(t, 'b06_swebench_verified.json', { metadata: { items: [{ id: 'skip' }] }, items: [] });
  assert.equal(datasetIndex(file, 'B06'), null);
  assert.equal(datasetIndex(file, 'B11'), null);
  fs.writeFileSync(file, '[\r\n ]');
  assert.deepEqual(datasetIndex(file, 'B06').rows, []);
  fs.writeFileSync(file, '[{"instance_id":"a"},]');
  assert.throws(() => datasetIndex(file, 'B06'), SyntaxError);
  fs.writeFileSync(file, '[{"instance_id":"a"}');
  assert.equal(datasetIndex(file, 'B06'), null);
});

test('dry run samples indexed cached tasks without writing a sidecar or run directory', t => {
  const { cacheDir, sidecar } = fixture(t, 'b01_longmemeval.json', [{ question_id: 'target' }, { question_id: 'other' }]);
  const out = path.join(cacheDir, 'run');
  const stdout = execFileSync(process.execPath, ['cli.mjs', 'run', '--dry-run', '--no-dsh', '--model', 'offline',
    '--benchmarks', 'B01', '--sampling', 'custom', '--tasks', 'target', '--cache-dir', cacheDir, '--out-dir', out],
  { cwd: BENCHMARKS_ROOT, encoding: 'utf8', windowsHide: true });
  assert.match(stdout, /\[DRY-RUN\]/);
  assert.equal(fs.existsSync(out), false);
  assert.equal(fs.existsSync(sidecar), false);
});
