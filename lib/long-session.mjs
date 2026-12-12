import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { estimateFullMessageTokens } from '../adapters/base.mjs';
import { inspectToolGroups } from './continuity.mjs';
import { comparableTaskUsd, isScoredAttempt } from './metrics.mjs';

const horizons = [1,3,5,10];
const round = n => Math.round(n * 10000) / 10000;
const ratio = (a,b) => a > 0 && b > 0 ? round(a/b) : null;
const usd = n => Math.round(n * 1e7) / 1e7;
const delta = (a,b) => Number.isFinite(a) && Number.isFinite(b) ? a-b : null;
const stats = values => {
  const list = values.filter(Number.isFinite).sort((a,b) => a-b);
  const q = p => list[Math.ceil(list.length*p)-1] ?? null;
  return {n:list.length,p50:q(.5),p95:q(.95)};
};

// Compare message content, never ephemeral event IDs or JavaScript object identity.
// Fingerprints are local to one check. Only counts leave the worker.
export function inspectSurface(messages) {
  const last = messages.at(-1);
  const health = inspectToolGroups(messages);
  const position = health.openGroups ? 'open-tool-group' : !last ? 'empty'
    : ['tool','toolResult'].includes(last.role) ? last.isError ? 'tool-error' : 'tool-result'
    : ['user','system','assistant'].includes(last.role) ? last.role : 'unknown';
  const items = messages.map(m => ({
    hash:createHash('sha256').update(JSON.stringify([m.role,m.content,m.toolCallId ?? m.source?.callId,m.isError])).digest('hex'),
    tokens:estimateFullMessageTokens(m),
  }));
  return {position,health,items};
}

export function compareSurface(before,after) {
  const a = before.items, b = after.items;
  let prefix = 0, suffix = 0, tokens = 0;
  while (prefix < Math.min(a.length,b.length) && a[prefix].hash === b[prefix].hash) {
    tokens += a[prefix++].tokens;
  }
  while (suffix+prefix < Math.min(a.length,b.length) && a.at(-1-suffix).hash === b.at(-1-suffix).hash) suffix++;
  return {position:before.position,beforeGroups:before.health,afterGroups:after.health,
    beforeMessages:a.length,afterMessages:b.length,prefixMessages:prefix,suffixMessages:suffix,
    estimatedPrefixTokens:tokens,changedBefore:a.length-prefix-suffix,changedAfter:b.length-prefix-suffix};
}

// Only complete scripted turns count. An in-turn compaction can terminate a
// generation with zero turns. The last generation is right-censored.
export function createLongSession({messageBudget}) {
  const generations = [];
  let current = null;
  return {
    compact({beforeMeasure,afterMeasure,threshold,position,estimatedPrefixTokens}) {
      if (current) current.endedBy = 'next-compaction';
      current = { generation:generations.length+1,beforeMeasure,afterMeasure,threshold,position,
        estimatedPrefixTokens,instantRatio:ratio(beforeMeasure,afterMeasure),turns:0,
        recallCalls:0,recallTokens:0,points:[],endedBy:'observation-end' };
      generations.push(current);
    },
    recall(tokens) {
      if (!current) return;
      current.recallCalls++;
      current.recallTokens = Number.isFinite(current.recallTokens) && Number.isFinite(tokens) && tokens >= 0
        ? current.recallTokens+tokens : null;
    },
    turn({generation,afterTokens,firstInputTokens}) {
      if (!current || generation !== current.generation) return;
      current.turns++;
      if (!horizons.includes(current.turns)) return;
      current.points.push({turn:current.turns,firstInputTokens:firstInputTokens ?? null,
        meterTokens:afterTokens ?? null,headroom:delta(messageBudget,afterTokens),
        toTrigger:delta(current.threshold,afterTokens),recallTokens:current.recallTokens,
        recallAdjustedRatio:current.recallTokens == null ? null :
          ratio(current.beforeMeasure,current.afterMeasure + current.recallTokens)});
    },
    result() {
      return generations.map(g => ({...g,recallAdjustedRatio:g.recallTokens == null ? null :
        ratio(g.beforeMeasure,g.afterMeasure+g.recallTokens)}));
    },
  };
}

function scratchBytes(root) {
  let size = 0;
  function walk(dir) {
    for (const entry of fs.readdirSync(dir,{withFileTypes:true})) {
      if (entry.isSymbolicLink()) continue;
      const file = path.join(dir,entry.name);
      if (entry.isDirectory()) walk(file);
      else if (entry.isFile()) size += fs.lstatSync(file).size;
    }
  }
  try { walk(root); return size; } catch { return null; }
}

// Process-wide counters, not plugin attribution. Logical scratch bytes exclude
// symlinks. File-system operation counters are not byte counts.
export function observeResources(root) {
  const sample = () => {
    const r = process.resourceUsage();
    return {at:performance.now(),cpu:r.userCPUTime+r.systemCPUTime,rss:process.memoryUsage.rss(),
      reads:process.platform === 'win32' ? null : r.fsRead,writes:process.platform === 'win32' ? null : r.fsWrite};
  };
  const diff = (a,b) => ({ms:round(b.at-a.at),cpuMs:round((b.cpu-a.cpu)/1000),
    rssDeltaBytes:b.rss-a.rss,readOps:delta(b.reads,a.reads),writeOps:delta(b.writes,a.writes)});
  const initialSize = scratchBytes(root), start = sample();
  let mounting, mount = null;
  return {
    sample, diff,
    startMount() { mounting = sample(); },
    mounted() { mount = diff(mounting,sample()); },
    result() {
      const end = sample();
      return {scope:'worker-episode',mount,episode:diff(start,end),rssEndBytes:end.rss,
        scratchDeltaBytes:delta(scratchBytes(root),initialSize)};
    },
  };
}

