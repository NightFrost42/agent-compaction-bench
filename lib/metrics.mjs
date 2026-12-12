const round2 = (v) => (v === null || v === undefined || !Number.isFinite(v) ? null : Math.round(v * 100) / 100);
const round6 = (v) => (v === null || v === undefined || !Number.isFinite(v) ? null : Math.round(v * 1e6) / 1000000);
const mean = (arr) => (arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : null);

export const ASSERT_EPS = 1e-6;
export const MIN_FRONTIER_QUALITY_PCT = 70;
export const PARETO_QUALITY_EPS = 1.0;
export const PARETO_SAVED_PCT_EPS = 3.0;

/**
 * Extract partial-credit subtest progress (`{ passed, total, pct }`) from a record when available.
 */
export function extractPartialCredit(rec) {
  if (!rec || typeof rec !== 'object') return null;
  if (rec.partialCredit && typeof rec.partialCredit.pct === 'number' && Number.isFinite(rec.partialCredit.pct)) {
    return rec.partialCredit;
  }
  const d = rec.details;
  if (!d || typeof d !== 'object') return null;
  if (typeof d.f2pMatched === 'number' && typeof d.f2pTotal === 'number' && d.f2pTotal > 0) {
    return { passed: d.f2pMatched, total: d.f2pTotal, pct: round2((d.f2pMatched / d.f2pTotal) * 100) };
  }
  if (typeof d.f2pPassed === 'number' && typeof d.f2pTotal === 'number' && d.f2pTotal > 0) {
    return { passed: d.f2pPassed, total: d.f2pTotal, pct: round2((d.f2pPassed / d.f2pTotal) * 100) };
  }
  if (typeof d.sgcPassCount === 'number' && typeof d.sgcTotal === 'number' && d.sgcTotal > 0) {
    return { passed: d.sgcPassCount, total: d.sgcTotal, pct: round2((d.sgcPassCount / d.sgcTotal) * 100) };
  }
  if (typeof d.verifierTail === 'string') {
    const passed = Number(/(\d+)\s+passed\b/i.exec(d.verifierTail)?.[1] ?? 0);
    const failed = Number(/(\d+)\s+failed\b/i.exec(d.verifierTail)?.[1] ?? 0);
    const errors = Number(/(\d+)\s+error(?:s)?\b/i.exec(d.verifierTail)?.[1] ?? 0);
    const total = passed + failed + errors;
    if (total > 0) return { passed, total, pct: round2((passed / total) * 100) };
  }
  return null;
}

export function isScoredAttempt(r) {
  return r.status === 'completed' || (r.status === 'failed' && !['INVALID_JUDGE_RESULT', 'WORKER_NO_RESULT'].includes(r.errorCode));
}

/**
 * Compute paired macro-retention, completed/attempted accuracy, attempted retention,
 * 2x2 flip / continuous 4-bucket distribution, baseline-solved fidelity, and partial credit.
 */
