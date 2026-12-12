import { isDeepStrictEqual } from 'node:util';

export const depths = [1, 3, 5, 10];

// Observe the projected surface before a model step without repairing it.
// Count requests affected, since a bad group can survive several calls.
export function inspectToolGroups(messages) {
  let openGroups = 0, orphanResults = 0, duplicateIds = 0;
  const pending = new Set();
  const seen = new Set();
  for (const msg of messages) {
    if (msg.role === 'tool' || msg.role === 'toolResult') {
      const id = msg.toolCallId ?? msg.source?.callId;
      if (!id || !pending.delete(id)) orphanResults++;
      continue;
    }
    if (pending.size) { openGroups++; pending.clear(); }
    if (msg.role !== 'assistant' || !Array.isArray(msg.content)) continue;
    for (const block of msg.content) {
      if (block.type !== 'tool-call') continue;
      if (!block.id || seen.has(block.id)) duplicateIds++;
      pending.add(block.id);
      seen.add(block.id);
    }
  }
  return { openGroups: openGroups + Number(pending.size > 0), orphanResults, duplicateIds };
}

// Compare against upstream references only. A different valid ordering is
// possible, so this diagnostic never replaces the environment's verdict.
export function actionDiagnostics(criteria, traces) {
  const calls = traces.filter(t => !t.history);
  const actions = Array.isArray(criteria?.actions) ? criteria.actions.filter(a =>
    a?.requestor == null || a.requestor === 'assistant') : [];
  const supports = a => typeof a?.name === 'string' && a.arguments && typeof a.arguments === 'object'
    && !Array.isArray(a.arguments) && (a.compare_args == null || (Array.isArray(a.compare_args)
      && a.compare_args.every(key => typeof key === 'string' && Object.hasOwn(a.arguments, key))));
  const matches = (call, expected) => {
    if (!call || call.isError || call.tool !== expected.name || !call.args) return false;
    return expected.compare_args == null ? isDeepStrictEqual(call.args, expected.arguments)
      : expected.compare_args.every(key => Object.hasOwn(call.args, key) && isDeepStrictEqual(call.args[key], expected.arguments[key]));
  };
  const matched = new Set();
  let excessMatches = 0;
  for (const call of calls) {
    const index = actions.findIndex((a, i) => !matched.has(i) && supports(a) && matches(call, a));
    if (index >= 0) matched.add(index);
    else if (actions.some(a => supports(a) && matches(call, a))) excessMatches++;
  }
  return {
    firstReferenceMatch: supports(actions[0]) ? matches(calls[0], actions[0]) : null,
    firstCallWasHistory: traces.length ? Boolean(traces[0].history) : null,
    excessMatches, errors: calls.filter(t => t.isError).length,
    unchangedRepeats: traces.filter(t => t.unchangedRepeat).length,
  };
}

export function probeFootprint(calls, traces) {
  const active = calls.filter(c => c.status >= 200 && c.status < 300);
  const recall = traces.find(t => t.history);
  const initialInput = active[0]?.usage?.inputTokens ?? null;
  const afterRecallInput = recall ? active[recall.step]?.usage?.inputTokens ?? null : null;
  return {
    initialInput, afterRecallInput,
    extraInput: initialInput != null && afterRecallInput != null ? afterRecallInput - initialInput : null,
    recallCalls: traces.filter(t => t.history).length,
    unchangedRepeats: traces.filter(t => t.unchangedRepeat).length,
  };
}

const count = (list, key) => list.reduce((s, item) => s + (item[key] ?? 0), 0);
const sum = (rows, keys) => Object.fromEntries(keys.map(key => [key, count(rows, key)]));

function exactProbe(row, depth) {
  return row.details?.repeatedProbes?.find(p => p.generationAtFirstAction === depth &&
    p.generationAtAnswer === depth && p.total > 0 && Number.isFinite(p.passed));
}

// Preserve within-question changes even when losing one fact and recovering
// another cancel out in the aggregate. Compare only the same field positions.
function compareDepth(rows, generation) {
  const deltas = [];
  let lost = 0, regained = 0;
  for (const row of rows) {
    const first = exactProbe(row, 1);
    const later = exactProbe(row, generation);
    if (!first || !later || first.total !== later.total || ![first, later].every(p =>
      Array.isArray(p.correct) && p.correct.length === p.total && p.correct.every(v => typeof v === 'boolean'))) continue;
    deltas.push(100 * (later.passed - first.passed) / first.total);
    for (let i = 0; i < first.total; i++) {
      if (first.correct[i] && !later.correct[i]) lost++;
      if (!first.correct[i] && later.correct[i]) regained++;
    }
  }
  return {
    tasks: deltas.length, lost, regained,
    meanDeltaPp: deltas.length ? deltas.reduce((s, v) => s + v, 0) / deltas.length : null,
    observedRangePp: deltas.length ? [Math.min(...deltas), Math.max(...deltas)] : null,
  };
}

export function continuityDiagnostics(rows) {
  const b04 = rows.filter(r => r.benchId === 'B04');
  const tickets = rows.filter(r => r.benchId === 'B10').flatMap(r => r.details?.subTasks ?? [r.details])
    .filter(ticket => ticket?.actions);
  const observations = b04.flatMap(r => [...(r.details?.cycles ?? []), ...(r.details?.repeatedProbes ?? [])])
    .filter(p => p.footprint);
  const repeated = b04.filter(r => r.depthProbes);
  if (!observations.length && !tickets.length && !repeated.length) return null;
  const evidence = observations.flatMap(p => p.provenance ? [p.provenance] : []);
  const paired = observations.map(p => p.footprint).filter(f => Number.isFinite(f.extraInput));
  const actions = tickets.map(t => t.actions);
  const eligible = actions.filter(a => a.firstReferenceMatch != null);
  const post = tickets.filter(t => t.generationAtFirstAction > 0 && t.actions.firstReferenceMatch != null);
  return {
    repeated: repeated.length ? depths.map(generation => {
      const probes = repeated.map(r => exactProbe(r, generation)).filter(Boolean);
      const checks = count(probes, 'total');
      return {
        generation, tasks: repeated.length,
        reached: repeated.filter(r => r.compactionSnapshots?.length >= generation).length,
        probed: probes.length, checks, passed: count(probes, 'passed'),
        accuracyPct: checks ? 100 * count(probes, 'passed') / checks : null,
        vsFirst: compareDepth(repeated, generation),
      };
    }) : [],
    evidence: { probes: evidence.length, ...sum(evidence, ['retained', 'summary', 'otherVisible', 'retrieved', 'correctUnverified', 'incorrect']) },
    recall: { probes: observations.length, calls: count(observations.map(p => p.footprint), 'recallCalls'),
      measured: paired.length, initialInput: paired.length ? count(paired, 'initialInput') : null,
      afterRecallInput: paired.length ? count(paired, 'afterRecallInput') : null },
    actions: { tickets: actions.length, eligible: eligible.length, matched: eligible.filter(a => a.firstReferenceMatch).length,
      postEligible: post.length, postMatched: post.filter(t => t.actions.firstReferenceMatch).length,
      ...sum(actions, ['errors', 'unchangedRepeats', 'excessMatches']) },
  };
}
