import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteFileSync } from './file-lock.mjs';
import {
  classifyFloorBenchmark, comparableTaskUsd, computePairedArmMetrics, extractPartialCredit,
  extractRecordUsd, isScoredAttempt, knownTaskUsd,
} from './metrics.mjs';

export function normalizeModelSlug(rec) {
  return String(rec.modelId ?? rec.model ?? 'default');
}

export function loadDedupRecords(jsonlPath, diagnostics = { malformedLines: 0 }) {
  if (!fs.existsSync(jsonlPath)) return [];
  const byKey = new Map();
  for (const line of fs.readFileSync(jsonlPath, 'utf8').split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const obj = JSON.parse(line);
      if (obj?.status === 'completed' && obj.accuracyPct == null && Number.isFinite(obj.passed) &&
          Number.isFinite(obj.total) && obj.total > 0) obj.accuracyPct = 100 * obj.passed / obj.total;
      if (obj?.taskId == null || !obj.arm || !obj.status ||
          (obj.status === 'completed' && (!Number.isFinite(obj.accuracyPct) || obj.accuracyPct < 0 || obj.accuracyPct > 100))) {
        diagnostics.malformedLines++;
        continue;
      }
      const modelKey = normalizeModelSlug(obj);
      const k = JSON.stringify([String(obj.taskId), modelKey, obj.arm]);
      const prev = byKey.get(k);
      if (prev && (Boolean(prev.depthProbes) !== Boolean(obj.depthProbes) ||
          Boolean(prev.noRecall) !== Boolean(obj.noRecall))) {
        throw Object.assign(new Error('DIAGNOSTIC_MIX: conflicting modes for one task.'), { code: 'DIAGNOSTIC_MIX' });
      }
      const usd = extractRecordUsd(obj);
      const winner = !prev || obj.status === 'completed' || prev.status !== 'completed' ? obj : prev;
      const credit = obj.usageTotals?.cacheReadCreditUsd;
      const tokensKnown = Number.isFinite(obj.totalInputTokens) && Number.isFinite(obj.totalOutputTokens) &&
        !obj.usageTotals?.missingUsage && (!prev || Number.isFinite(prev.attemptedTokens));
      byKey.set(k, {
        ...winner, modelId: modelKey, taskId: String(obj.taskId),
        attemptCount: (prev?.attemptCount ?? 0) + 1,
        selectedLast: winner === obj,
        attemptedInputTokens: Number.isFinite(obj.totalInputTokens) && (!prev || Number.isFinite(prev.attemptedInputTokens))
          ? (prev?.attemptedInputTokens ?? 0) + obj.totalInputTokens : null,
        attemptedTokens: tokensKnown ? (prev?.attemptedTokens ?? 0) + obj.totalInputTokens + obj.totalOutputTokens : null,
        attemptedCacheReadCreditUsd: Number.isFinite(credit) && (!prev || Number.isFinite(prev.attemptedCacheReadCreditUsd))
          ? (prev?.attemptedCacheReadCreditUsd ?? 0) + credit : null,
        unpricedAttempts: (prev?.unpricedAttempts ?? 0) + Number(usd == null || obj.usageTotals?.unpriced > 0 || obj.usageTotals?.missingUsage > 0),
        attemptedUsd: usd == null && prev?.attemptedUsd == null ? null : (prev?.attemptedUsd ?? 0) + (usd ?? 0),
      });
    } catch (err) {
      if (err.code === 'DIAGNOSTIC_MIX') throw err;
      diagnostics.malformedLines++;
    }
  }
  return [...byKey.values()];
}

