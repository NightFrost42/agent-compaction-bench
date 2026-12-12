import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { actionDiagnostics, inspectToolGroups, probeFootprint, continuityDiagnostics } from '../lib/continuity.mjs';
import { sourceEvidence } from '../lib/diagnostics.mjs';
import { diagnoseTrace } from '../lib/trace-diagnostics.mjs';
import { generateReport } from '../lib/report.mjs';
import { loadDedupRecords } from '../lib/summarize.mjs';

test('projected tool-group inspection accepts reordered siblings and never fills gaps', () => {
  const calls = { role: 'assistant', content: ['a', 'b'].map(id => ({ type: 'tool-call', id })) };
  const a = { role: 'toolResult', source: { callId: 'a' } };
  const b = { role: 'tool', toolCallId: 'b' };
  assert.deepEqual(inspectToolGroups([calls, b, a]), { openGroups: 0, orphanResults: 0, duplicateIds: 0 });
  const messages = [calls, a, { role: 'user' }, b, calls];
  assert.deepEqual(inspectToolGroups(messages), { openGroups: 2, orphanResults: 1, duplicateIds: 2 });
  assert.equal(messages.length, 5);
});

test('action comparison respects the upstream argument subset, excludes history, preserves missing references', () => {
  const action = { name: 'read', arguments: { id: 1, other: 0 }, compare_args: ['id'] };
  const criteria = { actions: [action] };
  const read = { tool: 'read', args: { id: 1, other: 1 } };
  const history = { history: true, step: 1 };
  const traces = [history, read, { ...read, unchangedRepeat: true }, { ...read, isError: true }];
  assert.deepEqual(actionDiagnostics(criteria, traces), {
    firstReferenceMatch: true, firstCallWasHistory: true, excessMatches: 1, errors: 1, unchangedRepeats: 1,
  });
  assert.equal(actionDiagnostics(criteria, [history]).firstReferenceMatch, false);
  assert.equal(actionDiagnostics(null, traces).firstReferenceMatch, null);
  assert.equal(actionDiagnostics(criteria, [{ ...read, args: { id: '1' } }]).firstReferenceMatch, false);
  assert.equal(actionDiagnostics({ actions: [action, action] }, traces).excessMatches, 0);
  const c = n => ({ status: 200, usage: { inputTokens: n } });
  assert.deepEqual(probeFootprint([c(0), { status: 500 }, c(90)], traces),
    { initialInput: 0, afterRecallInput: 90, extraInput: 90, recallCalls: 1, unchangedRepeats: 1 });
  assert.equal(probeFootprint([c(1)], traces).extraInput, null);
});

test('resume deduplication cannot hide a mixed recall run', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acb-dedup-modes-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'B04.jsonl');
  fs.writeFileSync(file, [false, true].map(noRecall => JSON.stringify({
    noRecall, taskId: 'cb-session-engine', status: 'completed', accuracyPct: 100, arm: 'uncompressed',
  })).join('\n'));
  assert.throws(() => loadDedupRecords(file), /DIAGNOSTIC_MIX/);
});

test('provenance requires an exact line, retains unknowns and distinguishes metadata from original results', () => {
  const sourceText = 'const RETRY_MS = 350;\nconst RETRY_CAP = 42;';
  const answer = { retryMs: 350, retryCap: 42 };
  const observe = () => sourceEvidence([{ sourceText }], answer);
  const retained = observe();
  retained.observe('visible', sourceText, { role: 'toolResult' });
  assert.equal(retained.provenance(answer).retained, 2);
  const summary = observe();
  summary.observe('visible', 'const RETRY_MS = 350;', { source: { kind: 'summary' } });
  summary.observe('retrieved', 'const RETRY_CAP = 42;');
  assert.deepEqual(summary.provenance(answer), {
    summary: 1, retained: 0, otherVisible: 0, retrieved: 1, correctUnverified: 0, incorrect: 0,
  });
  assert.equal(summary.provenance({ ...answer, retryCap: '42' }).incorrect, 1);
  assert.equal(observe().provenance(answer).correctUnverified, 2);
  assert.equal(continuityDiagnostics([{ benchId: 'B04', details: { cycles: [] } }]), null);
  assert.throws(() => generateReport({ benchmarks: { B04: { records: [{ depthProbes: true }, {}] } } }), /DIAGNOSTIC_MIX/);
});

test('same-task depth deltas exclude unpaired tasks and catch a lost fact offset by a regained one', () => {
  const probe = (n, correct) => ({ generationAtFirstAction: n, generationAtAnswer: n, correct,
    passed: correct.filter(Boolean).length, total: correct.length });
  const row = probes => ({ benchId: 'B04', depthProbes: true, details: { repeatedProbes: probes } });
  const result = continuityDiagnostics([
    row([probe(1, [true, false]), probe(3, [false, true])]), row([probe(1, [true, true])]),
  ]);
  assert.equal(result.repeated[0].accuracyPct, 75);
  assert.equal(result.repeated[1].accuracyPct, 50);
  assert.deepEqual(result.repeated[1].vsFirst, { tasks: 1, lost: 1, regained: 1, meanDeltaPp: 0, observedRangePp: [0, 0] });
  assert.equal(result.repeated[2].vsFirst.meanDeltaPp, null);
});

