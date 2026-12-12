import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { loadCuratedManifest } from '../lib/config.mjs';
import { generateReport } from '../lib/report.mjs';
import { decisionTables } from '../lib/decision.mjs';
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

test('decision overview shares denominators across formats and filtering leaves the full ranks intact', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'acb-overview-'));
  t.after(() => fs.rmSync(dir,{recursive:true,force:true}));
  const result = buildScenarioReport(dir,{uncompressedR2ToR6Pct:70,lang:'zh'});
  const md = fs.readFileSync(result.reportMdPath,'utf8');
  const json = JSON.parse(fs.readFileSync(result.summaryJsonPath,'utf8'));
  const html = executeReportHtmlScript(fs.readFileSync(result.reportHtmlPath,'utf8'));
  const data = json.comparisons['model-a'].decision;
  assert.deepEqual(html.data.modelsData['model-a'].all.comparisons.decision,data);
  assert.deepEqual([data.tasks,data.records,data.groups,data.inferred],[4,4,4,true]);
  const basic = data.rows.find(r => r.arm === 'dsh-basic');
  assert.deepEqual([basic.rank,basic.retentionPct,basic.lostReferencePct,basic.severe.n,basic.severe.total],
    [2,75,25,1,4]);
  assert.deepEqual(basic.weakest,{benchId:'B01',deltaPp:-50,n:2});
  assert.equal(basic.compactionUsd,null);
  assert.equal(basic.usdPerPerfect,.02);
  assert.equal(basic.pricedCompleted,4);
  assert.equal(basic.savingsUsd,basic.completedSavingsUsd);
  const tables = decisionTables(data,false,new Set(['candidate-a']));
  assert.equal(tables[0].values[0][1],2);
  assert.ok(!tables[1].columns.includes('Wait P95'));
  assert.match(tables[1].note,/Wait P95/);
  assert.equal(data.rows.length,2);
  assert.equal(html.elements.get('panel-overview').hidden,false);
  assert.equal(html.elements.get('panel-charts').hidden,true);
  const content = html.elements.get('decisionHost').innerHTML;
  assert.match(content,/data-bench="B01"/);
  assert.match(html.elements.get('comparisonCard').innerHTML,/data-group="quality"/);
  assert.match(html.elements.get('comparisonCard').innerHTML,/data-group="cost"/);
  assert.match(content,/2 个题库（公开 2）/);
  for (const text of [content,md]) {
    assert.match(text,/原有得分损失/);
    assert.match(text,/25\.00% \(1\/4\)/);
    assert.ok(text.indexOf('任务质量') < text.indexOf('压缩效率与速度'));
    assert.ok(text.indexOf('压缩效率与速度') < text.indexOf('费用与缓存'));
  }
});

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
    assert.match(noisyRun.elements.get('paretoChartHost').innerHTML, /<svg[\s>].*50% \(2×\).*67% \(3×\)/s);
    assert.match(noisyRun.elements.get('paretoChartHost').innerHTML, /uncompressed 基线 \(0% \/ 1×, 100%\)/);
    assert.doesNotMatch(noisyRun.elements.get('paretoChartHost').innerHTML, />0% \(1×\)</);
    assert.match(noisyRun.elements.get('paretoTitleTxt').textContent, /2D 帕累托前沿/);
    assert.match(noisyRun.elements.get('engSub').textContent, /100\/\(1\+log2\(1\+max\(0,E2E/);
    assert.match(noisyHtml, /paretoScatter:/);
    assert.match(noisyHtml, /subUsable:/);
    assert.match(noisyHtml, /baselineIncomplete:/);
    assert.match(noisyHtml, /cumR:/);
    assert.match(noisyRun.elements.get('leaderboardCard').innerHTML, /累计 R \(×\)/);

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

test('report.html renders [BASELINE_INCOMPLETE] banner and [Sub-Usable] badges cleanly in node:vm', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acb-html-bi-'));
  try {
    const manifest = loadCuratedManifest();
    const modelId = 'model-a';
    const arms = ['uncompressed', 'dsh-basic', 'sliding-window'];
    const recs = [];
    const tasks = [
      { id: 't1', baseStatus: 'completed', basePass: 1, dshPass: 1, swPass: 0 },
      { id: 't2', baseStatus: 'completed', basePass: 1, dshPass: 0, swPass: 0 },
      { id: 't3', baseStatus: 'failed', basePass: 0, dshPass: 1, swPass: 0 },
    ];
    for (const tk of tasks) {
      recs.push({
        benchId: 'B01',
        taskId: tk.id,
        modelId,
        model: 'mock-model',
        modelDisplay: 'Mock Model',
        arm: 'uncompressed',
        status: tk.baseStatus,
        passed: tk.basePass,
        total: 1,
        accuracyPct: tk.basePass * 100,
        R2ToR6SteadyPct: 92,
        endToEndWallMs: 3000,
        usd: 0.02,
      });
      recs.push({
        benchId: 'B01',
        taskId: tk.id,
        modelId,
        model: 'mock-model',
        modelDisplay: 'Mock Model',
        arm: 'dsh-basic',
        status: 'completed',
        passed: tk.dshPass,
        total: 1,
        accuracyPct: tk.dshPass * 100,
        compactionTriggered: true,
        compressionRatio: 2.5,
        R2ToR6SteadyPct: 86,
        endToEndWallMs: 4200,
        usd: 0.015,
      });
      recs.push({
        benchId: 'B01',
        taskId: tk.id,
        modelId,
        model: 'mock-model',
        modelDisplay: 'Mock Model',
        arm: 'sliding-window',
        status: 'completed',
        passed: tk.swPass,
        total: 1,
        accuracyPct: tk.swPass * 100,
        compactionTriggered: true,
        compressionRatio: 7.0,
        auditRejectCount: tk.id === 't1' ? 2 : 0,
        R2ToR6SteadyPct: 88,
        endToEndWallMs: 3100,
        usd: 0.01,
      });
    }
    const b01 = summarizeBenchmarkRecords('B01', recs, {
      name: manifest.benchmarks.B01.name,
      origin: manifest.benchmarks.B01.origin,
      armOrder: arms,
    });
    const out = generateReport({
      outDir: path.join(tmpDir, 'out'),
      benchmarks: { B01: b01 },
      runConfig: {
        profile: 'core',
        arms: [
          { id: 'uncompressed', adapter: 'uncompressed' },
          { id: 'dsh-basic', adapter: 'dsh-basic' },
          { id: 'sliding-window', adapter: 'generic-fn', entry: 'sliding-window' },
        ],
        models: [{ id: modelId, label: 'Mock Model', model: 'mock-model', contextWindow: 200000 }],
      },
      charts: true,
      lang: 'zh',
    });
    const html = fs.readFileSync(out.reportHtmlPath, 'utf8');
    const vmRun = executeReportHtmlScript(html);
    assert.equal(vmRun.data.modelsData[modelId].baselineIncomplete.length, 1);
    const execHtml = vmRun.elements.get('execSummary').innerHTML;
    assert.match(execHtml, /\[BASELINE_INCOMPLETE\]/);
    assert.match(execHtml, /B01 \(2\/3\)/);
    assert.doesNotMatch(execHtml, /AUDIT_RETRY/);
    assert.match(vmRun.elements.get('auditInfoHost').innerHTML, /AUDIT_RETRY/);
    assert.match(vmRun.elements.get('leaderboardCard').innerHTML, /低于可用线/);
    const paretoHtml = vmRun.elements.get('paretoChartHost').innerHTML;
    assert.match(paretoHtml, /<svg[\s>].*Token 节省比例 %/s);
    assert.match(paretoHtml, /uncompressed 基线 \(0% \/ 1×, 100%\)/);
    assert.doesNotMatch(paretoHtml, />0% \(1×\)</);
    const htmlBoxes = [...paretoHtml.matchAll(/data-label-box="([\d.-]+),([\d.-]+),([\d.-]+),([\d.-]+)"/g)].map((m) => ({
      x1: Number(m[1]),
      y1: Number(m[2]),
      x2: Number(m[3]),
      y2: Number(m[4]),
    }));
    assert.equal(htmlBoxes.length, 2);
    assert.equal(
      htmlBoxes[0].x1 < htmlBoxes[1].x2 && htmlBoxes[0].x2 > htmlBoxes[1].x1 && htmlBoxes[0].y1 < htmlBoxes[1].y2 && htmlBoxes[0].y2 > htmlBoxes[1].y1,
      false,
      'Interactive pareto labels must not overlap',
    );
    assert.match(vmRun.elements.get('engChartHost').innerHTML, /<svg[\s>]/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