export function computePairedArmMetrics(modelRecs, armName, { triggeredOnly = false } = {}) {
  const recs = Array.isArray(modelRecs) ? modelRecs : [];
  const baseCompletedByTask = new Map();
  const baseAttemptedByTask = new Map();
  for (const r of recs) {
    if (r.arm === 'uncompressed') {
      baseAttemptedByTask.set(r.taskId, r);
      if (r.status === 'completed') baseCompletedByTask.set(r.taskId, r);
    }
  }

  const armRecs = recs.filter((r) => r.arm === armName);
  const completedAll = armRecs.filter((r) => r.status === 'completed');
  const sliceRecs = triggeredOnly ? completedAll.filter((r) => r.compactionTriggered) : completedAll;

  const completedAccuracyPct = sliceRecs.length
    ? round6(mean(sliceRecs.map((r) => Number(r.accuracyPct ?? 0))))
    : null;

  const attemptedCount = armRecs.length;
  const completedCount = completedAll.length;
  const incompleteCount = attemptedCount - completedCount;
  const completionRatePct = attemptedCount > 0 ? round2((completedCount / attemptedCount) * 100) : null;

  const scored = armRecs.filter(isScoredAttempt);
  const attemptedAccuracyPct = scored.length > 0
    ? round6(mean(scored.map((r) => (r.status === 'completed' ? Number(r.accuracyPct ?? 0) : 0))))
    : null;

  const attemptedPaired = [];
  for (const r of armRecs) {
    const base = baseAttemptedByTask.get(r.taskId);
    if (base && isScoredAttempt(base) && isScoredAttempt(r)) attemptedPaired.push({ base, arm: r });
  }
  const attBaseRaw = attemptedPaired.length
    ? mean(attemptedPaired.map((p) => (p.base.status === 'completed' ? Number(p.base.accuracyPct ?? 0) : 0)))
    : null;
  const attArmRaw = attemptedPaired.length
    ? mean(attemptedPaired.map((p) => (p.arm.status === 'completed' ? Number(p.arm.accuracyPct ?? 0) : 0)))
    : null;
  const attemptedDeltaPp = attemptedPaired.length ? round2(attArmRaw - attBaseRaw) : null;
  const attemptedRetentionPct = attemptedPaired.length && attBaseRaw > 0
    ? round6((attArmRaw / attBaseRaw) * 100)
    : null;

  const pairedTasks = [];
  for (const r of sliceRecs) {
    const base = baseCompletedByTask.get(r.taskId);
    if (base) pairedTasks.push({ taskId: r.taskId, base, arm: r });
  }

  const pairedCount = pairedTasks.length;
  const pairedBaseAccRaw = pairedCount > 0 ? mean(pairedTasks.map((p) => Number(p.base.accuracyPct ?? 0))) : null;
  const pairedArmAccRaw = pairedCount > 0 ? mean(pairedTasks.map((p) => Number(p.arm.accuracyPct ?? 0))) : null;
  const pairedBaseAcc = round2(pairedBaseAccRaw);
  const pairedArmAcc = round2(pairedArmAccRaw);
  const deltaPp = pairedCount > 0 ? round2(pairedArmAccRaw - pairedBaseAccRaw) : null;

  let macroRetentionPct = null;
  if (pairedCount > 0 && pairedBaseAccRaw > 0) {
    macroRetentionPct = round6((pairedArmAccRaw / pairedBaseAccRaw) * 100);
  }

  const lowBaseFlag = pairedCount > 0 && pairedBaseAccRaw > 0 && pairedBaseAccRaw < 15;
  const isFloorPaired = pairedCount > 0 && pairedBaseAccRaw === 0;

  let scoringMode = 'continuous';
  let pairedFlip = null;
  let baselineSolvedFidelityPct = null;

  if (pairedCount > 0) {
    const isBinary = pairedTasks.every(
      ({ base, arm }) =>
        (base.total ?? 1) === 1 &&
        (arm.total ?? 1) === 1 &&
        (base.accuracyPct === 0 || base.accuracyPct === 100) &&
        (arm.accuracyPct === 0 || arm.accuracyPct === 100),
    );
    if (isBinary) {
      scoringMode = 'binary';
      let keep = 0;
      let regress = 0;
      let rescue = 0;
      let floor = 0;
      for (const { base, arm } of pairedTasks) {
        const bOk = Number(base.accuracyPct) === 100;
        const aOk = Number(arm.accuracyPct) === 100;
        if (bOk && aOk) keep += 1;
        else if (bOk && !aOk) regress += 1;
        else if (!bOk && aOk) rescue += 1;
        else floor += 1;
      }
      const denom = keep + regress;
      baselineSolvedFidelityPct = denom > 0 ? round2((keep / denom) * 100) : null;
      pairedFlip = { keep, regress, rescue, floor, baselineSolvedDenom: denom };
    } else {
      scoringMode = 'continuous';
      let improved = 0;
      let degraded = 0;
      let tied = 0;
      let zeroBase = 0;
      let zeroBaseTotal = 0;
      for (const { base, arm } of pairedTasks) {
        const b = Number(base.accuracyPct ?? 0);
        const a = Number(arm.accuracyPct ?? 0);
        if (b === 0) zeroBaseTotal += 1;
        if (a > b + ASSERT_EPS) improved += 1;
        else if (a < b - ASSERT_EPS) degraded += 1;
        else if (b === 0 && a === 0) zeroBase += 1;
        else tied += 1;
      }
      pairedFlip = { improved, tied, degraded, zeroBase, zeroBaseTotal };
    }
  }

  const pcVals = sliceRecs.map((r) => extractPartialCredit(r)?.pct).filter((v) => typeof v === 'number' && Number.isFinite(v));
  const partialCreditAvgPct = pcVals.length ? round2(mean(pcVals)) : null;

  return {
    armName,
    triggeredOnly,
    sliceCount: sliceRecs.length,
    attemptedCount,
    completedCount,
    incompleteCount,
    completionRatePct,
    completedAccuracyPct,
    attemptedAccuracyPct,
    attemptedRetentionPct,
    attemptedDeltaPp,
    pairedCount,
    pairedBaseAcc,
    pairedArmAcc,
    deltaPp,
    macroRetentionPct,
    lowBaseFlag,
    isFloorPaired,
    scoringMode,
    pairedFlip,
    baselineSolvedFidelityPct,
    partialCreditAvgPct,
    _raw: { pairedBaseAccRaw, pairedArmAccRaw, attBaseRaw, attArmRaw },
  };
}

