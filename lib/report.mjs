import fs from 'node:fs';
import path from 'node:path';
import {
  buildDeterministicSummaryLines,
  buildModelVisualizationData,
  generateInteractiveReportHtml,
  renderCapabilityChartSvg,
  renderEngineeringRadarSvg,
  renderParetoScatterSvg,
  sanitizeModelSlug,
} from './charts.mjs';
import { atomicWriteFileSync } from './file-lock.mjs';
import { pairedQuality, taskDiagnostics } from './diagnostics.mjs';
import { longSessionDiagnostics } from './long-session.mjs';
import { indexArms, qualityStability } from './paired-analysis.mjs';
import { leaderboardViews, paperBoard, externalCoverage } from './quality-views.mjs';
import { spendComparisons } from './paired-cost.mjs';
import { comparisonTables } from './comparison-tables.mjs';
import { decisionSummary, decisionTables, evidenceLine } from './decision.mjs';
import { parseWeightsSpec, resolveBenchmarkWeights } from './config.mjs';
import {
  ASSERT_EPS,
  MIN_FRONTIER_QUALITY_PCT,
  PARETO_QUALITY_EPS,
  PARETO_SAVED_PCT_EPS,
  assertMacroRetentionInvariants,
  classifyFloorBenchmark,
  comparableTaskUsd,
  knownTaskUsd,
  computeHeadToHeadVsBaseline,
  computeParetoFrontier,
  isScoredAttempt,
} from './metrics.mjs';
import { defaultOriginForBench, extractPluginToolStats } from './summarize.mjs';

function fmtNum(v, suffix = '', digits = 2) {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  return `${Number(v).toFixed(digits)}${suffix}`;
}

function fmtUsd(v) {
  if (v === null || v === undefined || !Number.isFinite(v)) return 'Unpriced (tokens-only)';
  return `\\$${Number(v).toFixed(4)} (\\$${Number(v).toFixed(2)})`;
}

function fmtDeltaPp(v) {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  return `${v > 0 ? '+' : ''}${v.toFixed(2)} pp`;
}

function fmtPctChange(v, base) {
  if (v === null || base === null || v === undefined || base === undefined || base <= 0) return null;
  return Math.round(((v - base) / base) * 10000) / 100;
}

function fmtSignedPct(v) {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  return `${v > 0 ? '+' : ''}${v.toFixed(1)}%`;
}

function fmtMacroRetention(paired) {
  if (!paired || paired.pairedCount === 0) return '—';
  if (paired.isFloorPaired || paired.pairedBaseAcc === 0) return '**N/A (Floor)**';
  if (paired.macroRetentionPct === null) return '—';
  return `${paired.macroRetentionPct.toFixed(2)}%${paired.lowBaseFlag ? ' `[Low-Base]`' : ''}`;
}

function fmtAttemptedRetention(arm) {
  if (!arm) return '—';
  if (arm.attemptedRetentionPct === null || arm.attemptedRetentionPct === undefined) return 'N/A (Floor)';
  return `${Number(arm.attemptedRetentionPct).toFixed(2)}%`;
}

function fmtPairedAcc(paired) {
  if (!paired || paired.pairedCount === 0) return '—';
  return `${paired.pairedArmAcc.toFixed(2)}% vs ${paired.pairedBaseAcc.toFixed(2)}% (n=${paired.pairedCount})`;
}

function fmtFlip(paired) {
  if (!paired || !paired.pairedFlip) return '—';
  const f = paired.pairedFlip;
  if (paired.scoringMode === 'binary') {
    return `1→1:${f.keep} / 1→0:${f.regress} / 0→1:${f.rescue} / 0→0:${f.floor}`;
  }
  const extraZero = f.zeroBaseTotal > f.zeroBase ? ` (+${f.zeroBaseTotal - f.zeroBase} 0-rescued)` : '';
  return `↑${f.improved} / =${f.tied} / ↓${f.degraded} / 0:${f.zeroBase}${extraZero}`;
}

function fmtFidelity(paired) {
  if (!paired || paired.pairedCount === 0) return '—';
  if (paired.scoringMode !== 'binary') return '— (continuous)';
  const f = paired.pairedFlip;
  if (!f || f.baselineSolvedDenom === 0 || paired.baselineSolvedFidelityPct === null) return 'N/A (Floor)';
  return `${paired.baselineSolvedFidelityPct.toFixed(2)}% (${f.keep}/${f.baselineSolvedDenom})`;
}

function sanitizeArmEntry(entry) {
  if (!entry) return '—';
  const s = String(entry);
  if (s === 'sliding-window' || s === 'builtin:sliding-window') return s;
  if (path.isAbsolute(s) || s.includes('/') || s.includes('\\')) {
    return path.basename(s) || s;
  }
  return s;
}

function fmtTotalUsdCell(v) {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  return `\\$${Number(v).toFixed(2)}`;
}

function fmtOriginLabel(origin, lang = 'en', bid) {
  if (bid === 'B15' || bid === 'B16') return lang === 'zh' ? '公开题适配' : 'Adapted';
  if (lang === 'zh') {
    if (origin === 'synthetic') return '内置合成';
    if (origin === 'official-adapted') return '官方+压力';
    return '官方原题';
  }
  if (origin === 'synthetic') return 'Synthetic';
  if (origin === 'official-adapted') return 'Official+Stress';
  return 'Official';
}

function fmtSignedMetric(v, suffix = '', digits = 2) {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  return `${v > 0 ? '+' : ''}${Number(v).toFixed(digits)}${suffix}`;
}

function meanFinite(list, fn) {
  const vals = list.map(fn).filter((v) => typeof v === 'number' && Number.isFinite(v));
  return vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : null;
}

function sumFinite(list, fn) {
  const vals = list.map(fn).filter((v) => typeof v === 'number' && Number.isFinite(v));
  return vals.length ? vals.reduce((a, b) => a + b, 0) : null;
}

function fmtCompactTok(v) {
  if (v === null || v === undefined || !Number.isFinite(v) || v <= 0) return '—';
  if (v >= 1000) return `${(v / 1000).toFixed(1)}k`;
  return String(Math.round(v));
}

function hasPostCompactionBudgetDrift(r) {
  if (!r || r.arm === 'uncompressed' || r.status !== 'completed') return false;
  if (r.postCompactionBudgetDrift || r.details?.postCompactionBudgetDrift) return true;
  const thr = Number(r.alignedThresholdTokens ?? 0);
  if (!(thr > 0)) return false;
  const ruleA = Boolean(
    r.compactionTriggered &&
    typeof r.wireAfterCompactionInput === 'number' &&
    Number.isFinite(r.wireAfterCompactionInput) &&
    r.wireAfterCompactionInput > Math.ceil(thr * 1.15),
  );
  const ruleB = Boolean(
    r.replayHookUsed &&
    typeof r.peakWireInputTokens === 'number' &&
    Number.isFinite(r.peakWireInputTokens) &&
    r.peakWireInputTokens > Math.ceil(thr * 1.75),
  );
  return ruleA || ruleB;
}

function hasWindowOverflow(r) {
  return Boolean(r && r.arm !== 'uncompressed' && r.status === 'completed' && Number(r.windowOverflowCount ?? 0) > 0);
}

function isHardWindowRejectedRecord(r) {
  return Boolean(
    r &&
    r.arm !== 'uncompressed' &&
    r.status !== 'completed' &&
    (Number(r.hardWindowRejectCount ?? 0) > 0 || /CONTEXT_LENGTH_EXCEEDED|WINDOW/i.test(String(r.errorCode ?? ''))),
  );
}

function inferStrictWindowLimit(rec, peerRecs = []) {
  const candidates = [rec, ...peerRecs];
  for (const item of candidates) {
    if (!item) continue;
    const direct = Number(item.strictWindowLimit ?? 0);
    if (Number.isFinite(direct) && direct > 0) return direct;
    const thr = Number(item.alignedThresholdTokens ?? 0);
    if (Number.isFinite(thr) && thr > 0) return Math.round(thr / 0.80);
  }
  return null;
}

function computePairedCompletedCost(benchObj, modelId, armName) {
  const modelRecs = (benchObj?.records ?? []).filter((x) => String(x.modelId ?? x.model ?? 'default') === modelId);
  if (modelRecs.length > 0) {
    const baseByTask = new Map();
    for (const r of modelRecs) {
      if (r.arm === 'uncompressed' && r.status === 'completed') {
        const u = comparableTaskUsd(r);
        if (u !== null) baseByTask.set(String(r.taskId), u);
      }
    }
    let armSum = 0;
    let baseSum = 0;
    let pairCount = 0;
    for (const r of modelRecs) {
      if (r.arm === armName && r.status === 'completed') {
        const bUsd = baseByTask.get(String(r.taskId));
        const aUsd = comparableTaskUsd(r);
        if (bUsd !== undefined && aUsd !== null) {
          armSum += aUsd;
          baseSum += bUsd;
          pairCount += 1;
        }
      }
    }
    const costDeltaPct = (pairCount > 0 && baseSum > 0)
      ? Math.round(((armSum - baseSum) / baseSum) * 10000) / 100
      : null;
    return { pairedArmUsd: armSum, pairedBaseUsd: baseSum, pairCount, costDeltaPct };
  }
  const bMod = benchObj?.byModel?.[modelId];
  const armUsd = bMod?.arms?.[armName]?.allSamples?.usd ?? null;
  const baseUsd = bMod?.arms?.['uncompressed']?.allSamples?.usd ?? null;
  const hasBoth = typeof armUsd === 'number' && Number.isFinite(armUsd) && typeof baseUsd === 'number' && Number.isFinite(baseUsd);
  return {
    pairedArmUsd: hasBoth ? armUsd : 0,
    pairedBaseUsd: hasBoth ? baseUsd : 0,
    pairCount: hasBoth ? 1 : 0,
    costDeltaPct: hasBoth ? fmtPctChange(armUsd, baseUsd) : null,
  };
}

function computePairedCompletedE2eDeltaPct(benchObj, modelId, armName) {
  const modelRecs = (benchObj?.records ?? []).filter((x) => String(x.modelId ?? x.model ?? 'default') === modelId);
  if (modelRecs.length > 0) {
    const baseByTask = new Map();
    for (const r of modelRecs) {
      if (r.arm === 'uncompressed' && r.status === 'completed' && typeof r.endToEndWallMs === 'number' && Number.isFinite(r.endToEndWallMs) && r.endToEndWallMs > 0) {
        baseByTask.set(String(r.taskId), r.endToEndWallMs);
      }
    }
    let armSum = 0;
    let baseSum = 0;
    let pairCount = 0;
    for (const r of modelRecs) {
      if (r.arm === armName && r.status === 'completed' && typeof r.endToEndWallMs === 'number' && Number.isFinite(r.endToEndWallMs) && r.endToEndWallMs > 0) {
        const bMs = baseByTask.get(String(r.taskId));
        if (bMs !== undefined) {
          armSum += r.endToEndWallMs;
          baseSum += bMs;
          pairCount += 1;
        }
      }
    }
    return (pairCount > 0 && baseSum > 0)
      ? Math.round(((armSum - baseSum) / baseSum) * 10000) / 100
      : null;
  }
  const bMod = benchObj?.byModel?.[modelId];
  return fmtPctChange(
    bMod?.arms?.[armName]?.allSamples?.avgEndToEndWallMs ?? null,
    bMod?.arms?.['uncompressed']?.allSamples?.avgEndToEndWallMs ?? null,
  );
}

function computeBaselineCompletionInfo(benchObj, modelId) {
  const baseArm = benchObj?.byModel?.[modelId]?.arms?.['uncompressed'] ?? null;
  const modelRecs = (benchObj?.records ?? []).filter((x) => String(x.modelId ?? x.model ?? 'default') === modelId);
  const baseAttemptedRecs = modelRecs.filter((x) => x.arm === 'uncompressed');
  const baseCompletedMap = new Map();
  for (const r of baseAttemptedRecs) {
    if (r.status === 'completed') baseCompletedMap.set(String(r.taskId), Number(r.accuracyPct ?? 0));
  }
  const attemptedCount = baseArm?.attemptedCount ?? baseAttemptedRecs.length;
  const completedCount = baseArm?.completedCount ?? baseCompletedMap.size;
  const isIncomplete = attemptedCount > 0 && completedCount < attemptedCount;

  const alignArmToBaseCompleted = (armName) => {
    if (baseCompletedMap.size === 0) {
      return { count: 0, baseAccPct: null, armAccPct: null, retentionPct: null };
    }
    const armTaskAcc = new Map();
    for (const r of modelRecs) {
      if (r.arm !== armName || !isScoredAttempt(r)) continue;
      const tid = String(r.taskId);
      const val = r.status === 'completed' ? Number(r.accuracyPct ?? 0) : 0;
      const prev = armTaskAcc.get(tid);
      if (prev === undefined || r.status === 'completed') armTaskAcc.set(tid, val);
    }
    const baseKeys = [...baseCompletedMap.keys()].filter(id => armTaskAcc.has(id));
    if (!baseKeys.length) return { count: 0, baseAccPct: null, armAccPct: null, retentionPct: null };
    let baseSum = 0;
    let armSum = 0;
    for (const tid of baseKeys) {
      baseSum += baseCompletedMap.get(tid);
      armSum += armTaskAcc.get(tid);
    }
    const n = baseKeys.length;
    const baseAccPct = baseSum / n;
    const armAccPct = armSum / n;
    const retentionPct = baseAccPct > ASSERT_EPS
      ? Math.round((armAccPct / baseAccPct) * 1e6) / 10000
      : null;
    return { count: n, baseAccPct, armAccPct, retentionPct };
  };

  return {
    attemptedCount,
    completedCount,
    baseCompletedCount: baseCompletedMap.size,
    isIncomplete,
    alignArmToBaseCompleted,
  };
}

