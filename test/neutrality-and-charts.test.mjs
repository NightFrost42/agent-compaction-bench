import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  buildDeterministicSummaryLines,
  buildModelVisualizationData,
  computeParetoScatterLayout,
  escapeXml,
  renderCapabilityChartSvg,
  renderEngineeringRadarSvg,
  renderParetoScatterSvg,
  sanitizeModelSlug,
} from '../lib/charts.mjs';
import { DshPluginAdapter } from '../adapters/dsh-plugin.mjs';
import { loadCuratedManifest } from '../lib/config.mjs';
import { sanitizeContainerName } from '../lib/docker-agent.mjs';
import {
  MIN_FRONTIER_QUALITY_PCT,
  PARETO_QUALITY_EPS,
  PARETO_SAVED_PCT_EPS,
  computeHeadToHeadVsBaseline,
  computeParetoFrontier,
} from '../lib/metrics.mjs';
import { createOpenAiWire } from '../lib/openai-wire.mjs';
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
    compactionSelfPct: arm === 'uncompressed' ? null : 65,
    r1CacheHitPct: arm === 'uncompressed' ? 88 : r1,
    r2ToR6SteadyHitPct: arm === 'uncompressed' ? 92 : r2,
    R1Pct: arm === 'uncompressed' ? 88 : r1,
    R2ToR6SteadyPct: arm === 'uncompressed' ? 92 : r2,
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

