import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { loadCuratedManifest } from '../lib/config.mjs';
import { generateReport } from '../lib/report.mjs';
import { summarizeBenchmarkRecords } from '../lib/summarize.mjs';

function executeReportHtmlScript(html) {
  const match = String(html).match(
    /<script id="bench-data" type="application\/json">([\s\S]*?)<\/script>\s*<script>([\s\S]*?)<\/script>/,
  );
  assert.ok(match, 'Expected #bench-data JSON payload and inline <script> inside report.html');
  const [, benchDataJson, inlineScript] = match;

  const elements = new Map();
  const makeEl = (id = '') => ({
    id,
    innerHTML: '',
    textContent: '',
    value: 'ALL',
    checked: false,
    style: {},
    onchange: null,
    onclick: null,
    querySelectorAll: () => [],
    addEventListener: () => {},
    getBoundingClientRect: () => ({ width: 0, height: 0 }),
  });

  const getElementById = (id) => {
    if (!elements.has(id)) {
      elements.set(id, makeEl(id));
    }
    return elements.get(id);
  };

  getElementById('bench-data').textContent = benchDataJson;

  const document = {
    documentElement: { lang: '' },
    title: '',
    getElementById,
    querySelectorAll: () => [],
    addEventListener: () => {},
  };

  const sandbox = {
    document,
    window: { innerWidth: 1280, innerHeight: 800 },
    console,
    Math,
    Number,
    String,
    Array,
    Object,
    Map,
    Set,
    JSON,
    Boolean,
    RegExp,
    isFinite,
  };

  vm.runInNewContext(inlineScript, sandbox, { filename: 'report.html' });

  return {
    elements,
    document,
    data: JSON.parse(benchDataJson),
  };
}

function buildScenarioReport(outDir, { uncompressedR2ToR6Pct, lang = 'en' }) {
  const manifest = loadCuratedManifest();
  const modelId = 'model-a';
  const arms = ['uncompressed', 'dsh-basic', 'candidate-a'];
  const benchmarks = {};

  for (const [benchId, tasks] of [
    ['B01', ['t1', 't2']],
    ['B02', ['1', '2']],
  ]) {
    const recs = [];
    for (const taskId of tasks) {
      for (const arm of arms) {
        const isBase = arm === 'uncompressed';
        const passed = arm === 'dsh-basic' && taskId === 't2' ? 0 : 1;
        recs.push({
          benchId,
          taskId,
          modelId,
          model: 'mock-model',
          modelDisplay: 'Mock Model',
          arm,
          status: 'completed',
          passed,
          total: 1,
          accuracyPct: passed * 100,
          scoringMode: benchId === 'B02' ? 'continuous' : 'binary',
          steps: isBase ? 4 : 5,
          totalSteps: isBase ? 4 : 5,
          stepsDeltaPct: isBase ? 0 : 25,
          compactionTriggered: !isBase,
          compressionRatio: isBase ? null : (arm === 'candidate-a' ? 3.2 : 2.8),
          stage2WallMs: isBase ? null : 180,
          totalCompactionWallMs: isBase ? null : 180,
          compactionSelfPct: isBase ? null : (arm === 'candidate-a' ? 92 : 80),
          R1Pct: isBase ? 0 : 55,
          R2ToR6SteadyPct: isBase ? uncompressedR2ToR6Pct : 88,
          overallCacheHitPct: isBase ? uncompressedR2ToR6Pct : 75,
          endToEndWallMs: isBase ? 4000 : 4500,
          alignedThresholdTokens: 16000,
          peakWireInputTokens: isBase ? 19000 : 17200,
          usage: {
            requests: 4,
            input: 24000,
            cachedInput: 16000,
            output: 900,
            cacheHitPct: 66.67,
            usd: isBase ? 0.02 : 0.015,
          },
          usd: isBase ? 0.02 : 0.015,
        });
      }
    }
    benchmarks[benchId] = summarizeBenchmarkRecords(benchId, recs, {
      name: manifest.benchmarks[benchId].name,
      origin: manifest.benchmarks[benchId].origin,
      armOrder: arms,
    });
  }

  return generateReport({
    outDir,
    benchmarks,
    runConfig: {
      profile: 'core',
      noDsh: false,
      reasoningEffort: 'high',
      concurrency: 2,
      sampling: { mode: 'curated' },
      arms: [
        { id: 'uncompressed', adapter: 'uncompressed' },
        { id: 'dsh-basic', adapter: 'dsh-basic' },
        { id: 'candidate-a', adapter: 'dsh-plugin', entry: './examples/candidate-a' },
      ],
      models: [{ id: modelId, label: 'Mock Model', model: 'mock-model', contextWindow: 200000 }],
    },
    samplingMap: {
      B01: { taskIds: ['t1', 't2'], meta: { mode: 'curated' } },
      B02: { taskIds: ['1', '2'], meta: { mode: 'curated' } },
    },
    noDsh: false,
    charts: true,
    lang,
    title: 'Runtime Check Report',
  });
}