export function classifyFloorBenchmark(uncompressedCompletedRecs) {
  const recs = Array.isArray(uncompressedCompletedRecs) ? uncompressedCompletedRecs.filter((r) => r.status === 'completed') : [];
  if (recs.length === 0) {
    return { isFloorBench: false, band: 'empty', baseAccPct: null, count: 0 };
  }
  const baseAccPct = round2(mean(recs.map((r) => Number(r.accuracyPct ?? 0))));
  if (baseAccPct === 0) {
    return { isFloorBench: true, band: 'floor', baseAccPct: 0, count: recs.length };
  }
  if (baseAccPct < 15) {
    return { isFloorBench: false, band: 'low-base', baseAccPct, count: recs.length };
  }
  return { isFloorBench: false, band: 'signal', baseAccPct, count: recs.length };
}

/**
 * Mandatory pre-report assertions (1e-6 floating-point tolerance):
 * 1) pairedBaseAcc === 0 -> macroRetentionPct === null
 * 2) pairedBaseAcc > 0 && |pairedArmAcc - pairedBaseAcc| < 1e-6 -> |macroRetentionPct - 100| < 1e-6
 * 3) pairedBaseAcc > 0 && pairedArmAcc > pairedBaseAcc + 1e-6 -> macroRetentionPct > 100
 */
export function assertMacroRetentionInvariants(entries) {
  const list = Array.isArray(entries) ? entries : [];
  for (const entry of list) {
    const label = entry?.label ?? 'unknown';
    const pairedCount = entry?.pairedCount ?? 0;
    if (pairedCount <= 0) continue;
    const baseRaw = entry?.pairedBaseAccRaw ?? entry?._raw?.pairedBaseAccRaw;
    const armRaw = entry?.pairedArmAccRaw ?? entry?._raw?.pairedArmAccRaw;
    const macro = entry?.macroRetentionPct;
    if (typeof baseRaw !== 'number' || typeof armRaw !== 'number') {
      throw new Error(`ASSERTION_FAILED [${label}]: missing raw paired accuracies`);
    }
    if (baseRaw === 0 && macro !== null) {
      throw new Error(`ASSERTION_FAILED [${label}]: pairedBaseAcc === 0 must yield macroRetentionPct === null, got ${macro}`);
    }
    if (baseRaw > 0 && Math.abs(armRaw - baseRaw) < ASSERT_EPS) {
      if (typeof macro !== 'number' || Math.abs(macro - 100) >= ASSERT_EPS) {
        throw new Error(`ASSERTION_FAILED [${label}]: |pairedArmAcc - pairedBaseAcc| < 1e-6 must yield |macroRetentionPct - 100| < 1e-6, got ${macro}`);
      }
    }
    if (baseRaw > 0 && armRaw > baseRaw + ASSERT_EPS) {
      if (typeof macro !== 'number' || !(macro > 100)) {
        throw new Error(`ASSERTION_FAILED [${label}]: pairedArmAcc (${armRaw}) > pairedBaseAcc (${baseRaw}) must yield macroRetentionPct > 100, got ${macro}`);
      }
    }
  }
  return list.length;
}

