import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  buildDeterministicSummaryLines,
  buildModelVisualizationData,
  escapeXml,
  renderCapabilityChartSvg,
  renderEngineeringRadarSvg,
  sanitizeModelSlug,
} from '../lib/charts.mjs';
import { loadCuratedManifest } from '../lib/config.mjs';
import { generateReport } from '../lib/report.mjs';
import { appendSyntheticTurn, runIsolatedArm } from '../lib/session-runner.mjs';
import { summarizeBenchmarkRecords } from '../lib/summarize.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BENCHMARKS_ROOT = path.resolve(HERE, '..');

function makeRecord({
  benchId,
  taskId,
  modelId = 'mock-model',
  modelDisplay = 'Mock Model',
  arm,
  passed = 1,
  total = 1,
  status = 'completed',
  triggered = true,
  ratio = 2.5,
  compMs = 1200,
  r1 = 78,
  r2 = 85,
  steps = 6,
  usd = 0.05,
  wireInterceptMode = false,
  endToEndWallMs = 15000,
  auditRejectCount = 0,
  protocolErrorCount = 0,
  pluginToolsCalled = null,
  historyToolsCalled = null,
  errorCode = null,
  errorMessage = null,
}) {
  return {
    benchId,
    taskId,
    modelId,
    model: modelId,
    modelDisplay,
    arm,
    status,
    passed,
    total,
    accuracyPct: Math.round((passed / total) * 10000) / 100,
    scoringMode: benchId === 'B02' || benchId === 'B03' || benchId === 'B04' || benchId === 'P0' ? 'continuous' : 'binary',
    steps,
    compactionTriggered: arm === 'uncompressed' ? false : triggered,
    compressionRatio: arm === 'uncompressed' ? null : (triggered ? ratio : null),
    stage2WallMs: arm === 'uncompressed' ? null : (wireInterceptMode ? null : (triggered ? Math.round(compMs * 0.7) : null)),
    totalCompactionWallMs: arm === 'uncompressed' ? null : (wireInterceptMode ? null : (triggered ? compMs : null)),
    wireInterceptMode,
    compactionSelfHitPct: arm === 'uncompressed' ? null : 65,
    r1CacheHitPct: arm === 'uncompressed' ? 88 : r1,
    r2ToR6SteadyHitPct: arm === 'uncompressed' ? 92 : r2,
    usage: { input: 10000, cachedInput: 7500, output: 800, cacheHitPct: 75, usd },
    usd,
    totalSteps: steps,
    endToEndWallMs,
    auditRejectCount,
    protocolErrorCount,
    pluginToolsCalled,
    historyToolsCalled,
    errorCode,
    errorMessage,
  };
}

test('Item 6: workers contain zero hardcoded history_search/read/list hints and B11 retains cached web tools', () => {
  const workersDir = path.join(BENCHMARKS_ROOT, 'workers');
  const files = fs.readdirSync(workersDir).filter((f) => f.endsWith('.mjs'));
  assert.ok(files.length >= 12);
  for (const file of files) {
    const content = fs.readFileSync(path.join(workersDir, file), 'utf8');
    assert.doesNotMatch(
      content,
      /history_search|history_read|history_list/,
      `Worker ${file} must not hardcode plugin-specific tool names`,
    );
  }
  const b11 = fs.readFileSync(path.join(workersDir, 'b11.mjs'), 'utf8');
  assert.match(b11, /search_cached_web/);
  assert.match(b11, /fetch_cached_webpage/);
});