function fixOpenLoopWireSkew(records) {
  for (const r of records) {
    if (!r.compactionTriggered || !Array.isArray(r.compactionSnapshots) || r.compactionSnapshots.length === 0) {
      continue;
    }
    if (typeof r.compressionRatioSource === 'string' && r.compressionRatioSource.endsWith('-geomean')) {
      continue;
    }
    const s0 = r.compactionSnapshots[0];
    const hasAfter = r.wireAfterCompactionInput !== null && r.wireAfterCompactionInput !== undefined;
    const coldStartSkew = hasAfter && s0?.afterMeasure > 0 && r.wireAfterCompactionInput < s0.afterMeasure * 0.55;
    // Detect historical cross-scale ratio (local snapshot beforeMeasure divided by wire afterInput).
    const crossScaleMix = Boolean(
      !r.compressionRatioSource &&
      hasAfter &&
      s0?.beforeMeasure > 0 &&
      s0?.afterMeasure > 0 &&
      r.wireBeforeInput === s0.beforeMeasure &&
      r.wireAfterCompactionInput !== s0.afterMeasure &&
      (r.compressionRatio === null || r.compressionRatio < 1.15 || r.wireAfterCompactionInput > s0.beforeMeasure * 0.85),
    );
    if (coldStartSkew || crossScaleMix) {
      const s2Snap = r.compactionSnapshots.find((s) => !s.stage1Only && s.beforeMeasure > 0 && s.afterMeasure > 0);
      const snap = s2Snap ?? s0;
      if (snap && snap.beforeMeasure > 0 && snap.afterMeasure > 0) {
        r.rawWireAfterCompactionInput = r.wireAfterCompactionInput;
        r.wireBeforeInput = snap.beforeMeasure;
        r.wireAfterCompactionInput = snap.afterMeasure;
        r.compressionRatio = Math.round((snap.beforeMeasure / snap.afterMeasure) * 1000) / 1000;
        r.effectiveCompressionPct = Math.round(((snap.beforeMeasure - snap.afterMeasure) / snap.beforeMeasure) * 10000) / 100;
        r.compressionRatioSource = s2Snap ? 'stage2-snapshot' : 'stage1-snapshot';
      }
    }
  }
}

export function defaultOriginForBench(benchId) {
  if (benchId === 'P0' || benchId === 'B04') return 'synthetic';
  if (benchId === 'B02') return 'official-adapted';
  return 'official';
}

/**
 * Extract plugin-registered tool calls dynamically from either `pluginToolsCalled` (current)
 * or legacy `historyToolsCalled` (historical JSONL replay compatibility).
 */
export function extractPluginToolStats(rec) {
  if (rec?.pluginToolsCalled && typeof rec.pluginToolsCalled === 'object') {
    const pt = rec.pluginToolsCalled;
    const byTool = {};
    for (const [k, v] of Object.entries(pt.byTool ?? {})) {
      if (typeof v === 'number' && Number.isFinite(v) && v > 0) byTool[k] = v;
    }
    const sumByTool = Object.values(byTool).reduce((a, b) => a + b, 0);
    return {
      totalCalls: typeof pt.totalCalls === 'number' && Number.isFinite(pt.totalCalls) ? pt.totalCalls : sumByTool,
      hits: typeof pt.hits === 'number' && Number.isFinite(pt.hits) ? pt.hits : 0,
      byTool,
    };
  }
  const ht = rec?.historyToolsCalled;
  if (ht && typeof ht === 'object') {
    const byTool = {};
    let totalCalls = 0;
    for (const [k, v] of Object.entries(ht)) {
      if (k === 'hits') continue;
      if (typeof v === 'number' && Number.isFinite(v) && v > 0) {
        byTool[k] = v;
        totalCalls += v;
      }
    }
    return {
      totalCalls,
      hits: typeof ht.hits === 'number' && Number.isFinite(ht.hits) ? ht.hits : 0,
      byTool,
    };
  }
  return { totalCalls: 0, hits: 0, byTool: {} };
}

/**
 * Summarize a single benchmark's `.jsonl` records using Metrics v2 (strictly paired macro ratios,
 * attempted accuracy/retention, 2x2 flip / continuous 4-bucket, partial credit, and floor classification).
 */