test('Item 6: workers contain zero hardcoded history_search/read/list hints', () => {
  const workersDir = path.join(BENCHMARKS_ROOT, 'workers');
  const files = fs.readdirSync(workersDir).filter((f) => f.endsWith('.mjs'));
  assert.ok(files.length >= 11);
  for (const file of files) {
    const content = fs.readFileSync(path.join(workersDir, file), 'utf8');
    assert.doesNotMatch(
      content,
      /history_search|history_read|history_list/,
      `Worker ${file} must not hardcode plugin-specific tool names`,
    );
  }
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
          // Codes remain visible and must be escaped. Raw error bodies stay local.
          status: bid === 'B10' ? 'failed' : 'completed',
          errorCode: bid === 'B10' ? 'XSS_<Test></script><img>' : null,
          errorMessage: bid === 'B10' ? '</script><img src=x onerror=alert(1)> & check' : null,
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
    assert.match(md, /\| B10 \| Official \|/);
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
    assert.match(headerBlock, /charts\/pareto-scatter-mock-model\.svg/);

    // Check SVG centered geometry (`cx = W/2`, legend below radar, `<tspan>` wrapping) & no left-edge overflow
    const slug = sanitizeModelSlug('mock-model');
    const capSvg = fs.readFileSync(path.join(outAllDir, `charts/capability-radar-${slug}.svg`), 'utf8');
    const engSvg = fs.readFileSync(path.join(outAllDir, `charts/engineering-radar-${slug}.svg`), 'utf8');
    const paretoSvg = fs.readFileSync(path.join(outAllDir, `charts/pareto-scatter-${slug}.svg`), 'utf8');
    assert.match(paretoSvg, /^<svg xmlns=.*viewBox="0 0 760 440"/);
    assert.match(paretoSvg, /uncompressed baseline \(0% \/ 1×, 100%\)/);
    assert.doesNotMatch(paretoSvg, />0% \(1×\)</);
    assert.match(paretoSvg, /50% \(2×\)/);
    assert.match(paretoSvg, /80% \(5×\)/);
    assert.match(paretoSvg, /★ /);
    assert.equal(summaryJson.charts['mock-model'].paretoSvg, `charts/pareto-scatter-${slug}.svg`);
    assert.match(capSvg, /^<svg xmlns=.*viewBox="0 0 760 /);
    assert.match(capSvg, /x1="380" y1="224"/);
    assert.match(capSvg, /<tspan /);
    assert.match(capSvg, /fill="#FFFFFF"/);
    assert.match(capSvg, /Memory/);
    assert.match(capSvg, /\(B01\/B11\/B12\)/);
    assert.match(capSvg, /Policy &amp; APIs/);
    assert.match(capSvg, /\(B09–B10\)/);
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
    assert.match(capSvgZh, /长程与陪伴/);
    assert.match(capSvgZh, /\(B01\/B11\/B12\)/);
    assert.match(engSvgZh, /质量保持/);
    assert.match(engSvgZh, /端到端速度/);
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
    assert.doesNotMatch(html, /onerror=alert/);
    assert.doesNotMatch(md, /onerror=alert/);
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
    assert.match(engNoDsh, /no dsh-basic/);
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
      anomalies: [{ benchId: 'B10', taskId: 'b10-1', arm: 'proxy-inline', status: 'failed', code: 'E' }],
      noDsh: false,
    });
    assert.equal(lines.length, 3);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Engineering radar log2 E2E speed, weighted cache, arm colors, Pareto >=40% gate, and Token Savings scatter axis', () => {
  const mkSummary = (benchId, armEntries, { r2 = 85 } = {}) => {
    const records = armEntries.flatMap(({ arm, passed, ratio, e2eMs, steps, count = 2 }) =>
      Array.from({ length: count }, (_, idx) =>
        makeRecord({ benchId, taskId: `t${idx + 1}`, arm, passed, total: 100, ratio, endToEndWallMs: e2eMs, steps, r2 }),
      ),
    );
    return summarizeBenchmarkRecords(benchId, records, { origin: 'official' });
  };

  // Two benchmarks with unequal task counts (9 triggered @ 90% cache vs 1 triggered @ 10% cache -> weighted = 82.0%, not 50.0%)
  const b01 = mkSummary('B01', [
    { arm: 'uncompressed', passed: 100, ratio: null, e2eMs: 10000, steps: 4, count: 9 },
    { arm: 'dsh-basic', passed: 49.6, ratio: 2.2, e2eMs: 15000, steps: 5, count: 9 },
    { arm: 'arm-fast-comp', passed: 92, ratio: 2.5, e2eMs: 28000, steps: 10, count: 9 }, // +180% E2E, R=2.5x (-60% tok)
    { arm: 'arm-slower', passed: 90, ratio: 2.0, e2eMs: 29300, steps: 4, count: 9 },    // +193% E2E, R=2.0x (-50% tok)
    { arm: 'arm-high-r', passed: 88, ratio: 5.0, e2eMs: 50000, steps: 5, count: 9 },    // +400% E2E, R=5.0x (-80% tok)
    { arm: 'sliding-window', passed: 24, ratio: 7.0, e2eMs: 11000, steps: 4, count: 9 }, // sub-usable 24% < 40, extreme 7.0x (-85.7%)
    { arm: 'head-drop', passed: 28, ratio: 4.5, e2eMs: 11000, steps: 4, count: 9 },      // sub-usable 28% < 40
  ], { r2: 90 });

  const b02 = mkSummary('B02', [
    { arm: 'uncompressed', passed: 100, ratio: null, e2eMs: 10000, steps: 4, count: 1 },
    { arm: 'dsh-basic', passed: 49.6, ratio: 2.2, e2eMs: 15000, steps: 5, count: 1 },
    { arm: 'arm-fast-comp', passed: 92, ratio: 2.5, e2eMs: 28000, steps: 10, count: 1 },
    { arm: 'arm-slower', passed: 90, ratio: 2.0, e2eMs: 29300, steps: 4, count: 1 },
    { arm: 'arm-high-r', passed: 88, ratio: 5.0, e2eMs: 50000, steps: 5, count: 1 },
    { arm: 'sliding-window', passed: 24, ratio: 7.0, e2eMs: 11000, steps: 4, count: 1 },
    { arm: 'head-drop', passed: 28, ratio: 4.5, e2eMs: 11000, steps: 4, count: 1 },
  ], { r2: 10 });

  const leaderboard = [
    { armName: 'uncompressed', rank: 1, paretoOptimal: false, pooledAttemptedRetentionPct: 100, meanCompletionPct: 100, weightedGeoMeanR: 1.0, e2eDeltaPct: 0, meanE2eSec: 10, totalArmUsd: 0.2, totalStepsDeltaPct: 0 },
    { armName: 'dsh-basic', rank: 2, paretoOptimal: false, pooledAttemptedRetentionPct: 49.6, meanCompletionPct: 100, weightedGeoMeanR: 2.2, e2eDeltaPct: 50, meanE2eSec: 15, totalArmUsd: 0.2, totalStepsDeltaPct: 25 },
    { armName: 'arm-fast-comp', rank: 3, paretoOptimal: true, frontierRole: '★ Frontier (Best Quality)', frontierRoleZh: '★ Frontier (质量领先)', pooledAttemptedRetentionPct: 92, meanCompletionPct: 100, weightedGeoMeanR: 2.5, e2eDeltaPct: 180, meanE2eSec: 28, totalArmUsd: 0.2, totalStepsDeltaPct: 150 },
    { armName: 'arm-slower', rank: 4, paretoOptimal: false, pooledAttemptedRetentionPct: 90, meanCompletionPct: 100, weightedGeoMeanR: 2.0, e2eDeltaPct: 193, meanE2eSec: 29.3, totalArmUsd: 0.2, totalStepsDeltaPct: 0 },
    { armName: 'arm-high-r', rank: 5, paretoOptimal: true, frontierRole: '★ Frontier (High R)', frontierRoleZh: '★ Frontier (高压缩)', pooledAttemptedRetentionPct: 88, meanCompletionPct: 100, weightedGeoMeanR: 5.0, e2eDeltaPct: 400, meanE2eSec: 50, totalArmUsd: 0.2, totalStepsDeltaPct: 25 },
    { armName: 'sliding-window', rank: 6, paretoOptimal: false, isSubUsable: true, windowIncompatible: false, pooledAttemptedRetentionPct: 24, meanCompletionPct: 100, weightedGeoMeanR: 7.0, e2eDeltaPct: 10, meanE2eSec: 11, totalArmUsd: 0.2, totalStepsDeltaPct: 0 },
    { armName: 'head-drop', rank: 7, paretoOptimal: false, isSubUsable: true, windowIncompatible: false, pooledAttemptedRetentionPct: 28, meanCompletionPct: 100, weightedGeoMeanR: 4.5, e2eDeltaPct: 10, meanE2eSec: 11, totalArmUsd: 0.2, totalStepsDeltaPct: 0 },
  ];

  const viz = buildModelVisualizationData({
    modelId: 'mock-model',
    benchmarks: { B01: b01, B02: b02 },
    leaderboard,
    noDsh: false,
  });

  const getArmPt = (armName, dimId) =>
    viz.engineering.series.find((s) => s.armName === armName)?.points.find((p) => p.dimId === dimId);

  // 1) Smooth log2 relative E2E speed: 100/(1+log2(1+max(0,E2E Δ%)/100))
  assert.equal(getArmPt('arm-fast-comp', 'speed').score, 40.23);
  assert.equal(getArmPt('arm-slower', 'speed').score, 39.2);
  assert.equal(getArmPt('arm-high-r', 'speed').score, 30.1);
  assert.ok(getArmPt('arm-fast-comp', 'speed').score > getArmPt('arm-slower', 'speed').score);
  assert.match(getArmPt('arm-fast-comp', 'speed').rawText, /\+180\.0% E2E \/ \+150\.0% steps/);

  // 2) Task-weighted KV cache recovery: (9 * 90 + 1 * 10) / 10 = 82.0 (not unweighted 50.0)
  assert.equal(getArmPt('arm-fast-comp', 'cache').score, 82);

  // 3) Token-savings compression score: R=2.5x -> 75.0 (-60% tok), R=2.0x -> 62.5 (-50% tok), R=5.0x -> 100 (-80% tok)
  assert.equal(getArmPt('arm-fast-comp', 'compression').score, 75);
  assert.match(getArmPt('arm-fast-comp', 'compression').rawText, /2\.50× \(-60% tok\)/);
  assert.equal(getArmPt('arm-slower', 'compression').score, 62.5);
  assert.equal(getArmPt('arm-high-r', 'compression').score, 100);

  // 4) dsh-basic at qualityScore=49.6 stays solid #2563EB (never dashed or grey); dashed ref arms retain distinct arm colors (never #94A3B8)
  const dshSeries = viz.engineering.series.find((s) => s.armName === 'dsh-basic');
  const swSeries = viz.engineering.series.find((s) => s.armName === 'sliding-window');
  const hdSeries = viz.engineering.series.find((s) => s.armName === 'head-drop');
  const baseSeries = viz.engineering.series.find((s) => s.armName === 'uncompressed');
  const compSeries = viz.engineering.series.find((s) => s.armName === 'arm-fast-comp');
  assert.equal(dshSeries.style.dash, '');
  assert.equal(dshSeries.style.stroke, '#2563EB');
  assert.equal(compSeries.style.dash, '');
  assert.equal(baseSeries.style.fillOpacity, 0.03);
  assert.equal(baseSeries.style.dash, '4 4');
  assert.equal(swSeries.style.fillOpacity, 0.03);
  assert.equal(swSeries.style.strokeWidth, 1.6);
  assert.equal(swSeries.style.dash, '4 4');
  assert.equal(hdSeries.style.dash, '4 4');
  assert.notEqual(swSeries.style.stroke, '#94A3B8');
  assert.notEqual(hdSeries.style.stroke, '#94A3B8');
  assert.notEqual(swSeries.style.stroke, hdSeries.style.stroke);

  // Also ensure >=70% usable competitor stays solid, <70% gets dashed outline, and windowIncompatible gets dashed outline in its own color
  leaderboard[3].pooledAttemptedRetentionPct = 75;
  leaderboard[4].windowIncompatible = true;
  const vizLow = buildModelVisualizationData({ modelId: 'mock-model', benchmarks: { B01: b01, B02: b02 }, leaderboard, noDsh: false });
  assert.equal(vizLow.engineering.series.find((s) => s.armName === 'arm-slower').style.dash, '');
  assert.equal(vizLow.engineering.series.find((s) => s.armName === 'arm-high-r').style.dash, '4 4');
  assert.notEqual(vizLow.engineering.series.find((s) => s.armName === 'arm-high-r').style.stroke, '#94A3B8');

  leaderboard[3].pooledAttemptedRetentionPct = 55;
  const vizSub = buildModelVisualizationData({ modelId: 'mock-model', benchmarks: { B01: b01, B02: b02 }, leaderboard, noDsh: false });
  assert.equal(vizSub.engineering.series.find((s) => s.armName === 'arm-slower').style.dash, '4 4');

  // 5) Static Pareto scatter SVG focuses X-axis on compacting arms (xMin > 0, no 0% (1x) orphan space)
  const scatterSvg = renderParetoScatterSvg(viz, { modelDisplay: 'Mock Model', lang: 'en' });
  assert.doesNotMatch(scatterSvg, /0% \(1×\)/);
  assert.match(scatterSvg, /50% \(2×\)/);
  assert.match(scatterSvg, /67% \(3×\)/);
  assert.match(scatterSvg, /80% \(5×\)/);
  assert.match(scatterSvg, /Token Savings % \(Geo R\)/);
  assert.match(scatterSvg, /uncompressed baseline \(0% \/ 1×, 100%\)/);
  assert.match(scatterSvg, /★ arm-fast-comp/);
  assert.match(scatterSvg, /sliding-window \[Sub-Usable\]/);
  assert.match(scatterSvg, /<polyline points="/);
  // Check arm-fast-comp circle (R=2.5x, saved=60%) sits inside plot area [padL=68, padL+plotW=734]
  const fastCircleMatch = scatterSvg.match(/<circle cx="([\d.]+)" cy="[\d.]+" r="6\.2" fill="#(?:D97706|059669)"/);
  assert.ok(fastCircleMatch, 'Expected frontier solid circle for usable arm');
  const cx = Number(fastCircleMatch[1]);
  assert.ok(cx > 68 && cx < 734, `Expected 2.5x (-60% tok) cx=${cx} to be inside plot bounds`);
});