function allInput(r) {
  if (!r || r.taskLedger?.matched === false) return null;
  if (r.taskLedger) return r.taskLedger.inputTokens ?? null;
  if (r.attemptCount > 1) return r.attemptedInputTokens ?? null;
  return r.usageTotals?.missingUsage ? null : r.totalInputTokens;
}

export function longSessionDiagnostics(rows,baseline) {
  const observed = rows.filter(r => Array.isArray(r.longSession) && !r.wireInterceptMode);
  const gens = observed.flatMap(r => r.longSession);
  const intervals = gens.filter(g => g.endedBy === 'next-compaction');
  const points = horizons.map(turn => {
    const pts = gens.flatMap(g => g.points.filter(p => p.turn === turn));
    return {turn,n:pts.length,...Object.fromEntries(['firstInputTokens','meterTokens','headroom','toTrigger',
      'recallTokens','recallAdjustedRatio'].map(key => [key,stats(pts.map(p => p[key]))]))};
  });
  const paired = rows.flatMap(r => {
    const ref = baseline.get(JSON.stringify([r.benchId,r.taskId]));
    const a = allInput(r), b = allInput(ref);
    return r.status === 'completed' && ref?.status === 'completed' && Number.isFinite(a) && Number.isFinite(b)
      ? [{a,b}] : [];
  });
  const current = paired.reduce((s,r) => s+r.a,0), reference = paired.reduce((s,r) => s+r.b,0);
  const resources = rows.flatMap(r => r.localResources ? [r.localResources] : []);
  const checks = rows.flatMap(r => (r.compactionSnapshots ?? []).flatMap(s => s.resources ? [s.resources] : []));
  const positions = Object.create(null);
  for (const g of gens) positions[g.position ?? 'unknown'] = (positions[g.position ?? 'unknown'] ?? 0)+1;
  return {observedTasks:observed.length,unobservableTasks:rows.length-observed.length,
    generations:gens.length,positions,instantRatio:stats(gens.map(g => g.instantRatio)),
    recallAdjustedRatio:stats(gens.map(g => g.recallAdjustedRatio)),recallTokens:stats(gens.map(g => g.recallTokens)),
    recallGenerations:gens.filter(g => g.recallCalls > 0).length,completedIntervals:stats(intervals.map(g => g.turns)),
    meanIntervalTurns:intervals.length ? round(intervals.reduce((s,g) => s+g.turns,0)/intervals.length) : null,
    immediate:intervals.filter(g => g.turns === 0).length,censored:gens.length-intervals.length,
    observedTurns:stats(gens.map(g => g.turns)),points,
    pairedInput:{n:paired.length,current:paired.length ? current : null,reference:paired.length ? reference : null,
      saved:paired.length ? reference-current : null,savedPct:reference > 0 ? round(100*(1-current/reference)) : null},
    resources:{mountMs:stats(resources.map(r => r.mount?.ms)),mountRssDelta:stats(resources.map(r => r.mount?.rssDeltaBytes)),
      cpuMs:stats(resources.map(r => r.episode.cpuMs)),endRssBytes:stats(resources.map(r => r.rssEndBytes)),
      peakRssKiB:stats(rows.map(r => r.workerResources?.peakRssKiB)),scratchBytes:stats(resources.map(r => r.scratchDeltaBytes)),
      compressionCpuMs:stats(checks.map(r => r.cpuMs)),readOps:stats(checks.map(r => r.readOps)),writeOps:stats(checks.map(r => r.writeOps))}};
}

// Respect binary native verdicts. Graded/partial-credit tasks stay separate.
// Any unpriced or unresolved row makes spend per success unavailable.
export function successSpend(rows) {
  const groups = new Map();
  for (const row of rows) {
    if (!groups.has(row.benchId)) groups.set(row.benchId,[]);
    groups.get(row.benchId).push(row);
  }
  return [...groups].map(([benchId,list]) => {
    const scored = list.filter(r => isScoredAttempt(r) && (r.status === 'failed' ||
      (Number.isFinite(r.total) && r.total > 0 && Number.isFinite(r.passed) && r.passed >= 0 && r.passed <= r.total)));
    const native = ['B05','B06','B07','B08','B09','B10','B16'].includes(benchId) &&
      scored.every(r => r.status !== 'completed' || (r.total === 1 && (r.passed === 0 || r.passed === 1)));
    const successes = scored.filter(r => r.status === 'completed' && r.total > 0 && r.passed === r.total).length;
    const costs = list.map(comparableTaskUsd).filter(Number.isFinite);
    const complete = costs.length === list.length && scored.length === list.length;
    const sum = costs.reduce((a,b) => a+b,0);
    return {benchId,criterion:native ? 'binary' : 'full-credit',attempts:list.length,successes,priced:costs.length,
      unresolved:list.length-scored.length,totalUsd:complete ? usd(sum) : null,
      usdPerSuccess:complete && successes ? usd(sum/successes) : null};
  });
}