/**
 * Compute 2D ε-Pareto frontier & leaderboard ranking across competing engines.
 * Partial-coverage arms (`isPartial: true`) are excluded from Pareto frontier dominance and ranked after full-coverage arms.
 * Maximizes classic 2D core tradeoff: `(quality = pooledAttemptedRetentionPct, tokenSavingsPct = (1 - 1 / compRatio) * 100)`
 * with engineering noise dead-zone (`PARETO_QUALITY_EPS = 1.0 pp`, `PARETO_SAVED_PCT_EPS = 3.0%`).
 */
export function computeParetoFrontier(engineRows = []) {
  const QUALITY_EPS = PARETO_QUALITY_EPS;
  const SAVED_PCT_EPS = PARETO_SAVED_PCT_EPS;
  const list = (Array.isArray(engineRows) ? engineRows : []).map((r) => ({ ...r }));
  const qualityOf = (r) => (
    Number.isFinite(r.pooledAttemptedRetentionPct)
      ? r.pooledAttemptedRetentionPct
      : (Number.isFinite(r.pooledRetentionPct)
          ? r.pooledRetentionPct
          : (Number.isFinite(r.macroRatioOfMeansPct)
              ? r.macroRatioOfMeansPct
              : (Number.isFinite(r.macroRomPct)
                  ? r.macroRomPct
                  : (Number.isFinite(r.meanAttemptedRetentionPct)
                      ? r.meanAttemptedRetentionPct
                      : (Number.isFinite(r.meanMacroPct)
                          ? r.meanMacroPct
                          : (Number.isFinite(r.meanDeltaPp) ? r.meanDeltaPp : -Infinity))))))
  );
  const compOf = (r) => (
    Number.isFinite(r.weightedGeoMeanR)
      ? r.weightedGeoMeanR
      : (Number.isFinite(r.meanR) ? r.meanR : 1)
  );
  const savedPctOf = (r) => {
    const c = compOf(r);
    return Number.isFinite(c) && c > 0 ? (1 - 1 / c) * 100 : 0;
  };
  const epsDominates = (a, b) => {
    const qa = qualityOf(a);
    const qb = qualityOf(b);
    const sa = savedPctOf(a);
    const sb = savedPctOf(b);
    if (qa < qb - QUALITY_EPS) return false;
    if (sa < sb - SAVED_PCT_EPS) return false;
    return (qa > qb + QUALITY_EPS) || (sa > sb + SAVED_PCT_EPS);
  };

  const eligibleRows = list.filter(
    (r) => !r.isPartial && !r.isBudgetDrift && !r.windowIncompatible && qualityOf(r) >= MIN_FRONTIER_QUALITY_PCT,
  );
  const subUsableRows = list.filter(
    (r) => !r.isPartial && !r.isBudgetDrift && !r.windowIncompatible && qualityOf(r) < MIN_FRONTIER_QUALITY_PCT,
  );
  const excludedNonPartialRows = list.filter((r) => !r.isPartial && (r.isBudgetDrift || r.windowIncompatible));
  const partialRows = list.filter((r) => r.isPartial);

  for (let i = 0; i < eligibleRows.length; i++) {
    let dominated = false;
    for (let j = 0; j < eligibleRows.length; j++) {
      if (i !== j && epsDominates(eligibleRows[j], eligibleRows[i])) {
        dominated = true;
        break;
      }
    }
    eligibleRows[i].paretoOptimal = !dominated;
    eligibleRows[i].isSubUsable = false;
  }
  const frontierEligible = eligibleRows.filter((r) => r.paretoOptimal);
  const maxFrontierQ = frontierEligible.length ? Math.max(...frontierEligible.map(qualityOf)) : -Infinity;
  const maxFrontierR = frontierEligible.length ? Math.max(...frontierEligible.map(compOf)) : -Infinity;
  for (const r of eligibleRows) {
    if (!r.paretoOptimal) {
      r.frontierRole = '—';
      r.frontierRoleZh = '—';
    } else if (qualityOf(r) >= maxFrontierQ - ASSERT_EPS) {
      r.frontierRole = '★ Frontier (Best Quality)';
      r.frontierRoleZh = '★ Frontier (质量领先)';
    } else if (compOf(r) >= maxFrontierR - ASSERT_EPS) {
      r.frontierRole = '★ Frontier (High R)';
      r.frontierRoleZh = '★ Frontier (高压缩)';
    } else {
      r.frontierRole = '★ Frontier (Balanced)';
      r.frontierRoleZh = '★ Frontier (均衡)';
    }
  }
  for (const r of subUsableRows) {
    r.paretoOptimal = false;
    r.isSubUsable = true;
    r.frontierRole = '— [Sub-Usable]';
    r.frontierRoleZh = '— [低于可用线]';
  }
  for (const r of excludedNonPartialRows) {
    r.paretoOptimal = false;
    r.isSubUsable = false;
    if (r.windowIncompatible) {
      r.frontierRole = '— [Window-Incompatible]';
      r.frontierRoleZh = '— [不适配紧凑硬窗]';
    } else {
      r.frontierRole = '— [Budget-Drift]';
      r.frontierRoleZh = '— [预算漂移]';
    }
  }
  for (const r of partialRows) {
    r.paretoOptimal = false;
    r.isSubUsable = false;
    r.frontierRole = '— (Partial)';
    r.frontierRoleZh = '— (残缺)';
  }

  const cmp = (a, b) => {
    const qa = qualityOf(a);
    const qb = qualityOf(b);
    if (Math.abs(qb - qa) > ASSERT_EPS) return qb - qa;
    const daRaw = Number.isFinite(a.pooledDeltaPp) ? a.pooledDeltaPp : a.meanDeltaPp;
    const dbRaw = Number.isFinite(b.pooledDeltaPp) ? b.pooledDeltaPp : b.meanDeltaPp;
    const da = Number.isFinite(daRaw) ? daRaw : -Infinity;
    const db = Number.isFinite(dbRaw) ? dbRaw : -Infinity;
    if (Math.abs(db - da) > ASSERT_EPS) return db - da;
    const ra = compOf(a);
    const rb = compOf(b);
    if (Math.abs(rb - ra) > ASSERT_EPS) return rb - ra;
    const ta = Number.isFinite(a.meanE2eSec) ? a.meanE2eSec : Infinity;
    const tb = Number.isFinite(b.meanE2eSec) ? b.meanE2eSec : Infinity;
    if (ta !== tb) return ta - tb;
    return String(a.armName).localeCompare(String(b.armName));
  };

  const normalRanked = [...eligibleRows, ...subUsableRows].sort(cmp);
  excludedNonPartialRows.sort(cmp);
  partialRows.sort(cmp);

  return [...normalRanked, ...excludedNonPartialRows, ...partialRows].map((row, idx) => ({ ...row, rank: row.isPartial ? null : idx + 1 }));
}

