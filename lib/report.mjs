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
import { parseWeightsSpec, resolveBenchmarkWeights } from './config.mjs';
import {
  assertMacroRetentionInvariants,
  classifyFloorBenchmark,
  computeHeadToHeadVsBaseline,
  computeParetoFrontier,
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

function fmtOriginLabel(origin, lang = 'en') {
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

function computeModelAggregates(activeBenchmarks, targetBenchIds, modelId, noDsh = false, weightsSpec = null) {
  const allNonP0Rows = [];
  const signalRows = [];
  const floorRows = [];
  const activeBenchMetaMap = new Map();
  for (const bid of targetBenchIds) {
    if (bid === 'P0') continue;
    const m = activeBenchmarks[bid]?.byModel?.[modelId];
    if (!m) continue;
    const isFloorBench = m.floorClassification?.band === 'floor';
    const isLowBaseBench = m.floorClassification?.band === 'low-base';
    const baseAll = m.arms?.['uncompressed']?.allSamples ?? null;
    const baseUsd = baseAll?.usd ?? null;
    const baseEndToEndWallMs = baseAll?.avgEndToEndWallMs ?? null;
    const baseAttemptedAccPct = m.arms?.['uncompressed']?.attemptedAccuracyPct ?? null;
    const baseAttemptedCount = m.arms?.['uncompressed']?.attemptedCount ?? 0;
    const maxArmAtt = Math.max(0, ...Object.values(m.arms ?? {}).map((a) => Number(a?.attemptedCount ?? 0)));
    const benchAtt = baseAttemptedCount > 0 ? baseAttemptedCount : maxArmAtt;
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
      const entry = {
        bid,
        armName,
        isFloorBench,
        isLowBaseBench,
        wireInterceptMode: Boolean(arm.wireInterceptMode),
        completionRatePct: arm.completionRatePct,
        attemptedAccuracyPct: arm.attemptedAccuracyPct,
        baseAttemptedAccPct,
        attemptedRetentionPct: arm.attemptedRetentionPct,
        completedCount: arm.completedCount,
        attemptedCount: arm.attemptedCount,
        triggeredCount: arm.triggeredCount,
        paired,
        avgR: trig?.avgCompressionRatio ?? all?.avgCompressionRatio ?? null,
        avgCompMs: arm.wireInterceptMode && avgCompRaw === 0 ? null : avgCompRaw,
        avgEndToEndWallMs: all?.avgEndToEndWallMs ?? null,
        baseEndToEndWallMs,
        armUsd,
        baseUsd,
        costDeltaPct: fmtPctChange(armUsd, baseUsd),
        stepsDeltaPct: trig?.avgStepsDeltaPct ?? all?.avgStepsDeltaPct ?? null,
        partialCreditAvgPct: paired?.partialCreditAvgPct ?? all?.partialCreditAvgPct ?? null,
      };
      if (entry.attemptedCount > 0) allNonP0Rows.push(entry);
      // Floor stratification strictly follows benchmark-level `uncompressed` baseline,
      // preventing a crashed arm's single zero-baseline survivor from hiding under Floor.
      if (isFloorBench) floorRows.push(entry);
      else signalRows.push(entry);
    }
  }

  const weighting = resolveBenchmarkWeights(weightsSpec, [...activeBenchMetaMap.values()]);
  const engineNames = [...new Set(allNonP0Rows.map((r) => r.armName))];
  const preAggRows = engineNames.map((eName) => {
    const allArmRows = allNonP0Rows.filter((r) => r.armName === eName);
    const armSignalRows = signalRows.filter((r) => r.armName === eName);
    const pairedSignalRows = armSignalRows.filter((r) => r.paired && r.paired.pairedCount > 0 && r.paired.macroRetentionPct !== null);
    const pairedMacroRows = pairedSignalRows.filter((r) => !r.paired.lowBaseFlag);
    const attemptedSignalRows = armSignalRows.filter(
      (r) => !r.isLowBaseBench && typeof r.attemptedRetentionPct === 'number' && Number.isFinite(r.attemptedRetentionPct),
    );
    const isWireIntercept = allArmRows.some((r) => r.wireInterceptMode);

    // Aggregate USD and E2E wall latency across all paired non-P0 benchmarks.
    const pricedPairs = allArmRows.filter((r) => typeof r.armUsd === 'number' && Number.isFinite(r.armUsd) && typeof r.baseUsd === 'number' && Number.isFinite(r.baseUsd));
    const totalArmUsdAll = sumFinite(allArmRows, (r) => r.armUsd);
    const totalPairArmUsd = sumFinite(pricedPairs, (r) => r.armUsd);
    const totalPairBaseUsd = sumFinite(pricedPairs, (r) => r.baseUsd);
    const totalCostDeltaPct = (totalPairArmUsd !== null && totalPairBaseUsd !== null && totalPairBaseUsd > 0)
      ? Math.round(((totalPairArmUsd - totalPairBaseUsd) / totalPairBaseUsd) * 10000) / 100
      : null;

    // Task-weighted E2E wall clock (seconds & % delta vs uncompressed), total steps Δ%, and weighted geometric mean R
    // across ALL non-P0 benchmarks (including Floor 0->1 rescues).
    let e2eTotalMs = 0;
    let e2eTaskCount = 0;
    let pairedArmE2eMs = 0;
    let pairedBaseE2eMs = 0;
    let totalArmSteps = 0;
    let totalBaseSteps = 0;
    let geoLogSum = 0;
    let geoWeightSum = 0;
    let customGeoLogSum = 0;
    let customGeoWeightSum = 0;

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

    const meanE2eSec = e2eTaskCount > 0 ? Math.round(((e2eTotalMs / e2eTaskCount) / 1000) * 100) / 100 : null;
    const e2eDeltaPct = pairedBaseE2eMs > 0 ? Math.round(((pairedArmE2eMs - pairedBaseE2eMs) / pairedBaseE2eMs) * 10000) / 100 : null;
    const taskGeoMeanR = geoWeightSum > 0 ? Math.round(Math.exp(geoLogSum / geoWeightSum) * 100) / 100 : null;
    const weightedGeoMeanR = weighting.mode === 'custom'
      ? (customGeoWeightSum > 0 ? Math.round(Math.exp(customGeoLogSum / customGeoWeightSum) * 100) / 100 : taskGeoMeanR)
      : taskGeoMeanR;
    const totalStepsDeltaPct = totalBaseSteps > 0
      ? Math.round(((totalArmSteps - totalBaseSteps) / totalBaseSteps) * 10000) / 100
      : meanFinite(armSignalRows, (r) => r.stepsDeltaPct);

    // Task-weighted Ratio-of-Means (Pooled) or Custom-Weighted Ratio-of-Means, plus equal-benchmark Ratio-of-Means (Macro RoM)
    // computed across ALL non-P0 benchmarks (including Floor 0->1 rescues) to prevent small-sample explosion.
    let pooledTaskNum = 0;
    let pooledTaskBaseDen = 0;
    let pooledTaskCount = 0;
    let customNum = 0;
    let customBaseDen = 0;
    let customDen = 0;
    const romArmList = [];
    const romBaseList = [];
    for (const r of allArmRows) {
      if (typeof r.attemptedAccuracyPct === 'number' && Number.isFinite(r.attemptedAccuracyPct) && r.attemptedCount > 0) {
        pooledTaskNum += r.attemptedCount * r.attemptedAccuracyPct;
        pooledTaskCount += r.attemptedCount;
        const wb = weighting.mode === 'custom' ? (weighting.weightsByBench[r.bid] ?? 0) : 0;
        if (wb > 0) {
          customNum += wb * r.attemptedAccuracyPct;
          customDen += wb;
        }
        if (typeof r.baseAttemptedAccPct === 'number' && Number.isFinite(r.baseAttemptedAccPct)) {
          pooledTaskBaseDen += r.attemptedCount * r.baseAttemptedAccPct;
          if (wb > 0) customBaseDen += wb * r.baseAttemptedAccPct;
          romArmList.push(r.attemptedAccuracyPct);
          romBaseList.push(r.baseAttemptedAccPct);
        }
      }
    }
    const taskPooledAccPct = pooledTaskCount > 0 ? Math.round((pooledTaskNum / pooledTaskCount) * 100) / 100 : null;
    const taskPooledRetentionPct = (pooledTaskCount > 0 && pooledTaskBaseDen > 0)
      ? Math.round((pooledTaskNum / pooledTaskBaseDen) * 10000) / 100
      : null;
    const pooledAttemptedAccPct = weighting.mode === 'custom'
      ? (customDen > 0 ? Math.round((customNum / customDen) * 100) / 100 : null)
      : taskPooledAccPct;
    const pooledAttemptedRetentionPct = weighting.mode === 'custom'
      ? (customDen > 0 && customBaseDen > 0 ? Math.round((customNum / customBaseDen) * 10000) / 100 : null)
      : taskPooledRetentionPct;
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
      meanDeltaPp: meanFinite(armSignalRows.filter((r) => r.paired && r.paired.pairedCount > 0 && r.paired.deltaPp !== null), (r) => r.paired.deltaPp),
      weightedGeoMeanR,
      meanR: weightedGeoMeanR,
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
      meanCompMs: meanFinite(armSignalRows, (r) => r.avgCompMs),
      meanE2eSec,
      e2eDeltaPct,
      totalArmUsd: totalArmUsdAll !== null ? Math.round(totalArmUsdAll * 10000) / 10000 : null,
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
    isPartial: r.totalBenches < maxTotalBenches || r.signalBenches < maxSignalBenches,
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
  return { rankedLeaderboard, floorRows, vsDshBasic, weighting };
}

function appendLeaderboardTable(md, rows, lang = 'en', weighting = null) {
  const isCustomWeight = weighting?.mode === 'custom';
  if (lang === 'zh') {
    const accHdr = isCustomWeight ? '自定义加权均分 %' : '任务池化均分 %';
    const retHdr = isCustomWeight ? '自定义加权保持 %' : '任务池化保持 %';
    md.push(`| 排名 | 压缩方案 | 帕累托 | 有效题库 | 平均完成率 % | ${accHdr} | ${retHdr} | 等题库比值 % | 平均绝对分 % | 平均 Δ pp | 加权几何 R (×) | 平均压后 Tok | 平均压缩耗时 | 平均端到端 (s) | 端到端 Δ% | 总费用 (USD) | 总费用 Δ% | 总步数 Δ% |`);
  } else {
    const accHdr = isCustomWeight ? 'Weighted Acc %' : 'Pooled Acc %';
    const retHdr = isCustomWeight ? 'Weighted Ret. %' : 'Pooled Ret. %';
    md.push(`| Rank | Engine | Pareto | Signal Benches | Mean Completion % | ${accHdr} | ${retHdr} | Macro RoM % | Mean Att. Acc % | Mean Δ pp | GeoMean R (×) | Avg After Tok | Mean Comp ms | Mean E2E (s) | E2E Δ% | Total USD | Total Cost Δ% | Total Steps Δ% |`);
  }
  md.push('|---:|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|');
  for (const row of rows) {
    const paretoCell = row.isPartial
      ? (lang === 'zh' ? '— (残缺)' : '— (Partial)')
      : row.windowIncompatible
        ? (lang === 'zh' ? '— [不适配紧凑硬窗]' : '— [Window-Incompatible]')
        : row.isBudgetDrift
          ? (lang === 'zh' ? '— [预算漂移]' : '— [Budget-Drift]')
          : (row.paretoOptimal ? (lang === 'zh' ? (row.frontierRoleZh ?? row.frontierRole ?? '★ Frontier') : (row.frontierRole ?? '★ Frontier')) : '—');
    const compMsCell = row.wireInterceptMode && row.meanCompMs === null ? 'N/A (inline)' : fmtNum(row.meanCompMs, ' ms', 0);
    const costDelta = row.totalCostDeltaPct !== undefined ? row.totalCostDeltaPct : row.meanCostDeltaPct;
    const stepsDelta = row.totalStepsDeltaPct !== undefined ? row.totalStepsDeltaPct : row.meanStepsDeltaPct;
    const winBadge = row.windowIncompatible
      ? (lang === 'zh' ? ' `[不适配紧凑硬窗]`' : ' `[Window-Incompatible]`')
      : '';
    const armBadges = `${row.isPartial ? ' `[Partial]`' : ''}${winBadge}${row.isBudgetDrift ? ' `[Budget-Drift]`' : ''}`;
    md.push(
      `| ${row.rank} | \`${row.armName}\`${armBadges} | ${paretoCell} | ${row.signalBenches} | ` +
      `${fmtNum(row.meanCompletionPct, '%')} | ${fmtNum(row.pooledAttemptedAccPct ?? row.pooledAccPct, '%')} | ${fmtNum(row.pooledAttemptedRetentionPct ?? row.pooledRetentionPct, '%')} | ${fmtNum(row.macroRatioOfMeansPct ?? row.macroRomPct, '%')} | ` +
      `${fmtNum(row.meanAttemptedAccPct, '%')} | ${fmtDeltaPp(row.meanDeltaPp)} | ` +
      `${fmtNum(row.weightedGeoMeanR ?? row.meanR, '×')} | ${fmtCompactTok(row.avgAfterTokens)} | ${compMsCell} | ` +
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
  const reportTitle = title ?? (isZh ? 'Agent 上下文压缩评测报告' : 'Agent Compaction Benchmark Report');
  const rawBenchIds = Object.keys(benchmarks);
  const benchIds = officialOnly
    ? rawBenchIds.filter((bid) => (benchmarks[bid]?.origin ?? defaultOriginForBench(bid)) !== 'synthetic')
    : rawBenchIds;
  const activeBenchmarks = {};
  for (const bid of benchIds) {
    activeBenchmarks[bid] = {
      ...benchmarks[bid],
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
        const msgNote = r.errorMessage ? String(r.errorMessage).replace(/\s+/g, ' ').slice(0, 160) : '';
        return {
          ...r,
          _bid: bid,
          _drift: drift,
          _budgetDrift: budgetDrift,
          _windowOverflow: windowOverflow,
          benchId: bid,
          code,
          note: [driftNote, budgetDriftNote, overflowNote, msgNote].filter(Boolean).join(' — '),
        };
      }),
  );

  const auditRetries = benchIds.flatMap((bid) =>
    (activeBenchmarks[bid].records ?? [])
      .filter((r) => r.status === 'completed' && !hasNoTriggerDrift(r) && !hasPostCompactionBudgetDrift(r) && !hasWindowOverflow(r) && (r.protocolErrorCount ?? 0) === 0 && (r.auditRejectCount ?? 0) > 0)
      .map((r) => ({
        ...r,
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
  md.push('');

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
    const originCell = fmtOriginLabel(activeBenchmarks[bid].origin, normLang);
    md.push(`| ${bid} | ${activeBenchmarks[bid].name} | ${originCell} | \`${sm.mode ?? runConfig?.sampling?.mode ?? 'replay'}\` | ${sm.seed ?? '—'} | \`${tids.join(', ')}\` |`);
  }
  md.push('');

  md.push(isZh ? '## 指标口径说明 (Metrics Protocol)' : '## Metrics Protocol (Anti-Distortion Summary)');
  md.push('');
  if (isZh) {
    md.push('- **Macro 保持率 (`Macro %`) 与统一全样本分母**: 第 3 节总榜的 `Mean Macro %`、`Mean Attempted Retention %` 与 `Mean Completion %` 统一基于 `allSamples` 全样本计算，杜绝局部触发题库造成的分母错位与倒挂；`N/A (Floor)` 表示题库级裸跑基线为 `0%`；`[Low-Base]` 表示 `0 < pairedBaseAcc < 15%`。');
    md.push('- **总费用聚合 (`Total USD` / `Total Cost Δ%`)**: 第 3 节与第 4 节费用变化按配对题库总美元聚合计算 `(sum(armUsd) - sum(baseUsd)) / sum(baseUsd) × 100`，避免小分母百倍虚高。');
    md.push('- **题库来源与压力改造披露**: `官方原题 (Official)` = 原生公开基准（`B01, B03, B05–B14`）；`官方+压力 (Official+Stress)` = 在官方数据上叠加了长日志填充与 4 条格式约束（`B02`）；`内置合成 (Synthetic)` = 评测台自研基准（`P0` 冒烟、`B04` 多阶段代码审计）。');
    md.push('- **内联代理延迟 (`N/A (inline)`)**: `wireIntercept` / `wireProxy` 臂在本地代理请求路径内即时改写上下文，未单独计时时不以 `0 ms` 计入延迟优势。');
  } else {
    md.push('- **Macro Ratio (`Macro %`) & Unified Denominator**: Section 3 `Mean Macro %`, `Mean Attempted Retention %`, and `Mean Completion %` all share the `allSamples` denominator to avoid partial-trigger inversion; `N/A (Floor)` denotes benchmark-level `uncompressed === 0%`; `[Low-Base]` flags `0 < pairedBaseAcc < 15`.');
    md.push('- **Total-USD Cost Aggregation (`Total Cost Δ%`)**: Section 3 and Section 4 cost deltas aggregate total USD across all paired priced benchmarks rather than averaging per-benchmark percentages.');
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
      const originLabel = fmtOriginLabel(activeBenchmarks[bid].origin);
      const baseE2eMs = m.arms?.['uncompressed']?.allSamples?.avgEndToEndWallMs ?? null;
      for (const [armName, arm] of Object.entries(m.arms ?? {})) {
        if (noDsh && armName === 'dsh-basic') continue;
        const s = arm.allSamples;
        const trig = arm.compactionTriggeredOnly;
        const isBase = armName === 'uncompressed';
        const rShow = isBase ? s?.avgCompressionRatio : (trig?.avgCompressionRatio ?? s?.avgCompressionRatio);
        const totShow = trig?.avgTotalCompactionWallMs ?? s?.avgTotalCompactionWallMs;
        const e2eMs = s?.avgEndToEndWallMs ?? null;
        const e2eDeltaPct = isBase ? 0 : fmtPctChange(e2eMs, baseE2eMs);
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
    const allAgg = computeModelAggregates(activeBenchmarks, benchIds, modelId, noDsh, weightsSpec);
    leaderboardByModel[modelId] = allAgg.rankedLeaderboard;
    if (!noDsh) vsDshBasicByModel[modelId] = allAgg.vsDshBasic;

    const modelOfficialNonP0 = officialBenchIds.filter((bid) => bid !== 'P0' && activeBenchmarks[bid]?.byModel?.[modelId]);
    const modelHasSyntheticNonP0 = syntheticNonP0Ids.some((bid) => activeBenchmarks[bid]?.byModel?.[modelId]);
    const includeOfficialSplit = !officialOnly && modelHasSyntheticNonP0 && modelOfficialNonP0.length > 0;
    const officialAgg = includeOfficialSplit ? computeModelAggregates(activeBenchmarks, officialBenchIds, modelId, noDsh, weightsSpec) : null;
    if (officialAgg) {
      leaderboardOfficialByModel[modelId] = officialAgg.rankedLeaderboard;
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
      noDsh,
      weighting: allAgg.weighting,
      lang: 'zh',
    });
    const summaryLinesActive = isZh ? summaryLinesZh : summaryLinesEn;

    let officialBundle = null;
    if (officialAgg) {
      const officialAnomalies = modelAnomalies.filter((a) => officialBenchIds.includes(a.benchId));
      const officialAuditRetries = modelAuditRetries.filter((a) => officialBenchIds.includes(a.benchId));
      const offEn = buildDeterministicSummaryLines({
        modelDisplay: `${sampleDisplay} (Official-Only)`,
        leaderboard: officialAgg.rankedLeaderboard,
        vsDshBasic: officialAgg.vsDshBasic,
        anomalies: officialAnomalies,
        auditRetries: officialAuditRetries,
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
        noDsh,
        weighting: officialAgg.weighting,
        lang: 'zh',
      });
      officialBundle = {
        summaryLines: isZh ? offZh : offEn,
        summaryLinesByLang: { en: offEn, zh: offZh },
        viz: buildModelVisualizationData({
          modelId,
          benchmarks: activeBenchmarks,
          leaderboard: officialAgg.rankedLeaderboard,
          vsDshBasic: officialAgg.vsDshBasic,
          noDsh,
          officialOnly: true,
          weighting: officialAgg.weighting,
        }),
        leaderboard: officialAgg.rankedLeaderboard,
        vsDshBasic: noDsh ? null : officialAgg.vsDshBasic,
        weighting: serializeWeighting(officialAgg.weighting),
        benchRows: buildScopeBenchRows(officialBenchIds, modelId, officialAnomalies),
        anomalies: officialAnomalies,
        auditRetries: officialAuditRetries,
      };
    }

    modelsDataForHtml[modelId] = {
      modelDisplay: sampleDisplay,
      cacheRoutingNoise: cacheRoutingNoiseByModel[modelId],
      all: {
        summaryLines: summaryLinesActive,
        summaryLinesByLang: { en: summaryLinesEn, zh: summaryLinesZh },
        viz: vizAll,
        leaderboard: allAgg.rankedLeaderboard,
        vsDshBasic: noDsh ? null : allAgg.vsDshBasic,
        weighting: serializeWeighting(allAgg.weighting),
        benchRows: buildScopeBenchRows(benchIds, modelId, modelAnomalies),
        anomalies: modelAnomalies,
        auditRetries: modelAuditRetries,
      },
      officialOnly: officialBundle,
    };

    md.push(`## ${isZh ? '模型' : 'Model'}: ${sampleDisplay} (\`${modelId}\`)`);
    md.push('');
    if (mBil) {
      const hitPct = mBil.inputTokens > 0 ? ((mBil.cachedInputTokens / mBil.inputTokens) * 100).toFixed(2) : '0.00';
      md.push(isZh
        ? `- 请求数: **${mBil.requests}** | 输入: ${mBil.inputTokens.toLocaleString()} tok (缓存命中: ${mBil.cachedInputTokens.toLocaleString()} tok, **${hitPct}%**) | 输出: ${mBil.outputTokens.toLocaleString()} tok | 费用: **${fmtUsd(mBil.usd)}**`
        : `- Requests: **${mBil.requests}** | Input: ${mBil.inputTokens.toLocaleString()} tok (Cached: ${mBil.cachedInputTokens.toLocaleString()} tok, **${hitPct}%**) | Output: ${mBil.outputTokens.toLocaleString()} tok | Cost: **${fmtUsd(mBil.usd)}**`);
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
      const cls = m.floorClassification ?? classifyFloorBenchmark((activeBenchmarks[bid].records ?? []).filter((r) => r.modelId === modelId && r.arm === 'uncompressed'));
      const originCell = fmtOriginLabel(activeBenchmarks[bid].origin, normLang);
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
        const e2eDelta = isBase ? 0 : fmtPctChange(e2eMs, baseE2eMs);
        const csShow = trig?.avgCompactionSelfPct ?? s?.avgCompactionSelfPct;
        const r1Show = trig?.avgR1Pct ?? s?.avgR1Pct;
        const r2Show = trig?.avgR2ToR6SteadyPct ?? s?.avgR2ToR6SteadyPct;
        const costDelta = isBase ? 0 : fmtPctChange(s?.usd, baseUsd);
        const stepsDelta = isBase ? 0 : (trig?.avgStepsDeltaPct ?? s?.avgStepsDeltaPct);

        const isInlineArm = Boolean(arm.wireInterceptMode);
        const compLatencyCell = (isInlineArm && totShow === null)
          ? 'N/A (inline)'
          : `${fmtNum(s2Show, '', 0)} / ${fmtNum(totShow, '', 0)}`;

        md.push(
          `| ${bid} | ${originCell} | ${bandLabel} | \`${armName}\` | ${arm.completedCount}/${att} (${arm.triggeredCount})${warn} | ` +
          `${fmtNum(arm.completedAccuracyPct, '%')} | ${fmtNum(arm.attemptedAccuracyPct, '%')} | ` +
          `${isBase ? (cls.band === 'floor' ? 'N/A (Floor)' : '100.00%') : fmtAttemptedRetention(arm)} | ` +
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
        ? `> 口径说明（**自定义权重: \`${modelWeighting.rawExpr}\`**）：归一化题库权重为 ${modelWeighting.effExpr}；总榜的 \`自定义加权均分 %\`、\`自定义加权保持 %\`、帕累托质量轴及 \`加权几何 R\` 均严格按上述权重加权计算；\`Macro RoM %\` 保留等题库对比视角，\`Total Cost Δ%\` 与 \`Total Steps Δ%\` 按配对总量聚合；\`[Partial]\` 残缺臂不参与 \`★ Frontier\` 支配。`
        : `> Note (**Custom Weighting: \`${modelWeighting.rawExpr}\`**): Effective normalized weights = ${modelWeighting.effExpr}. Leaderboard \`Weighted Acc %\`, \`Weighted Ret. %\`, Pareto quality axis, and \`GeoMean R (×)\` use these custom weights; \`Macro RoM %\` retains equal-benchmark weighting; \`Total Cost Δ%\` and \`Total Steps Δ%\` aggregate totals; \`[Partial]\` arms are excluded from Pareto dominance.`);
    } else {
      md.push(isZh
        ? '> 口径说明（默认按任务数加权）：`Pooled Ret. %`（全非 `P0` 题库按任务数加权聚合的 Ratio of Means，包含 `0→1` 救活得分，作为主榜排序与帕累托前沿质量轴）与 `Macro RoM %`（等题库均值比值）均基于 `allSamples` 全样本，彻底消除小分母比值杠杆；`Total Cost Δ%` 按全套已配对题库总美元聚合计算；`[Partial]` 残缺臂不参与 `★ Frontier` 支配。'
        : '> Note (Default task-count weighting): Leaderboard ranking & `★ Frontier` maximize `Pooled Ret. %` (task-weighted Ratio of Means across all non-`P0` benchmarks including `0→1` Floor rescues) alongside `Mean R (×)` and `Mean Completion %`; `Macro RoM %` reports equal-benchmark Ratio of Means. Both eliminate tiny-sample 200% ratio leverage. `Total Cost Δ%` aggregates total paired USD; `[Partial]` arms are excluded from Pareto dominance.');
    }
    md.push('');

    if (officialAgg) {
      md.push(isZh
        ? '#### Official-Only 排行榜（排除内置合成题库 `P0` / `B04`）'
        : '#### Official-Only Leaderboard (excluding synthetic `P0` / `B04`)');
      md.push('');
      appendLeaderboardTable(md, officialAgg.rankedLeaderboard, normLang, officialAgg.weighting);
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
    md.push(`- **Global Requests**: ${t.totalRequests ?? 0} | **Total Cost**: ${t.priced ? fmtUsd(t.globalUsd) : 'Unpriced (tokens-only mode)'}`);
  } else {
    md.push('- *No billing summary supplied (token telemetry preserved per record).*');
  }
  md.push('');

  md.push(isZh
    ? `## 异常与阈值漂移告警 (${anomalies.length})`
    : `## Non-Completed / Audit Alerts (${anomalies.length})`);
  md.push('');
  for (const r of anomalies.slice(0, 100)) {
    const driftTag = r._drift ? `, NO_TRIGGER_DRIFT (peakWire=${r.peakWireInputTokens ?? r.details?.noTriggerDiagnostic?.peakWireInputTokens ?? '?'} vs thr=${r.alignedThresholdTokens ?? r.details?.noTriggerDiagnostic?.alignedThresholdTokens ?? '?'})` : '';
    const bdDiag = r.postCompactionBudgetDrift ?? r.details?.postCompactionBudgetDrift;
    const bdTag = r._budgetDrift ? `, POST_COMPACTION_BUDGET_DRIFT (after=${r.wireAfterCompactionInput ?? bdDiag?.wireAfterCompactionInput ?? '—'}, peakWire=${r.peakWireInputTokens ?? bdDiag?.peakWireInputTokens ?? '?'} vs thr=${r.alignedThresholdTokens ?? bdDiag?.alignedThresholdTokens ?? '?'})` : '';
    const woTag = r._windowOverflow ? `, WINDOW_OVERFLOW (count=${r.windowOverflowCount}, peakWire=${r.peakWireInputTokens ?? '?'} vs strictLimit=${r.strictWindowLimit ?? '?'})` : '';
    md.push(`- **${r._bid} / ${r.taskId} / ${r.modelId} / \`${r.arm}\`**: status=\`${r.status}\`, code=\`${r.code}\`, acc=${r.passed}/${r.total}, protoErr=${r.protocolErrorCount ?? 0}${driftTag}${bdTag}${woTag}${r.errorMessage ? ` — ${String(r.errorMessage).replace(/\s+/g, ' ').slice(0, 160)}` : ''}`);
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
    leaderboard: leaderboardByModel,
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
    leaderboard: leaderboardByModel,
    leaderboardOfficialOnly: summaryOut.leaderboardOfficialOnly,
    vsDshBasic: noDsh ? null : vsDshBasicByModel,
    vsDshBasicOfficialOnly: summaryOut.vsDshBasicOfficialOnly,
  };
}