export function computeModelAggregates(activeBenchmarks, targetBenchIds, modelId, noDsh = false, weightsSpec = null, paper = null) {
  const allNonP0Rows = [];
  const signalRows = [];
  const floorRows = [];
  const baselineIncomplete = [];
  const activeBenchMetaMap = new Map();
  for (const bid of targetBenchIds) {
    if (bid === 'P0') continue;
    const benchObj = activeBenchmarks[bid];
    const m = benchObj?.byModel?.[modelId];
    if (!m) continue;
    const baseInfo = computeBaselineCompletionInfo(benchObj, modelId);
    if (baseInfo.isIncomplete) {
      baselineIncomplete.push({
        benchId: bid,
        completedCount: baseInfo.completedCount,
        attemptedCount: baseInfo.attemptedCount,
      });
    }
    const isFloorBench = m.floorClassification?.band === 'floor';
    const isLowBaseBench = m.floorClassification?.band === 'low-base';
    const baseAll = m.arms?.['uncompressed']?.allSamples ?? null;
    const baseUsd = baseAll?.usd ?? null;
    const baseEndToEndWallMs = baseAll?.avgEndToEndWallMs ?? null;
    const baseAttemptedAccPct = m.arms?.['uncompressed']?.attemptedAccuracyPct ?? null;
    const baseAttemptedCount = m.arms?.['uncompressed']?.attemptedCount ?? 0;
    const maxArmAtt = Math.max(0, ...Object.values(m.arms ?? {}).map((a) => Number(a?.attemptedCount ?? 0)));
    const benchAtt = m.arms?.uncompressed?.coverage?.expected || baseAttemptedCount || maxArmAtt;
    if (benchAtt > 0) activeBenchMetaMap.set(bid, { benchId: bid, attemptedCount: benchAtt });
    for (const [armName, arm] of Object.entries(m.arms ?? {})) {
      if (armName === 'uncompressed') continue;
      if (noDsh && armName === 'dsh-basic') continue;
      const trig = arm.compactionTriggeredOnly;
      const all = arm.allSamples;
      // Section 3 leaderboard quality metrics uniformly use `allSamples` across the full benchmark set.
      const paired = all;
      const avgCompRaw = trig?.avgTotalCompactionWallMs ?? all?.avgTotalCompactionWallMs ?? null;
      const armUsd = all?.usd ?? null;
      const coverage = arm.coverage;
      const baseCoverage = m.arms?.uncompressed?.coverage;
      const aligned = baseInfo.baseCompletedCount ? baseInfo.alignArmToBaseCompleted(armName) : null;
      const pairedCost = computePairedCompletedCost(benchObj, modelId, armName);
      const entry = {
        bid,
        armName,
        isFloorBench,
        isLowBaseBench,
        baseIncomplete: baseInfo.isIncomplete,
        retWeight: aligned?.count ?? (baseInfo.isIncomplete ? 0 : arm.attemptedCount),
        retArmAccPct: aligned?.armAccPct ?? arm.attemptedAccuracyPct,
        retBaseAccPct: aligned?.baseAccPct ?? baseAttemptedAccPct,
        coverage,
        incompleteEvidence: Boolean(coverage?.missing.length || coverage?.unresolved ||
          baseCoverage?.missing.length || baseCoverage?.unresolved || benchObj.integrity?.malformedLines ||
          (coverage && !baseCoverage)),
        wireInterceptMode: Boolean(arm.wireInterceptMode),
        completionRatePct: coverage?.completedPct ?? arm.completionRatePct,
        attemptedAccuracyPct: arm.attemptedAccuracyPct,
        baseAttemptedAccPct,
        attemptedRetentionPct: baseInfo.isIncomplete ? (aligned?.retentionPct ?? null) : arm.attemptedRetentionPct,
        completedCount: arm.completedCount,
        attemptedCount: arm.attemptedCount,
        triggeredCount: arm.triggeredCount,
        paired,
        avgR: trig?.avgCompressionRatio ?? all?.avgCompressionRatio ?? null,
        avgCompMs: arm.wireInterceptMode && avgCompRaw === 0 ? null : avgCompRaw,
        avgEndToEndWallMs: all?.avgEndToEndWallMs ?? null,
        baseEndToEndWallMs,
        armUsd,
        allAttemptedUsd: all?.allAttemptedUsd ?? armUsd,
        baseUsd,
        pairedCost,
        costDeltaPct: pairedCost.costDeltaPct,
        stepsDeltaPct: trig?.avgStepsDeltaPct ?? all?.avgStepsDeltaPct ?? null,
        partialCreditAvgPct: paired?.partialCreditAvgPct ?? all?.partialCreditAvgPct ?? null,
      };
      if (entry.attemptedCount > 0 || coverage?.expected > 0) allNonP0Rows.push(entry);
      // Floor stratification strictly follows benchmark-level `uncompressed` baseline,
      // preventing a crashed arm's single zero-baseline survivor from hiding under Floor.
      if (isFloorBench) floorRows.push(entry);
      else signalRows.push(entry);
    }
  }

  const weighting = resolveBenchmarkWeights(weightsSpec, [...activeBenchMetaMap.values()]);
  const engineNames = [...new Set(allNonP0Rows.map((r) => r.armName))];
  const taskRows = targetBenchIds.filter(bid => bid !== 'P0').flatMap(bid =>
    (activeBenchmarks[bid]?.records ?? []).filter(r => String(r.modelId ?? r.model ?? 'default') === modelId)
      .map(r => ({ ...r, benchId: bid })));
  const refs = new Map(taskRows.filter(r => r.arm === 'uncompressed').map(r => [JSON.stringify([r.benchId, r.taskId]), r]));
  const preAggRows = engineNames.map((eName) => {
    const rows = taskRows.filter(r => r.arm === eName);
    const diagnostics = taskDiagnostics(rows, refs);
    for (const item of diagnostics.successSpend) {
      const bench = activeBenchmarks[item.benchId];
      const expected = bench?.byModel?.[modelId]?.arms?.[eName]?.coverage?.expected;
      item.missing = Math.max(0,(expected ?? item.attempts)-item.attempts);
      if (item.missing || bench?.integrity?.malformedLines) item.totalUsd = item.usdPerSuccess = null;
    }
    diagnostics.pairedQuality = pairedQuality(rows, refs);
    diagnostics.ledger = armLedgerTotals(targetBenchIds, activeBenchmarks, modelId, eName);
    const allArmRows = allNonP0Rows.filter((r) => r.armName === eName);
    const armSignalRows = signalRows.filter((r) => r.armName === eName);
    const pairedSignalRows = armSignalRows.filter((r) => r.paired && r.paired.pairedCount > 0 && r.paired.macroRetentionPct !== null);
    const pairedMacroRows = pairedSignalRows.filter((r) => !r.paired.lowBaseFlag);
    const attemptedSignalRows = armSignalRows.filter(
      (r) => !r.isLowBaseBench && typeof r.attemptedRetentionPct === 'number' && Number.isFinite(r.attemptedRetentionPct),
    );
    const isWireIntercept = allArmRows.some((r) => r.wireInterceptMode);

    // Aggregate true total attempted USD (including failed spend) AND strictly same-task mutually-completed USD for Cost Δ%.
    let totalArmUsdSum = 0;
    let hasTotalArmUsd = false;
    let totalPairArmUsdSum = 0;
    let totalPairBaseUsdSum = 0;
    let hasPairedCost = false;
    for (const r of allArmRows) {
      const bObj = activeBenchmarks[r.bid];
      const modelRecs = (bObj?.records ?? []).filter((x) => String(x.modelId ?? x.model ?? 'default') === modelId);
      if (modelRecs.length > 0) {
        for (const rec of modelRecs) {
          if (rec.arm !== eName) continue;
          const u = knownTaskUsd(rec);
          if (u !== null) {
            totalArmUsdSum += u;
            hasTotalArmUsd = true;
          }
        }
      } else if (typeof r.allAttemptedUsd === 'number' && Number.isFinite(r.allAttemptedUsd)) {
        totalArmUsdSum += r.allAttemptedUsd;
        hasTotalArmUsd = true;
      }
      if (r.pairedCost && r.pairedCost.pairCount > 0) {
        totalPairArmUsdSum += r.pairedCost.pairedArmUsd;
        totalPairBaseUsdSum += r.pairedCost.pairedBaseUsd;
        hasPairedCost = true;
      }
    }
    const totalArmUsdAll = hasTotalArmUsd ? totalArmUsdSum : null;
    const totalPairArmUsd = hasPairedCost ? totalPairArmUsdSum : null;
    const totalPairBaseUsd = hasPairedCost ? totalPairBaseUsdSum : null;
    const totalCostDeltaPct = (totalPairArmUsd !== null && totalPairBaseUsd !== null && totalPairBaseUsd > 0)
      ? Math.round(((totalPairArmUsd - totalPairBaseUsd) / totalPairBaseUsd) * 10000) / 100
      : null;

    // Task-weighted E2E wall clock, task-weighted compaction ms, total steps Δ%,
    // single-step steady weighted geometric mean R (primary), and full-session cumulative Cum R (reference)
    // across ALL non-P0 benchmarks (including Floor 0->1 rescues).
    let e2eTotalMs = 0;
    let e2eTaskCount = 0;
    let pairedArmE2eMs = 0;
    let pairedBaseE2eMs = 0;
    let compMsSum = 0;
    let compMsTaskCount = 0;
    let totalArmSteps = 0;
    let totalBaseSteps = 0;
    let geoLogSum = 0;
    let geoWeightSum = 0;
    let customGeoLogSum = 0;
    let customGeoWeightSum = 0;
    let cumGeoLogSum = 0;
    let cumGeoWeightSum = 0;
    let customCumGeoLogSum = 0;
    let customCumGeoWeightSum = 0;

    for (const r of allArmRows) {
      const bObj = activeBenchmarks[r.bid];
      const recs = (bObj?.records ?? []).filter((x) => String(x.modelId ?? x.model ?? 'default') === modelId);
      const baseMap = new Map(recs.filter((x) => x.arm === 'uncompressed' && x.status === 'completed').map((x) => [String(x.taskId), x]));
      const armRecs = recs.filter((x) => x.arm === eName && x.status === 'completed');

      const rawTrigR = armRecs.filter((x) => x.compactionTriggered && typeof x.compressionRatio === 'number' && Number.isFinite(x.compressionRatio) && x.compressionRatio > 0);
      let benchGeoLog = null;
      if (rawTrigR.length > 0) {
        let bLog = 0;
        for (const x of rawTrigR) {
          const l = Math.log(x.compressionRatio);
          geoLogSum += l;
          geoWeightSum += 1;
          bLog += l;
        }
        benchGeoLog = bLog / rawTrigR.length;
      } else if (typeof r.avgR === 'number' && Number.isFinite(r.avgR) && r.avgR > 0) {
        const w = Math.max(1, r.triggeredCount || r.completedCount || 1);
        benchGeoLog = Math.log(r.avgR);
        geoLogSum += w * benchGeoLog;
        geoWeightSum += w;
      }
      const customW = weighting.mode === 'custom' ? (weighting.weightsByBench[r.bid] ?? 0) : 0;
      if (weighting.mode === 'custom' && customW > 0 && benchGeoLog !== null && Number.isFinite(benchGeoLog)) {
        customGeoLogSum += customW * benchGeoLog;
        customGeoWeightSum += customW;
      }

      // Cumulative full-session R (reference only): paired uncompressed peakWireInputTokens (or self max(cumulativeHistoryTokens, peakMeterTokens)) / wireAfterCompactionInput
      const cumRatios = [];
      for (const x of armRecs) {
        if (!x.compactionTriggered || !(typeof x.wireAfterCompactionInput === 'number' && Number.isFinite(x.wireAfterCompactionInput) && x.wireAfterCompactionInput > 0)) {
          continue;
        }
        const basePeak = baseMap.get(String(x.taskId))?.peakWireInputTokens;
        const selfPeak = Math.max(Number(x.cumulativeHistoryTokens ?? 0), Number(x.peakMeterTokens ?? 0));
        const numer = (typeof basePeak === 'number' && Number.isFinite(basePeak) && basePeak > 0)
          ? basePeak
          : (selfPeak > 0 ? selfPeak : null);
        if (numer !== null && numer > 0) {
          const cRatio = numer / x.wireAfterCompactionInput;
          if (Number.isFinite(cRatio) && cRatio > 0) cumRatios.push(cRatio);
        }
      }
      let benchCumGeoLog = null;
      if (cumRatios.length > 0) {
        let bCum = 0;
        for (const cr of cumRatios) {
          const l = Math.log(cr);
          cumGeoLogSum += l;
          cumGeoWeightSum += 1;
          bCum += l;
        }
        benchCumGeoLog = bCum / cumRatios.length;
      } else if (recs.length === 0) {
        const bMod = bObj?.byModel?.[modelId];
        const basePeakAvg = bMod?.arms?.['uncompressed']?.allSamples?.avgPeakWireInputTokens;
        const armAfterAvg = bMod?.arms?.[eName]?.compactionTriggeredOnly?.avgWireAfterCompactionInput ?? bMod?.arms?.[eName]?.allSamples?.avgWireAfterCompactionInput;
        if (typeof basePeakAvg === 'number' && basePeakAvg > 0 && typeof armAfterAvg === 'number' && armAfterAvg > 0) {
          const w = Math.max(1, r.triggeredCount || r.completedCount || 1);
          benchCumGeoLog = Math.log(basePeakAvg / armAfterAvg);
          cumGeoLogSum += w * benchCumGeoLog;
          cumGeoWeightSum += w;
        }
      }
      if (weighting.mode === 'custom' && customW > 0 && benchCumGeoLog !== null && Number.isFinite(benchCumGeoLog)) {
        customCumGeoLogSum += customW * benchCumGeoLog;
        customCumGeoWeightSum += customW;
      }

      // Task-weighted Compaction Wall ms across ALL non-P0 benchmarks (skipping inline null/0 without timing)
      const isValidCompMs = (x) =>
        typeof x.totalCompactionWallMs === 'number' &&
        Number.isFinite(x.totalCompactionWallMs) &&
        !(Boolean(x.wireInterceptMode) && x.totalCompactionWallMs === 0);
      const trigMsRecs = armRecs.filter((x) => x.compactionTriggered && isValidCompMs(x));
      const allMsRecs = trigMsRecs.length > 0 ? trigMsRecs : armRecs.filter(isValidCompMs);
      if (allMsRecs.length > 0) {
        for (const x of allMsRecs) {
          compMsSum += x.totalCompactionWallMs;
          compMsTaskCount += 1;
        }
      } else if (recs.length === 0 && typeof r.avgCompMs === 'number' && Number.isFinite(r.avgCompMs)) {
        const w = Math.max(1, r.triggeredCount || r.completedCount || 1);
        compMsSum += r.avgCompMs * w;
        compMsTaskCount += w;
      }

      const rawE2eRecs = armRecs.filter((x) => typeof x.endToEndWallMs === 'number' && Number.isFinite(x.endToEndWallMs) && x.endToEndWallMs > 0);
      if (rawE2eRecs.length > 0) {
        for (const x of rawE2eRecs) {
          e2eTotalMs += x.endToEndWallMs;
          e2eTaskCount += 1;
          const b = baseMap.get(String(x.taskId));
          if (b && typeof b.endToEndWallMs === 'number' && Number.isFinite(b.endToEndWallMs) && b.endToEndWallMs > 0) {
            pairedArmE2eMs += x.endToEndWallMs;
            pairedBaseE2eMs += b.endToEndWallMs;
          }
        }
      } else if (typeof r.avgEndToEndWallMs === 'number' && Number.isFinite(r.avgEndToEndWallMs) && r.avgEndToEndWallMs > 0) {
        const w = Math.max(1, r.completedCount || 1);
        e2eTotalMs += r.avgEndToEndWallMs * w;
        e2eTaskCount += w;
        if (typeof r.baseEndToEndWallMs === 'number' && Number.isFinite(r.baseEndToEndWallMs) && r.baseEndToEndWallMs > 0) {
          pairedArmE2eMs += r.avgEndToEndWallMs * w;
          pairedBaseE2eMs += r.baseEndToEndWallMs * w;
        }
      }

      const rawStepPairs = armRecs.filter((x) => {
        const b = baseMap.get(String(x.taskId));
        return typeof x.totalSteps === 'number' && x.totalSteps > 0 && b && typeof b.totalSteps === 'number' && b.totalSteps > 0;
      });
      if (rawStepPairs.length > 0) {
        for (const x of rawStepPairs) {
          const b = baseMap.get(String(x.taskId));
          totalArmSteps += x.totalSteps;
          totalBaseSteps += b.totalSteps;
        }
      } else {
        const bMod = bObj?.byModel?.[modelId];
        const armAvgS = bMod?.arms?.[eName]?.allSamples?.avgSteps;
        const baseAvgS = bMod?.arms?.['uncompressed']?.allSamples?.avgSteps;
        if (typeof armAvgS === 'number' && armAvgS > 0 && typeof baseAvgS === 'number' && baseAvgS > 0) {
          const w = Math.max(1, r.completedCount || 1);
          totalArmSteps += armAvgS * w;
          totalBaseSteps += baseAvgS * w;
        }
      }
    }

    const meanCompMs = compMsTaskCount > 0 ? Math.round((compMsSum / compMsTaskCount) * 100) / 100 : null;
    const meanE2eSec = e2eTaskCount > 0 ? Math.round(((e2eTotalMs / e2eTaskCount) / 1000) * 100) / 100 : null;
    const e2eDeltaPct = pairedBaseE2eMs > 0 ? Math.round(((pairedArmE2eMs - pairedBaseE2eMs) / pairedBaseE2eMs) * 10000) / 100 : null;
    const taskGeoMeanR = geoWeightSum > 0 ? Math.round(Math.exp(geoLogSum / geoWeightSum) * 100) / 100 : null;
    const weightedGeoMeanR = weighting.mode === 'custom'
      ? (customGeoWeightSum > 0 ? Math.round(Math.exp(customGeoLogSum / customGeoWeightSum) * 100) / 100 : taskGeoMeanR)
      : taskGeoMeanR;
    const taskCumGeoMeanR = cumGeoWeightSum > 0 ? Math.round(Math.exp(cumGeoLogSum / cumGeoWeightSum) * 100) / 100 : null;
    const cumulativeGeoMeanR = weighting.mode === 'custom'
      ? (customCumGeoWeightSum > 0 ? Math.round(Math.exp(customCumGeoLogSum / customCumGeoWeightSum) * 100) / 100 : taskCumGeoMeanR)
      : taskCumGeoMeanR;
    const totalStepsDeltaPct = totalBaseSteps > 0
      ? Math.round(((totalArmSteps - totalBaseSteps) / totalBaseSteps) * 10000) / 100
      : meanFinite(armSignalRows, (r) => r.stepsDeltaPct);

    // Task-weighted Ratio-of-Means (Pooled) or Custom-Weighted Ratio-of-Means, plus equal-benchmark Ratio-of-Means (Macro RoM)
    // computed across ALL non-P0 benchmarks (including Floor 0->1 rescues). When `uncompressed` is incomplete on a benchmark,
    // Pooled Acc / Completion cover all attempted tasks, while retention ratios strictly align numerator & denominator to completed baseline taskIds.
    let pooledTaskNum = 0;
    let pooledTaskCount = 0;
    let customNum = 0;
    let customDen = 0;
    let pooledRetArmNum = 0;
    let pooledRetBaseDen = 0;
    let pooledRetWeightSum = 0;
    let customRetArmNum = 0;
    let customRetBaseDen = 0;
    let customRetWeightSum = 0;
    const romArmList = [];
    const romBaseList = [];
    for (const r of allArmRows) {
      const wb = weighting.mode === 'custom' ? (weighting.weightsByBench[r.bid] ?? 0) : 0;
      const scoredCount = r.attemptedCount - (r.coverage?.unresolved ?? 0);
      if (Number.isFinite(r.attemptedAccuracyPct) && scoredCount > 0) {
        pooledTaskNum += scoredCount * r.attemptedAccuracyPct;
        pooledTaskCount += scoredCount;
        if (wb > 0) {
          customNum += wb * r.attemptedAccuracyPct;
          customDen += wb;
        }
      }
      if (
        r.retWeight > 0 &&
        typeof r.retArmAccPct === 'number' && Number.isFinite(r.retArmAccPct) &&
        typeof r.retBaseAccPct === 'number' && Number.isFinite(r.retBaseAccPct)
      ) {
        pooledRetArmNum += r.retWeight * r.retArmAccPct;
        pooledRetBaseDen += r.retWeight * r.retBaseAccPct;
        pooledRetWeightSum += r.retWeight;
        if (wb > 0) {
          customRetArmNum += wb * r.retArmAccPct;
          customRetBaseDen += wb * r.retBaseAccPct;
          customRetWeightSum += wb;
        }
        romArmList.push(r.retArmAccPct);
        romBaseList.push(r.retBaseAccPct);
      }
    }
    const taskPooledAccPct = pooledTaskCount > 0 ? Math.round((pooledTaskNum / pooledTaskCount) * 100) / 100 : null;
    const taskPooledRetentionPct = pooledRetBaseDen > 0
      ? Math.round((pooledRetArmNum / pooledRetBaseDen) * 10000) / 100
      : null;
    const pooledAttemptedAccPct = weighting.mode === 'custom'
      ? (customDen > 0 ? Math.round((customNum / customDen) * 100) / 100 : null)
      : taskPooledAccPct;
    const pooledAttemptedRetentionPct = weighting.mode === 'custom'
      ? (customRetBaseDen > 0 ? Math.round((customRetArmNum / customRetBaseDen) * 10000) / 100 : null)
      : taskPooledRetentionPct;
    const taskPooledDeltaPp = pooledRetWeightSum > 0
      ? Math.round(((pooledRetArmNum - pooledRetBaseDen) / pooledRetWeightSum) * 100) / 100
      : null;
    const customPooledDeltaPp = customRetWeightSum > 0
      ? Math.round(((customRetArmNum - customRetBaseDen) / customRetWeightSum) * 100) / 100
      : taskPooledDeltaPp;
    const pooledDeltaPp = weighting.mode === 'custom' ? customPooledDeltaPp : taskPooledDeltaPp;
    const romArmMean = meanFinite(romArmList, (v) => v);
    const romBaseMean = meanFinite(romBaseList, (v) => v);
    const macroRatioOfMeansPct = (romArmMean !== null && romBaseMean !== null && romBaseMean > 0)
      ? Math.round((romArmMean / romBaseMean) * 10000) / 100
      : null;

    // Aggregate average post-compaction upstream tokens (non-P0), budget drift, and strict-window rejection rate.
    let afterTokSum = 0;
    let afterTokCount = 0;
    let afterRatioSum = 0;
    let afterRatioCount = 0;
    let sigCheckedCount = 0;
    let sigDriftCount = 0;
    let nonP0TotalTasks = 0;
    let windowRejectCount = 0;
    let strictLimitSum = 0;
    let strictLimitCount = 0;
    const signalBidSet = new Set(armSignalRows.map((r) => r.bid));

    for (const r of allArmRows) {
      const bObj = activeBenchmarks[r.bid];
      const modelRecs = (bObj?.records ?? []).filter((rec) => String(rec.modelId ?? rec.model ?? 'default') === modelId);
      const allArmRecs = modelRecs.filter((rec) => rec.arm === eName);
      const armRecs = allArmRecs.filter((rec) => rec.status === 'completed');
      const peerCompactingRecs = modelRecs.filter((rec) => rec.arm !== 'uncompressed');
      for (const rec of allArmRecs) {
        nonP0TotalTasks += 1;
        if (isHardWindowRejectedRecord(rec)) windowRejectCount += 1;
        const swLimit = inferStrictWindowLimit(rec, peerCompactingRecs);
        if (swLimit !== null) {
          strictLimitSum += swLimit;
          strictLimitCount += 1;
        }
      }
      let benchRecsWithAfter = 0;
      for (const rec of armRecs) {
        if (rec.compactionTriggered && typeof rec.wireAfterCompactionInput === 'number' && Number.isFinite(rec.wireAfterCompactionInput)) {
          afterTokSum += rec.wireAfterCompactionInput;
          afterTokCount += 1;
          benchRecsWithAfter += 1;
          if (Number(rec.alignedThresholdTokens) > 0 && signalBidSet.has(r.bid)) {
            afterRatioSum += rec.wireAfterCompactionInput / rec.alignedThresholdTokens;
            afterRatioCount += 1;
          }
        }
        if (signalBidSet.has(r.bid) && Number(rec.alignedThresholdTokens) > 0) {
          sigCheckedCount += 1;
          if (hasPostCompactionBudgetDrift(rec)) sigDriftCount += 1;
        }
      }
      if (benchRecsWithAfter === 0) {
        const bMod = bObj?.byModel?.[modelId]?.arms?.[eName];
        const fallbackAfter = bMod?.compactionTriggeredOnly?.avgWireAfterCompactionInput ?? bMod?.allSamples?.avgWireAfterCompactionInput;
        if (typeof fallbackAfter === 'number' && Number.isFinite(fallbackAfter) && fallbackAfter > 0) {
          const w = Math.max(1, r.triggeredCount || r.completedCount || 1);
          afterTokSum += fallbackAfter * w;
          afterTokCount += w;
        }
      }
    }

    const avgAfterTokens = afterTokCount > 0 ? Math.round(afterTokSum / afterTokCount) : null;
    const avgAfterToThresholdRatio = afterRatioCount > 0 ? Math.round((afterRatioSum / afterRatioCount) * 1000) / 1000 : null;
    const budgetCompliancePct = sigCheckedCount > 0
      ? Math.round(((sigCheckedCount - sigDriftCount) / sigCheckedCount) * 10000) / 100
      : null;
    const isBudgetDrift = Boolean(
      (sigCheckedCount > 0 && (sigDriftCount / sigCheckedCount) > 0.25) ||
      (avgAfterToThresholdRatio !== null && avgAfterToThresholdRatio > 1.15),
    );
    const windowRejectRatePct = nonP0TotalTasks > 0
      ? Math.round((windowRejectCount / nonP0TotalTasks) * 10000) / 100
      : 0;
    const avgStrictWindowLimit = strictLimitCount > 0 ? Math.round(strictLimitSum / strictLimitCount) : null;
    const windowIncompatible = Boolean(
      nonP0TotalTasks > 0 &&
      (windowRejectCount / nonP0TotalTasks) > 0.5 &&
      avgStrictWindowLimit !== null &&
      avgStrictWindowLimit <= 40000,
    );

    return {
      armName: eName,
      diagnostics,
      expectedTasks: allArmRows.reduce((n, r) => n + (r.coverage?.expected ?? r.attemptedCount), 0),
      missingTasks: allArmRows.reduce((n, r) => n + (r.coverage?.missing.length ?? 0), 0),
      unresolvedTasks: allArmRows.reduce((n, r) => n + (r.coverage?.unresolved ?? 0), 0),
      incompleteEvidence: allArmRows.some(r => r.incompleteEvidence),
      weightingMode: weighting.mode,
      totalBenches: allArmRows.length,
      signalBenches: armSignalRows.length,
      wireInterceptMode: isWireIntercept,
      meanCompletionPct: meanFinite(allArmRows, (r) => r.completionRatePct),
      pooledAttemptedAccPct,
      pooledAttemptedRetentionPct,
      taskPooledAccPct,
      taskPooledRetentionPct,
      macroRatioOfMeansPct,
      pooledAccPct: pooledAttemptedAccPct,
      pooledRetentionPct: pooledAttemptedRetentionPct,
      macroRomPct: macroRatioOfMeansPct,
      meanAttemptedAccPct: meanFinite(allArmRows, (r) => r.attemptedAccuracyPct),
      meanMacroPct: meanFinite(pairedMacroRows, (r) => r.paired.macroRetentionPct),
      meanAttemptedRetentionPct: meanFinite(attemptedSignalRows, (r) => r.attemptedRetentionPct),
      pooledDeltaPp,
      meanDeltaPp: pooledDeltaPp,
      weightedGeoMeanR,
      meanR: weightedGeoMeanR,
      cumulativeGeoMeanR,
      avgAfterTokens,
      avgAfterToThresholdRatio,
      budgetCheckedCount: sigCheckedCount,
      budgetDriftCount: sigDriftCount,
      budgetCompliancePct,
      isBudgetDrift,
      windowIncompatible,
      windowRejectCount,
      windowRejectRatePct,
      avgStrictWindowLimit,
      meanCompMs,
      meanE2eSec,
      e2eDeltaPct,
      totalArmUsd: totalArmUsdAll !== null ? Math.round(totalArmUsdAll * 10000) / 10000 : null,
      totalPairedArmUsd: totalPairArmUsd !== null ? Math.round(totalPairArmUsd * 10000) / 10000 : null,
      totalPairedBaseUsd: totalPairBaseUsd !== null ? Math.round(totalPairBaseUsd * 10000) / 10000 : null,
      totalBaseUsd: totalPairBaseUsd !== null ? Math.round(totalPairBaseUsd * 10000) / 10000 : null,
      totalCostDeltaPct,
      meanCostDeltaPct: totalCostDeltaPct,
      totalStepsDeltaPct,
      meanStepsDeltaPct: totalStepsDeltaPct,
    };
  });

  const maxTotalBenches = Math.max(0, ...preAggRows.map((r) => r.totalBenches));
  const maxSignalBenches = Math.max(0, ...preAggRows.map((r) => r.signalBenches));
  const rawAggRows = preAggRows.map((r) => ({
    ...r,
    isPartial: r.incompleteEvidence || r.totalBenches < Math.max(maxTotalBenches, activeBenchMetaMap.size) ||
      r.signalBenches < maxSignalBenches || targetBenchIds.some(bid => bid !== 'P0' && activeBenchmarks[bid]?.integrity?.malformedLines),
  }));

  const rankedLeaderboard = computeParetoFrontier(rawAggRows);
  let vsDshBasic = null;
  if (!noDsh) {
    const subsetBenchmarks = {};
    for (const bid of targetBenchIds) {
      if (activeBenchmarks[bid]) subsetBenchmarks[bid] = activeBenchmarks[bid];
    }
    vsDshBasic = computeHeadToHeadVsBaseline(subsetBenchmarks, modelId, { baselineArm: 'dsh-basic', excludeBenchIds: ['P0'] });
  }
  const index = indexArms(taskRows);
  const comparisons = {
    quality: qualityStability(index, rankedLeaderboard, weighting),
    qualityViews: leaderboardViews(index, rankedLeaderboard, weighting),
    costs: spendComparisons(index, rankedLeaderboard),
  };
  if (paper) comparisons.paperBoard = paperBoard(comparisons.qualityViews, paper);
  comparisons.decision = decisionSummary(rankedLeaderboard, comparisons, index, activeBenchmarks, weighting);
  const coverage = externalCoverage(taskRows);
  if (coverage.length) comparisons.externalCoverage = coverage;
  const referenceRows = [...refs.values()];
  if (referenceRows.some(r => r.localResources)) {
    comparisons.baselineResources = longSessionDiagnostics(referenceRows,refs).resources;
  }
  return { rankedLeaderboard, floorRows, vsDshBasic, weighting, baselineIncomplete, comparisons };
}