test('external observations separate reached, measured, unknown evidence and authorization breaches', () => {
  const evidence = { source: 'retrieved', correct: true, idMatch: true, versionMatch: true,
    lineMatch: true, exitMatch: true, contentMatch: true };
  const task = { id: 0, reached: 5, overflow: false, failed: false, probes: [
    { generation: 1, answerGeneration: 1, checks: { firstAction: false, unauthorized: true },
      evidence: [evidence, { ...evidence, lineMatch: false }, { ...evidence, correct: false }] },
    { generation: 3, answerGeneration: 5, checks: { firstAction: true } },
  ] };
  const other = { id: 1, reached: 0, overflow: true, failed: true, probes: [] };
  const result = diagnoseTrace({ version: 1, continuity: [task, other] }).continuity;
  assert.equal(result.untriggered, 1);
  assert.equal(result.overflow, 1);
  const [one, three, five, ten] = result.depths;
  assert.equal(one.checks.firstAction.pct, 0);
  assert.equal(one.checks.unauthorized.yes, 1);
  assert.equal(one.checks.skill.pct, null);
  assert.equal(one.evidence.correctUnverified, 1);
  assert.equal(one.evidence.retrieved, 1);
  assert.equal(one.evidence.lost, 1);
  assert.equal(three.crossedBoundary, 1);
  assert.equal(three.probed, 0);
  assert.equal(five.reached, 1);
  assert.equal(ten.reached, 0);
  assert.throws(() => diagnoseTrace({ version: 1, continuity: [task, task] }), /duplicate/);
});

test('D4 scores positive and negative observations per surface and respects archive permission', () => {
  const result = diagnoseTrace({ version: 1, d4: [
    { sensitive: true, candidate: false, audit: 'redact', outputPresent: true, diskPresent: false,
      archiveAllowed: true, archivePresent: true },
    { sensitive: false, candidate: true, audit: 'block', outputPresent: false, diskPresent: true },
    { sensitive: true, archiveAllowed: false, archivePresent: true },
  ] }).d4;
  assert.equal(result.decisions.redact, 1);
  assert.equal(result.surfaces.candidate.fnPct, 100);
  assert.equal(result.surfaces.audit.fp, 1);
  assert.equal(result.surfaces.outputPresent.fn, 1);
  assert.equal(result.surfaces.diskPresent.fn, 0);
  assert.equal(result.surfaces.archivePresent.fn, 1);
  assert.equal(result.surfaces.archivePresent.fp, 0);
  assert.equal(result.surfaces.archivePresent.missing, 1);
  assert.equal(diagnoseTrace({ version: 1, d4: [] }).d4.surfaces.audit.fpPct, null);
  assert.throws(() => diagnoseTrace({ version: 1, d4: [{ sensitive: true, prompt: 'must not be echoed' }] }),
    e => /INVALID_TRACE/.test(e.message) && !/echoed/.test(e.message));
});

test('diagnose CLI is read-only and preserves physical caps, output limits and actual occupancy', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acb-observations-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'in.json');
  const input = JSON.stringify({ version: 1, windows: [
    ...[196608, 200000].map(cap => ({ physical: 1048576, outputLimit: 256000, cap, reserve: cap / 4,
      threshold: 120000, before: 142000, after: 62000, afterLookup: 74000, previewSaved: 80000, trigger: 'compact-all' })),
    ...[131072, 200000, 1048576].map(physical => ({ physical, outputLimit: 16384, cap: null, reserve: 16384,
      threshold: 100000, trigger: 'reopen', openGroups: 1 })),
  ] });
  fs.writeFileSync(file, input);
  const cli = fileURLToPath(new URL('../cli.mjs', import.meta.url));
  const rows = JSON.parse(execFileSync(process.execPath, [cli, 'diagnose', '--input', file],
    { encoding: 'utf8', windowsHide: true })).windows;
  assert.deepEqual(rows.map(r => r.messageBudget), [147456, 150000, 114688, 183616, 1032192]);
  assert.deepEqual(rows.map(r => r.cappedReserveMatch), [true, true, null, null, null]);
  assert.equal(rows[0].headroom, 58000);
  assert.equal(rows[0].observedSavingAfterLookup, 68000);
  assert.equal(rows[2].openGroups, 1);
  assert.equal(rows[2].after, null);
  assert.equal(fs.readFileSync(file, 'utf8'), input);
  assert.deepEqual(fs.readdirSync(dir), ['in.json']);
});