// The selected job may be only one of several attempts for a task.
export function extractRecordUsd(rec) {
  if (!rec || typeof rec !== 'object') return null;
  for (const key of ['usd', 'normalizedUsd', 'costUsd']) {
    if (typeof rec[key] === 'number' && Number.isFinite(rec[key])) return rec[key];
  }
  for (const [k, v] of Object.entries(rec)) {
    if (!k.startsWith('attempted') && !/creditUsd$/i.test(k) && /usd$/i.test(k) && Number.isFinite(v)) return v;
  }
  return null;
}

export function knownTaskUsd(rec) {
  return rec.taskLedger?.knownUsd ?? rec.attemptedUsd ?? extractRecordUsd(rec);
}

export function comparableTaskUsd(rec) {
  if (rec.unpricedAttempts || rec.usageTotals?.unpriced || rec.usageTotals?.missingUsage ||
      rec.taskLedger?.unpriced || rec.taskLedger?.matched === false || extractRecordUsd(rec) == null) return null;
  const total = knownTaskUsd(rec);
  return Number.isFinite(total) ? total : null;
}

/**
 * Compute paired head-to-head win/tie/loss and 5-dimension deltas of every competitor arm
 * against `baselineArm` (default `'dsh-basic'`) for a given `modelId`.
 * Dimensions:
 * 1) Accuracy (pp)  2) Compression Ratio R (x)  3) Compaction Wall Time (ms)
 * 4) Steady KV Cache Hit (pp)  5) Cost (%) & Steps (%)
 */