export function summarizeBenchmarkRecords(
  benchId,
  rawRecords,
  {
    name = benchId,
    origin = null,
    adaptationNote = null,
    samplingMeta = null,
    billingBench = null,
    tauMetricsOverride = null,
    armOrder = null,
    allowedArms = null,
    wireInterceptArms = null,
    plannedModels = null,
    expectedTaskIds = null,
  } = {},
) {
  const allowedSet = Array.isArray(allowedArms) && allowedArms.length > 0 ? new Set(allowedArms) : null;
  const wireSet = Array.isArray(wireInterceptArms) ? new Set(wireInterceptArms) : new Set();
  const excludedExtraSet = new Set();

  const records = rawRecords
    .filter((r) => {
      if (allowedSet && !allowedSet.has(r.arm)) {
        if (r.arm) excludedExtraSet.add(r.arm);
        return false;
      }
      return true;
    })
    .map((r) => {
      const cloned = { ...r, modelId: normalizeModelSlug(r) };
      if ('relativeRetentionPct' in cloned) {
        if (cloned.relativeRetentionPct !== null && cloned.legacyPerTaskRetentionPct === undefined) {
          cloned.legacyPerTaskRetentionPct = cloned.relativeRetentionPct;
        }
        delete cloned.relativeRetentionPct;
      }
      const isInlineWire = Boolean(
        cloned.wireInterceptMode ||
        wireSet.has(cloned.arm) ||
        (
          cloned.compactionTriggered &&
          cloned.totalCompactionWallMs === 0 &&
          (cloned.stage1WallMs ?? 0) === 0 &&
          (cloned.stage2WallMs ?? 0) === 0 &&
          (!Array.isArray(cloned.compactionSnapshots) || cloned.compactionSnapshots.length === 0)
        ),
      );
      if (isInlineWire) {
        cloned.wireInterceptMode = true;
        if (cloned.totalCompactionWallMs === 0) {
          cloned.stage1WallMs = null;
          cloned.stage2WallMs = null;
          cloned.totalCompactionWallMs = null;
        }
      }
      const pc = extractPartialCredit(cloned);
      if (pc && !cloned.partialCredit) cloned.partialCredit = pc;
      return cloned;
    });

  fixOpenLoopWireSkew(records);

  const modelIds = [...new Set([...(plannedModels ?? []), ...records.map((r) => r.modelId)])];
  const orderMap = new Map(Array.isArray(armOrder) ? armOrder.map((id, idx) => [id, idx]) : []);
  const byModel = {};

  for (const modelId of modelIds) {
    const modelRecs = records.filter((r) => r.modelId === modelId);
    const baselineByTask = new Map();
    for (const r of modelRecs) {
      if (r.arm === 'uncompressed' && r.status === 'completed') baselineByTask.set(r.taskId, r);
    }
    for (const r of modelRecs) {
      const base = baselineByTask.get(r.taskId);
      if (base && r.status === 'completed' && base.totalSteps > 0) {
        r.stepsDeltaPct = Math.round(((r.totalSteps - base.totalSteps) / base.totalSteps) * 1000) / 10;
      }
    }

    const expected = new Set(expectedTaskIds ?? modelRecs.map(r => String(r.taskId)));
    const armNames = [...new Set([...(allowedArms ?? armOrder ?? []), ...modelRecs.map((r) => r.arm)])];
    armNames.sort((a, b) => {
      if (a === 'uncompressed' && b !== 'uncompressed') return -1;
      if (b === 'uncompressed' && a !== 'uncompressed') return 1;
      if (a === 'dsh-basic' && b !== 'dsh-basic') return -1;
      if (b === 'dsh-basic' && a !== 'dsh-basic') return 1;
      const ia = orderMap.has(a) ? orderMap.get(a) : Number.MAX_SAFE_INTEGER;
      const ib = orderMap.has(b) ? orderMap.get(b) : Number.MAX_SAFE_INTEGER;
      if (ia !== ib) return ia - ib;
      return String(a).localeCompare(String(b));
    });

    const arms = {};
    for (const armName of armNames) {
      const armRecs = modelRecs.filter((r) => r.arm === armName);
      const completed = armRecs.filter((r) => r.status === 'completed');
      const triggered = completed.filter((r) => r.compactionTriggered);
      const observed = new Set(armRecs.map(r => String(r.taskId)));
      const missing = [...expected].filter(id => !observed.has(id));
      const unresolved = armRecs.filter(r => !isScoredAttempt(r));

      const agg = (arr, paired) => {
        if (!arr.length) return null;
        const avg = (fn) => {
          const vals = arr.map(fn).filter((v) => typeof v === 'number' && Number.isFinite(v));
          return vals.length ? Math.round((vals.reduce((a, b) => a + b, 0) / vals.length) * 100) / 100 : null;
        };
        const geoMeanAvg = (fn) => {
          const vals = arr.map(fn).filter((v) => typeof v === 'number' && Number.isFinite(v) && v > 0);
          return vals.length ? Math.round(Math.exp(vals.reduce((s, v) => s + Math.log(v), 0) / vals.length) * 100) / 100 : null;
        };
        const sum = (fn) => arr.reduce((a, r) => a + (Number(fn(r)) || 0), 0);
        const totIn = arr.every(r => Number.isFinite(r.totalInputTokens)) ? sum(r => r.totalInputTokens) : null;
        const totCached = arr.every(r => Number.isFinite(r.totalCachedInputTokens)) ? sum(r => r.totalCachedInputTokens) : null;
        const usdVals = armRecs.map(knownTaskUsd).filter(Number.isFinite);
        const completedUsdVals = arr.map(comparableTaskUsd).filter(Number.isFinite);

        const pluginToolsByName = {};
        let pluginToolCallsSum = 0;
        let pluginToolHitsSum = 0;
        for (const r of arr) {
          const st = extractPluginToolStats(r);
          pluginToolCallsSum += st.totalCalls;
          pluginToolHitsSum += st.hits;
          for (const [tName, cnt] of Object.entries(st.byTool)) {
            pluginToolsByName[tName] = (pluginToolsByName[tName] ?? 0) + cnt;
          }
        }

        return {
          count: arr.length,
          passedSum: sum((r) => r.passed),
          totalSum: sum((r) => r.total),
          completedAccuracyPct: paired.completedAccuracyPct,
          attemptedAccuracyPct: paired.attemptedAccuracyPct,
          attemptedRetentionPct: paired.attemptedRetentionPct,
          attemptedDeltaPp: paired.attemptedDeltaPp,
          completionRatePct: paired.completionRatePct,
          pairedCount: paired.pairedCount,
          pairedBaseAcc: paired.pairedBaseAcc,
          pairedArmAcc: paired.pairedArmAcc,
          deltaPp: paired.deltaPp,
          macroRetentionPct: paired.macroRetentionPct,
          lowBaseFlag: paired.lowBaseFlag,
          isFloorPaired: paired.isFloorPaired,
          scoringMode: paired.scoringMode,
          pairedFlip: paired.pairedFlip,
          baselineSolvedFidelityPct: paired.baselineSolvedFidelityPct,
          partialCreditAvgPct: paired.partialCreditAvgPct,
          _raw: paired._raw,
          avgWireBeforeInput: avg((r) => r.wireBeforeInput),
          avgWireAfterCompactionInput: avg((r) => r.wireAfterCompactionInput),
          avgEffectiveCompressionPct: avg((r) => r.effectiveCompressionPct),
          avgCompressionRatio: geoMeanAvg((r) => r.compressionRatio),
          compactionCountSum: sum((r) => r.compactionCount),
          stage1OnlyCountSum: sum((r) => r.stage1OnlyCount),
          stage2SummaryCountSum: sum((r) => r.stage2SummaryCount),
          avgStage1WallMs: avg((r) => r.stage1WallMs),
          avgStage2WallMs: avg((r) => r.stage2WallMs),
          avgTotalCompactionWallMs: avg((r) => r.totalCompactionWallMs),
          avgEndToEndWallMs: avg((r) => r.endToEndWallMs),
          avgCompactionSelfPct: avg((r) => r.compactionSelfPct),
          avgR1Pct: avg((r) => r.R1Pct),
          avgR2ToR6SteadyPct: avg((r) => r.R2ToR6SteadyPct),
          totalInputTokens: totIn,
          totalCachedInputTokens: totCached,
          overallCacheHitPct: totIn > 0 && totCached != null ? Math.round((totCached / totIn) * 10000) / 100 : null,
          totalOutputTokens: arr.every(r => Number.isFinite(r.totalOutputTokens)) ? sum(r => r.totalOutputTokens) : null,
          avgPeakMeterTokens: avg((r) => r.peakMeterTokens),
          avgPeakWireInputTokens: avg((r) => r.peakWireInputTokens),
          usd: completedUsdVals.length ? Math.round(completedUsdVals.reduce((a, b) => a + b, 0) * 1e7) / 1e7 : null,
          allAttemptedUsd: usdVals.length ? Math.round(usdVals.reduce((a, b) => a + b, 0) * 1e7) / 1e7 : null,
          avgSteps: avg((r) => r.totalSteps),
          avgStepsDeltaPct: avg((r) => r.stepsDeltaPct),
          pluginToolCallsSum,
          pluginToolHitsSum,
          pluginToolsByName,
          auditRejectCountSum: sum((r) => r.auditRejectCount),
          auditRetryCountSum: sum((r) => r.auditRetryCount),
          protocolErrorCountSum: sum((r) => r.protocolErrorCount),
        };
      };

      const pairedAll = computePairedArmMetrics(modelRecs, armName, { triggeredOnly: false });
      const pairedTrig = computePairedArmMetrics(modelRecs, armName, { triggeredOnly: true });
      const tauMetrics = tauMetricsOverride?.[modelId]?.[armName] ?? (benchId === 'B10' ? computeTauMetrics(armRecs) : undefined);

      arms[armName] = {
        coverage: {
          source: expectedTaskIds ? 'plan' : 'observed-union',
          expected: expected.size, observed: observed.size, missing, unresolved: unresolved.length,
          completedPct: expected.size ? Math.round(completed.length / expected.size * 10000) / 100 : null,
        },
        attemptedCount: pairedAll.attemptedCount,
        completedCount: pairedAll.completedCount,
        incompleteCount: pairedAll.incompleteCount,
        completionRatePct: pairedAll.completionRatePct,
        triggeredCount: triggered.length,
        wireInterceptMode: armRecs.some((r) => Boolean(r.wireInterceptMode)),
        completedAccuracyPct: pairedAll.completedAccuracyPct,
        attemptedAccuracyPct: pairedAll.attemptedAccuracyPct,
        attemptedRetentionPct: pairedAll.attemptedRetentionPct,
        nonCompletedStatuses: armRecs.filter((r) => r.status !== 'completed').map((r) => ({ taskId: r.taskId, status: r.status, errorCode: r.errorCode })),
        allSamples: agg(completed, pairedAll),
        compactionTriggeredOnly: agg(triggered, pairedTrig),
        ...(tauMetrics ? { tauMetrics } : {}),
      };
    }

    const baseCompleted = modelRecs.filter((r) => r.arm === 'uncompressed' && r.status === 'completed');
    const display = modelRecs.find((r) => r.modelDisplay)?.modelDisplay ?? modelId;
    byModel[modelId] = {
      modelId,
      modelDisplay: display,
      floorClassification: classifyFloorBenchmark(baseCompleted),
      arms,
    };
  }

  return {
    benchId,
    name,
    origin: origin ?? defaultOriginForBench(benchId),
    adaptationNote: adaptationNote ?? null,
    generatedAt: new Date().toISOString(),
    samplingMeta,
    billing: billingBench,
    excludedExtraArms: [...excludedExtraSet].sort(),
    byModel,
    records,
  };
}

