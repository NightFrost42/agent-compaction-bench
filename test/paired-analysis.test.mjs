import assert from 'node:assert/strict';
import test from 'node:test';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { indexArms, qualityStability } from '../lib/paired-analysis.mjs';
import { compareSpend } from '../lib/paired-cost.mjs';
import { createTurnMeter, elapsedUnion, phaseTimings, timeJudge, withEpisodeTiming } from '../lib/episode-telemetry.mjs';
import { aggregateBillingEvents, assertBudgetAvailable } from '../lib/billing.mjs';
import { summarizeResultsDir } from '../lib/summarize.mjs';
import { taskDiagnostics } from '../lib/diagnostics.mjs';
import { generateReport } from '../lib/report.mjs';
import { comparisonTables } from '../lib/comparison-tables.mjs';

function workspace(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acb-pairs-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const write = (path, records) => fs.writeFileSync(path, records.map(v => JSON.stringify(v)).join('\n') + '\n');
const names = ['uncompressed', 'a', 'b'];
const board = names.slice(1).map(armName => ({ armName }));
const row = (arm, taskId, accuracyPct, benchId = 'B01') => ({
  benchId, taskId, modelId: 'm', arm, accuracyPct, status: 'completed', endToEndWallMs: 200,
  totalInputTokens: arm === 'uncompressed' ? 1000 : 500, totalOutputTokens: 100,
});
const task = (id, scores, bid) => names.map((arm, i) => row(arm, id, scores[i], bid));

test('joint draws preserve chains and trials, score actual failures as zero and split exact ties', () => {
  const rows = [...task('chain:x_t1', [50, 100, 100], 'B10'), ...task('chain:x_t2', [100, 0, 0], 'B10'),
    ...task('chain:y_t1', [50, 0, 0], 'B10'), ...task('chain:y_t2', [100, 100, 100], 'B10'),
    ...task('smoke', [100, 100, 0], 'P0')];
  rows[4].status = 'failed';
  rows[4].accuracyPct = 100;
  const q = qualityStability(indexArms(rows), board);
  assert.equal(q.blocks, 2);
  assert.equal(q.tasks, 4);
  assert.equal(q.validDraws, 2000);
  assert.equal(q.pairs[0].ties, 4);
  assert.deepEqual(q.ranks.map(r => r.firstSharePct), [50, 50]);
  assert.equal(q.pairs[0].retentionCi95Pp, null);
  assert.deepEqual(q, qualityStability(indexArms(rows.reverse()), board));
});

test('ranking uncertainty applies the configured benchmark weights while keeping raw W/T/L', () => {
  const rows = [...task('x', [100, 100, 0]), ...task('y', [100, 100, 0]), ...task('z', [50, 0, 100], 'B04')];
  const arms = indexArms(rows);
  const basic = qualityStability(arms, board);
  const weighted = qualityStability(arms, board, { mode: 'custom', weightsByBench: { B01: 0.2, B04: 0.8 } });
  assert.equal(basic.pairs[0].retentionDeltaPp, 40);
  assert.equal(weighted.pairs[0].accuracyDeltaPp, -60);
  assert.equal(weighted.pairs[0].retentionDeltaPp, -100);
  assert.equal(weighted.pairs[0].wins, 2);
  assert.equal(weighted.ranks[1].firstSharePct, 100);
  const zero = qualityStability(arms, board, { mode: 'custom', weightsByBench: { B04: 1 } });
  assert.equal(zero.tasks, 1);
  assert.equal(zero.validDraws, 0);
  assert.equal(zero.ranks[0].firstSharePct, null);
});

test('no ranking evidence is invented for partial arms, unresolved pairs or unsupported denominators', () => {
  const rows = [...task('x', [0, 100, 0]), ...task('y', [0, 0, 100])];
  const arms = indexArms(rows);
  for (const reason of ['isPartial', 'windowIncompatible', 'isBudgetDrift']) {
    assert.equal(qualityStability(arms, [board[0], { armName: 'b', [reason]: true }]).unavailable, 'fewer-than-two-eligible-arms');
  }
  assert.equal(qualityStability(arms, board).unavailable, 'zero-reference');
  rows[0].accuracyPct = 100;
  const q = qualityStability(arms, board);
  assert.ok(q.validDraws > 0 && q.validDraws < q.requestedDraws);
  rows[1].status = 'failed';
  rows[1].errorCode = 'INVALID_JUDGE_RESULT';
  assert.equal(qualityStability(arms, board).unavailable, 'incomplete-pairs');
});

test('ordinary-turn marks include prior spend once, omit probes and retain unknown cache counts', () => {
  const meter = createTurnMeter();
  const events = [{ usd: 1, cacheReadCreditUsd: 0 }, { usd: 2, cacheReadCreditUsd: 0.01 }];
  meter.mark(events, { turnNum: 1, phaseName: 'before-probe', generation: 0 });
  meter.mark(events, { turnNum: 2, phaseName: 'replay-checkpoint', generation: 1 });
  meter.mark(events, { turnNum: 3, phaseName: 'after-R1', generation: 1, stepKey: [1, 0] });
  events.push({ usd: 1 });
  meter.mark(events, { turnNum: 4, phaseName: 'after-R1', generation: 2, stepKey: [1, 1] });
  events.push({ usd: null });
  meter.mark(events, { turnNum: 5, phaseName: 'after-R2', generation: 2, stepKey: [1, 0] });
  assert.deepEqual(meter.marks.map(x => x.usd), [3, 4, null]);
  assert.deepEqual(meter.marks.map(x => x.cacheReadCreditUsd), [0.01, null, null]);
  assert.deepEqual(meter.marks[0].key, ['after-R1', 1, 0]);
});

function priced(arm, id, amounts, end, credit = 0) {
  return {
    ...row(arm, id, 100), usd: end, usageTotals: { cacheReadCreditUsd: credit, requests: 1, unpriced: 0 },
    turnLandmarks: amounts.map((usd, i) => ({
      key: ['after-R1', 8 + i], generation: arm === 'a' ? (i < 2 ? 1 : 2) : 0, usd, cacheReadCreditUsd: credit,
    })),
  };
}
const compare = rows => {
  const arms = indexArms(rows);
  return compareSpend(arms.get('a'), arms.get('uncompressed'));
};

test('net savings use fixed pairs, capture late cache loss, and distinguish initial from sustained payback', () => {
  const rows = [
    priced('a', 'x', [1, 5, 6, 7, 8], 9, 0.1), priced('uncompressed', 'x', [2, 3, 4, 8, 10], 11, 1.1),
    priced('a', 'y', [0.1], 1), priced('uncompressed', 'y', [100], 100),
    { ...priced('a', 'z', [], 1), status: 'failed' }, priced('uncompressed', 'z', [], 5),
    { ...priced('a', 'w', [], 4), unpricedAttempts: 1 }, priced('uncompressed', 'w', [], 3),
  ];
  const c = compare(rows);
  assert.equal(c.unpriced, 1);
  assert.deepEqual(c.coverage.map(p => p.n), [2, 1, 1, 0]);
  assert.equal(c.horizon, 5);
  assert.deepEqual(c.fixed.map(p => p.netSavingsUsd), [1, -2, -2, 1, 2, 2]);
  assert.equal(c.fixed[0].readCreditDeltaUsd, -1);
  assert.equal(c.firstPositive, 1);
  assert.equal(c.positiveThroughEnd, 4);
  assert.equal(c.scored.netSavingsUsd, 105);
  assert.equal(c.completed.netSavingsUsd, 101);
  rows[0].usd = 12;
  assert.equal(compare(rows).positiveThroughEnd, null);
});

test('late reversals beyond displayed checkpoints and censored follow-up cannot imply sustained gains', () => {
  const a = priced('a', 'x', [1, 2, 3, 4, 5, 7], 8);
  const b = priced('uncompressed', 'x', [2, 3, 4, 5, 6, 6], 9);
  assert.equal(compare([a, b]).positiveThroughEnd, 'end');
  b.turnLandmarks.pop();
  const result = compare([a, b]);
  assert.equal(result.firstPositive, 1);
  assert.equal(result.censored, 1);
  assert.equal(result.positiveThroughEnd, null);
});

test('no cost curve from proxy, legacy, different steps, missing usage, or ambiguous ordering', () => {
  const a = priced('a', 'x', [1, 2, 3], 4);
  const b = priced('uncompressed', 'x', [2, 3, 4], 5);
  for (const extra of [{ wireInterceptMode: true }, { turnLandmarks: undefined }, { selectedLast: false },
    { turnLandmarks: [a.turnLandmarks[0], a.turnLandmarks[0]] }, { usd: null }, { taskLedger: { matched: false } }]) {
    assert.equal(compare([{ ...a, ...extra }, b]).fixed.length, 0);
  }
  b.turnLandmarks[0].key = ['after-R2', 8];
  assert.equal(compare([a, b]).horizon, null);
  assert.equal(compare([a, b]).completed.n, 1);
});

test('ledger reconciliation charges orphan retries once, keeps judges apart, and rejects mismatches', t => {
  const dir = workspace(t);
  const a = { ...priced('a', 'x', [0.2], 0.2), jobAttemptId: 'current' };
  const b = { ...priced('uncompressed', 'x', [0.4], 0.4), jobAttemptId: 'base' };
  write(path.join(dir, 'B01.jsonl'), [a, b]);
  const event = (jobAttemptId, arm, usd) => ({
    jobAttemptId, requestId: jobAttemptId, attempt: 1, modelId: 'm', benchId: 'B01', taskId: 'x',
    inputTokens: 100, outputTokens: 5, cachedInputTokens: 0, cacheReadCreditUsd: 0, arm, usd,
  });
  const first = event('abandoned', 'a', 0.3);
  const events = [first, first, event('current', 'a', 0.2), event('base', 'uncompressed', 0.4),
    { ...event('j', 'a:judge', 0.6), phase: 'judge' }];
  const totals = aggregateBillingEvents(events);
  assert.equal(totals.globalUsd, 1.5);
  assert.equal(totals.duplicateEvents, 1);
  assert.equal(totals.judgeUsd, 0.6);
  const phaseSpend = e => aggregateBillingEvents(e).byBench.B01.byModel.m.byArm.a.tasks.x.compactionUsd;
  assert.equal(phaseSpend(events),null);
  assert.equal(phaseSpend(events.map(e => ({...e,phase:e === first ? 'compaction' : 'after-R1'}))),0.3);
  assert.equal(phaseSpend(events.map(e => ({...e,phase:'after-R1'}))),0);
  assert.equal(phaseSpend([{...first,phase:'compaction',usd:null}]),null);
  write(path.join(dir, 'billing-events.jsonl'), events);
  assert.equal(assertBudgetAvailable(dir, { totalUsd: 10 }).globalUsd, 1.5);
  const replay = () => compare(summarizeResultsDir({ resultsDir: dir, billingSummary: { totals },
    samplingMap: { B01: { taskIds: ['x'] } } }).B01.records);
  const c = replay();
  assert.equal(c.ledgerPairs, 1);
  assert.equal(c.rerunPairs, 1);
  assert.equal(c.fixed[0].netSavingsUsd, -0.1);
  assert.equal(c.completed.armUsd, 0.5);
  const diagnostics = () => {
    const index = indexArms(summarizeResultsDir({ resultsDir: dir, billingSummary: { totals },
      samplingMap: { B01: { taskIds: ['x'] } } }).B01.records);
    return taskDiagnostics([...index.get('a').values()], index.get('uncompressed'));
  };
  assert.equal(diagnostics().pairedTotalTokens.savingsPct, -100);
  const ledger = totals.byBench.B01.byModel.m.byArm;
  const saved = ledger.a;
  delete ledger.a;
  assert.equal(replay().ledgerMismatch, 1);
  assert.equal(diagnostics().pairedTotalTokens.tasks, 0);
  ledger.a = saved;
  totals.malformedEvents = 1;
  assert.equal(replay().completed.n, 0);
  totals.malformedEvents = 0;
  totals.byBench.B01.byModel.m.byArm.a.tasks.x.lastJob = 'other';
  assert.equal(replay().ledgerMismatch, 1);
  assert.equal(replay().completed.n, 0);
});

test('cost direction agrees across the leaderboard, Section 4 and paired tables after retries', t => {
  const dir = workspace(t);
  const rows = [
    priced('uncompressed', 'x', [0.4], 0.4), priced('dsh-basic', 'x', [0.4], 0.4),
    { ...priced('a', 'x', [], 0.3), status: 'failed' }, priced('a', 'x', [0.2], 0.2),
    priced('uncompressed', 'y', [1], 1), priced('dsh-basic', 'y', [1], 1),
    { ...priced('a', 'y', [], null), status: 'failed' }, priced('a', 'y', [0.01], 0.01),
  ];
  write(path.join(dir, 'B01.jsonl'), rows);
  const benchmarks = summarizeResultsDir({ resultsDir: dir });
  const report = generateReport({ benchmarks, outDir: path.join(dir, 'out') });
  assert.equal(report.leaderboard.m.find(r => r.armName === 'a').totalCostDeltaPct, 25);
  assert.equal(report.vsDshBasic.m.competitors[0].deltas.costDeltaPct, 25);
  const tokens = report.leaderboard.m.find(r => r.armName === 'a').diagnostics.pairedTotalTokens;
  assert.deepEqual(tokens, { tasks: 2, current: 2400, reference: 2200, savingsPct: -9.09 });
  for (const p of report.comparisons.m.costs.filter(p => p.arm === 'a')) {
    assert.equal(p.completed.n, 1);
    assert.equal(p.unpriced, 1);
    assert.equal(p.completed.netSavingsUsd, -0.1);
    assert.equal(p.completed.savingsPct, -25);
  }
});

test('overlapping waits have union duration, absent background remains unknown, and judge scopes stay isolated', async () => {
  const timing = { jobAttemptId: 'a', judge: [], foreground: [[0, 10], [20, 25]], probe: [[4, 12]] };
  assert.equal(elapsedUnion([[2, 4], [0, 7], [6, 9]]), 9);
  const other = { ...timing, jobAttemptId: 'b', judge: [] };
  const ids = await Promise.all([timing, other].map(t => withEpisodeTiming(t, () => timeJudge(async id => id))));
  assert.deepEqual(ids, ['a', 'b']);
  assert.equal(timing.judge.length, 1);
  assert.equal(phaseTimings(timing, []).outsideCompactionMs, null);
  const phases = phaseTimings(timing, [{ outsideForegroundCompaction: true, startedMs: 2, ms: 4 },
    { outsideForegroundCompaction: true, startedMs: 3, ms: 6, retried: true }]);
  assert.equal(phases.foregroundWaitMs, 17);
  assert.equal(phases.outsideCompactionMs, 7);
  assert.equal(phases.retriedRequestMs, 6);
  const d = taskDiagnostics([{ ...row('a', 'x', 100), phaseTimings: phases }], indexArms([row('uncompressed', 'x', 100)]).get('uncompressed'));
  assert.equal(d.pairedTotalTokens.savingsPct, 45.45);
  assert.equal(d.timings.foregroundWaitMs.p95, 17);
});

test('offline report emits switchable arm comparisons, clean official scope, coverage and bilingual headings', t => {
  const dir = workspace(t);
  const rows = ['x', 'y'].flatMap(id => [priced('uncompressed', id, [2], 3),
    { ...priced('a', id, [1], 2), accuracyPct: id === 'x' ? 0 : 100 },
    { ...priced('b', id, [2], 3), accuracyPct: id === 'x' ? 100 : 0 }]);
  Object.assign(rows[1], { protocolErrorCount: 1, errorMessage: 'RAW_ERROR_BODY', details: { output: 'RAW_TOOL_BODY' } });
  Object.assign(rows[2], { auditRejectCount: 2, details: { output: 'RAW_RETRY_BODY' } });
  write(path.join(dir, 'B01.jsonl'), rows);
  write(path.join(dir, 'B04.jsonl'), task('s', [100, 100, 0], 'B04'));
  const benchmarks = summarizeResultsDir({ resultsDir: dir, manifest: { benchmarks: {
    B01: { origin: 'official' }, B04: { origin: 'synthetic' },
  } } });
  const result = generateReport({ benchmarks, noDsh: true, outDir: path.join(dir, 'report'), lang: 'zh' });
  const data = JSON.parse(fs.readFileSync(result.summaryPath, 'utf8'));
  assert.equal(data.comparisons.m.quality.tasks, 3);
  assert.equal(data.comparisonsOfficialOnly.m.quality.tasks, 2);
  assert.equal(data.comparisons.m.qualityViews.tasks, 3);
  assert.equal(data.comparisonsOfficialOnly.m.qualityViews.tasks, 2);
  const all = data.comparisons.m.decision, official = data.comparisonsOfficialOnly.m.decision;
  assert.deepEqual([all.tasks,all.sources,all.publicSources],[3,2,1]);
  assert.deepEqual([official.tasks,official.sources,official.publicSources],[2,1,1]);
  assert.ok(official.rows.every(r => r.weakest.benchId === 'B01'));
  assert.equal(all.leadingPair.retentionDeltaPp,data.comparisons.m.quality.pairs[0].retentionDeltaPp);
  assert.equal(data.comparisons.m.qualityViews.views.length, 4);
  assert.match(fs.readFileSync(result.reportPath, 'utf8'), /严重退化与尾部表现/);
  assert.match(fs.readFileSync(result.reportPath, 'utf8'), /压后累计净节省/);
  const html = fs.readFileSync(result.reportHtmlPath, 'utf8');
  assert.match(html, /comparisonReference/);
  assert.match(html, /Quality rank stability/);
  for (const text of [html, fs.readFileSync(result.reportPath, 'utf8')]) {
    assert.match(text, /PROTOCOL_ERROR/);
    assert.match(text, /AUDIT_RETRY/);
    assert.doesNotMatch(text, /RAW_(TOOL|ERROR|RETRY)_BODY/);
  }
  // Run the generated offline script against a small DOM stub. Exercise the
  // actual event handler and re-render, including the embedded data.
  const scripts = [...html.matchAll(/<script(?: [^>]*)?>([\s\S]*?)<\/script>/g)];
  const elements = new Map();
  const getElementById = id => {
    if (!elements.has(id)) elements.set(id, { style: {}, querySelectorAll: () => [], focus() {} });
    return elements.get(id);
  };
  getElementById('bench-data').textContent = scripts[0][1];
  const document = { getElementById, documentElement: {}, addEventListener() {}, querySelectorAll: () => [] };
  vm.runInNewContext(scripts[1][1], { document }, { timeout: 3000 });
  assert.match(getElementById('comparisonCard').innerHTML, /不同权重下的任务质量/);
  assert.match(getElementById('comparisonCard').innerHTML, /排名翻转检查/);
  assert.match(getElementById('comparisonCard').innerHTML, /整场净节省 USD · 参照 uncompressed/);
  getElementById('comparisonReference').onchange({ target: { value: 'b' } });
  assert.match(getElementById('comparisonCard').innerHTML, /整场净节省 USD · 参照 b/);
  const tables = comparisonTables(data.comparisons.m, data.leaderboard.m, false, 'b');
  assert.ok(tables.find(t => t.title.startsWith('Whole-task net savings')).values.every(r => r[0] === 'a'));
  assert.equal(tables.find(t => t.title.startsWith('Direct paired')).values[0][1], 'b');
});