test('Pareto MIN_FRONTIER_QUALITY_PCT = 70 and linear Token Savings (±3.0%) gate Frontier dominance cleanly', () => {
  assert.equal(MIN_FRONTIER_QUALITY_PCT, 70);
  assert.equal(PARETO_QUALITY_EPS, 1.0);
  assert.equal(PARETO_SAVED_PCT_EPS, 3.0);

  // 1. Sub-usable gate blocks < 70% arms (including 69.39% / 6.38x and 53.65% / 11.91x) while keeping rank ordering intact
  const ranked = computeParetoFrontier([
    { armName: 'quality-arm', pooledAttemptedRetentionPct: 98.12, weightedGeoMeanR: 5.28, meanCompletionPct: 100 }, // saved=81.06%
    { armName: 'dsh-basic', pooledAttemptedRetentionPct: 69.39, weightedGeoMeanR: 6.38, meanCompletionPct: 100 },   // saved=84.33%, <70%
    { armName: 'sliding-window', pooledAttemptedRetentionPct: 53.65, weightedGeoMeanR: 11.91, meanCompletionPct: 100 }, // saved=91.60%, <70%
    { armName: 'head-drop', pooledAttemptedRetentionPct: 18.0, weightedGeoMeanR: 9.0, meanCompletionPct: 100 },
  ]);

  const qRow = ranked.find((r) => r.armName === 'quality-arm');
  const dshRow = ranked.find((r) => r.armName === 'dsh-basic');
  const swRow = ranked.find((r) => r.armName === 'sliding-window');
  const hdRow = ranked.find((r) => r.armName === 'head-drop');

  assert.equal(qRow.paretoOptimal, true);
  assert.equal(qRow.isSubUsable, false);
  assert.equal(qRow.frontierRole, '★ Frontier (Best Quality)');

  assert.equal(dshRow.paretoOptimal, false);
  assert.equal(dshRow.isSubUsable, true);
  assert.equal(dshRow.frontierRole, '— [Sub-Usable]');
  assert.equal(dshRow.frontierRoleZh, '— [低于可用线]');
  assert.equal(dshRow.rank, 2);

  assert.equal(swRow.paretoOptimal, false);
  assert.equal(swRow.isSubUsable, true);
  assert.equal(swRow.frontierRole, '— [Sub-Usable]');
  assert.equal(swRow.rank, 3);
  assert.equal(hdRow.paretoOptimal, false);
  assert.equal(hdRow.isSubUsable, true);
  assert.equal(hdRow.rank, 4);

  // 2. Linear Token Savings ±3.0% dead-zone blocks noisy +2.5% gain from claiming Frontier (Balanced / High R)
  const deadZoneTest = computeParetoFrontier([
    { armName: 'leader', pooledAttemptedRetentionPct: 98.12, weightedGeoMeanR: 5.28, meanCompletionPct: 100 },       // saved=81.06%
    { armName: 'within-deadzone', pooledAttemptedRetentionPct: 75.0, weightedGeoMeanR: 6.10, meanCompletionPct: 100 }, // saved=83.61% (+2.55% < 3.0%)
    { armName: 'real-high-r', pooledAttemptedRetentionPct: 75.0, weightedGeoMeanR: 6.80, meanCompletionPct: 100 }, // saved=85.29% (+4.23% > 3.0%)
  ]);
  assert.equal(deadZoneTest.find((r) => r.armName === 'leader').paretoOptimal, true);
  assert.equal(deadZoneTest.find((r) => r.armName === 'within-deadzone').paretoOptimal, false);
  assert.equal(deadZoneTest.find((r) => r.armName === 'real-high-r').paretoOptimal, true);
  assert.equal(deadZoneTest.find((r) => r.armName === 'real-high-r').frontierRole, '★ Frontier (High R)');
});