export function computeHeadToHeadVsBaseline(
  benchmarks,
  modelId,
  { baselineArm = 'dsh-basic', excludeBenchIds = ['P0'] } = {},
) {
  const excluded = new Set(excludeBenchIds);
  const benchIds = Object.keys(benchmarks ?? {}).filter((bid) => !excluded.has(bid));
  const competitorSet = new Set();
  let hasBaseline = false;

  const byBenchMaps = new Map();
  for (const bid of benchIds) {
    const recs = (benchmarks[bid]?.records ?? []).filter((r) => String(r.modelId ?? r.model ?? 'default') === modelId);
    const baseByTask = new Map();
    const byArmTask = new Map();
    for (const r of recs) {
      const tid = String(r.taskId);
      if (r.arm === baselineArm) {
        if (r.status === 'completed') hasBaseline = true;
        const prev = baseByTask.get(tid);
        if (!prev || r.status === 'completed' || prev.status !== 'completed') {
          baseByTask.set(tid, r);
        }
      } else if (r.arm && r.arm !== 'uncompressed') {
        competitorSet.add(r.arm);
        if (!byArmTask.has(r.arm)) byArmTask.set(r.arm, new Map());
        const armMap = byArmTask.get(r.arm);
        const prev = armMap.get(tid);
        if (!prev || r.status === 'completed' || prev.status !== 'completed') {
          armMap.set(tid, r);
        }
      }
    }
    byBenchMaps.set(bid, { baseByTask, byArmTask });
  }

  const avgNums = (arr) => (arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : null);
  const sumNums = (arr) => (arr.length ? arr.reduce((a, b) => a + b, 0) : null);
  const geoMean = (arr) => (arr.length ? Math.exp(arr.reduce((s, v) => s + Math.log(v), 0) / arr.length) : null);
  const effAcc = (r) => (r.status === 'completed' ? Number(r.accuracyPct ?? 0) : 0);

  const competitors = [];
  for (const armName of [...competitorSet].sort((a, b) => a.localeCompare(b))) {
    const benchRecord = { win: 0, tie: 0, loss: 0 };
    const taskRecord = { win: 0, tie: 0, loss: 0 };
    let pairedBenchCount = 0;
    let pairedTaskCount = 0;

    let totalAccDeltaSum = 0;
    let armLogRSum = 0;
    let baseLogRSum = 0;
    let totalRTasks = 0;
    let totalCompMsDeltaSum = 0;
    let totalCompMsTasks = 0;
    let totalCacheDeltaSum = 0;
    let totalCacheTasks = 0;
    const perBenchmark = [];
    let totalArmUsd = 0;
    let totalBaseUsd = 0;
    let hasPricedCostPair = false;
    let totalArmSteps = 0;
    let totalBaseSteps = 0;
    let totalArmE2eMs = 0;
    let totalBaseE2eMs = 0;
    let totalE2eTaskCount = 0;
    let armIsWireIntercept = false;

    for (const bid of benchIds) {
      const { baseByTask, byArmTask } = byBenchMaps.get(bid);
      const armMap = byArmTask.get(armName);
      if (!armMap || baseByTask.size === 0) continue;

      const pairs = [];
      for (const [tid, armRec] of armMap.entries()) {
        const baseRec = baseByTask.get(tid);
        if (baseRec && isScoredAttempt(baseRec) && isScoredAttempt(armRec)) pairs.push({ taskId: tid, base: baseRec, arm: armRec });
      }
      if (pairs.length === 0) continue;
      if (pairs.some((p) => Boolean(p.arm.wireInterceptMode))) armIsWireIntercept = true;

      pairedBenchCount += 1;
      pairedTaskCount += pairs.length;

      for (const { base, arm } of pairs) {
        const aAcc = effAcc(arm);
        const bAcc = effAcc(base);
        totalAccDeltaSum += aAcc - bAcc;
        if (aAcc > bAcc + ASSERT_EPS) taskRecord.win += 1;
        else if (aAcc < bAcc - ASSERT_EPS) taskRecord.loss += 1;
        else taskRecord.tie += 1;
      }

      const armAccMean = avgNums(pairs.map((p) => effAcc(p.arm)));
      const baseAccMean = avgNums(pairs.map((p) => effAcc(p.base)));
      const accDeltaPp = round2(armAccMean - baseAccMean);

      let benchOutcome = 'tie';
      if (armAccMean > baseAccMean + ASSERT_EPS) {
        benchRecord.win += 1;
        benchOutcome = 'win';
      } else if (armAccMean < baseAccMean - ASSERT_EPS) {
        benchRecord.loss += 1;
        benchOutcome = 'loss';
      } else {
        benchRecord.tie += 1;
      }

      const completedPairs = pairs.filter((p) => p.arm.status === 'completed' && p.base.status === 'completed');

      const rPairs = completedPairs.filter(
        (p) =>
          typeof p.arm.compressionRatio === 'number' &&
          Number.isFinite(p.arm.compressionRatio) &&
          p.arm.compressionRatio > 0 &&
          typeof p.base.compressionRatio === 'number' &&
          Number.isFinite(p.base.compressionRatio) &&
          p.base.compressionRatio > 0,
      );
      let rDeltaX = null;
      if (rPairs.length > 0) {
        const armGeo = geoMean(rPairs.map((p) => p.arm.compressionRatio));
        const baseGeo = geoMean(rPairs.map((p) => p.base.compressionRatio));
        rDeltaX = round2(armGeo - baseGeo);
        for (const p of rPairs) {
          armLogRSum += Math.log(p.arm.compressionRatio);
          baseLogRSum += Math.log(p.base.compressionRatio);
          totalRTasks += 1;
        }
      }

      const msPairs = completedPairs.filter(
        (p) =>
          typeof p.arm.totalCompactionWallMs === 'number' &&
          Number.isFinite(p.arm.totalCompactionWallMs) &&
          typeof p.base.totalCompactionWallMs === 'number' &&
          Number.isFinite(p.base.totalCompactionWallMs),
      );
      const compMsDelta = msPairs.length
        ? Math.round(avgNums(msPairs.map((p) => p.arm.totalCompactionWallMs)) - avgNums(msPairs.map((p) => p.base.totalCompactionWallMs)))
        : null;
      if (msPairs.length > 0) {
        for (const p of msPairs) {
          totalCompMsDeltaSum += p.arm.totalCompactionWallMs - p.base.totalCompactionWallMs;
          totalCompMsTasks += 1;
        }
      }

      const cacheOf = (r) => {
        const steady = r.R2ToR6SteadyPct;
        if (typeof steady === 'number' && Number.isFinite(steady)) return steady;
        const overall = r.overallCacheHitPct;
        return typeof overall === 'number' && Number.isFinite(overall) ? overall : null;
      };
      const cachePairs = completedPairs.filter((p) => cacheOf(p.arm) !== null && cacheOf(p.base) !== null);
      const cacheDeltaPp = cachePairs.length
        ? round2(avgNums(cachePairs.map((p) => cacheOf(p.arm))) - avgNums(cachePairs.map((p) => cacheOf(p.base))))
        : null;
      if (cachePairs.length > 0) {
        for (const p of cachePairs) {
          totalCacheDeltaSum += cacheOf(p.arm) - cacheOf(p.base);
          totalCacheTasks += 1;
        }
      }

      const costPairs = completedPairs.filter((p) => comparableTaskUsd(p.arm) !== null && comparableTaskUsd(p.base) !== null);
      let costDeltaPct = null;
      if (costPairs.length > 0) {
        const armUsd = sumNums(costPairs.map((p) => comparableTaskUsd(p.arm)));
        const baseUsd = sumNums(costPairs.map((p) => comparableTaskUsd(p.base)));
        totalArmUsd += armUsd;
        totalBaseUsd += baseUsd;
        hasPricedCostPair = true;
        if (baseUsd > 0) {
          costDeltaPct = round2(((armUsd - baseUsd) / baseUsd) * 100);
        }
      }

      const stepsPairs = completedPairs.filter(
        (p) =>
          typeof p.arm.totalSteps === 'number' &&
          Number.isFinite(p.arm.totalSteps) &&
          typeof p.base.totalSteps === 'number' &&
          Number.isFinite(p.base.totalSteps) &&
          p.base.totalSteps > 0,
      );
      let stepsDeltaPct = null;
      if (stepsPairs.length > 0) {
        const armSteps = sumNums(stepsPairs.map((p) => p.arm.totalSteps));
        const baseSteps = sumNums(stepsPairs.map((p) => p.base.totalSteps));
        totalArmSteps += armSteps;
        totalBaseSteps += baseSteps;
        if (baseSteps > 0) {
          stepsDeltaPct = round2(((armSteps - baseSteps) / baseSteps) * 100);
        }
      }

      const e2ePairs = completedPairs.filter(
        (p) =>
          typeof p.arm.endToEndWallMs === 'number' &&
          Number.isFinite(p.arm.endToEndWallMs) &&
          p.arm.endToEndWallMs > 0 &&
          typeof p.base.endToEndWallMs === 'number' &&
          Number.isFinite(p.base.endToEndWallMs) &&
          p.base.endToEndWallMs > 0,
      );
      let e2eDeltaSec = null;
      let e2eDeltaPct = null;
      if (e2ePairs.length > 0) {
        const armE2e = sumNums(e2ePairs.map((p) => p.arm.endToEndWallMs));
        const baseE2e = sumNums(e2ePairs.map((p) => p.base.endToEndWallMs));
        totalArmE2eMs += armE2e;
        totalBaseE2eMs += baseE2e;
        totalE2eTaskCount += e2ePairs.length;
        e2eDeltaSec = round2((avgNums(e2ePairs.map((p) => p.arm.endToEndWallMs)) - avgNums(e2ePairs.map((p) => p.base.endToEndWallMs))) / 1000);
        if (baseE2e > 0) {
          e2eDeltaPct = round2(((armE2e - baseE2e) / baseE2e) * 100);
        }
      }

      perBenchmark.push({
        benchId: bid,
        pairedCount: pairs.length,
        outcome: benchOutcome,
        accuracyPp: accDeltaPp,
        compressionRatioX: rDeltaX,
        compactionWallMs: compMsDelta,
        e2eDeltaSec,
        e2eDeltaPct,
        cacheHitPp: cacheDeltaPp,
        costDeltaPct,
        stepsDeltaPct,
      });
    }

    if (pairedBenchCount > 0) {
      const totalCostDeltaPct = (hasPricedCostPair && totalBaseUsd > 0)
        ? round2(((totalArmUsd - totalBaseUsd) / totalBaseUsd) * 100)
        : null;
      const totalStepsDeltaPct = totalBaseSteps > 0
        ? round2(((totalArmSteps - totalBaseSteps) / totalBaseSteps) * 100)
        : null;
      const totalE2eDeltaSec = totalE2eTaskCount > 0
        ? round2(((totalArmE2eMs - totalBaseE2eMs) / totalE2eTaskCount) / 1000)
        : null;
      const totalE2eDeltaPct = totalBaseE2eMs > 0
        ? round2(((totalArmE2eMs - totalBaseE2eMs) / totalBaseE2eMs) * 100)
        : null;
      competitors.push({
        armName,
        wireInterceptMode: armIsWireIntercept,
        pairedBenchCount,
        pairedTaskCount,
        benchRecord,
        taskRecord,
        deltas: {
          accuracyPp: pairedTaskCount > 0 ? round2(totalAccDeltaSum / pairedTaskCount) : null,
          compressionRatioX: totalRTasks > 0 ? round2(Math.exp(armLogRSum / totalRTasks) - Math.exp(baseLogRSum / totalRTasks)) : null,
          compactionWallMs: totalCompMsTasks > 0 ? Math.round(totalCompMsDeltaSum / totalCompMsTasks) : null,
          e2eDeltaSec: totalE2eDeltaSec,
          e2eDeltaPct: totalE2eDeltaPct,
          cacheHitPp: totalCacheTasks > 0 ? round2(totalCacheDeltaSum / totalCacheTasks) : null,
          costDeltaPct: totalCostDeltaPct,
          totalArmUsd: hasPricedCostPair ? round2(totalArmUsd) : null,
          totalBaseUsd: hasPricedCostPair ? round2(totalBaseUsd) : null,
          stepsDeltaPct: totalStepsDeltaPct,
        },
        perBenchmark,
      });
    }
  }

  competitors.sort((a, b) => {
    const netA = a.benchRecord.win - a.benchRecord.loss;
    const netB = b.benchRecord.win - b.benchRecord.loss;
    if (netB !== netA) return netB - netA;
    const accA = a.deltas.accuracyPp ?? -Infinity;
    const accB = b.deltas.accuracyPp ?? -Infinity;
    if (Math.abs(accB - accA) > ASSERT_EPS) return accB - accA;
    return a.armName.localeCompare(b.armName);
  });

  return {
    baselineArm,
    hasBaseline,
    competitors,
  };
}