function computeTauMetrics(armRecs) {
  const completed = armRecs.filter((r) => r.status === 'completed');
  const tickets = [];
  for (const r of completed) {
    if (r.details?.isChain && Array.isArray(r.details?.subTasks) && r.details.subTasks.length > 0) {
      for (const sub of r.details.subTasks) {
        tickets.push({
          taskId: String(sub.taskId ?? sub.taskKey ?? sub.rawId ?? r.taskId),
          passed: Number(sub.passed ?? 0),
          policyFlip: Boolean(sub.policyFlip),
        });
      }
    } else {
      tickets.push({
        taskId: String(r.taskId),
        passed: Number(r.passed ?? 0),
        policyFlip: Boolean(r.details?.policyFlip),
      });
    }
  }
  const byBase = new Map();
  for (const tk of tickets) {
    const b = String(tk.taskId).replace(/_t[12]$/, '');
    if (!byBase.has(b)) byBase.set(b, []);
    byBase.get(b).push(tk);
  }
  const pass1 = tickets.length ? Math.round((tickets.filter((tk) => tk.passed === 1).length / tickets.length) * 1000) / 10 : null;
  const pairs = [...byBase.values()].filter((arr) => arr.length === 2);
  const pass2 = pairs.length ? Math.round((pairs.filter((arr) => arr.every((tk) => tk.passed === 1)).length / pairs.length) * 1000) / 10 : null;
  const flips = tickets.filter((tk) => tk.policyFlip).length;
  return {
    pass1Pct: pass1,
    pass2Pct: pass2,
    policyFlips: flips,
    policyZeroFlipPct: tickets.length ? Math.round(((tickets.length - flips) / tickets.length) * 1000) / 10 : null,
  };
}