test('[BASELINE_INCOMPLETE] aligns retention ratios strictly to completed uncompressed tasks without inflating to 190%+', () => {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acb-base-incomplete-'));
  try {
    // B01 has 5 tasks: uncompressed completes t1,t2 @ 80% mean (4/5 failed/aborted -> full attempted = 32%)
    // Without fix, candidate scores 4/5 = 80% -> naive 80 / 32 = 250% inflation!
    // Aligned to [t1, t2]: base = (100+60)/2 = 80%; algo-a scores (100+60)/2 = 80% -> 100.00%; algo-b fails t1 & passes t2 -> (0+60)/2 = 30% -> 37.50%.
    const b01 = summarizeBenchmarkRecords('B01', [
      makeRecord({ benchId: 'B01', taskId: 't1', arm: 'uncompressed', passed: 100, total: 100, status: 'completed', ratio: null }),
      makeRecord({ benchId: 'B01', taskId: 't2', arm: 'uncompressed', passed: 60, total: 100, status: 'completed', ratio: null }),
      makeRecord({ benchId: 'B01', taskId: 't3', arm: 'uncompressed', passed: 0, total: 100, status: 'failed', ratio: null, errorMessage: 'ABORTED' }),
      makeRecord({ benchId: 'B01', taskId: 't4', arm: 'uncompressed', passed: 0, total: 100, status: 'failed', ratio: null, errorMessage: 'ABORTED' }),
      makeRecord({ benchId: 'B01', taskId: 't5', arm: 'uncompressed', passed: 0, total: 100, status: 'failed', ratio: null, errorMessage: 'ABORTED' }),

      makeRecord({ benchId: 'B01', taskId: 't1', arm: 'algo-a', passed: 100, total: 100, status: 'completed', ratio: 2.8 }),
      makeRecord({ benchId: 'B01', taskId: 't2', arm: 'algo-a', passed: 60, total: 100, status: 'completed', ratio: 2.8 }),
      makeRecord({ benchId: 'B01', taskId: 't3', arm: 'algo-a', passed: 100, total: 100, status: 'completed', ratio: 2.8 }),
      makeRecord({ benchId: 'B01', taskId: 't4', arm: 'algo-a', passed: 80, total: 100, status: 'completed', ratio: 2.8 }),
      makeRecord({ benchId: 'B01', taskId: 't5', arm: 'algo-a', passed: 60, total: 100, status: 'completed', ratio: 2.8 }),

      makeRecord({ benchId: 'B01', taskId: 't1', arm: 'algo-b', passed: 0, total: 100, status: 'failed', ratio: null }),
      makeRecord({ benchId: 'B01', taskId: 't2', arm: 'algo-b', passed: 60, total: 100, status: 'completed', ratio: 3.1 }),
      makeRecord({ benchId: 'B01', taskId: 't3', arm: 'algo-b', passed: 100, total: 100, status: 'completed', ratio: 3.1 }),
      makeRecord({ benchId: 'B01', taskId: 't4', arm: 'algo-b', passed: 100, total: 100, status: 'completed', ratio: 3.1 }),
      makeRecord({ benchId: 'B01', taskId: 't5', arm: 'algo-b', passed: 100, total: 100, status: 'completed', ratio: 3.1 }),
    ], { origin: 'official', armOrder: ['uncompressed', 'algo-a', 'algo-b'] });

    // B02 has 2 completed tasks @ 100% for all arms
    const b02 = summarizeBenchmarkRecords('B02', [
      makeRecord({ benchId: 'B02', taskId: 'k1', arm: 'uncompressed', passed: 100, total: 100, status: 'completed', ratio: null }),
      makeRecord({ benchId: 'B02', taskId: 'k2', arm: 'uncompressed', passed: 100, total: 100, status: 'completed', ratio: null }),
      makeRecord({ benchId: 'B02', taskId: 'k1', arm: 'algo-a', passed: 100, total: 100, status: 'completed', ratio: 2.4 }),
      makeRecord({ benchId: 'B02', taskId: 'k2', arm: 'algo-a', passed: 100, total: 100, status: 'completed', ratio: 2.4 }),
      makeRecord({ benchId: 'B02', taskId: 'k1', arm: 'algo-b', passed: 50, total: 100, status: 'completed', ratio: 3.0 }),
      makeRecord({ benchId: 'B02', taskId: 'k2', arm: 'algo-b', passed: 50, total: 100, status: 'completed', ratio: 3.0 }),
    ], { origin: 'official', armOrder: ['uncompressed', 'algo-a', 'algo-b'] });

    const out = generateReport({
      outDir,
      benchmarks: { B01: b01, B02: b02 },
      noDsh: true,
      lang: 'zh',
      runConfig: {
        profile: 'core',
        arms: [
          { id: 'uncompressed', adapter: 'uncompressed' },
          { id: 'algo-a', adapter: 'generic-fn', entry: 'algo-a' },
          { id: 'algo-b', adapter: 'generic-fn', entry: 'algo-b' },
        ],
      },
    });

    assert.equal(out.baselineIncomplete, true);
    assert.deepEqual(out.baselineIncompleteByModel['mock-model'], [
      { benchId: 'B01', completedCount: 2, attemptedCount: 5 },
    ]);

    const md = fs.readFileSync(out.reportPath, 'utf8');
    assert.match(md, /\[BASELINE_INCOMPLETE\]/);
    assert.match(md, /B01 \(2\/5\)/);
    // Section 1 Attempted Retention % aligns to 2 completed baseline tasks & displays ⚠️ (100.00% ⚠️ for algo-a, 37.50% ⚠️ for algo-b)
    assert.match(md, /\| B01 \|[^|]*\|[^|]*\| `algo-a` \| 5\/5 \(5\) \|[^|]*\| 80\.00% \| 100\.00% ⚠️ \|/);
    assert.match(md, /\| B01 \|[^|]*\|[^|]*\| `algo-b` \| 4\/5 \(4\) ⚠️ \|[^|]*\| 72\.00% \| 37\.50% ⚠️ \|/);

    const rowA = out.leaderboard['mock-model'].find((r) => r.armName === 'algo-a');
    const rowB = out.leaderboard['mock-model'].find((r) => r.armName === 'algo-b');
    // Pooled Acc % covers full 7 attempted tasks: (5*80 + 2*100)/7 = 85.71%
    assert.equal(rowA.pooledAttemptedAccPct, 85.71);
    // Pooled Ret. % aligns to completed baseline tasks: (2*80 + 2*100) / (2*80 + 2*100) = 100.00% (NO 190%+ inflation!)
    assert.equal(rowA.pooledAttemptedRetentionPct, 100);
    assert.equal(rowA.macroRatioOfMeansPct, 100);
    // algo-b failed t1 on baseline completed set so numerator includes 0 -> (2*30 + 2*50)/(2*80 + 2*100) = 160/360 = 44.44%
    assert.equal(rowB.pooledAttemptedRetentionPct, 44.44);
    assert.equal(rowB.macroRatioOfMeansPct, 44.44);
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true });
  }
});