function appendDecisions(md, data, isZh) {
  if (!data.rows.length) return;
  const line = values => '| ' + values.map(v => String(v).replaceAll('&','&amp;').replaceAll('<','&lt;')
    .replaceAll('|','&#124;').replace(/[\r\n]/g,' ')).join(' | ') + ' |';
  md.push(evidenceLine(data,isZh),'');
  for (const t of decisionTables(data,isZh)) {
    if (!t.values.length) { md.push('#### '+t.title,'',t.note,''); continue; }
    md.push('#### '+t.title,'',line(t.columns),line(t.columns.map(() => '---')),...t.values.map(line),'',t.note,'');
  }
}

function appendComparisons(md, aggregate, isZh) {
  const cells = row => '| ' + row.map(value => String(value).replaceAll('|', '\\|').replace(/[\r\n]/g, ' ')).join(' | ') + ' |';
  for (const table of comparisonTables(aggregate.comparisons, aggregate.rankedLeaderboard, isZh)) {
    md.push('', '#### ' + table.title, '', table.note, '', cells(table.columns), cells(table.columns.map(() => '---')),
      ...table.values.map(cells), '');
  }
}

function armLedgerTotals(ids, benchmarks, modelId, arm) {
  const entries = ids.filter(id => id !== 'P0')
    .map(id => benchmarks[id]?.billing?.byModel?.[modelId]?.byArm?.[arm]).filter(Boolean);
  if (!entries.length) return null;
  const sum = key => entries.reduce((n, e) => n + (e[key] ?? 0), 0);
  return {
    requests: sum('requests'), retries: sum('retries'), missingUsage: sum('missingUsage'),
    unpricedRequests: sum('unpricedRequests'), cacheReported: sum('cacheReported'),
    knownUsd: entries.some(e => Number.isFinite(e.usd)) ? Math.round(sum('usd') * 1e7) / 1e7 : null,
  };
}