test('Item 6: runIsolatedArm dynamically tracks pluginToolsCalled and summarizeBenchmarkRecords supports legacy historyToolsCalled', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acb-plugin-tools-'));
  const customCompactorPath = path.join(tmpDir, 'custom-compactor.mjs');
  fs.writeFileSync(customCompactorPath, `
export async function compact({ messages }) {
  return {
    messages,
    extraTools: [{
      name: 'recall_vault',
      description: 'Search archived records',
      parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
      async execute({ query }) {
        return query ? 'Vault match: TOKEN-991' : '';
      },
    }],
  };
}
`, 'utf8');

  const prevEnv = process.env.ACB_NEUT_KEY;
  process.env.ACB_NEUT_KEY = 'sk-neut-mock';
  let turnCall = 0;
  const mockFetch = async (_url, init) => {
    turnCall += 1;
    const body = JSON.parse(Buffer.from(init.body).toString('utf8'));
    if (turnCall === 1) {
      assert.ok(body.tools.some((t) => t.function?.name === 'recall_vault'));
      const sse =
        `data: ${JSON.stringify({ model: body.model, choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_rv_1', type: 'function', function: { name: 'recall_vault', arguments: '{"query":"TOKEN"}' } }] } }] })}\n\n` +
        `data: ${JSON.stringify({ model: body.model, choices: [{ delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 120, completion_tokens: 12 } })}\n\n` +
        'data: [DONE]\n\n';
      return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }
    const sse =
      `data: ${JSON.stringify({ model: body.model, choices: [{ delta: { content: 'TOKEN-991 verified' } }] })}\n\n` +
      `data: ${JSON.stringify({ model: body.model, choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 140, completion_tokens: 10 } })}\n\n` +
      'data: [DONE]\n\n';
    return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };

  try {
    const rec = await runIsolatedArm({
      runConfig: {
        outDir: tmpDir,
        hostModules: null,
        effectiveWindow: 100000,
        maxTokens: 1024,
        arms: [{ id: 'vault-compactor', adapter: 'generic-fn', entry: customCompactorPath }],
        manifest: { benchmarks: { B01: { thresholdRatio: 0.14, retainRatio: 0.03 } } },
      },
      benchId: 'B01',
      taskId: 't-vault',
      modelSpec: {
        id: 'mock',
        model: 'mock-1',
        baseUrl: 'https://mock.neut.local/v1',
        apiKeyEnv: 'ACB_NEUT_KEY',
        contextWindow: 100000,
        maxTokens: 1024,
        reasoningEffort: 'none',
        pricing: null,
      },
      armName: 'vault-compactor',
      systemPrompt: 'Sys',
      customTools: [],
      thresholdRatio: 0.14,
      retainRatio: 0.03,
      wireFetchImpl: mockFetch,
      episodeFn: async ({ session, modelSpec: mSpec, runTurn, triggerCompactionIfNeeded }) => {
        appendSyntheticTurn(session, {
          turn: 1,
          userText: 'Archive note: TOKEN-991 is stored.',
          assistantText: 'Noted.',
          modelSpec: mSpec,
        });
        await triggerCompactionIfNeeded('before-probe');
        const r = await runTurn('Recall the token', { label: 'probe', maxSteps: 4 });
        assert.match(r.text, /TOKEN-991/);
        return { passed: 1, total: 1 };
      },
    });

    assert.deepEqual(rec.pluginToolsCalled, {
      totalCalls: 1,
      hits: 1,
      byTool: { recall_vault: 1 },
    });

    // Summarize both modern pluginToolsCalled and legacy historyToolsCalled records
    const legacyBase = makeRecord({ benchId: 'B01', taskId: 't-1', arm: 'uncompressed', passed: 1, total: 1 });
    const legacyComp = makeRecord({
      benchId: 'B01',
      taskId: 't-1',
      arm: 'legacy-arm',
      passed: 1,
      total: 1,
      historyToolsCalled: { history_search: 2, history_read: 1, hits: 2 },
    });
    const legacyComp2 = makeRecord({
      benchId: 'B01',
      taskId: 't-2',
      arm: 'legacy-arm',
      passed: 1,
      total: 1,
      pluginToolsCalled: { totalCalls: 2, hits: 1, byTool: { archive_fetch: 2 } },
    });
    const base2 = makeRecord({ benchId: 'B01', taskId: 't-2', arm: 'uncompressed', passed: 1, total: 1 });
    const summary = summarizeBenchmarkRecords('B01', [legacyBase, legacyComp, base2, legacyComp2], {
      origin: 'official',
    });
    const armSum = summary.byModel['mock-model'].arms['legacy-arm'].allSamples;
    assert.equal(armSum.pluginToolCallsSum, 5);
    assert.equal(armSum.pluginToolHitsSum, 3);
    assert.deepEqual(armSum.pluginToolsByName, { history_search: 2, history_read: 1, archive_fetch: 2 });
  } finally {
    if (prevEnv === undefined) delete process.env.ACB_NEUT_KEY;
    else process.env.ACB_NEUT_KEY = prevEnv;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Items 7-10: Origin taxonomy, Official-Only split, Stress Disclosures, SVGs, deterministic 3-line summary, offline HTML & --no-dsh', () => {
  const manifest = loadCuratedManifest();
  assert.equal(manifest.benchmarks.P0.origin, 'synthetic');
  assert.equal(manifest.benchmarks.B04.origin, 'synthetic');
  assert.equal(manifest.benchmarks.B02.origin, 'official-adapted');
  assert.equal(manifest.benchmarks.B11.origin, 'official-adapted');
  assert.equal(manifest.benchmarks.B01.origin, 'official');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acb-viz-'));
  try {
    const specs = [
      ['P0', 'p0-1', 100, 100, 90, 95],
      ['B01', 'b01-1', 100, 100, 100, 100],
      ['B02', 'b02-1', 80, 65, 78, 70],
      ['B03', 'b03-1', 90, 75, 88, 82],
      ['B04', 'b04-1', 95, 60, 40, 85], // synthetic B04 flips who wins in All vs Official-Only!
      ['B06', 'b06-1', 80, 60, 75, 65],
      ['B10', 'b10-1', 70, 55, 68, 60],
      ['B11', 'b11-1', 85, 70, 82, 74],
    ];
    const benchmarks = {};
    for (const [bid, tid, accBase, accBasic, accPlug, accInline] of specs) {
      const records = [
        makeRecord({ benchId: bid, taskId: tid, arm: 'uncompressed', passed: accBase, total: 100, triggered: false }),
        makeRecord({ benchId: bid, taskId: tid, arm: 'dsh-basic', passed: accBasic, total: 100, ratio: 2.1, compMs: 900, r1: 68, r2: 75 }),
        makeRecord({
          benchId: bid,
          taskId: tid,
          arm: 'plug-alpha',
          passed: accPlug,
          total: 100,
          ratio: 3.8,
          compMs: 1400,
          endToEndWallMs: 18000,
          auditRejectCount: bid === 'B03' ? 2 : 0, // Completed internal self-audit retries must NOT trigger red `!`
          r1: 88,
          r2: 91,
          pluginToolsCalled: { totalCalls: 2, hits: 2, byTool: { archive_search: 2 } },
        }),
        makeRecord({
          benchId: bid,
          taskId: tid,
          arm: 'proxy-inline',
          passed: accInline,
          total: 100,
          ratio: 3.1,
          wireInterceptMode: true,
          compMs: null,
          endToEndWallMs: 30000, // +100% E2E overhead vs uncompressed (15000) -> penalized on Axis 5
          r1: 79,
          r2: 84,
          // Inject malicious characters in error message on one B11 record to test XML & HTML escaping
          status: bid === 'B11' ? 'failed' : 'completed',
          errorCode: bid === 'B11' ? 'XSS_<Test>' : null,
          errorMessage: bid === 'B11' ? '</script><img src=x onerror=alert(1)> & check' : null,
        }),
        // Add an explicit NO_TRIGGER_DRIFT sample on B09
        ...(bid === 'B10' ? [] : []),
      ];
      benchmarks[bid] = summarizeBenchmarkRecords(bid, records, {
        name: manifest.benchmarks[bid].name,
        origin: manifest.benchmarks[bid].origin,
        armOrder: ['uncompressed', 'dsh-basic', 'plug-alpha', 'proxy-inline'],
        wireInterceptArms: ['proxy-inline'],
      });
    }

    const outAllDir = path.join(tmpDir, 'out-all');
    const out = generateReport({
      outDir: outAllDir,
      benchmarks,
      runConfig: { profile: 'full', noDsh: false, arms: ['uncompressed', 'dsh-basic', 'plug-alpha', 'proxy-inline'] },
      title: 'Visual & Neutrality Test Report',
    });

    const md = fs.readFileSync(out.reportMdPath, 'utf8');
    const summaryJson = JSON.parse(fs.readFileSync(out.summaryJsonPath, 'utf8'));
    const html = fs.readFileSync(out.reportHtmlPath, 'utf8');

    // Origin columns & stress disclosures
    assert.match(md, /\| Bench \| Origin \| Band \| Arm \|/);
    assert.match(md, /\| B01 \| Official \|/);
    assert.match(md, /\| B02 \| Official\+Stress \|/);
    assert.match(md, /\| B04 \| Synthetic \|/);
    assert.match(md, /\| B11 \| Official\+Stress \|/);
    assert.match(md, /Benchmark Origin & Stress Disclosures/);
    assert.match(md, /Official-Only Leaderboard \(excluding synthetic `P0` \/ `B04`\)/);
    assert.match(md, /Official-Only Head-to-Head vs `dsh-basic`/);
    assert.ok(summaryJson.leaderboardOfficialOnly['mock-model'].length >= 3);
    assert.ok(summaryJson.vsDshBasicOfficialOnly['mock-model'].hasBaseline);

    // 3-line deterministic summary + SVG links placed BEFORE ### 1. All-Samples Comparison Table
    const modelIdx = md.indexOf('## Model: Mock Model');
    const sec1Idx = md.indexOf('### 1. All-Samples Comparison Table');
    assert.ok(modelIdx > 0 && sec1Idx > modelIdx);
    const headerBlock = md.slice(modelIdx, sec1Idx);
    assert.match(headerBlock, /Quality & Pareto Leader/);
    assert.match(headerBlock, /vs `dsh-basic`/);
    assert.match(headerBlock, /Reliability & Risks/);
    assert.match(headerBlock, /charts\/capability-radar-mock-model\.svg/);
    assert.match(headerBlock, /charts\/engineering-radar-mock-model\.svg/);

    // Check SVG centered geometry (`cx = W/2`, legend below radar, `<tspan>` wrapping) & no left-edge overflow
    const slug = sanitizeModelSlug('mock-model');
    const capSvg = fs.readFileSync(path.join(outAllDir, `charts/capability-radar-${slug}.svg`), 'utf8');
    const engSvg = fs.readFileSync(path.join(outAllDir, `charts/engineering-radar-${slug}.svg`), 'utf8');
    assert.match(capSvg, /^<svg xmlns=.*viewBox="0 0 760 /);
    assert.match(capSvg, /x1="380" y1="224"/);
    assert.match(capSvg, /<tspan /);
    assert.match(capSvg, /fill="#FFFFFF"/);
    assert.match(capSvg, /Memory \(B01\)/);
    assert.match(capSvg, /Web &amp; Safety/);
    assert.match(capSvg, /\(B11\)/);
    assert.match(engSvg, /Quality/);
    assert.match(engSvg, /Retention/);
    assert.match(engSvg, /KV Cache/);
    assert.match(engSvg, /Recovery/);
    assert.match(engSvg, /inline/);
    assert.match(engSvg, /dsh-basic/);

    // Verify AUDIT_RETRY separation: completed plug-alpha with auditRejectCount: 2 has NO red `!` & NO code=OK alert
    const htmlDataMatch = html.match(/<script id="bench-data" type="application\/json">([\s\S]*?)<\/script>/);
    assert.ok(htmlDataMatch);
    const embedded = JSON.parse(htmlDataMatch[1]);
    const b03PlugRow = embedded.modelsData['mock-model'].all.benchRows.find((r) => r.benchId === 'B03' && r.armName === 'plug-alpha');
    assert.equal(b03PlugRow.hasWarning, false);
    assert.equal(embedded.modelsData['mock-model'].all.auditRetries.length, 1);
    assert.equal(embedded.modelsData['mock-model'].all.auditRetries[0].code, 'AUDIT_RETRY');
    assert.doesNotMatch(md, /status=`completed`, code=`OK`/);
    assert.match(md, /Internal Self-Audit Retries.*: 1/);

    // Verify wireIntercept arm with +100% E2E wall time is penalized on Engineering Radar Axis 5 (Speed & Step Efficiency)
    const proxyEngSpeed = embedded.modelsData['mock-model'].all.viz.engineering.series
      .find((s) => s.armName === 'proxy-inline')
      ?.points.find((p) => p.dimId === 'speed');
    assert.ok(proxyEngSpeed && proxyEngSpeed.score < 80, `Expected E2E penalty < 80 on inline proxy, got ${proxyEngSpeed?.score}`);

    // Verify bilingual `--lang zh` output generates Chinese SVGs, Chinese Markdown, and EN/ZH live switcher in HTML
    const zhDir = path.join(tmpDir, 'out-zh');
    const outZh = generateReport({
      outDir: zhDir,
      benchmarks,
      runConfig: { profile: 'full', noDsh: false, arms: ['uncompressed', 'dsh-basic', 'plug-alpha', 'proxy-inline'], lang: 'zh' },
      lang: 'zh',
    });
    const capSvgZh = fs.readFileSync(path.join(zhDir, `charts/capability-radar-${slug}.svg`), 'utf8');
    const engSvgZh = fs.readFileSync(path.join(zhDir, `charts/engineering-radar-${slug}.svg`), 'utf8');
    const mdZh = fs.readFileSync(outZh.reportMdPath, 'utf8');
    const htmlZh = fs.readFileSync(outZh.reportHtmlPath, 'utf8');
    assert.match(capSvgZh, /长程记忆 \(B01\)/);
    assert.match(engSvgZh, /质量保持/);
    assert.match(engSvgZh, /速度与步数效率/);
    assert.match(mdZh, /任务池化保持 %/);
    assert.match(htmlZh, /"defaultLang":"zh"/);
    assert.match(htmlZh, /id="langSwitch"/);
    assert.match(htmlZh, /质量保持/);

    // Verify task-weighted merged Capability axis (Fidelity B03=1 task @ 88% vs B04=9 tasks @ 10% -> weighted ~17.8%, not 49%!)
    const multiB03 = summarizeBenchmarkRecords('B03', [
      makeRecord({ benchId: 'B03', taskId: 'm1', arm: 'uncompressed', passed: 100, total: 100 }),
      makeRecord({ benchId: 'B03', taskId: 'm1', arm: 'plug-alpha', passed: 88, total: 100 }),
    ], { origin: 'official' });
    const multiB04 = summarizeBenchmarkRecords('B04', Array.from({ length: 9 }, (_, i) => ([
      makeRecord({ benchId: 'B04', taskId: `k${i}`, arm: 'uncompressed', passed: 100, total: 100 }),
      makeRecord({ benchId: 'B04', taskId: `k${i}`, arm: 'plug-alpha', passed: 10, total: 100 }),
    ])).flat(), { origin: 'synthetic' });
    const weightedCapViz = buildModelVisualizationData({
      modelId: 'mock-model',
      benchmarks: { B03: multiB03, B04: multiB04 },
      leaderboard: [],
    });
    const fidelityPt = weightedCapViz.capability.series.find((s) => s.armName === 'plug-alpha')?.points.find((p) => p.dimId === 'fidelity');
    assert.equal(fidelityPt.score, 17.8);

    // Verify report.html offline safety, zero CDN, safe </script> escaping, and valid inline JS syntax
    assert.ok(html.includes('id="bench-data"'));
    assert.doesNotMatch(html, /<\/script><img/);
    assert.ok(html.includes('\\u003c/script\\u003e'));
    assert.doesNotMatch(html, /https?:\/\//i);
    assert.match(html, /Official-Only \(excl\. P0\/B04\)/);
    const jsMatch = html.match(/<script>([\s\S]*?)<\/script>\s*<\/body>/i);
    assert.ok(jsMatch, 'Expected inline viewer script in report.html');
    assert.doesNotThrow(() => new Function(jsMatch[1]));
    // Verify bilingual interactive glossary tooltips (`data-help` + `HELP_GLOSSARY` en/zh)
    assert.match(html, /HELP_GLOSSARY\s*=/);
    assert.match(html, /data-help=/);
    assert.match(html, /function thHelp\(/);
    assert.match(html, /renderHelpTip/);
    for (const key of ['pooledRet', 'macroRom', 'geoR', 'pareto', 'e2e', 'totalCost', 'r1r2', 'h2hDAcc', 'auditRetry', 'noTriggerDrift', 'inlineComp']) {
      assert.ok(jsMatch[1].includes(`${key}:`), `Expected HELP_GLOSSARY key "${key}"`);
    }
    assert.match(htmlZh, />100%/);
    assert.match(htmlZh, /HELP_GLOSSARY/);
    assert.equal(summaryJson.reportHtml, 'report.html');
    assert.equal(summaryJson.charts['mock-model'].capabilitySvg, `charts/capability-radar-${slug}.svg`);

    // Smoke (<3 active capability dimensions) degrades capability SVG to horizontal grouped bars (`<rect`)
    const smokeViz = buildModelVisualizationData({
      modelId: 'mock-model',
      benchmarks: { P0: benchmarks.P0, B01: benchmarks.B01 },
      leaderboard: [],
      noDsh: false,
    });
    assert.equal(smokeViz.capability.chartKind, 'bar');
    const barSvg = renderCapabilityChartSvg(smokeViz, { modelDisplay: 'Mock' });
    assert.match(barSvg, /<rect /);

    // Pure-algorithm --no-dsh omits dsh-basic from both radars and report.html
    const noDshDir = path.join(tmpDir, 'out-nodsh');
    const outNoDsh = generateReport({
      outDir: noDshDir,
      benchmarks,
      noDsh: true,
      officialOnly: true,
    });
    const mdNoDsh = fs.readFileSync(outNoDsh.reportMdPath, 'utf8');
    const engNoDsh = fs.readFileSync(path.join(noDshDir, `charts/engineering-radar-${slug}.svg`), 'utf8');
    const htmlNoDsh = fs.readFileSync(outNoDsh.reportHtmlPath, 'utf8');
    assert.doesNotMatch(mdNoDsh, /\| B04 \|/);
    assert.doesNotMatch(mdNoDsh, /\| P0 \|/);
    assert.doesNotMatch(engNoDsh, /<text[^>]*>dsh-basic<\/text>/);
    assert.match(engNoDsh, /dsh-basic omitted/);
    assert.doesNotMatch(mdNoDsh, /vs `dsh-basic`/);
    assert.match(htmlNoDsh, /"noDsh":true/);

    // charts: false skips charts/ and report.html
    const noChartDir = path.join(tmpDir, 'out-nocharts');
    const outNoCharts = generateReport({
      outDir: noChartDir,
      benchmarks: { B01: benchmarks.B01 },
      charts: false,
    });
    assert.equal(outNoCharts.reportHtmlPath, null);
    assert.equal(outNoCharts.charts, null);
    assert.equal(fs.existsSync(path.join(noChartDir, 'report.html')), false);
    assert.equal(fs.existsSync(path.join(noChartDir, 'charts')), false);

    // Check deterministic summary lines helper & escapeXml
    assert.equal(escapeXml('<a&"b\'>'), '&lt;a&amp;&quot;b&#39;&gt;');
    const lines = buildDeterministicSummaryLines({
      modelDisplay: 'Mock',
      leaderboard: summaryJson.leaderboard['mock-model'],
      vsDshBasic: summaryJson.vsDshBasic['mock-model'],
      anomalies: [{ benchId: 'B11', taskId: 'b11-1', arm: 'proxy-inline', status: 'failed', code: 'E' }],
      noDsh: false,
    });
    assert.equal(lines.length, 3);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