test('Audit regression: paired Cost/E2E deltas + full Total USD, survivor-free meanDeltaPp, capability alignment, geo avgR, task-weighted H2H/compMs, B10 chain tauMetrics, and dual Cum R', () => {
  // 1) summarizeBenchmarkRecords: single-bench avgCompressionRatio uses geometric mean (2.0 & 0.5 -> 1.00, not arithmetic 1.25)
  const bGeo = summarizeBenchmarkRecords('B01', [
    makeRecord({ benchId: 'B01', taskId: 'g1', arm: 'uncompressed', passed: 1, total: 1 }),
    makeRecord({ benchId: 'B01', taskId: 'g2', arm: 'uncompressed', passed: 1, total: 1 }),
    makeRecord({ benchId: 'B01', taskId: 'g1', arm: 'geo-arm', passed: 1, total: 1, ratio: 2.0 }),
    makeRecord({ benchId: 'B01', taskId: 'g2', arm: 'geo-arm', passed: 1, total: 1, ratio: 0.5 }),
  ], { origin: 'official' });
  assert.equal(bGeo.byModel['mock-model'].arms['geo-arm'].compactionTriggeredOnly.avgCompressionRatio, 1.0);
  assert.equal(bGeo.byModel['mock-model'].arms['geo-arm'].allSamples.avgCompressionRatio, 1.0);

  // 2) computeTauMetrics handles B10 chain subTasks
  const b10Chain = summarizeBenchmarkRecords('B10', [
    {
      taskId: 'chain:retail:0+retail:1+airline:7+airline:8',
      modelId: 'mock-model',
      arm: 'comp-a',
      status: 'completed',
      passed: 3,
      total: 4,
      accuracyPct: 75,
      details: {
        isChain: true,
        subTasks: [
          { taskId: 'retail:0', passed: 1, policyFlip: false },
          { taskId: 'retail:1', passed: 1, policyFlip: true },
          { taskId: 'airline:7', passed: 1, policyFlip: false },
          { taskId: 'airline:8', passed: 0, policyFlip: false },
        ],
      },
    },
  ], { origin: 'official' });
  assert.deepEqual(b10Chain.byModel['mock-model'].arms['comp-a'].tauMetrics, {
    pass1Pct: 75,
    pass2Pct: null,
    policyFlips: 1,
    policyZeroFlipPct: 75,
  });

  // 3) Asymmetric failures: Cost Δ% & E2E Δ% pair mutually completed tasks; Total USD includes failed spend;
  //    meanDeltaPp has zero survivor bias; capability radar aligns incomplete baseline;
  //    meanCompMs & H2H compMs/cache are task-weighted; Cum R computes peak/after alongside Frontier GeoMean R
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acb-audit-6fixes-'));
  try {
    // B03 has 4 tasks: uncompressed completes only c1,c2 (80% avg) and fails c3,c4.
    // arm-solid completes all 4 (80% on c1,c2 + 80% on c3,c4 => 80% overall, all 4 USD=$1.00/task = $4.00, E2E=20s, peak=100k/after=10k -> CumR=10x)
    // arm-crashy completes only c1,c4 (100% on survivors, FAILS c2 with USD=$5.00 & c3 with USD=$5.00; on base-completed [c1,c2], arm-crashy = (100+0)/2 = 50% < arm-solid 80%!)
    const b03Recs = [
      { ...makeRecord({ benchId: 'B03', taskId: 'c1', arm: 'uncompressed', passed: 100, total: 100, status: 'completed', usd: 1.0, endToEndWallMs: 10000, ratio: null, compMs: 0 }), peakWireInputTokens: 100000 },
      { ...makeRecord({ benchId: 'B03', taskId: 'c2', arm: 'uncompressed', passed: 60, total: 100, status: 'completed', usd: 1.0, endToEndWallMs: 10000, ratio: null, compMs: 0 }), peakWireInputTokens: 100000 },
      { ...makeRecord({ benchId: 'B03', taskId: 'c3', arm: 'uncompressed', passed: 0, total: 100, status: 'failed', usd: 0.5, endToEndWallMs: 5000, ratio: null, compMs: 0 }) },
      { ...makeRecord({ benchId: 'B03', taskId: 'c4', arm: 'uncompressed', passed: 0, total: 100, status: 'failed', usd: 0.5, endToEndWallMs: 5000, ratio: null, compMs: 0 }) },

      { ...makeRecord({ benchId: 'B03', taskId: 'c1', arm: 'dsh-basic', passed: 60, total: 100, status: 'completed', usd: 1.0, endToEndWallMs: 12000, ratio: 2.0, compMs: 1000, r2: 70 }), wireAfterCompactionInput: 20000 },
      { ...makeRecord({ benchId: 'B03', taskId: 'c2', arm: 'dsh-basic', passed: 60, total: 100, status: 'completed', usd: 1.0, endToEndWallMs: 12000, ratio: 2.0, compMs: 1000, r2: 70 }), wireAfterCompactionInput: 20000 },
      { ...makeRecord({ benchId: 'B03', taskId: 'c3', arm: 'dsh-basic', passed: 60, total: 100, status: 'completed', usd: 1.0, endToEndWallMs: 12000, ratio: 2.0, compMs: 1000, r2: 70 }), wireAfterCompactionInput: 20000 },
      { ...makeRecord({ benchId: 'B03', taskId: 'c4', arm: 'dsh-basic', passed: 60, total: 100, status: 'completed', usd: 1.0, endToEndWallMs: 12000, ratio: 2.0, compMs: 1000, r2: 70 }), wireAfterCompactionInput: 20000 },

      { ...makeRecord({ benchId: 'B03', taskId: 'c1', arm: 'arm-solid', passed: 80, total: 100, status: 'completed', usd: 2.0, endToEndWallMs: 20000, ratio: 2.5, compMs: 3000, r2: 90 }), wireAfterCompactionInput: 10000 },
      { ...makeRecord({ benchId: 'B03', taskId: 'c2', arm: 'arm-solid', passed: 80, total: 100, status: 'completed', usd: 2.0, endToEndWallMs: 20000, ratio: 2.5, compMs: 3000, r2: 90 }), wireAfterCompactionInput: 10000 },
      { ...makeRecord({ benchId: 'B03', taskId: 'c3', arm: 'arm-solid', passed: 80, total: 100, status: 'completed', usd: 2.0, endToEndWallMs: 20000, ratio: 2.5, compMs: 3000, r2: 90 }), wireAfterCompactionInput: 10000 },
      { ...makeRecord({ benchId: 'B03', taskId: 'c4', arm: 'arm-solid', passed: 80, total: 100, status: 'completed', usd: 2.0, endToEndWallMs: 20000, ratio: 2.5, compMs: 3000, r2: 90 }), wireAfterCompactionInput: 10000 },

      // arm-crashy: c1 completed (usd=2.0, e2e=20s), c2 failed (usd=5.0), c3 failed (usd=5.0), c4 completed (usd=2.0, e2e=20s)
      { ...makeRecord({ benchId: 'B03', taskId: 'c1', arm: 'arm-crashy', passed: 100, total: 100, status: 'completed', usd: 2.0, endToEndWallMs: 20000, ratio: 2.5, compMs: 3000, r2: 90 }), wireAfterCompactionInput: 10000 },
      { ...makeRecord({ benchId: 'B03', taskId: 'c2', arm: 'arm-crashy', passed: 0, total: 100, status: 'failed', usd: 5.0, endToEndWallMs: 30000, ratio: null, compMs: 3000 }) },
      { ...makeRecord({ benchId: 'B03', taskId: 'c3', arm: 'arm-crashy', passed: 0, total: 100, status: 'failed', usd: 5.0, endToEndWallMs: 30000, ratio: null, compMs: 3000 }) },
      { ...makeRecord({ benchId: 'B03', taskId: 'c4', arm: 'arm-crashy', passed: 100, total: 100, status: 'completed', usd: 2.0, endToEndWallMs: 20000, ratio: 2.5, compMs: 3000, r2: 90 }), wireAfterCompactionInput: 10000 },
    ];
    // Add B10 (2 tasks, both complete for all, to test task-weighted meanCompMs & H2H compactionWallMs/cacheHitPp)
    const b10Recs = ['t1', 't2'].flatMap((tid) => ([
      { ...makeRecord({ benchId: 'B10', taskId: tid, arm: 'uncompressed', passed: 100, total: 100, status: 'completed', usd: 1.0, endToEndWallMs: 10000, ratio: null, compMs: 0 }), peakWireInputTokens: 100000 },
      { ...makeRecord({ benchId: 'B10', taskId: tid, arm: 'dsh-basic', passed: 80, total: 100, status: 'completed', usd: 1.0, endToEndWallMs: 12000, ratio: 2.0, compMs: 1000, r2: 70 }), wireAfterCompactionInput: 20000 },
      { ...makeRecord({ benchId: 'B10', taskId: tid, arm: 'arm-solid', passed: 90, total: 100, status: 'completed', usd: 1.0, endToEndWallMs: 15000, ratio: 2.5, compMs: 1000, r2: 80 }), wireAfterCompactionInput: 10000 },
      { ...makeRecord({ benchId: 'B10', taskId: tid, arm: 'arm-crashy', passed: 50, total: 100, status: 'completed', usd: 1.0, endToEndWallMs: 15000, ratio: 2.5, compMs: 1000, r2: 80 }), wireAfterCompactionInput: 10000 },
    ]));

    const benchmarks = {
      B03: summarizeBenchmarkRecords('B03', b03Recs, { origin: 'official', armOrder: ['uncompressed', 'dsh-basic', 'arm-solid', 'arm-crashy'] }),
      B10: summarizeBenchmarkRecords('B10', b10Recs, { origin: 'official', armOrder: ['uncompressed', 'dsh-basic', 'arm-solid', 'arm-crashy'] }),
    };

    const rep = generateReport({
      outDir,
      benchmarks,
      runConfig: {
        profile: 'core',
        arms: [
          { id: 'uncompressed', adapter: 'uncompressed' },
          { id: 'dsh-basic', adapter: 'dsh-basic' },
          { id: 'arm-solid', adapter: 'generic-fn', entry: 'arm-solid' },
          { id: 'arm-crashy', adapter: 'generic-fn', entry: 'arm-crashy' },
        ],
      },
      lang: 'zh',
    });

    const rowSolid = rep.leaderboard['mock-model'].find((r) => r.armName === 'arm-solid');
    const rowCrashy = rep.leaderboard['mock-model'].find((r) => r.armName === 'arm-crashy');

    // (a) Cost Δ% pairs strictly mutually completed tasks:
    // arm-solid completed & base-completed = c1,c2 (usd 2+2=4 vs 1+1=2) + B10 t1,t2 (usd 1+1=2 vs 1+1=2) -> paired 6 vs 4 = +50.0%
    // arm-solid Total USD includes ALL attempted tasks = (2*4) + (1*2) = $10.00
    assert.equal(rowSolid.totalPairedArmUsd, 6);
    assert.equal(rowSolid.totalPairedBaseUsd, 4);
    assert.equal(rowSolid.totalCostDeltaPct, 50);
    assert.equal(rowSolid.totalArmUsd, 10);

    // arm-crashy paired = B03 c1 ($2 vs $1) + B10 t1,t2 ($2 vs $2) => $4 vs $3 => +33.33%
    // arm-crashy Total USD includes BOTH failed c2 ($5) & c3 ($5) => (2+5+5+2) + (1+1) = $16.00!
    assert.equal(rowCrashy.totalPairedArmUsd, 4);
    assert.equal(rowCrashy.totalPairedBaseUsd, 3);
    assert.equal(rowCrashy.totalCostDeltaPct, 33.33);
    assert.equal(rowCrashy.totalArmUsd, 16);

    // (b) Survivor-free pooledDeltaPp: arm-solid beats arm-crashy on BOTH Pooled Ret.% and meanDeltaPp (no inversion!)
    // arm-solid aligned: B03 [c1,c2]=(80+80)/2=80 (w=2), B10=(90+90)/2=90 (w=2) => arm=85 vs base=(80*2+100*2)/4=90 => -5.00 pp
    // arm-crashy aligned: B03 [c1,c2]=(100+0)/2=50 (w=2), B10=50 (w=2) => arm=50 vs base=90 => -40.00 pp
    assert.equal(rowSolid.pooledDeltaPp, -5);
    assert.equal(rowSolid.meanDeltaPp, -5);
    assert.equal(rowCrashy.pooledDeltaPp, -40);
    assert.equal(rowCrashy.meanDeltaPp, -40);
    assert.ok(rowSolid.pooledAttemptedRetentionPct > rowCrashy.pooledAttemptedRetentionPct);
    assert.ok(rowSolid.meanDeltaPp > rowCrashy.meanDeltaPp);

    // (c) Task-weighted meanCompMs on arm-solid: B03 has 4 tasks @ 3000ms, B10 has 2 tasks @ 1000ms => (4*3000 + 2*1000)/6 = 2333.33 ms (NOT unweighted 2000ms!)
    assert.equal(rowSolid.meanCompMs, 2333.33);

    // (d) Section 4 H2H task-weighted compMs & cacheHitPp on arm-solid vs dsh-basic:
    // compMs delta: B03 4 tasks * (+2000ms) + B10 2 tasks * (0ms) => 8000 / 6 = +1333 ms (NOT unweighted +1000 ms)
    // cache delta: B03 4 tasks * (+20pp) + B10 2 tasks * (+10pp) => 100 / 6 = +16.67 pp (NOT unweighted +15.00 pp)
    const h2hSolid = rep.vsDshBasic['mock-model'].competitors.find((c) => c.armName === 'arm-solid');
    assert.equal(h2hSolid.deltas.compactionWallMs, 1333);
    assert.equal(h2hSolid.deltas.cacheHitPp, 16.67);

    // (e) Dual Cum R = 10.00x (100k / 10k) disclosed alongside primary single-step Geo R = 2.50x
    assert.equal(rowSolid.weightedGeoMeanR, 2.5);
    assert.equal(rowSolid.cumulativeGeoMeanR, 10);
    assert.equal(rowSolid.paretoOptimal, true);

    const md = fs.readFileSync(rep.reportPath, 'utf8');
    // Section 1 B03 Cost Δ% strictly pairs [c1, c2] on arm-solid: (2+2) vs (1+1) = +100.0%, and E2E Δ% pairs [c1, c2]: (20s+20s) vs (10s+10s) = +100.0%
    assert.match(md, /\| B03 \|[^|]*\|[^|]*\| `arm-solid` \| 4\/4 \(4\) \|[^\n]*\| \+100\.0% \|[^|]*\| \+100\.0% \|/);
    // Section 3 leaderboard header shows 累计 R (×) & 池化 Δ pp
    assert.match(md, /\| 池化 Δ pp \| 加权几何 R \(×\) \| 累计 R \(×\) \|/);

    // (f) Capability radar incomplete-baseline alignment: B03 uncompressed (c1=100, c2=60 -> 80%), arm-solid aligned on [c1,c2] = 80% -> deltaVsBase = 0.0 pp (not +48 pp!), arm-crashy aligned = 50% -> -30.0 pp!
    const capViz = buildModelVisualizationData({
      modelId: 'mock-model',
      benchmarks: { B03: benchmarks.B03 },
      leaderboard: rep.leaderboard['mock-model'],
    });
    const baseFidelity = capViz.capability.series.find((s) => s.armName === 'uncompressed')?.points.find((p) => p.dimId === 'fidelity');
    const solidFidelity = capViz.capability.series.find((s) => s.armName === 'arm-solid')?.points.find((p) => p.dimId === 'fidelity');
    const crashyFidelity = capViz.capability.series.find((s) => s.armName === 'arm-crashy')?.points.find((p) => p.dimId === 'fidelity');
    assert.equal(baseFidelity.score, 80);
    assert.equal(solidFidelity.score, 80);
    assert.equal(solidFidelity.deltaVsBase, '+0.0 pp');
    assert.equal(crashyFidelity.score, 50);
    assert.equal(crashyFidelity.deltaVsBase, '-30.0 pp');
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true });
  }
});