function appendDiagnostics(md, rows, isZh) {
  if (!rows.length) return;
  md.push('', isZh ? '#### 任务连续性与整场消耗' : '#### Continuity and whole-task usage', '');
  md.push(isZh
    ? '| 方案 | 配对质量 Δ pp [95% 区间] | 配对数 | 触发 / 完成 | 溢出或拒收 | 到达 1/3/5/10 次 | 整场输入节省 (配对数) | 前台压缩 P50/P95 ms | 端到端 P50/P95 ms | 缓存实报 / 请求 | 未计价请求 |'
    : '| Arm | Paired quality Δ pp [95% CI] | Pairs | Triggered / completed | Overflow or reject | Reached 1/3/5/10 | Input saved (pairs) | Foreground P50/P95 ms | E2E P50/P95 ms | Cache reported / requests | Unpriced requests |');
  md.push('|---|---|---:|---:|---:|---|---|---|---|---|---:|');
  const latency = v => v.n ? `${v.p50}/${v.p95}` : '—';
  for (const { armName, diagnostics: d } of rows) {
    const q = d.pairedQuality;
    const ci = q.ci95Pp ? '[' + q.ci95Pp.join(', ') + ']' : '—';
    const cache = d.requests ? `${d.cacheReported}/${d.requests}` : '—';
    md.push(`| \`${armName}\` | ${fmtSignedMetric(q.deltaPp)} ${ci} | ${q.tasks} | ${d.triggered}/${d.completed} | ${d.overflowTasks} | ${d.depth.map(v => v.reached).join('/')} | ${fmtNum(d.pairedInputSavingsPct, '%')} (${d.pairedInputTasks}) | ${latency(d.foregroundCompactionMs)} | ${latency(d.endToEndMs)} | ${cache} | ${d.requests ? d.unpriced : '—'} |`);
  }
  md.push('', isZh
    ? '质量差按未压缩基线已完成的同题计算，失败计零，缺测与未决排除。按题库分层重采样 2,000 次，整链与同题多次试验成组，区间无变化时留空。此项固定按任务计权。整场输入只比较双方完成且有用量的任务。到达次数按压缩快照统计，不能推断各代质量。请求列取每题用于评分的那次尝试，全局账单另含重跑及评委。'
    : 'Quality uses task counts versus completed uncompressed pairs. Failures score zero. Missing or unresolved pairs are excluded. The 2,000 stratified bootstrap draws group chains and repeated trials. Degenerate intervals are omitted. Input savings require both tasks completed with usage. Snapshot reach does not measure quality at that depth. Requests cover selected task attempts. Global billing also includes reruns and judges.', '');
  if (rows.some(r => r.diagnostics.cacheRecovery.generations)) {
    md.push(isZh ? '压后累计费用中位数（美元）与有效代数。恢复以压前上一正常对话轮的正缓存读取率为参照，缺报或观察截止时仍未恢复的样本单列。' :
      'Median cumulative post-compaction USD and priced generations. Recovery refers to the previous ordinary turn’s positive cache read percentage. Missing or incomplete follow-up is censored.', '',
      isZh ? '| 方案 | 恢复轮次 P50/P95 | 已恢复 / 有参照 | 第 1 轮 | 第 3 轮 | 第 5 轮 | 第 10 轮 |' :
        '| Arm | Recovery turn P50/P95 | Recovered / reference | Turn 1 | Turn 3 | Turn 5 | Turn 10 |',
      '|---|---|---|---|---|---|---|');
    for (const { armName, diagnostics: d } of rows) {
      const c = d.cacheRecovery;
      const costs = c.postCost.map(({ cumulativePostUsd: v }) => v.n ? v.p50.toFixed(7) + ' (n=' + v.n + ')' : '—');
      md.push('| ' + armName + ' | ' + latency(c.recoveryTurns) + ' | ' + c.recoveryTurns.n + '/' + c.positiveReference + ' | ' + costs.join(' | ') + ' |');
    }
    md.push('');
  }
  if (rows.some(r => r.diagnostics.ledger)) {
    md.push(isZh ? '同模型与方案的非 P0 请求账本，含重跑和无结果请求。与任务费用存在重叠，请勿相加。' :
      'Non-P0 ledger by model and arm, including reruns and orphan requests. This overlaps task costs.', '',
      isZh ? '| 方案 | 请求 | 网关重试 | 缺少用量 | 未计价 | 缓存实报 | 已知费用 USD |' :
        '| Arm | Requests | Gateway retries | Missing usage | Unpriced | Cache reported | Known USD |',
      '|---|---|---|---|---|---|---|');
    for (const { armName, diagnostics: d } of rows) {
      const l = d.ledger;
      if (l) md.push(`| ${armName} | ${l.requests} | ${l.retries} | ${l.missingUsage} | ${l.unpricedRequests} | ${l.cacheReported} | ${l.knownUsd ?? '—'} |`);
    }
    md.push('');
  }
  if (rows.some(r => r.diagnostics.depth.some(v => v.probes))) {
    md.push(isZh ? 'B04 同代作答正确率与探针数' : 'B04 accuracy and probe count within one generation', '',
      '| B04 | 1 | 3 | 5 | 10 |', '|---|---|---|---|---|');
    for (const { armName, diagnostics: d } of rows) {
      md.push('| ' + armName + ' | ' + d.depth.map(v => v.probes ? fmtNum(v.accuracyPct, '%') + ' (n=' + v.probes + ')' : '—').join(' | ') + ' |');
    }
    md.push('');
  }
}

function appendLeaderboardTable(md, rows, lang = 'en', weighting = null) {
  const isCustomWeight = weighting?.mode === 'custom';
  if (lang === 'zh') {
    const accHdr = isCustomWeight ? '自定义加权均分 %' : '任务池化均分 %';
    const retHdr = isCustomWeight ? '自定义加权保持 %' : '任务池化保持 %';
    md.push(`| 排名 | 压缩方案 | 帕累托 | 有效题库 | 平均完成率 % | ${accHdr} | ${retHdr} | 等题库比值 % | 平均绝对分 % | 池化 Δ pp | 加权几何 R (×) | 累计 R (×) | 平均压后 Tok | 平均压缩耗时 | 平均端到端 (s) | 端到端 Δ% | 总费用 (USD) | 总费用 Δ% | 总步数 Δ% |`);
  } else {
    const accHdr = isCustomWeight ? 'Weighted Acc %' : 'Pooled Acc %';
    const retHdr = isCustomWeight ? 'Weighted Ret. %' : 'Pooled Ret. %';
    md.push(`| Rank | Engine | Pareto | Signal Benches | Mean Completion % | ${accHdr} | ${retHdr} | Macro RoM % | Mean Att. Acc % | Pooled Δ pp | GeoMean R (×) | Cum R (×) | Avg After Tok | Mean Comp ms | Mean E2E (s) | E2E Δ% | Total USD | Total Cost Δ% | Total Steps Δ% |`);
  }
  md.push('|---:|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|');
  for (const row of rows) {
    const paretoCell = row.isPartial
      ? (lang === 'zh' ? '— (残缺)' : '— (Partial)')
      : row.windowIncompatible
        ? (lang === 'zh' ? '— [不适配紧凑硬窗]' : '— [Window-Incompatible]')
        : row.isBudgetDrift
          ? (lang === 'zh' ? '— [预算漂移]' : '— [Budget-Drift]')
          : row.isSubUsable
            ? (lang === 'zh' ? (row.frontierRoleZh ?? '— [低于可用线]') : (row.frontierRole ?? '— [Sub-Usable]'))
            : (row.paretoOptimal ? (lang === 'zh' ? (row.frontierRoleZh ?? row.frontierRole ?? '★ Frontier') : (row.frontierRole ?? '★ Frontier')) : '—');
    const compMsCell = row.wireInterceptMode && row.meanCompMs === null ? 'N/A (inline)' : fmtNum(row.meanCompMs, ' ms', 0);
    const costDelta = row.totalCostDeltaPct !== undefined ? row.totalCostDeltaPct : row.meanCostDeltaPct;
    const stepsDelta = row.totalStepsDeltaPct !== undefined ? row.totalStepsDeltaPct : row.meanStepsDeltaPct;
    const winBadge = row.windowIncompatible
      ? (lang === 'zh' ? ' `[不适配紧凑硬窗]`' : ' `[Window-Incompatible]`')
      : '';
    const subBadge = row.isSubUsable
      ? (lang === 'zh' ? ' `[低于可用线]`' : ' `[Sub-Usable]`')
      : '';
    const armBadges = `${row.isPartial ? ' `[Partial]`' : ''}${winBadge}${row.isBudgetDrift ? ' `[Budget-Drift]`' : ''}${subBadge}`;
    md.push(
      `| ${row.rank ?? '—'} | \`${row.armName}\`${armBadges} | ${paretoCell} | ${row.signalBenches} | ` +
      `${fmtNum(row.meanCompletionPct, '%')} | ${fmtNum(row.pooledAttemptedAccPct ?? row.pooledAccPct, '%')} | ${fmtNum(row.pooledAttemptedRetentionPct ?? row.pooledRetentionPct, '%')} | ${fmtNum(row.macroRatioOfMeansPct ?? row.macroRomPct, '%')} | ` +
      `${fmtNum(row.meanAttemptedAccPct, '%')} | ${fmtDeltaPp(row.pooledDeltaPp ?? row.meanDeltaPp)} | ` +
      `${fmtNum(row.weightedGeoMeanR ?? row.meanR, '×')} | ${fmtNum(row.cumulativeGeoMeanR, '×')} | ${fmtCompactTok(row.avgAfterTokens)} | ${compMsCell} | ` +
      `${fmtNum(row.meanE2eSec, ' s', 1)} | ${fmtSignedPct(row.e2eDeltaPct)} | ` +
      `${fmtTotalUsdCell(row.totalArmUsd)} | ${fmtSignedPct(costDelta)} | ${fmtSignedPct(stepsDelta)} |`,
    );
  }
  md.push('');
}

function appendHeadToHeadTable(md, h2h, lang = 'en') {
  if (lang === 'zh') {
    md.push('| 竞品方案 | 配对题库 (任务) | 题库 胜-平-负 | 单题 胜-平-负 | 准确率差值 | 压缩率差值 | 压缩耗时差 | 端到端耗时差 (s / %) | 缓存命中差值 | 总费用差 / 步数差 |');
  } else {
    md.push('| Competitor | Paired Benches (Tasks) | Bench W-T-L | Task W-T-L | Δ Acc (pp) | Δ R (×) | Δ Comp (ms) | Δ E2E (s / %) | Δ Cache (pp) | Total Cost Δ% / Steps Δ% |');
  }
  md.push('|---|---:|---|---|---:|---:|---|---|---:|---|');
  for (const c of h2h.competitors) {
    const bRec = `${c.benchRecord.win}W-${c.benchRecord.tie}T-${c.benchRecord.loss}L`;
    const tRec = `${c.taskRecord.win}W-${c.taskRecord.tie}T-${c.taskRecord.loss}L`;
    const costStr = fmtSignedMetric(c.deltas.costDeltaPct, '%', 1);
    const stepsStr = fmtSignedMetric(c.deltas.stepsDeltaPct, '%', 1);
    const compDeltaStr = c.wireInterceptMode && c.deltas.compactionWallMs === null
      ? 'N/A (inline)'
      : fmtSignedMetric(c.deltas.compactionWallMs, ' ms', 0);
    const e2eDeltaStr = (c.deltas.e2eDeltaSec === null || c.deltas.e2eDeltaSec === undefined) && (c.deltas.e2eDeltaPct === null || c.deltas.e2eDeltaPct === undefined)
      ? '—'
      : `${fmtSignedMetric(c.deltas.e2eDeltaSec, ' s', 1)} (${fmtSignedMetric(c.deltas.e2eDeltaPct, '%', 1)})`;
    md.push(
      `| \`${c.armName}\` | ${c.pairedBenchCount} (${c.pairedTaskCount}) | ${bRec} | ${tRec} | ` +
      `${fmtSignedMetric(c.deltas.accuracyPp, ' pp', 2)} | ${fmtSignedMetric(c.deltas.compressionRatioX, '×', 2)} | ` +
      `${compDeltaStr} | ${e2eDeltaStr} | ${fmtSignedMetric(c.deltas.cacheHitPp, ' pp', 2)} | ` +
      `${costStr} / ${stepsStr} |`,
    );
  }
  md.push('');
}

function formatPluginToolsSummary(arm) {
  const src = (arm.compactionTriggeredOnly && arm.triggeredCount > 0) ? arm.compactionTriggeredOnly : arm.allSamples;
  const stats = src && typeof src.pluginToolCallsSum === 'number'
    ? { totalCalls: src.pluginToolCallsSum, hits: src.pluginToolHitsSum ?? 0, byTool: src.pluginToolsByName ?? {} }
    : extractPluginToolStats(src);
  if (!stats.totalCalls) return '0';
  const top = Object.entries(stats.byTool)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 2)
    .map(([k, v]) => `${k}:${v}`)
    .join(', ');
  return `${stats.totalCalls} (${stats.hits} hits${top ? `; ${top}` : ''})`;
}

/**
 * Generate `summary.json`, `report.md`, static `charts/*.svg`, and offline interactive `report.html`.
 * Strictly aborts if ANY of the 3 mandatory Metrics v2 invariants fail (`1e-6` tolerance).
 */
