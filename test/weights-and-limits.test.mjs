import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  CAPABILITY_CATEGORY_BENCH_MAP,
  loadCuratedManifest,
  parseBenchLimitsSpec,
  parseWeightsSpec,
  resolveBenchmarkConfig,
  resolveBenchmarkWeights,
} from '../lib/config.mjs';
import { generateReport } from '../lib/report.mjs';
import { selectTaskIds } from '../lib/sampling.mjs';
import { summarizeBenchmarkRecords } from '../lib/summarize.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..');

test('benchLimits / --bench-limits validation, config-vs-CLI merge & selectTaskIds priority', () => {
  const manifest = loadCuratedManifest();

  assert.deepEqual(CAPABILITY_CATEGORY_BENCH_MAP.coding, ['B05', 'B06', 'B07', 'B08']);
  assert.deepEqual(parseBenchLimitsSpec('b01:6,B06:4', manifest), { B01: 6, B06: 4 });
  assert.deepEqual(parseBenchLimitsSpec({ B02: 3 }, manifest), { B02: 3 });
  assert.equal(parseBenchLimitsSpec(null, manifest), null);

  assert.throws(() => parseBenchLimitsSpec('B99:4', manifest), /Unknown benchmark/i);
  assert.throws(() => parseBenchLimitsSpec('B01:0', manifest), /positive integer >= 1/i);
  assert.throws(() => parseBenchLimitsSpec('B01:-2', manifest), /positive integer >= 1/i);
  assert.throws(() => parseBenchLimitsSpec('B01:1.5', manifest), /positive integer >= 1/i);
  assert.throws(() => parseBenchLimitsSpec(true, manifest), /requires key:value/i);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acb-bench-limits-'));
  try {
    const cfgPath = path.join(tmpDir, 'cfg.json');
    fs.writeFileSync(cfgPath, JSON.stringify({
      profile: 'quick',
      benchLimits: { B01: 3, B02: 5 },
      arms: [{ id: 'uncompressed', adapter: 'uncompressed' }, { id: 'sliding-window', adapter: 'generic-fn', entry: 'sliding-window' }],
      models: [{ model: 'gpt-4.1', baseUrl: 'https://api.example.com/v1' }],
    }));

    const resolved = resolveBenchmarkConfig({
      config: cfgPath,
      'no-dsh': true,
      limit: '2',
      'bench-limits': 'B01:6,B06:4',
    }, manifest);

    assert.deepEqual(resolved.benchLimits, { B01: 6, B02: 5, B06: 4 });
    assert.deepEqual(resolved.sampling.benchLimits, { B01: 6, B02: 5, B06: 4 });

    // Priority check under curated: benchLimits[benchId] > --limit > quickLimits[benchId] > full
    const pool = Array.from({ length: 12 }, (_, i) => `t${i + 1}`);
    const customManifest = {
      benchmarks: {
        B01: { curatedTaskIds: pool },
        B03: { curatedTaskIds: pool },
        B06: { curatedTaskIds: pool },
      },
      profiles: {
        quick: {
          quickLimits: { B01: 1, B03: 1, B06: 1 },
        },
      },
    };

    const sB01Cur = selectTaskIds({
      benchId: 'B01',
      poolIds: pool,
      mode: 'curated',
      limit: 2,
      benchLimits: resolved.sampling.benchLimits,
      manifest: customManifest,
      profile: 'quick',
    });
    assert.equal(sB01Cur.taskIds.length, 6);
    assert.equal(sB01Cur.meta.limit, 6);

    const sB03FallbackLimit = selectTaskIds({
      benchId: 'B03',
      poolIds: pool,
      mode: 'curated',
      limit: 2,
      benchLimits: resolved.sampling.benchLimits,
      manifest: customManifest,
      profile: 'quick',
    });
    assert.equal(sB03FallbackLimit.taskIds.length, 2);

    const sB03FallbackQuick = selectTaskIds({
      benchId: 'B03',
      poolIds: pool,
      mode: 'curated',
      limit: null,
      benchLimits: resolved.sampling.benchLimits,
      manifest: customManifest,
      profile: 'quick',
    });
    assert.equal(sB03FallbackQuick.taskIds.length, 1);

    // Works identically under random --seed
    const sB06Rand = selectTaskIds({
      benchId: 'B06',
      poolIds: pool,
      mode: 'random',
      seed: 123,
      limit: 2,
      benchLimits: resolved.sampling.benchLimits,
      manifest: customManifest,
      profile: 'quick',
    });
    assert.equal(sB06Rand.taskIds.length, 4);
    assert.equal(sB06Rand.meta.seed, 123);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('weights / --weights parses, rejects invalid specs & distributes category weights proportionally', () => {
  const manifest = loadCuratedManifest();

  const benchSpec = parseWeightsSpec('b01:2, B06:3', manifest);
  assert.deepEqual(benchSpec, { kind: 'benchmark', raw: { B01: 2, B06: 3 } });

  const catSpec = parseWeightsSpec('coding:30,memory:20,precision:15,instruction:15,fidelity:10,policy:10', manifest);
  assert.equal(catSpec.kind, 'category');
  assert.equal(catSpec.raw.coding, 30);

  // Validation errors
  assert.throws(() => parseWeightsSpec('B01:2,coding:40', manifest), /Cannot mix benchmark IDs and capability categories/i);
  assert.throws(() => parseWeightsSpec('P0:10,B01:90', manifest), /Unknown weights key/i);
  assert.throws(() => parseWeightsSpec('B99:10', manifest), /Unknown weights key/i);
  assert.throws(() => parseWeightsSpec('B01:0', manifest), /positive finite number > 0/i);
  assert.throws(() => parseWeightsSpec('coding:-5', manifest), /positive finite number > 0/i);
  assert.throws(() => parseWeightsSpec(true, manifest), /requires key:value/i);

  // Category distribution by attemptedCount inside coding (B05=2, B06=6 -> 1:3 share of 30 = 7.5% and 22.5%)
  const resolvedCat = resolveBenchmarkWeights(catSpec, [
    { benchId: 'B01', attemptedCount: 10 },
    { benchId: 'B02', attemptedCount: 10 },
    { benchId: 'B03', attemptedCount: 6 },
    { benchId: 'B04', attemptedCount: 6 },
    { benchId: 'B05', attemptedCount: 2 },
    { benchId: 'B06', attemptedCount: 6 },
    { benchId: 'B10', attemptedCount: 5 },
    { benchId: 'B13', attemptedCount: 4 },
    { benchId: 'B14', attemptedCount: 4 },
  ], manifest);
  assert.equal(resolvedCat.mode, 'custom');
  const sumW = Object.values(resolvedCat.weightsByBench).reduce((a, b) => a + b, 0);
  assert.ok(Math.abs(sumW - 1.0) < 1e-9);
  assert.ok(Math.abs(resolvedCat.weightsByBench.B01 - 0.2) < 1e-6);
  assert.ok(Math.abs(resolvedCat.weightsByBench.B13 - 0.075) < 1e-6);
  assert.ok(Math.abs(resolvedCat.weightsByBench.B14 - 0.075) < 1e-6);
  assert.ok(Math.abs(resolvedCat.weightsByBench.B03 - 0.05) < 1e-6);
  assert.ok(Math.abs(resolvedCat.weightsByBench.B04 - 0.05) < 1e-6);
  assert.ok(Math.abs(resolvedCat.weightsByBench.B05 - 0.075) < 1e-6);
  assert.ok(Math.abs(resolvedCat.weightsByBench.B06 - 0.225) < 1e-6);
  assert.ok(Math.abs(resolvedCat.weightsByBench.B10 - 0.1) < 1e-6);

  // Official-Only excludes B04 -> fidelity assigns 100% of its weight to B03 cleanly
  const resolvedOff = resolveBenchmarkWeights(catSpec, [
    { benchId: 'B01', attemptedCount: 10 },
    { benchId: 'B02', attemptedCount: 10 },
    { benchId: 'B03', attemptedCount: 6 },
    { benchId: 'B05', attemptedCount: 2 },
    { benchId: 'B06', attemptedCount: 6 },
    { benchId: 'B10', attemptedCount: 5 },
  ], manifest);
  assert.ok(Math.abs(resolvedOff.weightsByBench.B03 - 10 / 85) < 1e-6);

  // Default task-count mode
  const resolvedDefault = resolveBenchmarkWeights(null, [
    { benchId: 'B01', attemptedCount: 3 },
    { benchId: 'B06', attemptedCount: 1 },
  ], manifest);
  assert.equal(resolvedDefault.mode, 'task-count');
  assert.equal(resolvedDefault.normalizedByBench.B01, 0.75);
  assert.equal(resolvedDefault.normalizedByBench.B06, 0.25);
});

test('Custom weights change leaderboard ranking and are disclosed in report.md, summary.json, and EN/ZH report.html on read-only replay', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acb-weighted-report-'));
  try {
    // B01 (memory): arm-memory scores 100%, arm-coding scores 20%
    // B06 (coding): arm-coding scores 100%, arm-memory scores 20%
    const b01Recs = [
      { benchId: 'B01', taskId: 'm1', modelId: 'gpt-4.1', arm: 'uncompressed', status: 'completed', passed: 100, total: 100, accuracyPct: 100, scoringMode: 'continuous' },
      { benchId: 'B01', taskId: 'm1', modelId: 'gpt-4.1', arm: 'dsh-basic', status: 'completed', passed: 60, total: 100, accuracyPct: 60, scoringMode: 'continuous', compactionTriggered: true, compressionRatio: 2.0 },
      { benchId: 'B01', taskId: 'm1', modelId: 'gpt-4.1', arm: 'arm-memory', status: 'completed', passed: 100, total: 100, accuracyPct: 100, scoringMode: 'continuous', compactionTriggered: true, compressionRatio: 4.0 },
      { benchId: 'B01', taskId: 'm1', modelId: 'gpt-4.1', arm: 'arm-coding', status: 'completed', passed: 20, total: 100, accuracyPct: 20, scoringMode: 'continuous', compactionTriggered: true, compressionRatio: 2.0 },
    ];
    const b06Recs = [
      { benchId: 'B06', taskId: 'c1', modelId: 'gpt-4.1', arm: 'uncompressed', status: 'completed', passed: 100, total: 100, accuracyPct: 100, scoringMode: 'continuous' },
      { benchId: 'B06', taskId: 'c1', modelId: 'gpt-4.1', arm: 'dsh-basic', status: 'completed', passed: 60, total: 100, accuracyPct: 60, scoringMode: 'continuous', compactionTriggered: true, compressionRatio: 2.0 },
      { benchId: 'B06', taskId: 'c1', modelId: 'gpt-4.1', arm: 'arm-memory', status: 'completed', passed: 20, total: 100, accuracyPct: 20, scoringMode: 'continuous', compactionTriggered: true, compressionRatio: 2.0 },
      { benchId: 'B06', taskId: 'c1', modelId: 'gpt-4.1', arm: 'arm-coding', status: 'completed', passed: 100, total: 100, accuracyPct: 100, scoringMode: 'continuous', compactionTriggered: true, compressionRatio: 4.0 },
    ];

    const benchmarks = {
      B01: summarizeBenchmarkRecords('B01', b01Recs, { origin: 'official', armOrder: ['uncompressed', 'dsh-basic', 'arm-memory', 'arm-coding'] }),
      B06: summarizeBenchmarkRecords('B06', b06Recs, { origin: 'official', armOrder: ['uncompressed', 'dsh-basic', 'arm-memory', 'arm-coding'] }),
    };

    const outCodingHeavy = generateReport({
      outDir: path.join(tmpDir, 'out-coding'),
      benchmarks,
      weights: 'coding:80,memory:20',
      lang: 'en',
    });
    assert.equal(outCodingHeavy.leaderboard['gpt-4.1'][0].armName, 'arm-coding');
    assert.equal(outCodingHeavy.leaderboard['gpt-4.1'][0].pooledAttemptedRetentionPct, 84);
    assert.equal(outCodingHeavy.leaderboard['gpt-4.1'][0].weightedGeoMeanR, 3.48);

    const outMemoryHeavy = generateReport({
      outDir: path.join(tmpDir, 'out-memory'),
      benchmarks,
      weights: { B01: 80, B06: 20 },
      lang: 'en',
    });
    assert.equal(outMemoryHeavy.leaderboard['gpt-4.1'][0].armName, 'arm-memory');
    assert.equal(outMemoryHeavy.leaderboard['gpt-4.1'][0].pooledAttemptedRetentionPct, 84);

    // Offline read-only CLI replay with --weights and --lang zh
    const resultsDir = path.join(tmpDir, 'results');
    fs.mkdirSync(resultsDir, { recursive: true });
    const b01Path = path.join(resultsDir, 'B01.jsonl');
    const b06Path = path.join(resultsDir, 'B06.jsonl');
    fs.writeFileSync(b01Path, b01Recs.map((r) => JSON.stringify(r)).join('\n') + '\n');
    fs.writeFileSync(b06Path, b06Recs.map((r) => JSON.stringify(r)).join('\n') + '\n');
    const mtimeBeforeB01 = fs.statSync(b01Path).mtimeMs;
    const mtimeBeforeB06 = fs.statSync(b06Path).mtimeMs;

    const replayOutDir = path.join(tmpDir, 'cli-replay-zh');
    execFileSync(
      process.execPath,
      ['cli.mjs', 'report', '--results-dir', resultsDir, '--out-dir', replayOutDir, '--weights', 'coding:80,memory:20', '--lang', 'zh'],
      { cwd: REPO_ROOT, encoding: 'utf8' },
    );

    // Strict read-only: source results untouched
    assert.equal(fs.statSync(b01Path).mtimeMs, mtimeBeforeB01);
    assert.equal(fs.statSync(b06Path).mtimeMs, mtimeBeforeB06);
    assert.deepEqual(fs.readdirSync(resultsDir).sort(), ['B01.jsonl', 'B06.jsonl']);

    const summary = JSON.parse(fs.readFileSync(path.join(replayOutDir, 'summary.json'), 'utf8'));
    const mdZh = fs.readFileSync(path.join(replayOutDir, 'report.md'), 'utf8');
    const htmlZh = fs.readFileSync(path.join(replayOutDir, 'report.html'), 'utf8');
    const mdEn = fs.readFileSync(outCodingHeavy.reportMdPath, 'utf8');
    const htmlEn = fs.readFileSync(outCodingHeavy.reportHtmlPath, 'utf8');

    assert.equal(summary.weighting.mode, 'custom');
    assert.equal(summary.weighting.kind, 'category');
    assert.deepEqual(summary.weighting.raw, { coding: 80, memory: 20 });
    assert.equal(summary.weighting.normalizedByBench.B06, 0.8);
    assert.equal(summary.weighting.normalizedByBench.B01, 0.2);

    assert.match(mdEn, /Weighting: `custom \(coding:80, memory:20\)`/);
    assert.match(mdEn, /Weighted Ret\. %/);
    assert.match(mdEn, /B06:80\.0%/);
    assert.match(mdZh, /计分权重: `自定义 \(coding:80, memory:20\)`/);
    assert.match(mdZh, /自定义加权保持 %/);
    assert.match(mdZh, /B06:80\.0%/);

    assert.match(htmlEn, /"mode":"custom"/);
    assert.doesNotMatch(htmlEn, /https?:\/\//i);
    assert.match(htmlZh, /"defaultLang":"zh"/);
    assert.match(htmlZh, /"normalizedByBench":\{"B01":0\.2,"B06":0\.8\}/);
    const jsMatch = htmlZh.match(/<script>([\s\S]*?)<\/script>\s*<\/body>/i);
    assert.ok(jsMatch);
    assert.doesNotThrow(() => new Function(jsMatch[1]));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