test('report.html inline script executes cleanly in node:vm and renders all sections for cacheRoutingNoise true & false', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acb-html-vm-'));
  try {
    // 1) cacheRoutingNoise.detected = true (uncompressed R2-R6 = 28.5% < 50%)
    const noisyOut = buildScenarioReport(path.join(tmpDir, 'noisy'), {
      uncompressedR2ToR6Pct: 28.5,
      lang: 'zh',
    });
    const noisyHtml = fs.readFileSync(noisyOut.reportHtmlPath, 'utf8');
    const noisyRun = executeReportHtmlScript(noisyHtml);

    assert.equal(noisyRun.data.modelsData['model-a'].cacheRoutingNoise.detected, true);
    const noisyExec = noisyRun.elements.get('execSummary').innerHTML;
    assert.ok(noisyExec.length > 0 && noisyExec.includes('<ul><li>'));
    assert.match(noisyExec, /\[CACHE_ROUTING_NOISE\]/);
    assert.match(noisyExec, /28\.5%/);

    for (const id of ['leaderboardCard', 'h2hCard', 'benchTableHost', 'capChartHost', 'engChartHost', 'paretoChartHost']) {
      const html = noisyRun.elements.get(id).innerHTML;
      assert.ok(html && html.length > 0, `Expected non-empty #${id} when cacheRoutingNoise.detected=true`);
    }
    assert.match(noisyRun.elements.get('leaderboardCard').innerHTML, /<table[\s>].*candidate-a/s);
    assert.match(noisyRun.elements.get('h2hCard').innerHTML, /<table[\s>].*candidate-a/s);
    assert.match(noisyRun.elements.get('benchTableHost').innerHTML, /<table[\s>].*B01.*B02/s);
    assert.match(noisyRun.elements.get('capChartHost').innerHTML, /<svg[\s>]/);
    assert.match(noisyRun.elements.get('engChartHost').innerHTML, /<svg[\s>]/);
    assert.match(noisyRun.elements.get('paretoChartHost').innerHTML, /<svg[\s>].*1× \(0%\).*5× \(-80%\)/s);
    assert.match(noisyRun.elements.get('paretoTitleTxt').textContent, /2D 帕累托前沿/);
    assert.match(noisyRun.elements.get('engSub').textContent, /100\/\(1\+max\(0,E2E/);
    assert.match(noisyHtml, /paretoScatter:/);

    // 2) cacheRoutingNoise.detected = false (uncompressed R2-R6 = 94.0% >= 50%)
    const cleanOut = buildScenarioReport(path.join(tmpDir, 'clean'), {
      uncompressedR2ToR6Pct: 94.0,
      lang: 'en',
    });
    const cleanHtml = fs.readFileSync(cleanOut.reportHtmlPath, 'utf8');
    const cleanRun = executeReportHtmlScript(cleanHtml);

    assert.equal(cleanRun.data.modelsData['model-a'].cacheRoutingNoise.detected, false);
    const cleanExec = cleanRun.elements.get('execSummary').innerHTML;
    assert.ok(cleanExec.length > 0 && cleanExec.includes('<ul><li>'));
    assert.doesNotMatch(cleanExec, /CACHE_ROUTING_NOISE/);

    for (const id of ['leaderboardCard', 'h2hCard', 'benchTableHost', 'capChartHost', 'engChartHost', 'paretoChartHost']) {
      const html = cleanRun.elements.get(id).innerHTML;
      assert.ok(html && html.length > 0, `Expected non-empty #${id} when cacheRoutingNoise.detected=false`);
    }
    assert.match(cleanRun.elements.get('leaderboardCard').innerHTML, /<table[\s>].*candidate-a/s);
    assert.match(cleanRun.elements.get('h2hCard').innerHTML, /<table[\s>].*candidate-a/s);
    assert.match(cleanRun.elements.get('benchTableHost').innerHTML, /<table[\s>].*B01.*B02/s);
    assert.match(cleanRun.elements.get('capChartHost').innerHTML, /<svg[\s>]/);
    assert.match(cleanRun.elements.get('engChartHost').innerHTML, /<svg[\s>]/);
    assert.match(cleanRun.elements.get('paretoChartHost').innerHTML, /<svg[\s>].*★ /s);
    assert.match(cleanRun.elements.get('paretoTitleTxt').textContent, /2D Pareto Frontier/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