export function summarizeResultsDir({
  resultsDir,
  manifest = null,
  samplingMap = {},
  billingSummary = null,
  writePerBenchDir = null,
  armOrder = null,
  allowedArms = null,
  wireInterceptArms = null,
  officialOnly = false,
  plannedModels = null,
}) {
  if (!fs.existsSync(resultsDir)) {
    throw new Error(`Results directory not found: ${resultsDir}`);
  }
  const files = fs.readdirSync(resultsDir).filter((f) => f.endsWith('.jsonl') && !/-pre/i.test(f));
  const order = ['P0', 'B01', 'B02', 'B03', 'B04', 'B05', 'B06', 'B07', 'B08', 'B09', 'B10'];
  const planned = Object.keys(samplingMap).filter(b => /^(P0|B\d\d)$/.test(b) && Array.isArray(samplingMap[b]?.taskIds));
  const benchIds = (planned.length ? planned : files.map((f) => f.replace(/\.jsonl$/, '')))
    .sort((a, b) => {
      const ia = order.indexOf(a);
      const ib = order.indexOf(b);
      if (ia >= 0 && ib >= 0) return ia - ib;
      if (ia >= 0) return -1;
      if (ib >= 0) return 1;
      return a.localeCompare(b);
    });

  const summaries = {};
  if (writePerBenchDir) {
    fs.mkdirSync(writePerBenchDir, { recursive: true });
  }
  for (const bid of benchIds) {
    const meta = manifest?.benchmarks?.[bid];
    const origin = meta?.origin ?? defaultOriginForBench(bid);
    if (officialOnly && origin === 'synthetic') continue;
    const diagnostics = { malformedLines: 0, excludedRows: 0 };
    const trials = Number(meta?.kTrials ?? 1);
    const expectedTaskIds = planned.length ? samplingMap[bid].taskIds.flatMap(id =>
      trials === 1 ? [String(id)] : Array.from({ length: trials }, (_, i) => `${id}_t${i + 1}`)) : null;
    const expected = expectedTaskIds && new Set(expectedTaskIds);
    const rows = loadDedupRecords(path.join(resultsDir, `${bid}.jsonl`), diagnostics);
    const recs = rows.filter(r => (!expected || expected.has(r.taskId)) &&
      (!plannedModels?.length || plannedModels.includes(r.modelId)));
    for (const r of recs) {
      if (!r.jobAttemptId) continue;
      const ledger = billingSummary?.totals?.byBench?.[bid]?.byModel?.[r.modelId]?.byArm?.[r.arm];
      const totals = billingSummary?.totals;
      if (!ledger?.tasks && !totals?.taskRequests && !totals?.malformedEvents) continue;
      const t = ledger?.tasks?.[r.taskId];
      const match = t?.lastJob === r.jobAttemptId && t.lastRequests === r.usageTotals?.requests &&
        !totals.malformedEvents && t.jobs >= r.attemptCount &&
        (Number.isFinite(r.usd) ? Math.abs(t.lastUsd - r.usd) < 1e-7 : t.unpriced > 0);
      r.taskLedger = match ? {
        matched: true, jobs: t.jobs, unpriced: t.unpriced, knownUsd: t.unpriced === t.requests ? null : t.knownUsd,
        readCreditUsd: t.readCreditUsd, totalTokens: t.totalTokens, inputTokens:t.inputTokens,
        compactionUsd: t.compactionUsd ?? null,
      } : { matched: false };
    }
    diagnostics.excludedRows = rows.length - recs.length;
    if (!recs.length && !expected && !diagnostics.malformedLines) continue;
    const summary = summarizeBenchmarkRecords(bid, recs, {
      name: meta?.name ?? bid,
      origin,
      adaptationNote: meta?.adaptationNote ?? null,
      samplingMeta: samplingMap[bid] ?? { benchId: bid, taskIds: [...new Set(recs.map((r) => r.taskId))] },
      billingBench: billingSummary?.totals?.byBench?.[bid] ?? null,
      expectedTaskIds,
      plannedModels,
      armOrder,
      allowedArms,
      wireInterceptArms,
    });
    summary.integrity = diagnostics;
    summaries[bid] = summary;
    if (writePerBenchDir) {
      atomicWriteFileSync(path.join(writePerBenchDir, `${bid}-summary.json`), JSON.stringify(summary, null, 2) + '\n');
    }
  }
  return summaries;
}