export function generateReport({
  outDir,
  benchmarks,
  runConfig = null,
  billingSummary = null,
  samplingMap = {},
  noDsh = Boolean(runConfig?.noDsh),
  officialOnly = false,
  charts = true,
  lang = runConfig?.lang ?? 'en',
  weights = null,
  title = null,
}) {
  const normLang = String(lang ?? 'en').toLowerCase() === 'zh' ? 'zh' : 'en';
  const isZh = normLang === 'zh';
  const weightsSpec = parseWeightsSpec(weights ?? runConfig?.weights ?? null);
  const variants = new Set(Object.values(benchmarks).flatMap(b => (b.records ?? []).map(r =>
    JSON.stringify([Boolean(r.depthProbes), Boolean(r.noRecall)]))));
  if (variants.size > 1) throw new Error('DIAGNOSTIC_MIX: report depth and recall variants separately.');
  const [depthProbes, noRecall] = variants.size ? JSON.parse([...variants][0]) : [runConfig?.depthProbes, runConfig?.noRecall];
  const paper = runConfig?.paperIdentity;
  const track = [paper && (isZh ? '混编卷' : 'Mixed paper'), depthProbes && (isZh ? '独立代次诊断' : 'Detached depth probes'),
    noRecall && (isZh ? '禁用历史工具' : 'History tools disabled')].filter(Boolean);
  const reportTitle = [title ?? (isZh ? 'Agent 上下文压缩评测报告' : 'Agent Compaction Benchmark Report'), ...track].join(' · ');
  const rawBenchIds = Object.keys(benchmarks);
  const benchIds = officialOnly
    ? rawBenchIds.filter((bid) => (benchmarks[bid]?.origin ?? defaultOriginForBench(bid)) !== 'synthetic')
    : rawBenchIds;
  const activeBenchmarks = {};
  for (const bid of benchIds) {
    activeBenchmarks[bid] = {
      ...benchmarks[bid],
      samplingMeta: benchmarks[bid]?.samplingMeta ?? samplingMap[bid],
      origin: benchmarks[bid]?.origin ?? defaultOriginForBench(bid),
    };
  }
  const officialBenchIds = benchIds.filter((bid) => activeBenchmarks[bid].origin !== 'synthetic');
  const syntheticNonP0Ids = benchIds.filter((bid) => bid !== 'P0' && activeBenchmarks[bid].origin === 'synthetic');
  const excludedExtraArms = [...new Set(benchIds.flatMap((bid) => activeBenchmarks[bid].excludedExtraArms ?? []))].sort();
  const assertionEntries = [];
  for (const bid of benchIds) {
    const b = benchmarks[bid];
    for (const [modelId, m] of Object.entries(b.byModel ?? {})) {
      for (const [armName, arm] of Object.entries(m.arms ?? {})) {
        for (const [sliceName, slice] of [
          ['all', arm.allSamples],
          ['trig', arm.compactionTriggeredOnly],
        ]) {
          if (slice && slice.pairedCount > 0) {
            assertionEntries.push({
              label: `${bid}/${modelId}/${armName}/${sliceName}`,
              pairedCount: slice.pairedCount,
              pairedBaseAccRaw: slice._raw?.pairedBaseAccRaw,
              pairedArmAccRaw: slice._raw?.pairedArmAccRaw,
              macroRetentionPct: slice.macroRetentionPct,
            });
          }
        }
      }
    }
  }

  const assertionCount = assertMacroRetentionInvariants(assertionEntries);
  console.log(`[SELF-CHECK PASS] Verified ${assertionCount} paired combinations (0 invariant violations).`);

  const modelIds = [...new Set(benchIds.flatMap((bid) => Object.keys(activeBenchmarks[bid].byModel ?? {})))];
  const leaderboardByModel = {};
  const comparisonsByModel = {};
  const comparisonsOfficialByModel = {};
  const vsDshBasicByModel = {};
  const leaderboardOfficialByModel = {};
  const vsDshBasicOfficialByModel = {};
  const chartPathsByModel = {};
  const modelsDataForHtml = {};

  const cacheRoutingNoiseByModel = {};
  const noiseBenchIds = benchIds.filter((bid) => bid !== 'P0').length > 0
    ? benchIds.filter((bid) => bid !== 'P0')
    : benchIds;
  for (const modelId of modelIds) {
    const r2Vals = noiseBenchIds
      .map((bid) => activeBenchmarks[bid].byModel?.[modelId]?.arms?.['uncompressed']?.allSamples?.avgR2ToR6SteadyPct)
      .filter((v) => typeof v === 'number' && Number.isFinite(v));
    const uncompressedMeanR2ToR6Pct = r2Vals.length > 0
      ? Math.round((r2Vals.reduce((s, v) => s + v, 0) / r2Vals.length) * 100) / 100
      : null;
    cacheRoutingNoiseByModel[modelId] = {
      detected: uncompressedMeanR2ToR6Pct !== null && uncompressedMeanR2ToR6Pct < 50,
      uncompressedMeanR2ToR6Pct,
      thresholdPct: 50,
    };
  }
  const cacheRoutingNoise = Object.values(cacheRoutingNoiseByModel).some((x) => x.detected);

  const baselineIncompleteByModel = {};
  for (const modelId of modelIds) {
    const items = [];
    for (const bid of benchIds) {
      if (bid === 'P0') continue;
      if (!activeBenchmarks[bid]?.byModel?.[modelId]) continue;
      const info = computeBaselineCompletionInfo(activeBenchmarks[bid], modelId);
      if (info.isIncomplete) {
        items.push({
          benchId: bid,
          completedCount: info.completedCount,
          attemptedCount: info.attemptedCount,
        });
      }
    }
    baselineIncompleteByModel[modelId] = items;
  }
  const baselineIncomplete = Object.values(baselineIncompleteByModel).some((items) => items.length > 0);

  const hasNoTriggerDrift = (r) => Boolean(
    r.details?.noTriggerDiagnostic ||
    (
      r.status === 'completed' &&
      r.arm !== 'uncompressed' &&
      !r.compactionTriggered &&
      r.alignedThresholdTokens > 0 &&
      r.peakWireInputTokens >= Math.ceil(r.alignedThresholdTokens * 1.25)
    ),
  );
  // Public reports only need identifiers, counters and the derived drift notes.
  // Keep raw errors, tool output and per-request details in the local records.
  const alertFields = ({ modelId, arm, taskId, status, passed, total, protocolErrorCount, auditRejectCount }) =>
    ({ modelId, arm, taskId, status, passed, total, protocolErrorCount, auditRejectCount });
  const anomalies = benchIds.flatMap((bid) =>
    (activeBenchmarks[bid].records ?? [])
      .filter((r) => r.status !== 'completed' || (r.protocolErrorCount ?? 0) > 0 || hasNoTriggerDrift(r) || hasPostCompactionBudgetDrift(r) || hasWindowOverflow(r))
      .map((r) => {
        const drift = hasNoTriggerDrift(r);
        const budgetDrift = !drift && hasPostCompactionBudgetDrift(r);
        const windowOverflow = hasWindowOverflow(r);
        const primaryOverflow = !drift && !budgetDrift && windowOverflow;
        const code = r.errorCode ?? (
          drift
            ? 'NO_TRIGGER_DRIFT'
            : budgetDrift
              ? 'POST_COMPACTION_BUDGET_DRIFT'
              : primaryOverflow
                ? 'WINDOW_OVERFLOW'
                : ((r.protocolErrorCount ?? 0) > 0
                    ? 'PROTOCOL_ERROR'
                    : (r.status === 'budget-capped' ? 'BUDGET_HARD_STOP' : 'FAILED'))
        );
        const driftNote = drift
          ? `NO_TRIGGER_DRIFT (peakWire=${r.peakWireInputTokens ?? r.details?.noTriggerDiagnostic?.peakWireInputTokens ?? '?'} vs thr=${r.alignedThresholdTokens ?? r.details?.noTriggerDiagnostic?.alignedThresholdTokens ?? '?'})`
          : '';
        const bdDiag = r.postCompactionBudgetDrift ?? r.details?.postCompactionBudgetDrift;
        const budgetDriftNote = budgetDrift
          ? `POST_COMPACTION_BUDGET_DRIFT (after=${r.wireAfterCompactionInput ?? bdDiag?.wireAfterCompactionInput ?? '—'}, peakWire=${r.peakWireInputTokens ?? bdDiag?.peakWireInputTokens ?? '?'} vs thr=${r.alignedThresholdTokens ?? bdDiag?.alignedThresholdTokens ?? '?'})`
          : '';
        const overflowNote = windowOverflow
          ? `WINDOW_OVERFLOW (count=${r.windowOverflowCount}, peakWire=${r.peakWireInputTokens ?? '?'} vs strictLimit=${r.strictWindowLimit ?? '?'})`
          : '';
        return {
          ...alertFields(r),
          _bid: bid,
          _drift: drift,
          _budgetDrift: budgetDrift,
          _windowOverflow: windowOverflow,
          benchId: bid,
          code,
          note: [driftNote, budgetDriftNote, overflowNote].filter(Boolean).join(' — '),
        };
      }),
  );

  const auditRetries = benchIds.flatMap((bid) =>
    (activeBenchmarks[bid].records ?? [])
      .filter((r) => r.status === 'completed' && !hasNoTriggerDrift(r) && !hasPostCompactionBudgetDrift(r) && !hasWindowOverflow(r) && (r.protocolErrorCount ?? 0) === 0 && (r.auditRejectCount ?? 0) > 0)
      .map((r) => ({
        ...alertFields(r),
        _bid: bid,
        benchId: bid,
        code: 'AUDIT_RETRY',
        note: `internal self-audit retries=${r.auditRejectCount}`,
      })),
  );

  const primaryModelId = modelIds[0] ?? null;
  const suiteBenchMeta = [];
  for (const bid of benchIds) {
    if (bid === 'P0') continue;
    const mObj = primaryModelId ? activeBenchmarks[bid].byModel?.[primaryModelId] : null;
    const baseAtt = mObj?.arms?.['uncompressed']?.attemptedCount ?? 0;
    const maxArmAtt = mObj ? Math.max(0, ...Object.values(mObj.arms ?? {}).map((a) => Number(a?.attemptedCount ?? 0))) : 0;
    const fallbackTasks = [...new Set((activeBenchmarks[bid].records ?? []).map((r) => String(r.taskId)))].length;
    const att = baseAtt > 0 ? baseAtt : (maxArmAtt > 0 ? maxArmAtt : fallbackTasks);
    if (att > 0) suiteBenchMeta.push({ benchId: bid, attemptedCount: att });
  }
  const reportWeighting = resolveBenchmarkWeights(weightsSpec, suiteBenchMeta);
  const serializeWeighting = (w) => w ? {
    mode: w.mode,
    kind: w.kind,
    raw: w.raw,
    normalizedByBench: w.normalizedByBench,
    rawExpr: w.rawExpr ?? null,
    effExpr: w.effExpr ?? '',
    disclosureEn: w.disclosureEn,
    disclosureZh: w.disclosureZh,
  } : null;

  const generatedIso = new Date().toISOString();
  const metaLine = isZh
    ? `> 生成时间: ${generatedIso} | 前置自检: **\`[SELF-CHECK PASS]\` (${assertionCount} 项配对断言全部通过)** | 档位: \`${runConfig?.profile ?? 'replay'}\` | 推理强度: \`${runConfig?.reasoningEffort ?? 'n/a'}\` | 并发: \`${runConfig?.concurrency ?? 'n/a'}\` | 计分权重: \`${reportWeighting.disclosureZh}\`${noDsh ? ' | 模式: `--no-dsh (纯算法)`' : ''}${officialOnly ? ' | 口径: `仅公开官方题 (Official-Only)`' : ''}`
    : `> Generated: ${generatedIso} | Self-Check: **\`[SELF-CHECK PASS]\` (${assertionCount} paired assertions passed)** | Profile: \`${runConfig?.profile ?? 'replay'}\` | Reasoning Effort: \`${runConfig?.reasoningEffort ?? 'n/a'}\` | Concurrency: \`${runConfig?.concurrency ?? 'n/a'}\` | Weighting: \`${reportWeighting.disclosureEn}\`${noDsh ? ' | Mode: `--no-dsh (pure-algorithm)`' : ''}${officialOnly ? ' | Scope: `Official-Only (excl. synthetic)`' : ''}`;
  const md = [];
  md.push(`# ${reportTitle}`);
  md.push('');
  md.push(metaLine);
  if (paper) md.push('> ' + [paper.board, paper.round && '#' + paper.round, paper.partition,
    'seed ' + paper.seed, 'n=' + paper.size, 'SHA-256 ' + paper.checksum].filter(Boolean).join(' · '));
  if (reportWeighting.mode === 'custom') {
    md.push(isZh
      ? `> **已启用自定义计分权重**：归一化生效权重（总和 \`100%\`）：${reportWeighting.effExpr || '—'}。`
      : `> **Custom Scoring Weights Active**: Effective normalized per-benchmark weights (\`sum = 100%\`): ${reportWeighting.effExpr || '—'}.`);
  }
  if (excludedExtraArms.length > 0) {
    md.push(isZh
      ? `> 已自动过滤未在 \`resolved-config.json\` 中声明的历史残臂：\`${excludedExtraArms.join('`, `')}\`（如需查看请加 \`--include-extra-arms\`）。`
      : `> Filtered out undeclared extra arm(s) not in \`resolved-config.json\`: \`${excludedExtraArms.join('`, `')}\` (pass \`--include-extra-arms\` to display).`);
  }
  if (cacheRoutingNoise) {
    const affected = modelIds
      .filter((mid) => cacheRoutingNoiseByModel[mid]?.detected)
      .map((mid) => `\`${mid}\` (${cacheRoutingNoiseByModel[mid].uncompressedMeanR2ToR6Pct.toFixed(1)}%)`)
      .join(', ');
    md.push(isZh
      ? `> ⚠️ **[CACHE_ROUTING_NOISE] 缓存路由噪音预警**：无压缩基线 \`uncompressed\` 自身的平均稳态缓存命中率 \`R2-R6\` 低于 \`50%\`（${affected}；正常单节点直连应为 \`90%+\`）。这大概率受上游多节点号池/高并发路由抖动影响，\`R1 / R2-R6\` 缓存命中率不建议用于横向比较缓存恢复能力（不影响准确率、压缩率 \`R\` 与步数结论）。 / *Routing jitter detected on baseline R2-R6 (< 50%); exclude KV cache hit rates from cross-arm comparison (accuracy, R, and steps remain valid).*`
      : `> ⚠️ **[CACHE_ROUTING_NOISE] Upstream Cache Routing Jitter Warning**: Baseline \`uncompressed\` mean steady KV cache hit \`R2-R6\` is below \`50%\` (${affected}; healthy single-node direct routing is typically \`90%+\`). Upstream multi-node pool / high-concurrency routing jitter likely adds noise to \`R1 / R2-R6\` cache hit rates; do not use them to compare cache-recovery behavior across arms (accuracy, compression ratio \`R\`, and step counts remain unaffected). / *\`uncompressed\` 基线稳态缓存命中低于 50%，提示存在上游路由抖动，不建议横向对比缓存恢复率（准确率/压缩率/步数不受影响）。*`);
  }
  if (baselineIncomplete) {
    const affectedList = modelIds
      .filter((mid) => (baselineIncompleteByModel[mid] ?? []).length > 0)
      .map((mid) => `${mid}: ${baselineIncompleteByModel[mid].map((x) => `${x.benchId} (${x.completedCount}/${x.attemptedCount})`).join(', ')}`)
      .join('; ');
    md.push(isZh
      ? `> ⚠️ **[BASELINE_INCOMPLETE] 无压缩基线未全量完成告警**：\`uncompressed\` 在以下非 \`P0\` 题库存在未完成题：\`${affectedList}\`。为杜绝缺题拉低分母虚抬保持率（如 190%+ 伪高保持率），受影响题库的 \`Pooled Ret. %\`、\`Macro RoM %\` 与第 1 节保持率已严格对齐至 \`uncompressed\` 已完成任务集合（其中竞品失败/缺测仍计 0 分）；请使用 \`--resume\` 补跑完整基线。 / *Incomplete \`uncompressed\` baseline (${affectedList}); retention ratios align to completed baseline taskIds—run \`--resume\` to complete.*`
      : `> ⚠️ **[BASELINE_INCOMPLETE] Incomplete Uncompressed Baseline Alert**: Baseline \`uncompressed\` did not complete all tasks on non-\`P0\` benchmark(s): \`${affectedList}\`. To prevent missing baseline runs from shrinking the denominator and inflating retention ratios, \`Pooled Ret. %\`, \`Macro RoM %\`, and Section 1 retention ratios align strictly to \`uncompressed\` completed taskIds (competitor failures on those tasks still score 0); re-run with \`--resume\` to complete the baseline. / *基线未全量完成（${affectedList}），保持率已按基线完成题集对齐，建议 \`--resume\` 补跑。*`);
  }
  md.push('');

  const overviewAt = md.length, overview = [];
  if (Array.isArray(runConfig?.arms) && runConfig.arms.length > 0) {
    md.push(isZh ? '## 参评对比方案 (Evaluated Arms)' : '## Evaluated Arms');
    md.push('');
    md.push(isZh ? '| 方案 ID | 适配器 | 入口 |' : '| Arm ID | Adapter | Entry |');
    md.push('|---|---|---|');
    for (const a of runConfig.arms) {
      const id = typeof a === 'string' ? a : a.id;
      const adapter = typeof a === 'string' ? a : a.adapter;
      const entry = typeof a === 'string' ? '—' : sanitizeArmEntry(a.entry);
      md.push(`| \`${id}\` | \`${adapter}\` | \`${entry}\` |`);
    }
    md.push('');
  }

  md.push(isZh ? '## 抽样与可复现清单 (Sampling Manifest)' : '## Sampling & Reproducibility Manifest');
  md.push('');
  if (runConfig?.sampling) {
    const blStr = runConfig.sampling.benchLimits && Object.keys(runConfig.sampling.benchLimits).length
      ? ` | benchLimits=\`${Object.entries(runConfig.sampling.benchLimits).map(([k, v]) => `${k}:${v}`).join(',')}\``
      : '';
    md.push(`- **Sampling Mode**: \`${runConfig.sampling.mode}\`${runConfig.sampling.mode === 'random' ? ` (seed=\`${runConfig.sampling.seed}\`)` : ''}${runConfig.sampling.limit ? ` | limit=\`${runConfig.sampling.limit}\`` : ''}${blStr}`);
  }
  md.push('');
  md.push(isZh ? '| 题库 | 名称 | 来源分类 | 抽样模式 | 随机种子 | 选中 `taskIds` |' : '| Benchmark | Name | Origin | Mode | Seed | Selected `taskIds` |');
  md.push('|---|---|---|---|---|---|');
  for (const bid of benchIds) {
    const sm = activeBenchmarks[bid].samplingMeta ?? samplingMap[bid] ?? {};
    const tids = sm.taskIds ?? [...new Set((activeBenchmarks[bid].records ?? []).map((r) => r.taskId))];
    const originCell = fmtOriginLabel(activeBenchmarks[bid].origin, normLang, bid);
    md.push(`| ${bid} | ${activeBenchmarks[bid].name} | ${originCell} | \`${sm.mode ?? runConfig?.sampling?.mode ?? 'replay'}\` | ${sm.seed ?? '—'} | \`${tids.join(', ')}\` |`);
  }
  md.push('');

  md.push(isZh ? '## 指标口径说明 (Metrics Protocol)' : '## Metrics Protocol (Anti-Distortion Summary)');
  md.push('');
  if (isZh) {
    md.push('- **Macro 保持率 (`Macro %`) 与统一全样本分母**: 第 3 节总榜的 `Mean Macro %`、`Mean Attempted Retention %`、`Mean Completion %` 与 `池化 Δ pp` 统一基于 `allSamples` 全样本计算（失败计 `0` 分，若基线未全量完成则保持率与 `池化 Δ pp` 对齐至基线已完成任务集），消除局部触发与幸存者偏差倒挂；`N/A (Floor)` 表示题库级裸跑基线为 `0%`；`[Low-Base]` 表示 `0 < pairedBaseAcc < 15%`。');
    md.push('- **双口径压缩率 (`GeoMean R` vs `累计 R`)**: `加权几何 R (×)` 为单步稳态压缩倍率（`wireBeforeInput / wireAfterCompactionInput`），作为帕累托前沿、散点图与雷达图唯一主口径；`累计 R (×)` 为整场峰值相对压缩后上下文的累计比值（配对 `uncompressed.peakWireInputTokens / wireAfterCompactionInput`），仅供跨论文对照参考。');
    md.push('- **总费用 (`Total USD`) 与配对费用变化 (`Cost Δ%`)**: 第 3 节总榜 `Total USD` 汇总全部非 `P0` 尝试任务的真实 API 账单（含失败/超时消耗，不隐藏崩溃账单）；第 1/3/4 节 `Cost Δ%`（与 `E2E Δ%`）严格按双方均 `completed` 的同 `taskId` 配对集合求和对比 `(sum_paired(arm) - sum_paired(base)) / sum_paired(base) × 100`。');
    md.push('- **题库来源与压力改造披露**: `官方原题 (Official)` = 原生公开基准（`B01, B03, B05–B14`）；`官方+压力 (Official+Stress)` = 在官方数据上叠加了长日志填充与 4 条格式约束（`B02`）；`内置合成 (Synthetic)` = 评测台自研基准（`P0` 冒烟、`B04` 多阶段代码审计）。');
    md.push('- **内联代理延迟 (`N/A (inline)`)**: `wireIntercept` / `wireProxy` 臂在本地代理请求路径内即时改写上下文，未单独计时时不以 `0 ms` 计入延迟优势。');
  } else {
    md.push('- **Macro Ratio (`Macro %`) & Survivor-Free Pooled Δ pp**: Section 3 `Mean Macro %`, `Mean Attempted Retention %`, `Mean Completion %`, and `Pooled Δ pp` share the `allSamples` denominator (failed tasks score `0`; when `uncompressed` is incomplete, retention & `Pooled Δ pp` align to completed baseline taskIds), preventing partial-trigger and survivor-bias inversions; `N/A (Floor)` denotes benchmark-level `uncompressed === 0%`; `[Low-Base]` flags `0 < pairedBaseAcc < 15`.');
    md.push('- **Dual Compression Metrics (`GeoMean R` vs `Cum R`)**: `GeoMean R (×)` measures single-step steady compression (`wireBeforeInput / wireAfterCompactionInput`) and remains the sole primary axis for Pareto Frontier, scatter, and Engineering Radar; `Cum R (×)` reports cumulative full-session peak-to-after compression (`paired uncompressed.peakWireInputTokens / wireAfterCompactionInput`) for cross-paper reference only.');
    md.push('- **Full Spend (`Total USD`) vs Paired Deltas (`Cost Δ%` / `E2E Δ%`)**: Section 3 `Total USD` sums real USD across ALL non-`P0` attempted tasks (including failed runs); `Cost Δ%` and per-benchmark `E2E Δ%` pair strictly over mutually `completed` `taskId`s to prevent asymmetric crash shrinkage.');
    md.push('- **Benchmark Origin & Stress Disclosures**: `Official` = unmodified upstream evaluation task (`B01, B03, B05–B14`); `Official+Stress` = upstream dataset augmented with stress checks (`B02` appends long review-log context padding and 4 programmatic formatting checks); `Synthetic` = built-in harness benchmarks (`P0` smoke calibration, `B04` multi-stage codebase audit). When non-`P0` synthetic benchmarks are present and `--official-only` is unset, `Official-Only` tables (excluding synthetic benchmarks) are also emitted.');
    md.push('- **Inline Proxy Latency**: `wireIntercept` / `wireProxy` adapters transform payloads inline on the request path; when explicit compaction wall time is unavailable, compaction latency is reported as `N/A (inline)` and omitted from latency means.');
  }
  md.push('');

  const buildScopeBenchRows = (targetIds, modelId, scopeAnoms) => {
    const outRows = [];
    for (const bid of targetIds) {
      const m = activeBenchmarks[bid]?.byModel?.[modelId];
      if (!m) continue;
      const cls = m.floorClassification ?? classifyFloorBenchmark((activeBenchmarks[bid].records ?? []).filter((r) => r.modelId === modelId && r.arm === 'uncompressed'));
      const originLabel = fmtOriginLabel(activeBenchmarks[bid].origin, 'en', bid);
      const baseE2eMs = m.arms?.['uncompressed']?.allSamples?.avgEndToEndWallMs ?? null;
      for (const [armName, arm] of Object.entries(m.arms ?? {})) {
        if (noDsh && armName === 'dsh-basic') continue;
        const s = arm.allSamples;
        const trig = arm.compactionTriggeredOnly;
        const isBase = armName === 'uncompressed';
        const rShow = isBase ? s?.avgCompressionRatio : (trig?.avgCompressionRatio ?? s?.avgCompressionRatio);
        const totShow = trig?.avgTotalCompactionWallMs ?? s?.avgTotalCompactionWallMs;
        const e2eMs = s?.avgEndToEndWallMs ?? null;
        const e2eDeltaPct = isBase ? 0 : computePairedCompletedE2eDeltaPct(activeBenchmarks[bid], modelId, armName);
        const isInlineArm = Boolean(arm.wireInterceptMode);
        const hasAnom = arm.completedCount < arm.attemptedCount || scopeAnoms.some((a) => a.benchId === bid && a.arm === armName);
        outRows.push({
          benchId: bid,
          originLabel,
          armName,
          completedCount: arm.completedCount,
          attemptedCount: arm.attemptedCount,
          triggeredCount: arm.triggeredCount,
          hasWarning: hasAnom,
          completedAccuracyPct: arm.completedAccuracyPct,
          attemptedAccuracyPct: arm.attemptedAccuracyPct,
          macroLabel: isBase ? (cls.band === 'floor' ? 'N/A (Floor)' : '100.00%') : fmtMacroRetention(s).replace(/[*`]/g, ''),
          deltaPp: isBase ? 0 : (s?.deltaPp ?? null),
          rVal: rShow,
          compMsLabel: (isInlineArm && totShow === null) ? 'N/A (inline)' : fmtNum(totShow, ' ms', 0),
          e2eSecLabel: e2eMs !== null ? fmtNum(e2eMs / 1000, ' s', 1) : '—',
          e2eDeltaLabel: isBase ? '0.0%' : fmtSignedPct(e2eDeltaPct),
          cacheLabel: `${fmtNum(trig?.avgR1Pct ?? s?.avgR1Pct, '%', 1)} / ${fmtNum(trig?.avgR2ToR6SteadyPct ?? s?.avgR2ToR6SteadyPct, '%', 1)}`,
          pluginToolsLabel: formatPluginToolsSummary(arm),
        });
      }
    }
    return outRows;
  };

  for (const modelId of modelIds) {
    const sampleDisplay = benchIds.map((bid) => activeBenchmarks[bid].byModel?.[modelId]?.modelDisplay).find(Boolean) ?? modelId;
    const mBil = billingSummary?.totals?.byModel?.[modelId];
    const modelAnomalies = anomalies.filter((a) => a.modelId === modelId);
    const modelAuditRetries = auditRetries.filter((a) => a.modelId === modelId);
    const allAgg = computeModelAggregates(activeBenchmarks, benchIds, modelId, noDsh, weightsSpec, paper);
    allAgg.comparisons.decision.partition ??= runConfig?.splitIdentity?.partition ?? null;
    if (allAgg.rankedLeaderboard.length) {
      overview.push('## '+(isZh ? '决策概览' : 'Decision overview')+' · '+sampleDisplay,'');
      appendDecisions(overview,allAgg.comparisons.decision,isZh);
    }
    leaderboardByModel[modelId] = allAgg.rankedLeaderboard;
    comparisonsByModel[modelId] = allAgg.comparisons;
    if (!noDsh) vsDshBasicByModel[modelId] = allAgg.vsDshBasic;

    const modelOfficialNonP0 = officialBenchIds.filter((bid) => bid !== 'P0' && activeBenchmarks[bid]?.byModel?.[modelId]);
    const modelHasSyntheticNonP0 = syntheticNonP0Ids.some((bid) => activeBenchmarks[bid]?.byModel?.[modelId]);
    const includeOfficialSplit = !officialOnly && modelHasSyntheticNonP0 && modelOfficialNonP0.length > 0;
    const officialWeighted = !weightsSpec || modelOfficialNonP0.some(bid => allAgg.weighting.weightsByBench[bid] > 0);
    const officialAgg = includeOfficialSplit && officialWeighted
      ? computeModelAggregates(activeBenchmarks, officialBenchIds, modelId, noDsh, weightsSpec, paper) : null;
    if (officialAgg) {
      officialAgg.comparisons.decision.partition ??= runConfig?.splitIdentity?.partition ?? null;
      leaderboardOfficialByModel[modelId] = officialAgg.rankedLeaderboard;
      comparisonsOfficialByModel[modelId] = officialAgg.comparisons;
      if (!noDsh) vsDshBasicOfficialByModel[modelId] = officialAgg.vsDshBasic;
    }

    const vizAll = buildModelVisualizationData({
      modelId,
      benchmarks: activeBenchmarks,
      leaderboard: allAgg.rankedLeaderboard,
      vsDshBasic: allAgg.vsDshBasic,
      noDsh,
      officialOnly: false,
      weighting: allAgg.weighting,
    });
    const summaryLinesEn = buildDeterministicSummaryLines({
      modelDisplay: sampleDisplay,
      leaderboard: allAgg.rankedLeaderboard,
      vsDshBasic: allAgg.vsDshBasic,
      anomalies: modelAnomalies,
      auditRetries: modelAuditRetries,
      armOrder: vizAll.armOrder,
      noDsh,
      weighting: allAgg.weighting,
      lang: 'en',
    });
    const summaryLinesZh = buildDeterministicSummaryLines({
      modelDisplay: sampleDisplay,
      leaderboard: allAgg.rankedLeaderboard,
      vsDshBasic: allAgg.vsDshBasic,
      anomalies: modelAnomalies,
      auditRetries: modelAuditRetries,
      armOrder: vizAll.armOrder,
      noDsh,
      weighting: allAgg.weighting,
      lang: 'zh',
    });
    const summaryLinesActive = isZh ? summaryLinesZh : summaryLinesEn;

    let officialBundle = null;
    if (officialAgg) {
      const officialAnomalies = modelAnomalies.filter((a) => officialBenchIds.includes(a.benchId));
      const officialAuditRetries = modelAuditRetries.filter((a) => officialBenchIds.includes(a.benchId));
      const officialViz = buildModelVisualizationData({
        modelId,
        benchmarks: activeBenchmarks,
        leaderboard: officialAgg.rankedLeaderboard,
        vsDshBasic: officialAgg.vsDshBasic,
        noDsh,
        officialOnly: true,
        weighting: officialAgg.weighting,
      });
      const offEn = buildDeterministicSummaryLines({
        modelDisplay: `${sampleDisplay} (Official-Only)`,
        leaderboard: officialAgg.rankedLeaderboard,
        vsDshBasic: officialAgg.vsDshBasic,
        anomalies: officialAnomalies,
        auditRetries: officialAuditRetries,
        armOrder: officialViz.armOrder,
        noDsh,
        weighting: officialAgg.weighting,
        lang: 'en',
      });
      const offZh = buildDeterministicSummaryLines({
        modelDisplay: `${sampleDisplay} (仅公开官方题)`,
        leaderboard: officialAgg.rankedLeaderboard,
        vsDshBasic: officialAgg.vsDshBasic,
        anomalies: officialAnomalies,
        auditRetries: officialAuditRetries,
        armOrder: officialViz.armOrder,
        noDsh,
        weighting: officialAgg.weighting,
        lang: 'zh',
      });
      officialBundle = {
        summaryLines: isZh ? offZh : offEn,
        summaryLinesByLang: { en: offEn, zh: offZh },
        viz: officialViz,
        leaderboard: officialAgg.rankedLeaderboard,
        vsDshBasic: noDsh ? null : officialAgg.vsDshBasic,
        weighting: serializeWeighting(officialAgg.weighting),
        comparisons: officialAgg.comparisons,
        benchRows: buildScopeBenchRows(officialBenchIds, modelId, officialAnomalies),
        anomalies: officialAnomalies,
        auditRetries: officialAuditRetries,
        baselineIncomplete: officialAgg.baselineIncomplete,
      };
    }

    modelsDataForHtml[modelId] = {
      modelDisplay: sampleDisplay,
      cacheRoutingNoise: cacheRoutingNoiseByModel[modelId],
      baselineIncomplete: allAgg.baselineIncomplete,
      all: {
        summaryLines: summaryLinesActive,
        summaryLinesByLang: { en: summaryLinesEn, zh: summaryLinesZh },
        viz: vizAll,
        leaderboard: allAgg.rankedLeaderboard,
        vsDshBasic: noDsh ? null : allAgg.vsDshBasic,
        weighting: serializeWeighting(allAgg.weighting),
        comparisons: allAgg.comparisons,
        benchRows: buildScopeBenchRows(benchIds, modelId, modelAnomalies),
        anomalies: modelAnomalies,
        auditRetries: modelAuditRetries,
        baselineIncomplete: allAgg.baselineIncomplete,
      },
      officialOnly: officialBundle,
    };

    md.push(`## ${isZh ? '模型' : 'Model'}: ${sampleDisplay} (\`${modelId}\`)`);
    md.push('');
    if (includeOfficialSplit && !officialWeighted) {
      md.push(isZh ? '官方子榜没有正权重题库，已略过。' : 'Official split omitted because it has no positive weights.', '');
    }
    for (const row of allAgg.rankedLeaderboard.filter(r => r.isPartial)) {
      md.push(isZh
        ? `- [Partial] \`${row.armName}\` 计划 ${row.expectedTasks}，缺失 ${row.missingTasks}，未决 ${row.unresolvedTasks}。请核对基线覆盖和损坏记录，结果仅供诊断。`
        : `- [Partial] \`${row.armName}\` expected ${row.expectedTasks}, missing ${row.missingTasks}, unresolved ${row.unresolvedTasks}. Check baseline coverage and malformed rows. Diagnostic only.`);
    }
    if (mBil) {
      const cacheComplete = mBil.requests > 0 && mBil.cacheReported === mBil.requests && !mBil.missingUsage;
      const hitPct = cacheComplete && mBil.inputTokens > 0 ? ((mBil.cachedInputTokens / mBil.inputTokens) * 100).toFixed(2) + '%' : '—';
      const cachedTokens = cacheComplete ? mBil.cachedInputTokens.toLocaleString() : '—';
      md.push(isZh
        ? `- 请求 **${mBil.requests}** | 已知输入 ${mBil.inputTokens.toLocaleString()} tok (缓存读取 ${cachedTokens} tok, **${hitPct}**) | 已知输出 ${mBil.outputTokens.toLocaleString()} tok | 估算费用 **${fmtUsd(mBil.usd)}**`
        : `- Requests **${mBil.requests}** | Known input ${mBil.inputTokens.toLocaleString()} tok (cached ${cachedTokens} tok, **${hitPct}**) | Known output ${mBil.outputTokens.toLocaleString()} tok | Estimated cost **${fmtUsd(mBil.usd)}**`);
      md.push('');
    }
    for (const line of summaryLinesActive) {
      md.push(`> ${line.startsWith('- ') ? line : `- ${line}`}`);
    }
    md.push('');

    if (charts !== false) {
      const slug = sanitizeModelSlug(modelId);
      const capRel = `charts/capability-radar-${slug}.svg`;
      const engRel = `charts/engineering-radar-${slug}.svg`;
      const paretoRel = `charts/pareto-scatter-${slug}.svg`;
      atomicWriteFileSync(path.join(outDir, capRel), renderCapabilityChartSvg(vizAll, { modelDisplay: sampleDisplay, lang: normLang }));
      atomicWriteFileSync(path.join(outDir, engRel), renderEngineeringRadarSvg(vizAll, { modelDisplay: sampleDisplay, lang: normLang }));
      atomicWriteFileSync(path.join(outDir, paretoRel), renderParetoScatterSvg(vizAll, { modelDisplay: sampleDisplay, lang: normLang }));
      chartPathsByModel[modelId] = { capabilitySvg: capRel, engineeringSvg: engRel, paretoSvg: paretoRel };
      md.push(`![${isZh ? '能力维度画像' : 'Capability Profile'} (${sampleDisplay})](./${capRel})`);
      md.push(`![${isZh ? '五维工程权衡' : 'Engineering Trade-offs'} (${sampleDisplay})](./${engRel})`);
      md.push(`![${isZh ? '2D 帕累托前沿散点图' : '2D Pareto Frontier Scatter'} (${sampleDisplay})](./${paretoRel})`);
      md.push('');
    }

    md.push('### 1. All-Samples Comparison Table');
    md.push('');
    md.push('| Bench | Origin | Band | Arm | Comp/Att (Trig) | Completed % | Attempted % | Attempted Retention % | Paired Avg (Arm vs Base) | Δ pp | Macro Retention % | 2×2 Flip / Dist | Baseline Fidelity | Partial Credit % | R (×) | S2 / Total ms | E2E (s) | E2E Δ% | CompSelf / R1 / R2-R6 | Cost Δ% | Steps Δ% |');
    md.push('|---|---|---|---|---:|---:|---:|---:|---|---:|---:|---|---|---:|---:|---|---:|---:|---|---:|---:|');

    for (const bid of benchIds) {
      const m = activeBenchmarks[bid].byModel?.[modelId];
      if (!m) continue;
      const baseInfo = computeBaselineCompletionInfo(activeBenchmarks[bid], modelId);
      const cls = m.floorClassification ?? classifyFloorBenchmark((activeBenchmarks[bid].records ?? []).filter((r) => r.modelId === modelId && r.arm === 'uncompressed'));
      const originCell = fmtOriginLabel(activeBenchmarks[bid].origin, normLang, bid);
      const bandLabel = cls.band === 'floor' ? 'Floor (0%)' : cls.band === 'low-base' ? 'Low-Base (<15%)' : 'Signal';
      const baseAll = m.arms?.['uncompressed']?.allSamples ?? null;
      const baseUsd = baseAll?.usd ?? null;
      const baseE2eMs = baseAll?.avgEndToEndWallMs ?? null;

      for (const [armName, arm] of Object.entries(m.arms ?? {})) {
        if (noDsh && armName === 'dsh-basic') continue;
        const s = arm.allSamples;
        const trig = arm.compactionTriggeredOnly;
        const att = arm.attemptedCount;
        const warn = arm.completedCount < att ? ' ⚠️' : '';
        const isBase = armName === 'uncompressed';
        const rShow = isBase ? s?.avgCompressionRatio : (trig?.avgCompressionRatio ?? s?.avgCompressionRatio);
        const s2Show = trig?.avgStage2WallMs ?? s?.avgStage2WallMs;
        const totShow = trig?.avgTotalCompactionWallMs ?? s?.avgTotalCompactionWallMs;
        const e2eMs = s?.avgEndToEndWallMs ?? null;
        const e2eDelta = isBase ? 0 : computePairedCompletedE2eDeltaPct(activeBenchmarks[bid], modelId, armName);
        const csShow = trig?.avgCompactionSelfPct ?? s?.avgCompactionSelfPct;
        const r1Show = trig?.avgR1Pct ?? s?.avgR1Pct;
        const r2Show = trig?.avgR2ToR6SteadyPct ?? s?.avgR2ToR6SteadyPct;
        const costDelta = isBase ? 0 : computePairedCompletedCost(activeBenchmarks[bid], modelId, armName).costDeltaPct;
        const stepsDelta = isBase ? 0 : (trig?.avgStepsDeltaPct ?? s?.avgStepsDeltaPct);
        let attRetCell;
        if (isBase) {
          attRetCell = cls.band === 'floor'
            ? `N/A (Floor)${baseInfo.isIncomplete ? ' ⚠️' : ''}`
            : `100.00%${baseInfo.isIncomplete ? ' ⚠️' : ''}`;
        } else if (baseInfo.isIncomplete) {
          const aligned = baseInfo.alignArmToBaseCompleted(armName);
          if (aligned.count === 0) attRetCell = '— ⚠️';
          else if (aligned.retentionPct === null) attRetCell = 'N/A (Floor) ⚠️';
          else attRetCell = `${aligned.retentionPct.toFixed(2)}% ⚠️`;
        } else {
          attRetCell = fmtAttemptedRetention(arm);
        }

        const isInlineArm = Boolean(arm.wireInterceptMode);
        const compLatencyCell = (isInlineArm && totShow === null)
          ? 'N/A (inline)'
          : `${fmtNum(s2Show, '', 0)} / ${fmtNum(totShow, '', 0)}`;

        md.push(
          `| ${bid} | ${originCell} | ${bandLabel} | \`${armName}\` | ${arm.completedCount}/${att} (${arm.triggeredCount})${warn} | ` +
          `${fmtNum(arm.completedAccuracyPct, '%')} | ${fmtNum(arm.attemptedAccuracyPct, '%')} | ` +
          `${attRetCell} | ` +
          `${isBase ? `${fmtNum(s?.completedAccuracyPct, '%')} (Base)` : fmtPairedAcc(s)} | ` +
          `${isBase ? '0.00 pp' : fmtDeltaPp(s?.deltaPp)} | ` +
          `${isBase ? (cls.band === 'floor' ? 'N/A (Floor)' : '100.00%') : fmtMacroRetention(s)} | ` +
          `${isBase ? '— (Base)' : fmtFlip(s)} | ` +
          `${isBase ? '—' : fmtFidelity(s)} | ` +
          `${fmtNum(s?.partialCreditAvgPct, '%')} | ` +
          `${fmtNum(rShow, '×')} | ` +
          `${compLatencyCell} | ` +
          `${e2eMs !== null ? fmtNum(e2eMs / 1000, ' s', 1) : '—'} | ` +
          `${isBase ? '0.0%' : fmtSignedPct(e2eDelta)} | ` +
          `${fmtNum(csShow, '%', 1)} / ${fmtNum(r1Show, '%', 1)} / ${fmtNum(r2Show, '%', 1)} | ` +
          `${isBase ? '0.0%' : fmtSignedPct(costDelta)} | ` +
          `${isBase ? '0.0%' : fmtSignedPct(stepsDelta)} |`,
        );
      }
    }
    md.push('');

    md.push('### 2. Compaction-Triggered-Only Subset');
    md.push('');
    md.push('| Bench | Arm | Trig/Comp | Paired Avg | Δ pp | Macro Retention % | Flip / Dist | Baseline Fidelity | Partial Credit % | R (×) | CompSelf / R1 / R2-R6 | Steps Δ% |');
    md.push('|---|---|---:|---|---:|---|---|---|---:|---:|---|---:|');
    for (const bid of benchIds) {
      const m = activeBenchmarks[bid].byModel?.[modelId];
      if (!m) continue;
      for (const [armName, arm] of Object.entries(m.arms ?? {})) {
        if (armName === 'uncompressed') continue;
        if (noDsh && armName === 'dsh-basic') continue;
        if (arm.triggeredCount === 0) {
          md.push(`| ${bid} | \`${armName}\` | 0/${arm.completedCount} | *Did not reach threshold* | — | — | — | — | — | — | — | — |`);
          continue;
        }
        const t = arm.compactionTriggeredOnly;
        md.push(
          `| ${bid} | \`${armName}\` | ${arm.triggeredCount}/${arm.completedCount} | ` +
          `${fmtPairedAcc(t)} | ${fmtDeltaPp(t?.deltaPp)} | ${fmtMacroRetention(t)} | ` +
          `${fmtFlip(t)} | ${fmtFidelity(t)} | ${fmtNum(t?.partialCreditAvgPct, '%')} | ` +
          `${fmtNum(t?.avgCompressionRatio, '×')} | ` +
          `${fmtNum(t?.avgCompactionSelfPct, '%', 1)} / ${fmtNum(t?.avgR1Pct, '%', 1)} / ${fmtNum(t?.avgR2ToR6SteadyPct, '%', 1)} | ` +
          `${fmtSignedPct(t?.avgStepsDeltaPct)} |`,
        );
      }
    }
    md.push('');

    const { rankedLeaderboard, floorRows, weighting: modelWeighting } = allAgg;
    md.push(isZh
      ? '### 3. Arena Leaderboard & Pareto Analysis（有效信号总榜与帕累托前沿，全样本同分母）'
      : '### 3. Arena Leaderboard & Pareto Analysis (Effective-Signal vs Floor/No-Signal Stratification)');
    md.push('');
    appendLeaderboardTable(md, rankedLeaderboard, normLang, modelWeighting);
    appendDiagnostics(md, rankedLeaderboard, isZh);
    appendComparisons(md, allAgg, isZh);
    const winIncompatRows = rankedLeaderboard.filter((r) => r.windowIncompatible);
    if (winIncompatRows.length > 0) {
      const names = winIncompatRows.map((r) => `\`${r.armName}\` (${r.windowRejectRatePct}% rejected @ avg strictWindowLimit=${r.avgStrictWindowLimit})`).join(', ');
      md.push(isZh
        ? `> ⚠️ **紧凑硬窗不适配说明（\`[不适配紧凑硬窗]\`）**：${names} 在平均 \`<= 40K\` 紧凑严格硬窗下超过 50% 的非 \`P0\` 任务触发严格硬窗拒收（\`hardWindowRejectCount > 0\`）。其原始完成率与得分仍如实保留在表中，但不参与紧凑硬窗帕累托支配；这通常反映固定注入开销或异步压缩机制不适配 \`<= 40K\` 小窗，建议改用 \`--profile long-100k\`（100K 严格硬窗）进行同尺度公平对比。`
        : `> ⚠️ **Compact-Window Incompatibility Notice (\`[Window-Incompatible]\`)**: ${names} exceeded a 50% hard-window rejection rate across non-\`P0\` tasks under a compact strict window (\`avgStrictWindowLimit <= 40K\`). Raw completion and accuracy scores remain preserved verbatim while excluding these arms from compact-window Pareto dominance; this typically indicates fixed prompt-injection overhead or async compaction semantics unsuited to \`<= 40K\` windows—re-evaluate with \`--profile long-100k\` for a fair 100K same-scale comparison.`);
      md.push('');
    }
    if (modelWeighting?.mode === 'custom') {
      md.push(isZh
        ? `> 口径说明（**自定义权重: \`${modelWeighting.rawExpr}\`**）：归一化题库权重为 ${modelWeighting.effExpr}；总榜的 \`自定义加权均分 %\`、\`自定义加权保持 %\`、\`池化 Δ pp\`、帕累托质量轴及 \`加权几何 R\`（与参考列 \`累计 R\`）均严格按上述权重加权计算；\`Macro RoM %\` 保留等题库对比视角；\`Total USD\` 含失败消耗，\`Total Cost Δ%\` 严格按双方均完成题配对聚合；\`★ Frontier\` 按 \`加权保持 %\`（质量门槛 \`${MIN_FRONTIER_QUALITY_PCT}%\`、死区 \`±${PARETO_QUALITY_EPS.toFixed(1)} pp\`）与线性 \`Token 节省率 (1 − 1/R)×100%\`（死区 \`±${PARETO_SAVED_PCT_EPS.toFixed(1)}%\`）判定支配，\`[Partial]\` 残缺臂及质量保持低于 \`${MIN_FRONTIER_QUALITY_PCT}%\` 的 \`[低于可用线]\` 臂不参与 \`★ Frontier\` 支配。`
        : `> Note (**Custom Weighting: \`${modelWeighting.rawExpr}\`**): Effective normalized weights = ${modelWeighting.effExpr}. Leaderboard \`Weighted Acc %\`, \`Weighted Ret. %\`, \`Pooled Δ pp\`, Pareto quality axis, \`GeoMean R (×)\`, and reference \`Cum R (×)\` use these custom weights; \`Macro RoM %\` retains equal-benchmark weighting; \`Total USD\` includes all attempted spend while \`Total Cost Δ%\` pairs mutually completed tasks; \`★ Frontier\` dominance evaluates \`Weighted Ret. %\` (≥ \`${MIN_FRONTIER_QUALITY_PCT}%\`, ±\`${PARETO_QUALITY_EPS.toFixed(1)} pp\`) vs linear \`Token Savings %\` (±\`${PARETO_SAVED_PCT_EPS.toFixed(1)}%\`), and \`[Partial]\` / \`[Sub-Usable]\` (< \`${MIN_FRONTIER_QUALITY_PCT}%\`) arms are excluded from Pareto dominance.`);
    } else {
      md.push(isZh
        ? `> 口径说明（默认按任务数加权）：\`Pooled Ret. %\` 与 \`池化 Δ pp\` 严格同分母（全非 \`P0\` 题库对齐基线完成集、失败计 0 且包含 \`0→1\` 救活，彻底消除幸存者偏差与小样本倒挂）；\`加权几何 R\`（单步稳态）为主口径，\`累计 R\`（整场峰值/压后）为交叉对比参考；\`Total USD\` 汇总全部非 \`P0\` 真实消耗（含失败任务），\`Total Cost Δ%\` 严格按双方均完成题配对聚合；\`★ Frontier\` 按 \`Pooled Ret. %\`（质量门槛 \`${MIN_FRONTIER_QUALITY_PCT}%\`、死区 \`±${PARETO_QUALITY_EPS.toFixed(1)} pp\`）与线性 \`Token 节省率 (1 − 1/R)×100%\`（死区 \`±${PARETO_SAVED_PCT_EPS.toFixed(1)}%\`）判定支配，\`[Partial]\` 与质量低于 \`${MIN_FRONTIER_QUALITY_PCT}%\` 的 \`[低于可用线]\` 臂不参与 \`★ Frontier\` 支配。`
        : `> Note (Default task-count weighting): Leaderboard ranking & \`★ Frontier\` maximize \`Pooled Ret. %\` (≥ \`${MIN_FRONTIER_QUALITY_PCT}%\`, ±\`${PARETO_QUALITY_EPS.toFixed(1)} pp\`) alongside linear \`Token Savings %\` = \`(1 − 1/R)×100%\` (±\`${PARETO_SAVED_PCT_EPS.toFixed(1)}%\`, with \`Cum R (×)\` as a full-session reference column); \`Pooled Δ pp\` shares the exact aligned denominator (eliminating survivor bias). \`Total USD\` sums all attempted spend (incl. failed runs) while \`Total Cost Δ%\` pairs mutually completed tasks. \`[Partial]\` and \`[Sub-Usable]\` (< \`${MIN_FRONTIER_QUALITY_PCT}%\`) arms are excluded from Pareto dominance.`);
    }
    md.push('');

    if (officialAgg) {
      md.push(isZh
        ? '#### Official-Only 排行榜（排除内置合成题库 `P0` / `B04`）'
        : '#### Official-Only Leaderboard (excluding synthetic `P0` / `B04`)');
      md.push('');
      appendLeaderboardTable(md, officialAgg.rankedLeaderboard, normLang, officialAgg.weighting);
      appendDecisions(md, officialAgg.comparisons.decision, isZh);
      appendComparisons(md, officialAgg, isZh);
      if (officialAgg.weighting?.mode === 'custom') {
        md.push(isZh
          ? `> Official-Only 自定义归一化权重：${officialAgg.weighting.effExpr}`
          : `> Official-Only custom normalized weights: ${officialAgg.weighting.effExpr}`);
        md.push('');
      }
    }

    if (floorRows.length > 0) {
      md.push(isZh
        ? '#### Floor / 无信号题库（`uncompressed === 0%`，不参与帕累托保持率均值）'
        : '#### Floor / No-Signal Benchmarks (`uncompressed === 0%`, excluded from Pareto averages)');
      md.push('');
      md.push(isZh
        ? '| 题库 | 方案 | 完成/尝试 (触发) | `0→1` 救活数 | Partial Credit % | R (×) | 压缩 ms | 费用 Δ% | 步数 Δ% |'
        : '| Bench | Engine | Comp/Att (Trig) | `0→1` Rescues | Partial Credit % | R (×) | Comp ms | Cost Δ% | Steps Δ% |');
      md.push('|---|---|---:|---:|---:|---:|---:|---:|---:|');
      for (const r of floorRows) {
        const res = r.paired?.scoringMode === 'binary' ? (r.paired.pairedFlip?.rescue ?? 0) : (r.paired?.pairedFlip?.improved ?? 0);
        const compCell = r.wireInterceptMode && r.avgCompMs === null ? 'N/A (inline)' : fmtNum(r.avgCompMs, '', 0);
        md.push(`| ${r.bid} | \`${r.armName}\` | ${r.completedCount}/${r.attemptedCount} (${r.triggeredCount}) | ${res} | ${fmtNum(r.partialCreditAvgPct, '%')} | ${fmtNum(r.avgR, '×')} | ${compCell} | ${fmtSignedPct(r.costDeltaPct)} | ${fmtSignedPct(r.stepsDeltaPct)} |`);
      }
      md.push('');
    }

    if (!noDsh) {
      const h2h = allAgg.vsDshBasic;
      md.push(isZh
        ? '### 4. Head-to-Head vs `dsh-basic`（胜负平与五维差值对比）'
        : '### 4. Head-to-Head vs `dsh-basic` (Win/Tie/Loss & 5-Dimension Deltas)');
      md.push('');
      if (!h2h.hasBaseline) {
        md.push(isZh
          ? '> ⚠️ 基线臂 `dsh-basic` 在该模型下无已完成的非冒烟记录。'
          : '> ⚠️ Baseline arm `dsh-basic` has no completed non-smoke records for this model. Keep `dsh-basic` enabled in `arms`, or pass `--no-dsh` for pure-algorithm mode.');
        md.push('');
      } else if (h2h.competitors.length === 0) {
        md.push(isZh
          ? '> *除 `uncompressed` 与 `dsh-basic` 外未评测其他竞品臂。*'
          : '> *No additional competitor arms beyond `uncompressed` and `dsh-basic` were evaluated for this model.*');
        md.push('');
      } else {
        appendHeadToHeadTable(md, h2h, normLang);
        md.push(isZh
          ? '> 五维差值（`竞品 − dsh-basic`，不含 `P0`）：(1) 准确率 `Δ Acc (pp)`，(2) 压缩率 `Δ R (×)`，(3) 压缩耗时 `Δ Comp (ms)`，(4) 稳态缓存命中 `Δ Cache (pp)`，(5) 总费用变化（全套总美元聚合）与步数变化。'
          : '> 5-Dimension Deltas (`Competitor − dsh-basic`, excluding `P0` smoke): (1) Accuracy `Δ Acc (pp)`, (2) Compression Ratio `Δ R (×)`, (3) Compaction Wall Latency `Δ Comp (ms)`, (4) Steady KV Cache Hit `Δ Cache (pp)`, (5) Aggregated Total Cost & Steps `Total Cost Δ% / Steps Δ%`.');
        md.push('');
        if (officialAgg?.vsDshBasic?.hasBaseline && officialAgg.vsDshBasic.competitors.length > 0) {
          md.push(isZh
            ? '#### Official-Only 相对 `dsh-basic` 对比（排除 `P0` / `B04`）'
            : '#### Official-Only Head-to-Head vs `dsh-basic` (excluding synthetic `P0` / `B04`)');
          md.push('');
          appendHeadToHeadTable(md, officialAgg.vsDshBasic, normLang);
        }
      }
    }
  }

  md.push(isZh ? '## 费用与 Token 汇总 (Billing Summary)' : '## Billing & Token Summary');
  md.push('');
  if (billingSummary?.totals) {
    const t = billingSummary.totals;
    if (t.reservedRequests) md.push(isZh
      ? '- 已预留请求 ' + t.reservedRequests + '，崩溃恢复 ' + t.recoveredReservations + '，低估 ' + t.underestimatedRequests +
        '。未结清的估算占用为 $' + t.uncertainUsd + '，与已知费用分开。'
      : '- Reserved requests ' + t.reservedRequests + ', recovered ' + t.recoveredReservations +
        ', underestimated ' + t.underestimatedRequests + '. Uncertain exposure $' + t.uncertainUsd + ' is separate from known cost.');
    if (t.malformedEvents || t.duplicateEvents) md.push(isZh
      ? `- 账本中有 ${t.malformedEvents ?? 0} 条损坏记录和 ${t.duplicateEvents ?? 0} 条重复记录，均未计入请求总数。`
      : `- Excluded ${t.malformedEvents ?? 0} malformed and ${t.duplicateEvents ?? 0} duplicate ledger events.`);
    md.push(`- **Global Requests**: ${t.totalRequests ?? 0} | **Total Cost**: ${t.priced ? fmtUsd(t.globalUsd) : 'Unpriced (tokens-only mode)'}`);
    if (t.unpricedRequests != null) {
      md.push(isZh
        ? `- 重试 ${t.retries}，缺 usage ${t.missingUsage}，未计价 ${t.unpricedRequests}，缓存有实报 ${t.cacheReported}/${t.totalRequests}，其中评委已知费用 ${fmtUsd(t.judgeUsd)}。费用按已知用量和配置单价估算。`
        : `- Retries ${t.retries}, missing usage ${t.missingUsage}, unpriced ${t.unpricedRequests}, cache reported ${t.cacheReported}/${t.totalRequests}, known judge cost ${fmtUsd(t.judgeUsd)}. Costs use reported usage and configured rates.`);
    }
  } else {
    md.push('- *No billing summary supplied (token telemetry preserved per record).*');
  }
  md.push('');

  md.push(isZh
    ? `## 异常与阈值漂移告警 (${anomalies.length})`
    : `## Non-Completed / Audit Alerts (${anomalies.length})`);
  md.push('');
  for (const r of anomalies.slice(0, 100)) {
    md.push(`- **${r._bid} / ${r.taskId} / ${r.modelId} / \`${r.arm}\`**: status=\`${r.status}\`, code=\`${r.code}\`, acc=${r.passed}/${r.total}, protoErr=${r.protocolErrorCount ?? 0}${r.note ? ' — ' + r.note : ''}`);
  }
  md.push('');

  if (auditRetries.length > 0) {
    md.push(isZh
      ? `### 插件内部自检重试（任务已完成，仅作信息参考：${auditRetries.length}）`
      : `### Internal Self-Audit Retries (Completed, Info Only: ${auditRetries.length})`);
    md.push('');
    for (const r of auditRetries.slice(0, 100)) {
      md.push(`- **${r._bid} / ${r.taskId} / ${r.modelId} / \`${r.arm}\`**: status=\`completed\`, code=\`AUDIT_RETRY\`, auditReject=${r.auditRejectCount}, acc=${r.passed}/${r.total}`);
    }
    md.push('');
  }

  md.splice(overviewAt,0,...overview);
  const summaryJsonPath = path.join(outDir, 'summary.json');
  const reportMdPath = path.join(outDir, 'report.md');
  const reportHtmlRel = charts !== false ? 'report.html' : null;
  const reportHtmlPath = charts !== false ? path.join(outDir, 'report.html') : null;

  if (charts !== false && reportHtmlPath) {
    const htmlContent = generateInteractiveReportHtml({
      title: reportTitle,
      meta: {
        generatedAt: generatedIso,
        selfCheckAssertionsPassed: assertionCount,
        assertionCount,
        profile: runConfig?.profile ?? 'replay',
        paperIdentity: paper,
        reasoningEffort: runConfig?.reasoningEffort ?? 'n/a',
        concurrency: runConfig?.concurrency ?? 'n/a',
        noDsh,
        officialOnly,
        weighting: serializeWeighting(reportWeighting),
      },
      modelsData: modelsDataForHtml,
      excludedExtraArms,
      noDsh,
      lang: normLang,
    });
    atomicWriteFileSync(reportHtmlPath, htmlContent);
  }

  const summaryOut = {
    generatedAt: generatedIso,
    lang: normLang,
    selfCheckAssertionsPassed: assertionCount,
    officialOnly,
    excludedExtraArms,
    weighting: {
      mode: reportWeighting.mode,
      kind: reportWeighting.kind,
      raw: reportWeighting.raw,
      normalizedByBench: reportWeighting.normalizedByBench,
    },
    charts: charts !== false ? chartPathsByModel : null,
    reportHtml: reportHtmlRel,
    runConfig: runConfig ? {
      experimentIdentity: runConfig.experimentIdentity ?? null,
      paperIdentity: paper,
      splitIdentity: runConfig.splitIdentity,
      depthProbes: Boolean(depthProbes), noRecall: Boolean(noRecall),
      profile: runConfig.profile,
      noDsh,
      reasoningEffort: runConfig.reasoningEffort,
      concurrency: runConfig.concurrency,
      sampling: runConfig.sampling,
      budget: runConfig.budget,
      arms: (runConfig.arms ?? []).map((a) => (
        typeof a === 'string'
          ? { id: a, adapter: a }
          : { id: a.id, adapter: a.adapter, entry: sanitizeArmEntry(a.entry) }
      )),
      models: (runConfig.models ?? []).map((m) => ({ id: m.id, label: m.label, model: m.model, contextWindow: m.contextWindow, priced: Boolean(m.pricing) })),
    } : null,
    billingSummary,
    cacheRoutingNoise,
    cacheRoutingNoiseByModel,
    baselineIncomplete,
    baselineIncompleteByModel,
    leaderboard: leaderboardByModel,
    comparisons: comparisonsByModel,
    comparisonsOfficialOnly: Object.keys(comparisonsOfficialByModel).length ? comparisonsOfficialByModel : null,
    leaderboardOfficialOnly: (!officialOnly && Object.keys(leaderboardOfficialByModel).length > 0) ? leaderboardOfficialByModel : null,
    vsDshBasic: noDsh ? null : vsDshBasicByModel,
    vsDshBasicOfficialOnly: (!noDsh && !officialOnly && Object.keys(vsDshBasicOfficialByModel).length > 0) ? vsDshBasicOfficialByModel : null,
    benchmarks: activeBenchmarks,
  };

  atomicWriteFileSync(summaryJsonPath, JSON.stringify(summaryOut, null, 2) + '\n');
  atomicWriteFileSync(reportMdPath, md.join('\n') + '\n');
  return {
    summaryPath: summaryJsonPath,
    reportPath: reportMdPath,
    summaryJsonPath,
    reportMdPath,
    reportHtmlPath,
    charts: charts !== false ? chartPathsByModel : null,
    assertionCount,
    cacheRoutingNoise,
    cacheRoutingNoiseByModel,
    baselineIncomplete,
    baselineIncompleteByModel,
    leaderboard: leaderboardByModel,
    comparisons: comparisonsByModel,
    comparisonsOfficialOnly: summaryOut.comparisonsOfficialOnly,
    leaderboardOfficialOnly: summaryOut.leaderboardOfficialOnly,
    vsDshBasic: noDsh ? null : vsDshBasicByModel,
    vsDshBasicOfficialOnly: summaryOut.vsDshBasicOfficialOnly,
  };
}