test('JIT A/B harness fixes: sanitizeContainerName collision-free, x-acb-wire-phase overrides wire phase & is stripped, DshPluginAdapter emits step/end & reads sessionMemory.status', async () => {
  // 1) sanitizeContainerName keeps <= 58 chars and avoids tail truncation collisions
  const jitName = sanitizeContainerName('acb-b05-env-wal-recovery-ordering-mock-long-model-name-plugin-arm-jit-aaa111');
  const offName = sanitizeContainerName('acb-b05-env-wal-recovery-ordering-mock-long-model-name-plugin-arm-off-bbb222');
  assert.ok(jitName.length <= 58 && offName.length <= 58);
  assert.notEqual(jitName, offName);
  assert.equal(sanitizeContainerName('acb-short-name'), 'acb-short-name');

  // 2) x-acb-wire-phase header overrides currentPhase to 'compaction' and is stripped from upstream request
  let seenHeaders = null;
  const wire = createOpenAiWire({
    benchId: 'B05',
    taskId: 'wal-recovery-ordering',
    modelSpec: { id: 'ds', model: 'mock/model-chat', baseUrl: 'https://mock.local/v1', apiKeyEnv: 'K', pricing: null },
    armName: 'plugin-arm-jit',
    apiKey: 'sk-test-123456',
    fetchImpl: async (_url, init) => {
      seenHeaders = init.headers;
      return new Response(
        JSON.stringify({
          model: 'mock/model-chat',
          choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 100, completion_tokens: 10 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    },
  });
  wire.setPhase('after-R1');
  await wire.dispatch({
    method: 'POST',
    url: '/chat/completions',
    headers: { 'content-type': 'application/json', 'x-acb-wire-phase': 'compaction' },
    body: JSON.stringify({ model: 'mock/model-chat', messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(wire.wireCalls.length, 1);
  assert.equal(wire.wireCalls[0].phase, 'compaction');
  assert.equal('x-acb-wire-phase' in seenHeaders, false);
  wire.close();

  // 3) DshPluginAdapter.afterStep emits both agent/post-step & session/event step/end, and extractDiagnostics reads sessionMemory.status
  const adapter = new DshPluginAdapter({ id: 'mock-plug', adapter: 'dsh-plugin' });
  const emitted = [];
  adapter._emit = (ev, ...args) => emitted.push([ev, ...args]);
  const mockSession = { id: 'sess-jit-1', surface: { nodes: [] } };
  const mockAgent = { session: mockSession, options: {} };
  await adapter.afterStep({ agentObj: () => mockAgent, session: mockSession, turnNum: 1, step: 7 });
  assert.equal(emitted.length, 2);
  assert.equal(emitted[0][0], 'agent/post-step');
  assert.equal(emitted[1][0], 'session/event');
  assert.deepEqual(emitted[1][1], mockSession);
  assert.deepEqual(emitted[1][2], { type: 'step/end', data: { turn: 1, step: 7 } });

  adapter.engine = {
    sessionMemory: {
      status: (sid) => ({ mode: 'jit', enabled: true, ready: true, callsUsed: 1, totalCallsUsed: 2, sid }),
    },
  };
  const diag = await adapter.extractDiagnostics({ session: mockSession, peakMeterTokens: 100, compactionCount: 1 });
  assert.deepEqual(diag.sessionMemory, {
    mode: 'jit',
    enabled: true,
    ready: true,
    callsUsed: 1,
    totalCallsUsed: 2,
    sid: 'sess-jit-1',
  });
});

test('2D Pareto scatter layout focuses X-axis and places dense 7-arm labels with zero pairwise box overlaps', () => {
  const densePoints = [
    { armName: 'uncompressed', isBase: true, retentionPct: 100, geoR: 1.0, savedTokPct: 0, style: { stroke: '#64748B' } },
    { armName: 'arm-v080', isBase: false, retentionPct: 98.12, geoR: 5.28, savedTokPct: 81.06, paretoOptimal: true, style: { stroke: '#059669' } },
    { armName: 'naive-summary', isBase: false, retentionPct: 72.56, geoR: 5.41, savedTokPct: 81.52, paretoOptimal: false, style: { stroke: '#7C3AED' } },
    { armName: 'arm-v071', isBase: false, retentionPct: 72.43, geoR: 4.23, savedTokPct: 76.36, paretoOptimal: false, style: { stroke: '#D97706' } },
    { armName: 'dsh-basic', isBase: false, retentionPct: 69.39, geoR: 6.38, savedTokPct: 84.33, paretoOptimal: false, isSubUsable: true, style: { stroke: '#2563EB' } },
    { armName: 'arm-inline', isBase: false, retentionPct: 54.75, geoR: 2.77, savedTokPct: 63.90, paretoOptimal: false, isSubUsable: true, style: { stroke: '#DC2626' } },
    { armName: 'sliding-window', isBase: false, retentionPct: 53.65, geoR: 11.91, savedTokPct: 91.60, paretoOptimal: false, isSubUsable: true, isDegraded: true, style: { stroke: '#0891B2' } },
  ];

  const layout = computeParetoScatterLayout(densePoints, {
    plotLeft: 68,
    plotTop: 74,
    plotW: 666,
    plotH: 274,
    lang: 'zh',
    minGatePct: MIN_FRONTIER_QUALITY_PCT,
  });
  assert.ok(layout.xMin > 0, `Expected focused xMin > 0, got ${layout.xMin}`);
  assert.equal(layout.items.length, 6, 'uncompressed baseline point should remain on top dashed line, not squashing X=0');

  const svg = renderParetoScatterSvg({ modelId: 'mock-dense', pareto: { isCustomWeight: false, points: densePoints } }, { modelDisplay: 'Mock Dense', lang: 'zh' });
  assert.doesNotMatch(svg, />0% \(1×\)</);
  assert.match(svg, /uncompressed 基线 \(0% \/ 1×, 100%\)/);
  assert.match(svg, /dsh-basic \[低于可用线\]/);
  assert.match(svg, /sliding-window \[低于可用线\]/);

  const boxes = [...svg.matchAll(/data-label-box="([\d.-]+),([\d.-]+),([\d.-]+),([\d.-]+)"/g)].map((m) => ({
    x1: Number(m[1]),
    y1: Number(m[2]),
    x2: Number(m[3]),
    y2: Number(m[4]),
  }));
  assert.equal(boxes.length, 6);
  for (const b of boxes) {
    assert.ok(b.x1 >= 68 && b.x2 <= 734 && b.y1 >= 74 && b.y2 <= 348, `Box out of plot bounds: ${JSON.stringify(b)}`);
  }
  for (let i = 0; i < boxes.length; i++) {
    for (let j = i + 1; j < boxes.length; j++) {
      const a = boxes[i];
      const b = boxes[j];
      const overlaps = a.x1 < b.x2 && a.x2 > b.x1 && a.y1 < b.y2 && a.y2 > b.y1;
      assert.equal(overlaps, false, `Label bounding boxes overlap: ${JSON.stringify(a)} vs ${JSON.stringify(b)}`);
    }
  }
});

test('buildDeterministicSummaryLines attributes incomplete tasks per arm and omits AUDIT_RETRY from Reliability & Risks', () => {
  const armOrder = ['uncompressed', 'dsh-basic', 'arm-a', 'arm-b', 'arm-c', 'arm-d', 'arm-e'];
  const leaderboard = armOrder
    .filter((a) => a !== 'uncompressed')
    .map((armName, idx) => ({
      armName,
      rank: idx + 1,
      paretoOptimal: idx === 0,
      frontierRole: idx === 0 ? '★ Frontier (Best Quality)' : '—',
      frontierRoleZh: idx === 0 ? '★ Frontier (质量领先)' : '—',
      pooledAttemptedRetentionPct: 90 - idx * 5,
      pooledAttemptedAccPct: 80 - idx * 4,
      macroRatioOfMeansPct: 92 - idx * 5,
      weightedGeoMeanR: 5.0,
      meanCompletionPct: armName === 'arm-a' ? 80 : armName === 'arm-b' ? 85 : 100,
    }));
  const anomalies = [
    ...Array.from({ length: 19 }, (_, i) => ({ benchId: 'B03', taskId: `t${i}`, arm: 'arm-a', status: 'failed' })),
    ...Array.from({ length: 14 }, (_, i) => ({ benchId: 'B11', taskId: `t${i}`, arm: 'arm-b', status: 'failed' })),
  ];
  const auditRetries = Array.from({ length: 34 }, (_, i) => ({ benchId: 'B02', taskId: `t${i}`, arm: 'arm-c', auditRejectCount: 1 }));

  const zhLines = buildDeterministicSummaryLines({
    modelDisplay: 'Mock-ZH',
    leaderboard,
    anomalies,
    auditRetries,
    armOrder,
    noDsh: false,
    lang: 'zh',
  });
  assert.match(zhLines[2], /\*\*33\*\* 条未完成\/失败（`arm-a` ×19、`arm-b` ×14；其余 5 臂 0 失败）/);
  assert.doesNotMatch(zhLines[2], /AUDIT_RETRY/);

  const enLines = buildDeterministicSummaryLines({
    modelDisplay: 'Mock-EN',
    leaderboard,
    anomalies,
    auditRetries,
    armOrder,
    noDsh: false,
    lang: 'en',
  });
  assert.match(enLines[2], /\*\*33\*\* incomplete\/failed task\(s\) \(`arm-a` ×19, `arm-b` ×14; 0 failures across the other 5 arm\(s\)\)/);
  assert.doesNotMatch(enLines[2], /AUDIT_RETRY/);

  const zeroZh = buildDeterministicSummaryLines({
    modelDisplay: 'Mock-ZH-Clean',
    leaderboard,
    anomalies: [],
    auditRetries,
    armOrder,
    noDsh: false,
    lang: 'zh',
  });
  assert.match(zeroZh[2], /全员 \*\*0\*\* 失败/);
  assert.doesNotMatch(zeroZh[2], /AUDIT_RETRY/);

  const zeroEn = buildDeterministicSummaryLines({
    modelDisplay: 'Mock-EN-Clean',
    leaderboard,
    anomalies: [],
    auditRetries,
    armOrder,
    noDsh: false,
    lang: 'en',
  });
  assert.match(zeroEn[2], /\*\*0\*\* failures across all arms/);
  assert.doesNotMatch(zeroEn[2], /AUDIT_RETRY/);
});