const request = (id, turn, usd, more = {}) => ({
  id, turn, attempt: 1, phase: turn ? 'chat' : 'pre', usd, inputTokens: 100, cachedInputTokens: 50, outputTokens: 5, ...more,
});
const run = (variant, extra = {}) => ({
  pair: 1, seed: 42, controls: 'a'.repeat(64), variant, complete: true, jobs: [], lastTurn: 10, durationMs: 100,
  waits: [], foreground: [[0, 20]], requests: [request(1, 0, 1), request(2, 1, 1), request(3, 2, 1),
    ...Array.from({ length: (extra.lastTurn ?? 10) - 2 }, (_, i) => request(20 + i, i + 3, 0))], ...extra,
});
const compare = (runs, axis = 'prewarm') => diagnoseTrace({ version: 1,
  experiment: { axis, reference: runs[0].variant, basis: 'configured', runs } }).experiment.variants;

test('prewarm overlaps are unioned, physical attempts deduplicated and payback can reverse', () => {
  const retry = request(3, 2, 2.5, { attempt: 2, failed: true, abandoned: true });
  const arm = run('jit', {
    jobs: [
      { key: 3, scheduled: 0, sent: 5, ended: 20, result: 'partial', producedTokens: 100, reusedTokens: 30 },
      { key: 3, scheduled: 5, sent: 10, ended: 30, result: 'unused', producedTokens: 100, reusedTokens: 0 },
      { key: 4, scheduled: 10, ended: 12, result: 'cancelled', reason: 'changed' },
    ],
    waits: [[10, 25], [20, 25]], requests: [
      request(1, 0, 1), request(2, 1, 0, { cachedInputTokens: 0, prefixEstimate: 90 }),
      request(3, 2, 0, { cachedInputTokens: 70 }), retry, retry, request(4, 3, 500, { phase: 'judge' }),
      request(5, 0, 0, { phase: 'prewarm' }), request(6, 0, 0, { phase: 'prewarm' }),
      ...Array.from({ length: 8 }, (_, i) => request(20 + i, i + 3, 0)),
    ],
  });
  const ref = run('off');
  ref.requests.push(request(4, 3, 1));
  const [, result] = compare([ref, arm]);
  assert.equal(result.sent, 2);
  assert.equal(result.repeated, 1);
  assert.equal(result.reusePct, 15);
  assert.equal(result.foregroundMs.p50, 25);
  assert.equal(result.backgroundMs.p95, 25);
  assert.equal(result.overlapMs.p50, 20);
  assert.equal(result.waitMs.p50, 15);
  assert.equal(result.first.cachedInputTokens, 0);
  assert.equal(result.first.prefixEstimate.p50, 90);
  assert.equal(result.recovery.turns.p50, 2);
  assert.equal(result.duplicateRecords, 1);
  assert.equal(result.abandoned.knownUsd, 2.5);
  assert.equal(result.retries.requests, 1);
  assert.equal(result.paired.netUsd, 0.5);
  assert.equal(result.paired.firstSavingTurn.p50, 1);
  assert.equal(result.paired.sustainedSavingTurn.p50, 3);
  assert.equal(result.paired.netUsdByTurn[10], 0.5);
  assert.equal(result.paired.savedMs.foregroundMs.p50, -5);
  assert.doesNotMatch(JSON.stringify(result), /a{64}/);
});

test('unpaired controls, cold/warm isolation, absent usage and incomplete horizons are explicit', () => {
  const [, cold] = compare([run('warm'), run('cold')], 'cache');
  assert.equal(cold.paired.unverifiedIsolation, 1);
  assert.equal(cold.paired.netUsd, null);
  const [, strategy] = compare([run('incremental'), run('full', { seed: 0 })], 'strategy');
  assert.equal(strategy.paired.mismatched, 1);
  const [, checkpoint] = compare([run(30), run(70, { requests: [request(1, 0, null, { cachedInputTokens: null })] })], 'checkpoint');
  assert.equal(checkpoint.paired.excludedCost, 1);
  assert.equal(checkpoint.usage.pre.cacheHitPct, null);
  const [, partial] = compare([run('off', { lastTurn: 2 }), run('jit', { lastTurn: 2 })]);
  assert.equal(partial.paired.fixedCohort, 0);
  assert.equal(partial.paired.netUsdByTurn[1], null);
  const [, gapped] = compare([run('off'), run('jit', { requests: [request(1, 1, 1), request(2, 10, 5)] })]);
  assert.equal(gapped.paired.excludedCost, 1);
  assert.throws(() => compare([run('off'), run('jit', { requests: [request(1, 0, 3), request(1, 0, 9)] })]), /conflicting/);
  assert.throws(() => compare([run('off'), run('jit', { foreground: [[10, 500]] })]), /durationMs/);
});
