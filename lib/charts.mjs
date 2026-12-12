import { MIN_FRONTIER_QUALITY_PCT, PARETO_QUALITY_EPS, PARETO_SAVED_PCT_EPS } from './metrics.mjs';
import { comparisonTables, qualityViewTables } from './comparison-tables.mjs';
import { decisionTables, evidenceLine } from './decision.mjs';
import { overviewHtml, reportStyle } from './report-overview.mjs';

export const CAPABILITY_DIMENSIONS = Object.freeze([
  {
    id: 'memory',
    label: 'Long-Term & Companion',
    labelZh: '长程记忆与陪伴',
    shortLabel: 'Memory (B01/B11/B12)',
    shortLabelZh: '长程与陪伴 (B01/B11/B12)',
    benchIds: ['B01', 'B11', 'B12'],
  },
  {
    id: 'precision',
    label: 'Exact Recall & Conflict',
    labelZh: '精确召回与冲突',
    shortLabel: 'Precision (B13/B14)',
    shortLabelZh: '精确召回 (B13/B14)',
    benchIds: ['B13', 'B14', 'B16'],
  },
  {
    id: 'instruction',
    label: 'Instruction Following',
    labelZh: '指令遵循',
    shortLabel: 'Instruction (B02)',
    shortLabelZh: '指令遵循 (B02)',
    benchIds: ['B02'],
  },
  {
    id: 'fidelity',
    label: 'Fidelity & Audit',
    labelZh: '摘要保真',
    shortLabel: 'Fidelity (B03/B04)',
    officialLabel: 'Fidelity (B03)',
    shortLabelZh: '摘要保真 (B03/B04)',
    officialLabelZh: '摘要保真 (B03)',
    benchIds: ['B03', 'B04', 'B15'],
  },
  {
    id: 'coding',
    label: 'Real-World Coding',
    labelZh: '真实编码',
    shortLabel: 'Coding (B05–B08)',
    shortLabelZh: '真实编码 (B05–B08)',
    benchIds: ['B05', 'B06', 'B07', 'B08'],
  },
  {
    id: 'policy',
    label: 'Agent Policy & APIs',
    labelZh: '代理策略与 API',
    shortLabel: 'Policy & APIs (B09–B10)',
    shortLabelZh: '代理策略与 API (B09–B10)',
    benchIds: ['B09', 'B10'],
  },
]);

const SMOKE_FALLBACK_DIM = Object.freeze({
  id: 'smoke',
  label: 'Smoke Calibration',
  labelZh: '冒烟校准',
  shortLabel: 'Smoke (P0)',
  shortLabelZh: '冒烟校准 (P0)',
  benchIds: ['P0'],
});

const ENG_AXIS_DEFS = Object.freeze([
  { id: 'quality', label: 'Quality Retention', labelZh: '质量保持' },
  { id: 'completion', label: 'Completion', labelZh: '任务完成率' },
  { id: 'compression', label: 'Compression Power', labelZh: '压缩能力' },
  { id: 'cache', label: 'KV Cache Recovery', labelZh: 'KV 缓存恢复' },
  { id: 'speed', label: 'E2E Speed', labelZh: '端到端速度' },
]);

const COMPETITOR_COLORS = Object.freeze([
  '#D97706',
  '#059669',
  '#DC2626',
  '#7C3AED',
  '#0891B2',
  '#BE185D',
  '#4F46E5',
]);

export function escapeXml(val) {
  return String(val ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export function sanitizeModelSlug(modelId) {
  return String(modelId ?? 'default')
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/^_+|_+$/g, '') || 'default';
}

function clamp(v, lo = 0, hi = 100) {
  return Math.max(lo, Math.min(hi, v));
}

function round2(v) {
  return typeof v === 'number' && Number.isFinite(v) ? Math.round(v * 100) / 100 : null;
}

function meanNums(arr) {
  const valid = arr.filter((v) => typeof v === 'number' && Number.isFinite(v));
  return valid.length ? valid.reduce((a, b) => a + b, 0) / valid.length : null;
}

export function styleForArm(armName, competitorIndex = 0) {
  if (armName === 'uncompressed') {
    return { stroke: '#64748B', fill: '#64748B', fillOpacity: 0.04, dash: '6 4', strokeWidth: 2 };
  }
  if (armName === 'dsh-basic') {
    return { stroke: '#2563EB', fill: '#2563EB', fillOpacity: 0.12, dash: '', strokeWidth: 2.2 };
  }
  const color = COMPETITOR_COLORS[competitorIndex % COMPETITOR_COLORS.length];
  return { stroke: color, fill: color, fillOpacity: 0.14, dash: '', strokeWidth: 2.2 };
}

/**
 * Split long radar axis labels into at most 2 concise lines for clean `<tspan>` placement.
 */
export function wrapAxisLabel(text, maxChars = 15) {
  const s = String(text ?? '').trim();
  if (s.length <= maxChars) return [s];
  const parenIdx = s.indexOf(' (');
  if (parenIdx > 2 && parenIdx <= maxChars + 2) {
    return [s.slice(0, parenIdx).trim(), s.slice(parenIdx + 1).trim()];
  }
  const mid = Math.floor(s.length / 2);
  let bestIdx = -1;
  let bestDist = Infinity;
  for (let i = 1; i < s.length - 1; i++) {
    if (s[i] === ' ') {
      const dist = Math.abs(i - mid);
      if (dist < bestDist) {
        bestDist = dist;
        bestIdx = i;
      }
    }
  }
  if (bestIdx > 0) {
    return [s.slice(0, bestIdx).trim(), s.slice(bestIdx + 1).trim()];
  }
  const cut = Math.min(maxChars, s.length - 2);
  return [s.slice(0, cut).trim(), s.slice(cut).trim()];
}

function summarizeDriftGroups(anomalies = []) {
  const counts = new Map();
  for (const a of anomalies) {
    if (!(a._drift || a.code === 'NO_TRIGGER_DRIFT' || a.errorCode === 'NO_TRIGGER_DRIFT')) continue;
    const bid = a.benchId ?? a._bid ?? '?';
    const arm = a.arm ?? '?';
    const k = `${bid}/${arm}`;
    counts.set(k, (counts.get(k) ?? 0) + 1);
  }
  return [...counts.entries()].map(([key, count]) => ({ key, count }));
}

/**
 * Build deterministic visualization payload for one model under a given benchmark filter (`all` or `officialOnly`).
 */
export function buildModelVisualizationData({
  modelId,
  benchmarks,
  leaderboard = [],
  vsDshBasic = null,
  noDsh = false,
  officialOnly = false,
  weighting = null,
}) {
  const allBenchIds = Object.keys(benchmarks ?? {}).filter((bid) => {
    const b = benchmarks[bid];
    if (!b?.byModel?.[modelId]) return false;
    if (officialOnly && b.origin === 'synthetic') return false;
    return true;
  });

  const nonP0BenchIds = allBenchIds.filter((bid) => bid !== 'P0');
  const armOrder = [];
  const seenArms = new Set();
  for (const bid of allBenchIds) {
    for (const armName of Object.keys(benchmarks[bid].byModel[modelId].arms ?? {})) {
      if (noDsh && armName === 'dsh-basic') continue;
      if (!seenArms.has(armName)) {
        seenArms.add(armName);
        armOrder.push(armName);
      }
    }
  }
  armOrder.sort((a, b) => {
    if (a === 'uncompressed') return -1;
    if (b === 'uncompressed') return 1;
    if (a === 'dsh-basic') return -1;
    if (b === 'dsh-basic') return 1;
    const ra = leaderboard.find((x) => x.armName === a)?.rank ?? Number.MAX_SAFE_INTEGER;
    const rb = leaderboard.find((x) => x.armName === b)?.rank ?? Number.MAX_SAFE_INTEGER;
    if (ra !== rb) return ra - rb;
    return a.localeCompare(b);
  });

  let compIdx = 0;
  const armStyles = {};
  for (const armName of armOrder) {
    if (armName === 'uncompressed' || armName === 'dsh-basic') {
      armStyles[armName] = styleForArm(armName, 0);
    } else {
      armStyles[armName] = styleForArm(armName, compIdx++);
    }
  }

  // Chart 1: Capability Profile (use P0 fallback only if zero non-P0 benchmarks exist)
  const capCandidateDims = nonP0BenchIds.length > 0 ? CAPABILITY_DIMENSIONS : [SMOKE_FALLBACK_DIM];
  const activeDims = [];
  for (const dim of capCandidateDims) {
    const presentBids = dim.benchIds.filter((bid) => allBenchIds.includes(bid));
    if (presentBids.length > 0) {
      const label = officialOnly && dim.officialLabel ? dim.officialLabel : dim.shortLabel;
      const labelZh = officialOnly && dim.officialLabelZh ? dim.officialLabelZh : dim.shortLabelZh;
      activeDims.push({
        id: dim.id,
        label: presentBids.some(b => b === 'B15' || b === 'B16') ? label.replace(/\(.*\)/,'(' + presentBids.join('/') + ')') : label,
        labelZh: presentBids.some(b => b === 'B15' || b === 'B16') ? labelZh.replace(/\(.*\)/,'(' + presentBids.join('/') + ')') : labelZh,
        fullLabel: dim.label,
        fullLabelZh: dim.labelZh,
        benchIds: presentBids,
      });
    }
  }

  const capabilitySeries = armOrder.map((armName) => {
    const points = activeDims.map((dim) => {
      let valSum = 0;
      let valW = 0;
      let alignedArmSum = 0;
      let alignedBaseSum = 0;
      let alignedW = 0;
      let dshSum = 0;
      let dshW = 0;
      for (const bid of dim.benchIds) {
        const benchObj = benchmarks[bid];
        const mObj = benchObj?.byModel?.[modelId];
        const arm = mObj?.arms?.[armName];
        const base = mObj?.arms?.uncompressed;
        const dsh = mObj?.arms?.['dsh-basic'];
        const modelRecs = (benchObj?.records ?? []).filter((r) => String(r.modelId ?? r.model ?? 'default') === modelId);
        const baseIncomplete = Boolean(
          base && base.attemptedCount > 0 && base.completedCount > 0 && base.completedCount < base.attemptedCount,
        );
        const baseCompletedMap = new Map();
        if (baseIncomplete && modelRecs.length > 0) {
          for (const r of modelRecs) {
            if (r.arm === 'uncompressed' && r.status === 'completed') {
              baseCompletedMap.set(String(r.taskId), Number(r.accuracyPct ?? 0));
            }
          }
        }

        if (armName === 'uncompressed' && baseIncomplete) {
          if (baseCompletedMap.size > 0) {
            const bVals = [...baseCompletedMap.values()];
            const bMean = bVals.reduce((a, b) => a + b, 0) / bVals.length;
            valSum += bMean * bVals.length;
            valW += bVals.length;
          } else if (typeof base?.completedAccuracyPct === 'number') {
            const w = Math.max(1, Number(base.completedCount ?? 1));
            valSum += base.completedAccuracyPct * w;
            valW += w;
          }
        } else if (arm && typeof arm.attemptedAccuracyPct === 'number') {
          const w = Math.max(1, Number(arm.attemptedCount ?? 1));
          valSum += arm.attemptedAccuracyPct * w;
          valW += w;
        }

        if (arm && base) {
          if (baseIncomplete && baseCompletedMap.size > 0) {
            const armTaskAcc = new Map();
            for (const r of modelRecs) {
              if (r.arm !== armName) continue;
              const tid = String(r.taskId);
              const v = r.status === 'completed' ? Number(r.accuracyPct ?? 0) : 0;
              const prev = armTaskAcc.get(tid);
              if (prev === undefined || r.status === 'completed') armTaskAcc.set(tid, v);
            }
            let bSum = 0;
            let aSum = 0;
            for (const [tid, bVal] of baseCompletedMap.entries()) {
              bSum += bVal;
              aSum += armTaskAcc.has(tid) ? armTaskAcc.get(tid) : 0;
            }
            const n = baseCompletedMap.size;
            alignedBaseSum += bSum;
            alignedArmSum += aSum;
            alignedW += n;
          } else if (!baseIncomplete && typeof arm.attemptedAccuracyPct === 'number' && typeof base.attemptedAccuracyPct === 'number') {
            const w = Math.max(1, Number(base.attemptedCount ?? arm.attemptedCount ?? 1));
            alignedArmSum += arm.attemptedAccuracyPct * w;
            alignedBaseSum += base.attemptedAccuracyPct * w;
            alignedW += w;
          } else if (baseIncomplete && typeof arm.completedAccuracyPct === 'number' && typeof base.completedAccuracyPct === 'number') {
            const w = Math.max(1, Number(base.completedCount ?? 1));
            alignedArmSum += arm.completedAccuracyPct * w;
            alignedBaseSum += base.completedAccuracyPct * w;
            alignedW += w;
          }
        }

        if (dsh && typeof dsh.attemptedAccuracyPct === 'number') {
          const w = Math.max(1, Number(dsh.attemptedCount ?? 1));
          dshSum += dsh.attemptedAccuracyPct * w;
          dshW += w;
        }
      }
      const val = valW > 0 ? round2(valSum / valW) : null;
      const dshMean = dshW > 0 ? round2(dshSum / dshW) : null;
      const alignedDelta = armName === 'uncompressed'
        ? (val !== null ? 0 : null)
        : (alignedW > 0 ? round2((alignedArmSum - alignedBaseSum) / alignedW) : null);
      return {
        dimId: dim.id,
        dimLabel: dim.label,
        dimLabelZh: dim.labelZh,
        score: val ?? 0,
        available: val !== null,
        rawText: val !== null ? `${val.toFixed(1)}%` : 'N/A',
        deltaVsBase: alignedDelta !== null ? `${alignedDelta >= 0 ? '+' : ''}${alignedDelta.toFixed(1)} pp` : null,
        deltaVsDsh: !noDsh && val !== null && dshMean !== null ? `${val - dshMean >= 0 ? '+' : ''}${(val - dshMean).toFixed(1)} pp` : null,
      };
    });
    return {
      armName,
      style: armStyles[armName],
      points,
    };
  });

  // Chart 2: Engineering Trade-offs (5 dimensions aligned with Section 4)
  const engAxes = ENG_AXIS_DEFS.map((d) => ({ id: d.id, label: d.label, labelZh: d.labelZh }));

  const evalBids = nonP0BenchIds.length > 0 ? nonP0BenchIds : allBenchIds;
  const rawMetricsByArm = {};
  for (const armName of armOrder) {
    const lbRow = leaderboard.find((r) => r.armName === armName);
    const completionVals = [];
    let cacheWeightedSum = 0;
    let cacheWeightTotal = 0;
    const stepsDeltaVals = [];
    const compMsVals = [];
    let armE2eSum = 0;
    let baseE2eSum = 0;
    let hasE2ePair = false;
    let wireInterceptMode = false;

    for (const bid of evalBids) {
      const m = benchmarks[bid]?.byModel?.[modelId];
      const arm = m?.arms?.[armName];
      if (!arm) continue;
      if (typeof arm.completionRatePct === 'number') completionVals.push(arm.completionRatePct);
      if (arm.wireInterceptMode) wireInterceptMode = true;
      const trig = arm.compactionTriggeredOnly;
      const all = arm.allSamples;
      const cache = trig?.avgR2ToR6SteadyPct ?? all?.avgR2ToR6SteadyPct ?? all?.overallCacheHitPct ?? null;
      if (typeof cache === 'number' && Number.isFinite(cache)) {
        const cacheW = Number(arm.triggeredCount) > 0
          ? Number(arm.triggeredCount)
          : (Number(arm.completedCount) > 0 ? Number(arm.completedCount) : 1);
        cacheWeightedSum += cache * cacheW;
        cacheWeightTotal += cacheW;
      }
      const stDelta = trig?.avgStepsDeltaPct ?? all?.avgStepsDeltaPct ?? null;
      if (typeof stDelta === 'number' && Number.isFinite(stDelta)) stepsDeltaVals.push(stDelta);
      const cms = trig?.avgTotalCompactionWallMs ?? all?.avgTotalCompactionWallMs ?? null;
      if (typeof cms === 'number' && Number.isFinite(cms)) compMsVals.push(cms);

      const armE2e = all?.avgEndToEndWallMs ?? null;
      const baseE2e = m?.arms?.uncompressed?.allSamples?.avgEndToEndWallMs ?? null;
      if (typeof armE2e === 'number' && Number.isFinite(armE2e) && armE2e > 0 && typeof baseE2e === 'number' && Number.isFinite(baseE2e) && baseE2e > 0) {
        armE2eSum += armE2e;
        baseE2eSum += baseE2e;
        hasE2ePair = true;
      }
    }

    const isBase = armName === 'uncompressed';
    const qualityRatioPct = isBase
      ? 100
      : (lbRow?.pooledAttemptedRetentionPct ?? lbRow?.pooledRetentionPct ?? lbRow?.macroRatioOfMeansPct ?? lbRow?.macroRomPct ?? lbRow?.meanMacroPct ?? null);
    const meanDeltaPp = isBase ? 0 : (lbRow?.meanDeltaPp ?? 0);
    const qualityScore = isBase
      ? 100
      : clamp(qualityRatioPct ?? (meanDeltaPp !== null ? 100 + meanDeltaPp : 0), 0, 100);
    const qualityRaw = isBase
      ? '100.0% (Base)'
      : qualityRatioPct !== null
        ? `${qualityRatioPct.toFixed(1)}% Pooled (${meanDeltaPp >= 0 ? '+' : ''}${(meanDeltaPp ?? 0).toFixed(1)} pp)`
        : `${meanDeltaPp >= 0 ? '+' : ''}${(meanDeltaPp ?? 0).toFixed(1)} pp`;

    const completionPct = round2(lbRow?.meanCompletionPct ?? meanNums(completionVals)) ?? 0;
    const meanR = isBase ? 1.0 : round2(lbRow?.weightedGeoMeanR ?? lbRow?.meanR ?? null);
    const savedTokPct = meanR !== null && meanR > 0 ? round2((1 - 1 / meanR) * 100) : null;
    const compPowerScore = meanR !== null && meanR >= 1
      ? round2(clamp(((1 - 1 / meanR) / 0.80) * 100, 0, 100))
      : 0;
    const compPowerRaw = meanR !== null
      ? (meanR >= 1
          ? `${meanR.toFixed(2)}× (-${((1 - 1 / meanR) * 100).toFixed(0)}% tok)`
          : `${meanR.toFixed(2)}× (+${((1 / meanR - 1) * 100).toFixed(0)}% tok)`)
      : 'N/A';

    const cachePct = cacheWeightTotal > 0 ? round2(cacheWeightedSum / cacheWeightTotal) : null;
    const cacheScore = cachePct !== null ? clamp(cachePct, 0, 100) : 0;
    const cacheRaw = cachePct !== null ? `${cachePct.toFixed(1)}%` : 'N/A';

    const stepsPct = round2(lbRow?.totalStepsDeltaPct ?? lbRow?.meanStepsDeltaPct ?? meanNums(stepsDeltaVals) ?? 0) ?? 0;
    const compMs = isBase ? 0 : round2(lbRow?.meanCompMs ?? meanNums(compMsVals));
    const e2eDeltaPct = isBase
      ? 0
      : (typeof lbRow?.e2eDeltaPct === 'number' && Number.isFinite(lbRow.e2eDeltaPct)
          ? lbRow.e2eDeltaPct
          : (hasE2ePair && baseE2eSum > 0 ? round2(((armE2eSum - baseE2eSum) / baseE2eSum) * 100) : null));

    // Axis 5 (E2E Speed): smooth log2 relative throughput without hard zero or double-penalizing steps.
    let speedScore;
    let speedRaw;
    if (isBase) {
      speedScore = 100;
      speedRaw = '0.0% E2E / +0.0% steps';
    } else if (e2eDeltaPct !== null) {
      speedScore = round2(clamp(100 / (1 + Math.log2(1 + Math.max(0, e2eDeltaPct) / 100)), 0, 100));
      const inlineNote = wireInterceptMode && compMs === null ? ' (inline)' : '';
      speedRaw = `${e2eDeltaPct >= 0 ? '+' : ''}${e2eDeltaPct.toFixed(1)}% E2E${inlineNote} / ${stepsPct >= 0 ? '+' : ''}${stepsPct.toFixed(1)}% steps`;
    } else {
      const compSec = compMs !== null ? Math.max(0, compMs / 1000) : 0;
      speedScore = round2(clamp(100 / (1 + Math.log2(1 + compSec / 10)), 0, 100));
      speedRaw = `${compMs !== null ? `${Math.round(compMs)} ms` : 'inline'} / ${stepsPct >= 0 ? '+' : ''}${stepsPct.toFixed(1)}% steps`;
    }

    const retentionPct = isBase
      ? 100
      : round2(qualityRatioPct ?? (meanDeltaPp !== null ? 100 + meanDeltaPp : null));
    const cumR = isBase ? 1.0 : round2(lbRow?.cumulativeGeoMeanR ?? null);
    const isStructuralRef = isBase || armName === 'sliding-window' || armName === 'head-drop';
    const isSubUsableScore = !isBase && armName !== 'dsh-basic' && round2(qualityScore) < MIN_FRONTIER_QUALITY_PCT;
    const isDegraded = !isBase && (armName === 'sliding-window' || armName === 'head-drop' || isSubUsableScore);
    const isReferenceOutline = isStructuralRef || Boolean(lbRow?.windowIncompatible) || isSubUsableScore;

    rawMetricsByArm[armName] = {
      qualityScore: round2(qualityScore),
      qualityRaw,
      qualityRatioPct,
      retentionPct,
      completionPct,
      compPowerScore,
      compPowerRaw,
      meanR,
      cumR,
      savedTokPct,
      cacheScore: round2(cacheScore),
      cacheRaw,
      cachePct,
      speedScore,
      speedRaw,
      compMs,
      e2eDeltaPct,
      stepsPct,
      wireInterceptMode,
      isDegraded,
      isReferenceOutline,
      lbRow: lbRow ?? null,
    };
  }

  const dshRaw = rawMetricsByArm['dsh-basic'] ?? null;
  const h2hMap = new Map((vsDshBasic?.competitors ?? []).map((c) => [c.armName, c]));
  const engineeringSeries = armOrder.map((armName) => {
    const r = rawMetricsByArm[armName];
    const h2h = h2hMap.get(armName);
    const engStyle = r.isReferenceOutline
      ? {
          ...armStyles[armName],
          fillOpacity: 0.03,
          strokeWidth: 1.6,
          dash: '4 4',
          isReferenceOutline: true,
        }
      : {
          ...armStyles[armName],
          isReferenceOutline: false,
        };
    const points = [
      {
        dimId: 'quality',
        dimLabel: engAxes[0].label,
        dimLabelZh: engAxes[0].labelZh,
        score: r.qualityScore,
        rawText: r.qualityRaw,
        deltaVsBase: armName === 'uncompressed' ? '0.00 pp' : (h2h ? null : (r.qualityRatioPct !== null ? `${(r.qualityRatioPct - 100).toFixed(1)}% vs Base` : null)),
        deltaVsDsh: !noDsh && dshRaw && armName !== 'dsh-basic' && h2h?.deltas?.accuracyPp != null
          ? `${h2h.deltas.accuracyPp >= 0 ? '+' : ''}${h2h.deltas.accuracyPp.toFixed(2)} pp`
          : null,
      },
      {
        dimId: 'completion',
        dimLabel: engAxes[1].label,
        dimLabelZh: engAxes[1].labelZh,
        score: r.completionPct,
        rawText: `${r.completionPct.toFixed(1)}%`,
        deltaVsBase: rawMetricsByArm.uncompressed ? `${(r.completionPct - rawMetricsByArm.uncompressed.completionPct).toFixed(1)} pp` : null,
        deltaVsDsh: !noDsh && dshRaw && armName !== 'dsh-basic' ? `${(r.completionPct - dshRaw.completionPct >= 0 ? '+' : '')}${(r.completionPct - dshRaw.completionPct).toFixed(1)} pp` : null,
      },
      {
        dimId: 'compression',
        dimLabel: engAxes[2].label,
        dimLabelZh: engAxes[2].labelZh,
        score: r.compPowerScore,
        rawText: r.compPowerRaw,
        cumRText: r.cumR !== null && r.cumR !== undefined ? `${r.cumR.toFixed(2)}×` : null,
        deltaVsBase: r.meanR !== null ? `${(r.meanR - 1).toFixed(2)}× vs 1.00×` : null,
        deltaVsDsh: !noDsh && h2h?.deltas?.compressionRatioX != null ? `${h2h.deltas.compressionRatioX >= 0 ? '+' : ''}${h2h.deltas.compressionRatioX.toFixed(2)}×` : null,
      },
      {
        dimId: 'cache',
        dimLabel: engAxes[3].label,
        dimLabelZh: engAxes[3].labelZh,
        score: r.cacheScore,
        rawText: r.cacheRaw,
        deltaVsBase: r.cachePct !== null && rawMetricsByArm.uncompressed?.cachePct != null
          ? `${r.cachePct - rawMetricsByArm.uncompressed.cachePct >= 0 ? '+' : ''}${(r.cachePct - rawMetricsByArm.uncompressed.cachePct).toFixed(1)} pp`
          : null,
        deltaVsDsh: !noDsh && h2h?.deltas?.cacheHitPp != null ? `${h2h.deltas.cacheHitPp >= 0 ? '+' : ''}${h2h.deltas.cacheHitPp.toFixed(2)} pp` : null,
      },
      {
        dimId: 'speed',
        dimLabel: engAxes[4].label,
        dimLabelZh: engAxes[4].labelZh,
        score: r.speedScore,
        rawText: r.speedRaw,
        deltaVsBase: r.e2eDeltaPct !== null
          ? `${r.e2eDeltaPct >= 0 ? '+' : ''}${r.e2eDeltaPct.toFixed(1)}% E2E / ${r.stepsPct >= 0 ? '+' : ''}${r.stepsPct.toFixed(1)}% steps`
          : `${r.stepsPct >= 0 ? '+' : ''}${r.stepsPct.toFixed(1)}% steps`,
        deltaVsDsh: !noDsh && armName !== 'dsh-basic' && h2h
          ? `${h2h.deltas.e2eDeltaPct !== null && h2h.deltas.e2eDeltaPct !== undefined ? `${h2h.deltas.e2eDeltaPct >= 0 ? '+' : ''}${h2h.deltas.e2eDeltaPct.toFixed(1)}% E2E` : (h2h.wireInterceptMode && h2h.deltas.compactionWallMs === null ? 'N/A (inline)' : `${h2h.deltas.compactionWallMs >= 0 ? '+' : ''}${h2h.deltas.compactionWallMs} ms`)} / ${h2h.deltas.stepsDeltaPct >= 0 ? '+' : ''}${(h2h.deltas.stepsDeltaPct ?? 0).toFixed(1)}% steps`
          : null,
      },
    ];
    return {
      armName,
      style: engStyle,
      isReferenceOutline: r.isReferenceOutline,
      points,
    };
  });

  const paretoPoints = armOrder.map((armName) => {
    const r = rawMetricsByArm[armName];
    const lbRow = r.lbRow;
    return {
      armName,
      style: armStyles[armName],
      isBase: armName === 'uncompressed',
      geoR: r.meanR,
      cumR: r.cumR,
      savedTokPct: r.savedTokPct,
      retentionPct: r.retentionPct,
      paretoOptimal: Boolean(lbRow?.paretoOptimal),
      frontierRole: lbRow?.frontierRole ?? null,
      frontierRoleZh: lbRow?.frontierRoleZh ?? null,
      isPartial: Boolean(lbRow?.isPartial),
      isBudgetDrift: Boolean(lbRow?.isBudgetDrift),
      windowIncompatible: Boolean(lbRow?.windowIncompatible),
      isSubUsable: Boolean(lbRow?.isSubUsable || (!lbRow && r.isDegraded && r.qualityScore < MIN_FRONTIER_QUALITY_PCT)),
      isDegraded: r.isDegraded,
      e2eSec: lbRow?.meanE2eSec ?? null,
      e2eDeltaPct: r.e2eDeltaPct,
      r2ToR6Pct: r.cachePct,
      totalUsd: lbRow?.totalArmUsd ?? null,
      rank: lbRow?.rank ?? null,
    };
  });

  return {
    modelId,
    officialOnly,
    noDsh,
    armOrder,
    armStyles,
    capability: {
      chartKind: activeDims.length < 3 ? 'bar' : 'radar',
      dimensions: activeDims,
      series: capabilitySeries,
    },
    engineering: {
      chartKind: 'radar',
      dimensions: engAxes,
      series: engineeringSeries,
    },
    pareto: {
      chartKind: 'scatter',
      isCustomWeight: Boolean(weighting?.mode === 'custom'),
      points: paretoPoints,
    },
  };
}

/**
 * Pure deterministic 3-line executive summary (never calls any LLM).
 */
export function buildDeterministicSummaryLines({
  modelDisplay,
  leaderboard = [],
  vsDshBasic = null,
  anomalies = [],
  auditRetries: _auditRetries = [],
  armOrder = [],
  noDsh = false,
  weighting = null,
  lang = 'en',
}) {
  const isZh = lang === 'zh';
  const isCustomWeight = weighting?.mode === 'custom';
  const fullLeader = leaderboard.find((r) => !r.isPartial) ?? null;
  const frontierArmsEn = leaderboard.filter((r) => r.paretoOptimal).map((r) => `\`${r.armName}\` (${(r.frontierRole ?? 'Frontier').replace('★ ', '')})`);
  const frontierArmsZh = leaderboard.filter((r) => r.paretoOptimal).map((r) => `\`${r.armName}\` (${(r.frontierRoleZh ?? r.frontierRole ?? '前沿').replace('★ ', '')})`);

  const line1Q = (r) => (r.pooledAttemptedRetentionPct ?? r.pooledRetentionPct ?? r.macroRatioOfMeansPct ?? r.macroRomPct ?? r.meanMacroPct);
  const line1Acc = (r) => (r.pooledAttemptedAccPct ?? r.pooledAccPct);
  const line1Rom = (r) => (r.macroRatioOfMeansPct ?? r.macroRomPct);
  const line1R = (r) => (r.weightedGeoMeanR ?? r.meanR);
  const retLabelEn = isCustomWeight ? 'Weighted Ret.' : 'Pooled Ret.';
  const accLabelEn = isCustomWeight ? 'Weighted Acc' : 'Pooled Acc';
  const retLabelZh = isCustomWeight ? '自定义加权保持率' : 'Pooled 保持率';
  const accLabelZh = isCustomWeight ? '加权均分' : 'Pooled Acc';
  const line1 = fullLeader
    ? (isZh
        ? `- **质量与帕累托领先 (${modelDisplay})**: \`${fullLeader.armName}\` 以 **${line1Q(fullLeader) !== null ? `${line1Q(fullLeader).toFixed(2)}%` : 'N/A'}** ${retLabelZh}领跑（${accLabelZh}=${line1Acc(fullLeader) !== null && line1Acc(fullLeader) !== undefined ? `${line1Acc(fullLeader).toFixed(2)}%` : '—'}，Macro RoM=${line1Rom(fullLeader) !== null && line1Rom(fullLeader) !== undefined ? `${line1Rom(fullLeader).toFixed(2)}%` : '—'}），加权几何压缩率 R=**${line1R(fullLeader) !== null ? `${line1R(fullLeader).toFixed(2)}×` : '—'}**，完成率=**${fullLeader.meanCompletionPct !== null ? `${fullLeader.meanCompletionPct.toFixed(2)}%` : '—'}**；帕累托前沿: ${frontierArmsZh.length ? frontierArmsZh.join(', ') : '无'}。`
        : `- **Quality & Pareto Leader (${modelDisplay})**: \`${fullLeader.armName}\` leads at **${line1Q(fullLeader) !== null ? `${line1Q(fullLeader).toFixed(2)}%` : 'N/A'}** ${retLabelEn} (${accLabelEn}=${line1Acc(fullLeader) !== null && line1Acc(fullLeader) !== undefined ? `${line1Acc(fullLeader).toFixed(2)}%` : '—'}, Macro RoM=${line1Rom(fullLeader) !== null && line1Rom(fullLeader) !== undefined ? `${line1Rom(fullLeader).toFixed(2)}%` : '—'}), GeoMean R=**${line1R(fullLeader) !== null ? `${line1R(fullLeader).toFixed(2)}×` : '—'}**, Completion=**${fullLeader.meanCompletionPct !== null ? `${fullLeader.meanCompletionPct.toFixed(2)}%` : '—'}**; Pareto Frontier: ${frontierArmsEn.length ? frontierArmsEn.join(', ') : 'none'}.`)
    : (isZh
        ? `- **质量与帕累托领先 (${modelDisplay})**: *暂无已完成的基准题库。*`
        : `- **Quality & Pareto Leader (${modelDisplay})**: *No completed Signal benchmarks yet.*`);

  let line2;
  if (noDsh) {
    line2 = fullLeader
      ? (isZh
          ? `- **纯算法对比 (\`--no-dsh\`)**: 已跳过 \`dsh-basic\`；最优算法 \`${fullLeader.armName}\` 相对 \`uncompressed\` 平均差值为 **${fullLeader.meanDeltaPp !== null ? `${fullLeader.meanDeltaPp >= 0 ? '+' : ''}${fullLeader.meanDeltaPp.toFixed(2)} pp` : '—'}**。`
          : `- **Pure-Algorithm Comparison (\`--no-dsh\`)**: Evaluated without \`dsh-basic\`; top algorithm \`${fullLeader.armName}\` achieved Mean Δ=**${fullLeader.meanDeltaPp !== null ? `${fullLeader.meanDeltaPp >= 0 ? '+' : ''}${fullLeader.meanDeltaPp.toFixed(2)} pp` : '—'}** vs \`uncompressed\`.`)
      : (isZh ? '- **纯算法对比 (`--no-dsh`)**: 未挂载 `dsh-basic` 基线。' : '- **Pure-Algorithm Comparison (`--no-dsh`)**: Evaluated without `dsh-basic`.');
  } else if (!vsDshBasic?.hasBaseline) {
    line2 = isZh
      ? '- **相对 `dsh-basic` 对比**: 当前模型下基线臂 `dsh-basic` 暂无已完成的非冒烟记录。'
      : '- **Head-to-Head vs `dsh-basic`**: Baseline `dsh-basic` has no completed non-smoke records for this model.';
  } else if ((vsDshBasic.competitors ?? []).length === 0) {
    line2 = isZh
      ? '- **相对 `dsh-basic` 对比**: 除 `uncompressed` 与 `dsh-basic` 外未配置其他竞品臂。'
      : '- **Head-to-Head vs `dsh-basic`**: No extra competitors beyond `uncompressed` and `dsh-basic`.';
  } else {
    const top = vsDshBasic.competitors[0];
    const d = top.deltas;
    const compStr = top.wireInterceptMode && d.compactionWallMs === null
      ? 'N/A (inline)'
      : (d.compactionWallMs !== null ? `${d.compactionWallMs >= 0 ? '+' : ''}${d.compactionWallMs} ms` : '—');
    const costStr = d.costDeltaPct !== null ? `${d.costDeltaPct >= 0 ? '+' : ''}${d.costDeltaPct.toFixed(1)}%` : '—';
    line2 = isZh
      ? `- **相对 \`dsh-basic\` 对比**: \`${top.armName}\` 按题库 **${top.benchRecord.win}胜-${top.benchRecord.tie}平-${top.benchRecord.loss}负**（按单题 **${top.taskRecord.win}胜-${top.taskRecord.tie}平-${top.taskRecord.loss}负**），ΔAcc=**${d.accuracyPp !== null ? `${d.accuracyPp >= 0 ? '+' : ''}${d.accuracyPp.toFixed(2)} pp` : '—'}**，ΔR=**${d.compressionRatioX !== null ? `${d.compressionRatioX >= 0 ? '+' : ''}${d.compressionRatioX.toFixed(2)}×` : '—'}**，ΔCache=**${d.cacheHitPp !== null ? `${d.cacheHitPp >= 0 ? '+' : ''}${d.cacheHitPp.toFixed(2)} pp` : '—'}**，ΔComp=**${compStr}**，Total Cost Δ=**${costStr}**。`
      : `- **Head-to-Head vs \`dsh-basic\`**: \`${top.armName}\` is **${top.benchRecord.win}W-${top.benchRecord.tie}T-${top.benchRecord.loss}L** by benchmark (**${top.taskRecord.win}W-${top.taskRecord.tie}T-${top.taskRecord.loss}L** by task), ΔAcc=**${d.accuracyPp !== null ? `${d.accuracyPp >= 0 ? '+' : ''}${d.accuracyPp.toFixed(2)} pp` : '—'}**, ΔR=**${d.compressionRatioX !== null ? `${d.compressionRatioX >= 0 ? '+' : ''}${d.compressionRatioX.toFixed(2)}×` : '—'}**, ΔCache=**${d.cacheHitPp !== null ? `${d.cacheHitPp >= 0 ? '+' : ''}${d.cacheHitPp.toFixed(2)} pp` : '—'}**, ΔComp=**${compStr}**, Total Cost Δ=**${costStr}**.`;
  }

  const incompleteItems = anomalies.filter((a) => a.status !== 'completed');
  const incompleteCount = incompleteItems.length;
  const incompleteMap = new Map();
  for (const a of incompleteItems) {
    const arm = a.arm || 'unknown';
    incompleteMap.set(arm, (incompleteMap.get(arm) ?? 0) + 1);
  }
  const incompleteByArm = [...incompleteMap.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const totalArmSet = new Set([
    ...(Array.isArray(armOrder) ? armOrder : []).filter(Boolean),
    ...leaderboard.map((r) => r.armName).filter(Boolean),
    ...incompleteByArm.map(([arm]) => arm),
  ]);
  const zeroFailArmCount = Math.max(0, totalArmSet.size - incompleteByArm.length);
  const protoCount = anomalies.filter((a) => a.status === 'completed' && (a.protocolErrorCount ?? 0) > 0).length;
  const driftGroups = summarizeDriftGroups(anomalies);
  const driftCount = driftGroups.reduce((s, g) => s + g.count, 0);
  const driftDetail = driftGroups.map((g) => `\`${g.key}\`×${g.count}`).join(', ');
  const partialArms = leaderboard.filter((r) => r.isPartial).map((r) => `\`${r.armName}\``);

  let line3;
  if (isZh) {
    const failPart = incompleteCount === 0
      ? '全员 **0** 失败'
      : `**${incompleteCount}** 条未完成/失败（${incompleteByArm.map(([arm, cnt]) => `\`${arm}\` ×${cnt}`).join('、')}${zeroFailArmCount > 0 ? `；其余 ${zeroFailArmCount} 臂 0 失败` : ''}）`;
    const parts = [failPart];
    if (protoCount > 0) parts.push(`**${protoCount}** 条协议错误`);
    parts.push(`**${driftCount}** 条阈值未触发漂移(\`NO_TRIGGER_DRIFT\`: ${driftDetail || '无'})`);
    if (partialArms.length > 0) parts.push(`残缺覆盖臂: ${partialArms.join(', ')}`);
    line3 = `- **稳定性与风险提示**: ${parts.join('，')}。`;
  } else {
    const failPart = incompleteCount === 0
      ? '**0** failures across all arms'
      : `**${incompleteCount}** incomplete/failed task(s) (${incompleteByArm.map(([arm, cnt]) => `\`${arm}\` ×${cnt}`).join(', ')}${zeroFailArmCount > 0 ? `; 0 failures across the other ${zeroFailArmCount} arm(s)` : ''})`;
    const parts = [failPart];
    if (protoCount > 0) parts.push(`**${protoCount}** protocol error(s)`);
    parts.push(`**${driftCount}** no-trigger drift alert(s)${driftDetail ? ` (${driftDetail})` : ''}`);
    if (partialArms.length > 0) parts.push(`partial-coverage arm(s): ${partialArms.join(', ')}`);
    line3 = `- **Reliability & Risks**: ${parts.join(', ')}.`;
  }

  return [line1, line2, line3];
}

function polarPoint(cx, cy, r, idx, total) {
  const angle = -Math.PI / 2 + (idx * 2 * Math.PI) / total;
  return [cx + r * Math.cos(angle), cy + r * Math.sin(angle)];
}

function renderWrappedSvgText({ x, y, lines, anchor, cls }) {
  if (lines.length <= 1) {
    return `<text x="${x.toFixed(1)}" y="${y.toFixed(1)}" text-anchor="${anchor}" class="${cls}">${escapeXml(lines[0] ?? '')}</text>`;
  }
  const startY = y - 6;
  return (
    `<text x="${x.toFixed(1)}" y="${startY.toFixed(1)}" text-anchor="${anchor}" class="${cls}">` +
    `<tspan x="${x.toFixed(1)}" dy="0">${escapeXml(lines[0])}</tspan>` +
    `<tspan x="${x.toFixed(1)}" dy="13.5">${escapeXml(lines[1])}</tspan>` +
    '</text>'
  );
}

function renderStaticRadarSvg({ title, subtitle, dimensions, series, lang = 'en' }) {
  const W = 760;
  const cx = W / 2; // 380 -> symmetric 236px left/right label zone beyond radius+pad
  const cy = 224;
  const radius = 120;
  const labelR = 144;
  const n = dimensions.length;

  const legTop = cy + radius + 54;
  const legRows = Math.max(1, Math.ceil(series.length / 2));
  const legBoxH = 16 + legRows * 42;
  const H = Math.max(440, legTop + legBoxH + 18);

  const out = [];
  out.push(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="${escapeXml(title)}">`);
  out.push('<style>');
  out.push('text { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", Roboto, sans-serif; fill: #0F172A; }');
  out.push('.sub { fill: #475569; font-size: 12px; }');
  out.push('.axis { fill: #334155; font-size: 11.5px; font-weight: 600; }');
  out.push('.tick { fill: #64748B; font-size: 10px; font-variant-numeric: tabular-nums; }');
  out.push('.leg-name { fill: #0F172A; font-size: 12px; font-weight: 600; }');
  out.push('.leg-val { fill: #475569; font-size: 11px; font-variant-numeric: tabular-nums; }');
  out.push('</style>');
  out.push(`<rect x="0" y="0" width="${W}" height="${H}" rx="8" fill="#FFFFFF" stroke="#E2E8F0"/>`);
  out.push(`<text x="24" y="30" font-size="16" font-weight="700">${escapeXml(title)}</text>`);
  out.push(`<text x="24" y="49" class="sub">${escapeXml(subtitle)}</text>`);

  // Grid rings 20..100
  for (const pct of [20, 40, 60, 80, 100]) {
    const r = (radius * pct) / 100;
    const pts = [];
    for (let i = 0; i < n; i++) {
      const [px, py] = polarPoint(cx, cy, r, i, n);
      pts.push(`${px.toFixed(1)},${py.toFixed(1)}`);
    }
    out.push(`<polygon points="${pts.join(' ')}" fill="none" stroke="#E2E8F0" stroke-width="${pct === 100 ? '1.3' : '1'}"/>`);
    out.push(`<text x="${(cx + 4).toFixed(1)}" y="${(cy - r + 3).toFixed(1)}" class="tick">${pct}</text>`);
  }

  // Axis spokes & wrapped boundary-clamped labels
  for (let i = 0; i < n; i++) {
    const [ax, ay] = polarPoint(cx, cy, radius, i, n);
    out.push(`<line x1="${cx}" y1="${cy}" x2="${ax.toFixed(1)}" y2="${ay.toFixed(1)}" stroke="#CBD5E1" stroke-width="1"/>`);
    const [rawLx, rawLy] = polarPoint(cx, cy, labelR, i, n);
    const cos = Math.cos(-Math.PI / 2 + (i * 2 * Math.PI) / n);
    const sin = Math.sin(-Math.PI / 2 + (i * 2 * Math.PI) / n);
    const anchor = Math.abs(cos) < 0.18 ? 'middle' : cos > 0 ? 'start' : 'end';
    const lx = clamp(rawLx, 16, W - 16);
    const ly = clamp(rawLy + (sin > 0.45 ? 10 : sin < -0.45 ? -4 : 4), 68, legTop - 14);
    const axisLabel = lang === 'zh' ? (dimensions[i].labelZh ?? dimensions[i].label) : dimensions[i].label;
    const lines = wrapAxisLabel(axisLabel, lang === 'zh' ? 10 : 15);
    out.push(renderWrappedSvgText({ x: lx, y: ly, lines, anchor, cls: 'axis' }));
  }

  // Arm polygons (draw dashed/reference outlines underneath solid competitive arms; keep legend in original order)
  const orderedSeries = [...series].sort(
    (a, b) => (a.style?.isReferenceOutline || a.style?.dash ? 0 : 1) - (b.style?.isReferenceOutline || b.style?.dash ? 0 : 1),
  );
  for (const arm of orderedSeries) {
    const pts = arm.points.map((pt, i) => {
      const r = (radius * clamp(pt.score, 0, 100)) / 100;
      const [px, py] = polarPoint(cx, cy, r, i, n);
      return [px, py];
    });
    const polyStr = pts.map(([px, py]) => `${px.toFixed(1)},${py.toFixed(1)}`).join(' ');
    const dashAttr = arm.style.dash ? ` stroke-dasharray="${arm.style.dash}"` : '';
    const isRef = Boolean(arm.style?.isReferenceOutline);
    const nodeR = isRef ? '2.6' : '3.2';
    out.push(
      `<polygon points="${polyStr}" fill="${arm.style.fill}" fill-opacity="${arm.style.fillOpacity}" ` +
      `stroke="${arm.style.stroke}" stroke-width="${arm.style.strokeWidth}"${dashAttr} stroke-linejoin="round"/>`,
    );
    for (const [px, py] of pts) {
      out.push(`<circle cx="${px.toFixed(1)}" cy="${py.toFixed(1)}" r="${nodeR}" fill="${arm.style.stroke}" stroke="#FFFFFF" stroke-width="1"/>`);
    }
  }

  // Compact 2-column horizontal legend BELOW the radar (zero overlap with left/right axis labels)
  out.push(`<rect x="20" y="${legTop}" width="${W - 40}" height="${legBoxH}" rx="6" fill="#F8FAFC" stroke="#E2E8F0"/>`);
  series.forEach((arm, idx) => {
    const col = idx % 2;
    const row = Math.floor(idx / 2);
    const lx = col === 0 ? 36 : 396;
    const ly = legTop + 20 + row * 42;
    const dashAttr = arm.style.dash ? ` stroke-dasharray="${arm.style.dash}"` : '';
    out.push(`<line x1="${lx}" y1="${ly}" x2="${lx + 22}" y2="${ly}" stroke="${arm.style.stroke}" stroke-width="3"${dashAttr}/>`);
    out.push(`<circle cx="${lx + 11}" cy="${ly}" r="3.2" fill="${arm.style.stroke}"/>`);
    out.push(`<text x="${lx + 30}" y="${ly + 4}" class="leg-name">${escapeXml(arm.armName)}</text>`);
    const summaryRaw = arm.points.slice(0, 3).map((p) => p.rawText).join(' · ');
    out.push(`<text x="${lx + 30}" y="${ly + 19}" class="leg-val">${escapeXml(summaryRaw)}</text>`);
  });

  out.push('</svg>');
  return out.join('\n');
}

function renderGroupedBarSvg({ title, subtitle, dimensions, series, lang = 'en' }) {
  const W = 760;
  const groupH = Math.max(48, series.length * 22 + 14);
  const H = Math.max(250, 120 + dimensions.length * groupH);
  const left = 205;
  const barMaxW = 355;

  const out = [];
  out.push(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="${escapeXml(title)}">`);
  out.push('<style>');
  out.push('text { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", Roboto, sans-serif; fill: #0F172A; }');
  out.push('.sub { fill: #475569; font-size: 12px; }');
  out.push('.axis { fill: #334155; font-size: 12px; font-weight: 600; }');
  out.push('.val { fill: #334155; font-size: 11px; font-variant-numeric: tabular-nums; }');
  out.push('</style>');
  out.push(`<rect x="0" y="0" width="${W}" height="${H}" rx="8" fill="#FFFFFF" stroke="#E2E8F0"/>`);
  out.push(`<text x="24" y="30" font-size="16" font-weight="700">${escapeXml(title)}</text>`);
  out.push(`<text x="24" y="49" class="sub">${escapeXml(subtitle)}</text>`);

  const plotTop = 76;
  const plotBottom = 76 + dimensions.length * groupH;
  for (const pct of [0, 25, 50, 75, 100]) {
    const gx = left + (barMaxW * pct) / 100;
    out.push(`<line x1="${gx.toFixed(1)}" y1="${plotTop}" x2="${gx.toFixed(1)}" y2="${plotBottom}" stroke="#E2E8F0" stroke-width="1"/>`);
    out.push(`<text x="${gx.toFixed(1)}" y="${plotBottom + 16}" text-anchor="middle" font-size="10.5" fill="#64748B">${pct}%</text>`);
  }

  let curY = plotTop + 8;
  for (let di = 0; di < dimensions.length; di++) {
    const dimLabel = lang === 'zh' ? (dimensions[di].labelZh ?? dimensions[di].label) : dimensions[di].label;
    out.push(`<text x="${left - 12}" y="${curY + 14}" text-anchor="end" class="axis">${escapeXml(dimLabel)}</text>`);
    let barY = curY;
    for (const arm of series) {
      const pt = arm.points[di];
      const w = Math.max(2, (barMaxW * clamp(pt.score, 0, 100)) / 100);
      out.push(`<rect x="${left}" y="${barY}" width="${w.toFixed(1)}" height="15" rx="2" fill="${arm.style.stroke}" fill-opacity="${arm.armName === 'uncompressed' ? '0.3' : '0.85'}"/>`);
      out.push(`<text x="${(left + w + 8).toFixed(1)}" y="${barY + 12}" class="val">${escapeXml(arm.armName)}: ${escapeXml(pt.rawText)}</text>`);
      barY += 21;
    }
    curY += groupH;
  }

  out.push('</svg>');
  return out.join('\n');
}

export function renderCapabilityChartSvg(vizData, { modelDisplay, lang = 'en' } = {}) {
  const isZh = lang === 'zh';
  const title = isZh
    ? `能力维度画像 — ${modelDisplay ?? vizData.modelId}`
    : `Capability Profile — ${modelDisplay ?? vizData.modelId}`;
  const subtitle = isZh
    ? `按 Attempted Accuracy % 计算（未完成或报错按 0 计入${vizData.noDsh ? ' | --no-dsh 纯算法模式' : ''}）`
    : `Attempted Accuracy % across active task families (${vizData.noDsh ? '--no-dsh pure-algorithm mode' : 'uncompressed ceiling + dsh-basic baseline'})`;
  if (vizData.capability.chartKind === 'bar') {
    return renderGroupedBarSvg({
      title,
      subtitle,
      dimensions: vizData.capability.dimensions,
      series: vizData.capability.series,
      lang,
    });
  }
  return renderStaticRadarSvg({
    title,
    subtitle,
    dimensions: vizData.capability.dimensions,
    series: vizData.capability.series,
    lang,
  });
}

export function renderEngineeringRadarSvg(vizData, { modelDisplay, lang = 'en' } = {}) {
  const isZh = lang === 'zh';
  const title = isZh
    ? `五维工程权衡雷达 — ${modelDisplay ?? vizData.modelId}`
    : `Engineering Trade-offs — ${modelDisplay ?? vizData.modelId}`;
  const subtitle = isZh
    ? `速度=100/(1+log2(1+max(0,E2E Δ%))) · 压缩=(1−1/R)/80% · 参考/低于可用线(<${MIN_FRONTIER_QUALITY_PCT})臂保留原色并以虚线显示${vizData.noDsh ? ' | 不含 dsh-basic' : ''}`
    : `Speed=100/(1+log2(1+max(0,E2E Δ%))) · Comp=(1−1/R)/80% · Ref/sub-usable (<${MIN_FRONTIER_QUALITY_PCT}) arms dashed in arm color${vizData.noDsh ? ' | no dsh-basic' : ''}`;
  return renderStaticRadarSvg({
    title,
    subtitle,
    dimensions: vizData.engineering.dimensions,
    series: vizData.engineering.series,
    lang,
  });
}

/**
 * Darken a #RRGGBB hex color for high-contrast label readability on light backgrounds.
 */
export function darkenHexColor(hex, factor = 0.72) {
  if (typeof hex !== 'string') return '#1F2937';
  const m = /^#?([0-9a-fA-F]{6})$/.exec(hex.trim());
  if (!m) return '#1F2937';
  const v = m[1];
  const r = Math.max(0, Math.min(255, Math.round(parseInt(v.slice(0, 2), 16) * factor)));
  const g = Math.max(0, Math.min(255, Math.round(parseInt(v.slice(2, 4), 16) * factor)));
  const b = Math.max(0, Math.min(255, Math.round(parseInt(v.slice(4, 6), 16) * factor)));
  return `#${r.toString(16).padStart(2, '0')}${g.toString(16).padStart(2, '0')}${b.toString(16).padStart(2, '0')}`;
}

/**
 * Estimate pixel bounding size of a scatter label (swatch dot + CJK/ASCII text).
 */
export function estimateParetoLabelSize(text, fontSize = 10.5) {
  const s = String(text ?? '');
  let textW = 0;
  for (const ch of s) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp >= 0x2E80) {
      textW += fontSize * 1.02;
    } else if (ch === '★' || ch === '—' || ch === '×') {
      textW += fontSize * 0.9;
    } else if ('il1I|.,:;!()[]/ '.includes(ch)) {
      textW += fontSize * 0.38;
    } else if ('mwMW@%&_'.includes(ch)) {
      textW += fontSize * 0.76;
    } else {
      textW += fontSize * 0.63;
    }
  }
  const swatchOffset = 5.5;
  const textOffset = 12;
  const padRight = 6;
  return {
    width: Math.ceil(textOffset + textW + padRight),
    height: 16,
    swatchOffset,
    textOffset,
  };
}

/**
 * Compute focused X/Y axis bounds and non-crowded % (R×) ticks from compacting arms.
 */
export function computeParetoAxisSpec(points = [], { plotW = 666 } = {}) {
  const savedOf = (p) => (
    typeof p.savedTokPct === 'number' && Number.isFinite(p.savedTokPct)
      ? p.savedTokPct
      : (typeof p.geoR === 'number' && Number.isFinite(p.geoR) && p.geoR > 0 ? (1 - 1 / p.geoR) * 100 : 0)
  );
  const valid = (Array.isArray(points) ? points : []).filter(
    (p) => (typeof p.savedTokPct === 'number' || typeof p.geoR === 'number') && typeof p.retentionPct === 'number' && Number.isFinite(p.retentionPct),
  );
  const compacting = valid.filter((p) => !p.isBase);
  let xMin = 0;
  let xMax = 100;
  if (compacting.length > 0) {
    const minCompSaved = compacting.reduce((mn, p) => Math.min(mn, savedOf(p)), Infinity);
    const maxCompSaved = compacting.reduce((mx, p) => Math.max(mx, savedOf(p)), -Infinity);
    xMin = Math.max(0, Math.min(60, Math.floor((minCompSaved - 10) / 5) * 5));
    xMax = Math.min(100, Math.max(xMin + 15, Math.ceil((maxCompSaved + 5) / 5) * 5));
  }
  const retSrc = compacting.length > 0 ? compacting : valid;
  const minRet = retSrc.length > 0 ? retSrc.reduce((mn, p) => Math.min(mn, p.retentionPct), 100) : 0;
  const maxRet = retSrc.length > 0 ? retSrc.reduce((mx, p) => Math.max(mx, p.retentionPct), 100) : 105;
  const yMin = Math.max(0, Math.floor((Math.min(45, minRet) - 8) / 10) * 10);
  const yMax = Math.min(125, Math.ceil((Math.max(105, maxRet) + 6) / 10) * 10);

  const CANONICAL = [
    { pct: 0, label: '0% (1×)' },
    { pct: 20, label: '20% (1.25×)' },
    { pct: 33.33, label: '33% (1.5×)' },
    { pct: 40, label: '40% (1.7×)' },
    { pct: 50, label: '50% (2×)' },
    { pct: 60, label: '60% (2.5×)' },
    { pct: 66.67, label: '67% (3×)' },
    { pct: 75, label: '75% (4×)' },
    { pct: 80, label: '80% (5×)' },
    { pct: 85, label: '85% (6.7×)' },
    { pct: 90, label: '90% (10×)' },
    { pct: 95, label: '95% (20×)' },
    { pct: 100, label: '100%' },
  ];
  const inRange = CANONICAL.filter((t) => {
    if (t.pct < xMin - 0.01 || t.pct > xMax + 0.01) return false;
    if (xMax - xMin > 65 && t.pct === 60) return false;
    return true;
  });
  const xTicks = [];
  let lastX = -Infinity;
  for (const xt of inRange) {
    const gx = ((xt.pct - xMin) / (xMax - xMin)) * plotW;
    if (gx - lastX >= 56) {
      xTicks.push(xt);
      lastX = gx;
    }
  }
  const yStep = yMax - yMin <= 65 ? 10 : 20;
  const yTicks = [];
  const yStart = Math.ceil(yMin / yStep) * yStep;
  for (let y = yStart; y <= yMax; y += yStep) {
    yTicks.push(y);
  }
  if (!yTicks.includes(100) && 100 >= yMin && 100 <= yMax) {
    yTicks.push(100);
    yTicks.sort((a, b) => a - b);
  }
  return { xMin, xMax, yMin, yMax, xTicks, yTicks, hasCompacting: compacting.length > 0 };
}

/**
 * Pure 2D Pareto scatter plot layout + true 2D bounding-box collision avoidance.
 * Self-contained so static SVG and interactive HTML share identical geometry.
 */
export function computeParetoScatterLayout(
  points = [],
  { plotLeft = 68, plotTop = 74, plotW = 666, plotH = 274, lang = 'en', minGatePct = 70 } = {},
) {
  const isZh = lang === 'zh';
  const savedOf = (p) => (
    typeof p.savedTokPct === 'number' && Number.isFinite(p.savedTokPct)
      ? p.savedTokPct
      : (typeof p.geoR === 'number' && Number.isFinite(p.geoR) && p.geoR > 0 ? (1 - 1 / p.geoR) * 100 : 0)
  );
  const valid = (Array.isArray(points) ? points : []).filter(
    (p) => (typeof p.savedTokPct === 'number' || typeof p.geoR === 'number') && typeof p.retentionPct === 'number' && Number.isFinite(p.retentionPct),
  );
  const compacting = valid.filter((p) => !p.isBase);
  const plottedPts = compacting.length > 0 ? compacting : valid;

  const axis = computeParetoAxisSpec(valid, { plotW });
  const plotRight = plotLeft + plotW;
  const plotBottom = plotTop + plotH;
  const mapX = (s) => plotLeft + ((Math.max(axis.xMin, Math.min(axis.xMax, s)) - axis.xMin) / (axis.xMax - axis.xMin)) * plotW;
  const mapY = (y) => plotBottom - ((Math.max(axis.yMin, Math.min(axis.yMax, y)) - axis.yMin) / (axis.yMax - axis.yMin)) * plotH;

  const baseY = 100 >= axis.yMin && 100 <= axis.yMax ? mapY(100) : null;
  const baseText = isZh ? 'uncompressed 基线 (0% / 1×, 100%)' : 'uncompressed baseline (0% / 1×, 100%)';
  const baseEst = estimateParetoLabelSize(baseText, 10);
  const baseAbove = baseY !== null && baseY - 17 >= plotTop + 2;
  const baselineLabel = baseY === null
    ? null
    : {
        text: baseText,
        x: plotRight - 4,
        y: baseAbove ? baseY - 5 : baseY + 13,
        box: {
          x1: plotRight - 4 - baseEst.width,
          y1: baseAbove ? baseY - 17 : baseY + 2,
          x2: plotRight - 2,
          y2: baseAbove ? baseY - 2 : baseY + 17,
        },
      };

  const gateY = minGatePct > axis.yMin && minGatePct < axis.yMax ? mapY(minGatePct) : null;
  const gateText = isZh ? `可用门槛 ${minGatePct}%` : `Usable gate ${minGatePct}%`;
  const gateEst = estimateParetoLabelSize(gateText, 9.5);
  const gateAbove = gateY !== null && gateY - 16 >= plotTop + 2;
  const gateLabel = gateY === null
    ? null
    : {
        text: gateText,
        x: plotLeft + 6,
        y: gateAbove ? gateY - 4.5 : gateY + 11.5,
        box: {
          x1: plotLeft + 4,
          y1: gateAbove ? gateY - 15 : gateY + 2,
          x2: plotLeft + 6 + gateEst.width,
          y2: gateAbove ? gateY - 1 : gateY + 15,
        },
      };

  const fixedBoxes = [];
  if (baselineLabel) fixedBoxes.push(baselineLabel.box);
  if (gateLabel) fixedBoxes.push(gateLabel.box);

  const items = plottedPts.map((p) => {
    const cx = mapX(savedOf(p));
    const cy = mapY(p.retentionPct);
    const isFrontier = Boolean(p.paretoOptimal && !p.isSubUsable);
    const dotR = isFrontier ? 6.2 : (p.isBase ? 5.5 : (p.isSubUsable || p.isDegraded ? 5.2 : 5.8));
    const suffix = p.windowIncompatible
      ? (isZh ? ' [不适配]' : ' [Win-Incompat]')
      : (p.isSubUsable
          ? (isZh ? ' [低于可用线]' : ' [Sub-Usable]')
          : (p.isPartial ? (isZh ? ' [残缺]' : ' [Partial]') : ''));
    const prefix = isFrontier ? '★ ' : '';
    const labelText = `${prefix}${p.armName}${suffix}`;
    const size = estimateParetoLabelSize(labelText, 10.5);
    const strokeColor = p.isBase ? '#334155' : (p.style?.stroke ?? '#2563EB');
    const muted = Boolean(p.isDegraded || p.isSubUsable || p.windowIncompatible || p.isBase);
    const labelColor = muted && !p.style?.stroke
      ? '#475569'
      : darkenHexColor(strokeColor, isFrontier ? 0.68 : 0.76);
    return {
      point: p,
      armName: p.armName,
      cx,
      cy,
      dotR,
      isFrontier,
      muted,
      strokeColor,
      labelColor,
      labelText,
      boxW: size.width,
      boxH: size.height,
      swatchOffset: size.swatchOffset,
      textOffset: size.textOffset,
      box: null,
      leader: null,
    };
  });

  const dotObstacles = items.map((it) => ({ cx: it.cx, cy: it.cy, r: it.dotR + 5 }));
  const overlapArea = (a, b) => {
    const ox = Math.max(0, Math.min(a.x2, b.x2) - Math.max(a.x1, b.x1));
    const oy = Math.max(0, Math.min(a.y2, b.y2) - Math.max(a.y1, b.y1));
    return ox * oy;
  };
  const circleOverlapCost = (c, rect) => {
    const nx = Math.max(rect.x1, Math.min(c.cx, rect.x2));
    const ny = Math.max(rect.y1, Math.min(c.cy, rect.y2));
    const dx = c.cx - nx;
    const dy = c.cy - ny;
    const d2 = dx * dx + dy * dy;
    if (d2 >= c.r * c.r) return 0;
    const pen = c.r - Math.sqrt(d2);
    return 15000 + (pen + 1) * (pen + 1) * 120;
  };

  const minX = plotLeft + 2;
  const maxX = plotRight - 2;
  const minY = plotTop + 3;
  const maxY = plotBottom - 2;

  // Priority: Frontier arms first, then higher retention, then higher savings
  const placementOrder = [...items].sort((a, b) => (
    (b.isFrontier ? 1 : 0) - (a.isFrontier ? 1 : 0) ||
    b.point.retentionPct - a.point.retentionPct ||
    savedOf(b.point) - savedOf(a.point)
  ));
  const placedBoxes = [];

  for (const it of placementOrder) {
    const gap = it.dotR + 5;
    const w = it.boxW;
    const h = it.boxH;
    const cands = [];
    const addCand = (rawX1, rawY1, ringPenalty) => {
      cands.push({ x1: rawX1, y1: rawY1, x2: rawX1 + w, y2: rawY1 + h, ringPenalty });
      const cx1 = Math.max(minX, Math.min(maxX - w, rawX1));
      const cy1 = Math.max(minY, Math.min(maxY - h, rawY1));
      if (Math.abs(cx1 - rawX1) > 0.5 || Math.abs(cy1 - rawY1) > 0.5) {
        cands.push({ x1: cx1, y1: cy1, x2: cx1 + w, y2: cy1 + h, ringPenalty: ringPenalty + 6 });
      }
    };

    // Ring 0: immediate 8 compass directions
    addCand(it.cx + gap, it.cy - h / 2, 0);
    addCand(it.cx - gap - w, it.cy - h / 2, 1);
    addCand(it.cx + gap * 0.7, it.cy - gap - h + 2, 3);
    addCand(it.cx - gap * 0.7 - w, it.cy - gap - h + 2, 4);
    addCand(it.cx + gap * 0.7, it.cy + gap - 2, 5);
    addCand(it.cx - gap * 0.7 - w, it.cy + gap - 2, 6);
    addCand(it.cx - w / 2, it.cy - gap - h, 7);
    addCand(it.cx - w / 2, it.cy + gap, 8);

    // Ring 1..5: expanded radial + vertical/horizontal escape lanes
    for (const [ri, d] of [18, 34, 52, 72, 96].entries()) {
      const rp = 16 + ri * 18;
      addCand(it.cx + gap + d, it.cy - h / 2, rp);
      addCand(it.cx - gap - d - w, it.cy - h / 2, rp + 1);
      addCand(it.cx + gap + d * 0.6, it.cy - h / 2 - d, rp + 2);
      addCand(it.cx - gap - d * 0.6 - w, it.cy - h / 2 - d, rp + 3);
      addCand(it.cx + gap + d * 0.6, it.cy - h / 2 + d, rp + 4);
      addCand(it.cx - gap - d * 0.6 - w, it.cy - h / 2 + d, rp + 5);
      addCand(it.cx - w / 2, it.cy - gap - d - h, rp + 6);
      addCand(it.cx - w / 2, it.cy + gap + d, rp + 7);
      addCand(it.cx + gap, it.cy - gap - d - h, rp + 8);
      addCand(it.cx - gap - w, it.cy - gap - d - h, rp + 9);
      addCand(it.cx + gap, it.cy + gap + d, rp + 10);
      addCand(it.cx - gap - w, it.cy + gap + d, rp + 11);
    }

    let best = cands[0];
    let bestCost = Infinity;
    for (const c of cands) {
      let cost = c.ringPenalty;
      const outL = Math.max(0, minX - c.x1);
      const outR = Math.max(0, c.x2 - maxX);
      const outT = Math.max(0, minY - c.y1);
      const outB = Math.max(0, c.y2 - maxY);
      const outTotal = outL + outR + outT + outB;
      if (outTotal > 0) cost += 100000 + outTotal * 2000;

      for (const pb of placedBoxes) {
        const padded = { x1: pb.x1 - 3, y1: pb.y1 - 2.5, x2: pb.x2 + 3, y2: pb.y2 + 2.5 };
        const area = overlapArea(c, padded);
        if (area > 0) cost += 35000 + area * 140;
      }
      for (const fb of fixedBoxes) {
        const area = overlapArea(c, fb);
        if (area > 0) cost += 14000 + area * 80;
      }
      for (const dot of dotObstacles) {
        cost += circleOverlapCost(dot, c);
      }
      const ax = Math.max(c.x1, Math.min(it.cx, c.x2));
      const ay = Math.max(c.y1, Math.min(it.cy, c.y2));
      const dist = Math.hypot(ax - it.cx, ay - it.cy);
      cost += dist * 1.4;

      if (cost < bestCost) {
        bestCost = cost;
        best = c;
      }
    }

    it.box = { x1: best.x1, y1: best.y1, x2: best.x2, y2: best.y2 };
    placedBoxes.push(it.box);

    const ax = Math.max(best.x1, Math.min(it.cx, best.x2));
    const ay = Math.max(best.y1, Math.min(it.cy, best.y2));
    const dx = ax - it.cx;
    const dy = ay - it.cy;
    const dist = Math.hypot(dx, dy);
    if (dist > it.dotR + 9 && dist > 1e-3) {
      const ux = dx / dist;
      const uy = dy / dist;
      it.leader = {
        x1: it.cx + ux * (it.dotR + 2),
        y1: it.cy + uy * (it.dotR + 2),
        x2: ax - ux * 1.5,
        y2: ay - uy * 1.5,
      };
    }
  }

  const drawItems = [...items].sort((a, b) => (a.isFrontier ? 1 : 0) - (b.isFrontier ? 1 : 0));
  const frontierPts = items
    .filter((it) => it.isFrontier)
    .sort((a, b) => savedOf(a.point) - savedOf(b.point) || b.point.retentionPct - a.point.retentionPct);
  const frontierLine = frontierPts.length >= 2
    ? frontierPts.map((it) => `${it.cx.toFixed(1)},${it.cy.toFixed(1)}`).join(' ')
    : '';

  return {
    ...axis,
    plotLeft,
    plotTop,
    plotW,
    plotH,
    plotRight,
    plotBottom,
    xTicks: axis.xTicks.map((t) => ({ ...t, x: mapX(t.pct) })),
    yTicks: axis.yTicks.map((y) => ({ val: y, y: mapY(y) })),
    baseY,
    baselineLabel,
    gateY,
    gateLabel,
    items: drawItems,
    frontierLine,
  };
}

/**
 * Render a pure-Node static SVG 2D Pareto Frontier scatter plot (Quality Retention % vs Linear Token Savings %).
 */
export function renderParetoScatterSvg(vizData, { modelDisplay, lang = 'en' } = {}) {
  const isZh = lang === 'zh';
  const paretoSpec = vizData?.pareto ?? { isCustomWeight: false, points: [] };
  const yMetricLabel = paretoSpec.isCustomWeight
    ? (isZh ? '自定义加权保持 %' : 'Weighted Ret. %')
    : (isZh ? '任务池化保持 %' : 'Pooled Ret. %');
  const title = isZh
    ? `2D 帕累托前沿：${yMetricLabel} vs 压缩效率 — ${modelDisplay ?? vizData.modelId}`
    : `2D Pareto Frontier: ${yMetricLabel} vs Compression — ${modelDisplay ?? vizData.modelId}`;
  const subtitle = isZh
    ? `右上角最优（高质量保持 × 高省 Token 比例）；虚折线仅串联 ≥${MIN_FRONTIER_QUALITY_PCT}% 可用 ★ 前沿臂（死区 ±${PARETO_SAVED_PCT_EPS.toFixed(1)}%）`
    : `Top-right is ideal (higher retention × higher Token Savings %); dashed hull links usable (≥${MIN_FRONTIER_QUALITY_PCT}%) ★ Frontier arms (±${PARETO_SAVED_PCT_EPS.toFixed(1)}% dead-zone)`;

  const W = 760;
  const H = 440;
  const padL = 68;
  const padR = 26;
  const padT = 74;
  const padB = 92;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;
  const y0 = padT + plotH;

  const layout = computeParetoScatterLayout(paretoSpec.points ?? [], {
    plotLeft: padL,
    plotTop: padT,
    plotW,
    plotH,
    lang,
    minGatePct: MIN_FRONTIER_QUALITY_PCT,
  });

  const out = [];
  out.push(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="${escapeXml(title)}">`);
  out.push('<style>');
  out.push('text { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", Roboto, sans-serif; fill: #0F172A; font-variant-numeric: tabular-nums; }');
  out.push('.sub { fill: #475569; font-size: 11.5px; }');
  out.push('.ax-title { fill: #334155; font-size: 11.5px; font-weight: 600; }');
  out.push('.tick { fill: #64748B; font-size: 10.5px; }');
  out.push('.pt-lbl { font-size: 10.5px; font-weight: 700; }');
  out.push('.pt-lbl-norm { font-size: 10.5px; font-weight: 600; }');
  out.push('.leg-txt { fill: #334155; font-size: 10.8px; }');
  out.push('</style>');
  out.push(`<rect x="0" y="0" width="${W}" height="${H}" rx="8" fill="#FFFFFF" stroke="#E2E8F0"/>`);
  out.push(`<text x="24" y="30" font-size="16" font-weight="700">${escapeXml(title)}</text>`);
  out.push(`<text x="24" y="49" class="sub">${escapeXml(subtitle)}</text>`);

  // Horizontal grid lines & ticks
  for (const yt of layout.yTicks) {
    const gy = yt.y;
    const isBaseLine = yt.val === 100;
    out.push(
      `<line x1="${padL}" y1="${gy.toFixed(1)}" x2="${padL + plotW}" y2="${gy.toFixed(1)}" ` +
      `stroke="${isBaseLine ? '#94A3B8' : '#E2E8F0'}" stroke-width="${isBaseLine ? '1.3' : '1'}"${isBaseLine ? ' stroke-dasharray="5 4"' : ''}/>`,
    );
    out.push(`<text x="${padL - 8}" y="${(gy + 3.5).toFixed(1)}" text-anchor="end" class="tick">${yt.val}%</text>`);
  }
  if (layout.gateY !== null) {
    out.push(
      `<line x1="${padL}" y1="${layout.gateY.toFixed(1)}" x2="${padL + plotW}" y2="${layout.gateY.toFixed(1)}" stroke="#CBD5E1" stroke-width="1.2" stroke-dasharray="2 4"/>`,
    );
  }
  if (layout.gateLabel) {
    out.push(
      `<text x="${layout.gateLabel.x.toFixed(1)}" y="${layout.gateLabel.y.toFixed(1)}" text-anchor="start" font-size="9.5" fill="#64748B">${escapeXml(layout.gateLabel.text)}</text>`,
    );
  }
  if (layout.baselineLabel) {
    out.push(
      `<text x="${layout.baselineLabel.x.toFixed(1)}" y="${layout.baselineLabel.y.toFixed(1)}" text-anchor="end" font-size="10" fill="#64748B">${escapeXml(layout.baselineLabel.text)}</text>`,
    );
  }

  for (const xt of layout.xTicks) {
    const gx = xt.x;
    out.push(`<line x1="${gx.toFixed(1)}" y1="${padT}" x2="${gx.toFixed(1)}" y2="${y0}" stroke="#F1F5F9" stroke-width="1"/>`);
    out.push(`<text x="${gx.toFixed(1)}" y="${y0 + 16}" text-anchor="middle" class="tick">${escapeXml(xt.label)}</text>`);
  }

  // Axes borders & axis titles
  out.push(`<line x1="${padL}" y1="${padT}" x2="${padL}" y2="${y0}" stroke="#CBD5E1" stroke-width="1.2"/>`);
  out.push(`<line x1="${padL}" y1="${y0}" x2="${padL + plotW}" y2="${y0}" stroke="#CBD5E1" stroke-width="1.2"/>`);
  out.push(
    `<text x="${(padL + plotW / 2).toFixed(1)}" y="${y0 + 36}" text-anchor="middle" class="ax-title">` +
    `${escapeXml(isZh ? 'Token 节省比例 %（括号为加权几何压缩率 R）' : 'Token Savings % (Geo R)')}</text>`,
  );
  out.push(
    `<text x="18" y="${(padT + plotH / 2).toFixed(1)}" text-anchor="middle" transform="rotate(-90 18 ${(padT + plotH / 2).toFixed(1)})" class="ax-title">${escapeXml(yMetricLabel)}</text>`,
  );

  // Pareto frontier polyline
  if (layout.frontierLine) {
    out.push(`<polyline points="${layout.frontierLine}" fill="none" stroke="#0F766E" stroke-width="2" stroke-dasharray="5 4" opacity="0.78"/>`);
  }

  // Leader lines beneath dots & labels
  for (const it of layout.items) {
    if (it.leader) {
      out.push(
        `<line x1="${it.leader.x1.toFixed(1)}" y1="${it.leader.y1.toFixed(1)}" x2="${it.leader.x2.toFixed(1)}" y2="${it.leader.y2.toFixed(1)}" stroke="${it.strokeColor}" stroke-opacity="0.45" stroke-width="1.1" stroke-dasharray="2.5 2"/>`,
      );
    }
  }

  // Draw markers (reference/degraded behind, frontier on top)
  for (const it of layout.items) {
    const p = it.point;
    const px = it.cx;
    const py = it.cy;
    const color = it.strokeColor;
    if (p.windowIncompatible) {
      out.push(
        `<line x1="${(px - 5.5).toFixed(1)}" y1="${(py - 5.5).toFixed(1)}" x2="${(px + 5.5).toFixed(1)}" y2="${(py + 5.5).toFixed(1)}" stroke="#94A3B8" stroke-width="2.2" stroke-linecap="round"/>`,
      );
      out.push(
        `<line x1="${(px + 5.5).toFixed(1)}" y1="${(py - 5.5).toFixed(1)}" x2="${(px - 5.5).toFixed(1)}" y2="${(py + 5.5).toFixed(1)}" stroke="#94A3B8" stroke-width="2.2" stroke-linecap="round"/>`,
      );
    } else if (it.isFrontier) {
      out.push(`<circle cx="${px.toFixed(1)}" cy="${py.toFixed(1)}" r="9.5" fill="none" stroke="${color}" stroke-width="1.5" stroke-opacity="0.32"/>`);
      out.push(`<circle cx="${px.toFixed(1)}" cy="${py.toFixed(1)}" r="6.2" fill="${color}" stroke="#FFFFFF" stroke-width="1.8"/>`);
    } else if (p.isBase) {
      out.push(`<circle cx="${px.toFixed(1)}" cy="${py.toFixed(1)}" r="5.5" fill="#FFFFFF" stroke="#334155" stroke-width="2.2"/>`);
    } else if (p.isSubUsable || p.isDegraded) {
      out.push(`<circle cx="${px.toFixed(1)}" cy="${py.toFixed(1)}" r="5.2" fill="#FFFFFF" stroke="${color}" stroke-width="1.9" stroke-dasharray="2.5 2" opacity="0.9"/>`);
    } else {
      out.push(`<circle cx="${px.toFixed(1)}" cy="${py.toFixed(1)}" r="5.8" fill="#FFFFFF" stroke="${color}" stroke-width="2.2"/>`);
    }
  }

  // Color-bound labels with white halo & exact 2D bounding-box attributes
  for (const it of layout.items) {
    const b = it.box;
    const midY = (b.y1 + b.y2) / 2;
    const swX = b.x1 + it.swatchOffset;
    const txtX = b.x1 + it.textOffset;
    const p = it.point;
    out.push(
      `<g data-arm="${escapeXml(it.armName)}" data-label-box="${b.x1.toFixed(1)},${b.y1.toFixed(1)},${b.x2.toFixed(1)},${b.y2.toFixed(1)}">`,
    );
    out.push(
      `<rect x="${b.x1.toFixed(1)}" y="${b.y1.toFixed(1)}" width="${it.boxW}" height="${it.boxH}" rx="3" fill="#FFFFFF" fill-opacity="0.86"/>`,
    );
    if (p.windowIncompatible) {
      out.push(`<line x1="${(swX - 2.6).toFixed(1)}" y1="${(midY - 2.6).toFixed(1)}" x2="${(swX + 2.6).toFixed(1)}" y2="${(midY + 2.6).toFixed(1)}" stroke="#94A3B8" stroke-width="1.6" stroke-linecap="round"/>`);
      out.push(`<line x1="${(swX + 2.6).toFixed(1)}" y1="${(midY - 2.6).toFixed(1)}" x2="${(swX - 2.6).toFixed(1)}" y2="${(midY + 2.6).toFixed(1)}" stroke="#94A3B8" stroke-width="1.6" stroke-linecap="round"/>`);
    } else {
      const swFill = it.isFrontier ? it.strokeColor : '#FFFFFF';
      const swDash = p.isSubUsable || p.isDegraded ? ' stroke-dasharray="1.8 1.4"' : '';
      out.push(
        `<circle cx="${swX.toFixed(1)}" cy="${midY.toFixed(1)}" r="3.1" fill="${swFill}" stroke="${it.strokeColor}" stroke-width="1.5"${swDash}/>`,
      );
    }
    out.push(
      `<text x="${txtX.toFixed(1)}" y="${(midY + 3.6).toFixed(1)}" text-anchor="start" class="${it.isFrontier ? 'pt-lbl' : 'pt-lbl-norm'}" style="fill:${it.labelColor};">${escapeXml(it.labelText)}</text>`,
    );
    out.push('</g>');
  }

  // Bottom compact legend
  const legY = H - 30;
  out.push(`<rect x="24" y="${legY - 14}" width="${W - 48}" height="28" rx="6" fill="#F8FAFC" stroke="#E2E8F0"/>`);
  out.push(`<circle cx="46" cy="${legY}" r="5.2" fill="#0F766E" stroke="#FFFFFF" stroke-width="1.2"/>`);
  out.push(`<text x="57" y="${legY + 4}" class="leg-txt">${escapeXml(isZh ? `★ 帕累托前沿 (≥${MIN_FRONTIER_QUALITY_PCT}%, 实心+虚折线)` : `★ Pareto Frontier (≥${MIN_FRONTIER_QUALITY_PCT}%, solid + hull)`)}</text>`);
  out.push(`<circle cx="304" cy="${legY}" r="4.8" fill="#FFFFFF" stroke="#64748B" stroke-width="2"/>`);
  out.push(`<text x="315" y="${legY + 4}" class="leg-txt">${escapeXml(isZh ? `非前沿 / 基线 / 低于可用线 (<${MIN_FRONTIER_QUALITY_PCT}%)` : `Non-Frontier / Base / Sub-Usable (<${MIN_FRONTIER_QUALITY_PCT}%)`)}</text>`);
  out.push(`<line x1="600" y1="${legY - 4.5}" x2="609" y2="${legY + 4.5}" stroke="#94A3B8" stroke-width="2" stroke-linecap="round"/>`);
  out.push(`<line x1="609" y1="${legY - 4.5}" x2="600" y2="${legY + 4.5}" stroke="#94A3B8" stroke-width="2" stroke-linecap="round"/>`);
  out.push(`<text x="617" y="${legY + 4}" class="leg-txt">${escapeXml(isZh ? '不适配紧凑硬窗' : 'Window-Incompat')}</text>`);

  out.push('</svg>');
  return out.join('\n');
}

function safeInlineJson(obj) {
  return JSON.stringify(obj)
    .replaceAll('<', '\\u003c')
    .replaceAll('>', '\\u003e')
    .replaceAll('&', '\\u0026')
    .replaceAll('\u2028', '\\u2028')
    .replaceAll('\u2029', '\\u2029');
}

/**
 * Generate self-contained offline interactive `report.html` (zero external CDN dependencies).
 */
export function generateInteractiveReportHtml({
  title = 'Agent Compaction Benchmark Report',
  meta = {},
  modelsData = {},
  excludedExtraArms = [],
  noDsh = false,
  lang = 'en',
}) {
  const payloadJson = safeInlineJson({
    title,
    defaultLang: lang === 'zh' ? 'zh' : 'en',
    meta,
    modelsData,
    excludedExtraArms,
    noDsh: Boolean(noDsh),
  });
  const initLang = lang === 'zh' ? 'zh-CN' : 'en';

  return `<!DOCTYPE html>
<html lang="${initLang}">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width, initial-scale=1"/>
<title>${escapeXml(title)}</title>
<style>
  :root {
    --bg: #F8FAFC;
    --card: #FFFFFF;
    --border: #E2E8F0;
    --ink: #0F172A;
    --muted: #475569;
    --soft: #F1F5F9;
    --accent: #2563EB;
    --warn-bg: #FEF3C7;
    --warn-ink: #92400E;
    --ok-bg: #DCFCE7;
    --ok-ink: #166534;
    --err-bg: #FEE2E2;
    --err-ink: #991B1B;
    --info-bg: #EFF6FF;
    --info-ink: #1E40AF;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", Roboto, "Helvetica Neue", Arial, sans-serif;
    background: var(--bg);
    color: var(--ink);
    line-height: 1.5;
  }
  .wrap { max-width: 1320px; margin: 0 auto; padding: 24px 20px 48px; }
  header {
    background: var(--card);
    border: 1px solid var(--border);
    border-radius: 10px;
    padding: 18px 22px;
    margin-bottom: 16px;
  }
  h1 { margin: 0 0 6px; font-size: 20px; font-weight: 700; }
  .meta { color: var(--muted); font-size: 13px; display: flex; flex-wrap: wrap; gap: 14px; }
  .toolbar {
    background: var(--card);
    border: 1px solid var(--border);
    border-radius: 10px;
    padding: 12px 16px;
    margin-bottom: 16px;
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 12px;
    justify-content: space-between;
  }
  .btn-group { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
  .btn-label { font-size: 12px; font-weight: 600; color: var(--muted); margin-right: 4px; }
  button.tab, button.scope-btn, button.lang-btn, label.arm-pill {
    border: 1px solid var(--border);
    background: var(--card);
    color: var(--ink);
    border-radius: 6px;
    padding: 5px 11px;
    font-size: 12.5px;
    font-weight: 600;
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    gap: 6px;
    user-select: none;
  }
  button.tab.active, button.scope-btn.active, button.lang-btn.active {
    background: #EFF6FF;
    border-color: var(--accent);
    color: #1D4ED8;
  }
  label.arm-pill.inactive { opacity: 0.45; }
  .dot { width: 9px; height: 9px; border-radius: 50%; display: inline-block; }
  .summary-box {
    background: var(--card);
    border: 1px solid var(--border);
    border-left: 4px solid var(--accent);
    border-radius: 8px;
    padding: 12px 16px;
    margin-bottom: 16px;
    font-size: 13.5px;
  }
  .summary-box ul { margin: 0; padding-left: 18px; }
  .summary-box li { margin: 4px 0; }
  .charts-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 520px), 1fr));
    gap: 16px;
    margin-bottom: 18px;
  }
  .chart-card, .table-card {
    background: var(--card);
    border: 1px solid var(--border);
    border-radius: 10px;
    padding: 16px;
  }
  .table-card { margin-bottom: 16px; overflow-x: auto; }
  #comparisonCard h3 { font-size: 14px; margin: 20px 0 4px; overflow-wrap: anywhere; }
  #comparisonCard p { font-size: 12.5px; color: var(--muted); margin: 0 0 8px; }
  #comparisonCard .table-scroll { overflow-x: auto; }
  #comparisonCard :is(th, td):not(:first-child) { text-align: right; }
  #comparisonCard :is(th, td):first-child { position: sticky; left: 0; box-shadow: 1px 0 var(--border); }
  #comparisonCard td:first-child { background: var(--card); }
  #comparisonCard select, #comparisonCard label { max-width: 100%; }
  h2 { margin: 0 0 10px; font-size: 15.5px; font-weight: 700; }
  .chart-sub { font-size: 12px; color: var(--muted); margin: -6px 0 10px; }
  svg.interactive-svg { width: 100%; height: auto; display: block; }
  .arm-poly, .arm-node, .leg-item { transition: opacity 120ms ease; cursor: pointer; }
  table {
    width: 100%;
    border-collapse: collapse;
    font-size: 12.5px;
    font-variant-numeric: tabular-nums;
  }
  th, td {
    padding: 8px 10px;
    border-bottom: 1px solid var(--border);
    text-align: right;
    white-space: nowrap;
  }
  th:first-child, td:first-child, th:nth-child(2), td:nth-child(2), th:nth-child(3), td:nth-child(3) {
    text-align: left;
  }
  th { background: var(--soft); font-weight: 600; color: #334155; }
  tr:hover td { background: #F8FAFC; }
  .badge {
    display: inline-block;
    padding: 1px 6px;
    border-radius: 4px;
    font-size: 11px;
    font-weight: 600;
  }
  .badge-frontier { background: var(--ok-bg); color: var(--ok-ink); }
  .badge-partial { background: var(--warn-bg); color: var(--warn-ink); }
  .badge-err { background: var(--err-bg); color: var(--err-ink); }
  .badge-info { background: var(--info-bg); color: var(--info-ink); }
  .drift-banner {
    background: #FFFBEB;
    border: 1px solid #FDE68A;
    color: #92400E;
    border-radius: 6px;
    padding: 8px 12px;
    font-size: 12.5px;
    margin-bottom: 10px;
  }
  .audit-info-box {
    background: #F8FAFC;
    border: 1px solid #E2E8F0;
    border-left: 3px solid #3B82F6;
    border-radius: 6px;
    padding: 8px 12px;
    font-size: 12px;
    margin-top: 10px;
    color: #334155;
  }
  details summary { cursor: pointer; font-weight: 700; font-size: 15px; }
  .filters { display: flex; gap: 10px; flex-wrap: wrap; margin: 10px 0; align-items: center; font-size: 12.5px; }
  select, input[type="search"] {
    border: 1px solid var(--border);
    border-radius: 6px;
    padding: 4px 8px;
    font-size: 12.5px;
    background: #FFFFFF;
  }
  #tooltip {
    position: fixed;
    pointer-events: none;
    display: none;
    z-index: 9999;
    background: #FFFFFF;
    border: 1px solid #CBD5E1;
    box-shadow: 0 8px 24px rgba(15, 23, 42, 0.14);
    border-radius: 8px;
    padding: 10px 12px;
    min-width: 220px;
    max-width: 360px;
    font-size: 12px;
    font-variant-numeric: tabular-nums;
  }
  [data-help] { cursor: help; }
  .help-lbl { border-bottom: 1px dashed #94A3B8; padding-bottom: 1px; }
  .badge[data-help] { border-bottom: 1px dashed currentColor; }
  #tooltip .tt-arm { font-weight: 700; font-size: 13px; margin-bottom: 2px; }
  #tooltip .tt-dim { color: var(--muted); font-weight: 600; margin-bottom: 6px; }
  #tooltip .tt-row { display: flex; justify-content: space-between; gap: 12px; margin-top: 2px; }
  #tooltip .tt-desc { color: #334155; line-height: 1.45; margin-top: 3px; white-space: normal; }
  #tooltip .tt-formula {
    margin-top: 6px;
    padding: 5px 7px;
    border-radius: 5px;
    background: #F1F5F9;
    color: #0F172A;
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    font-size: 11px;
    line-height: 1.4;
    white-space: normal;
  }
${reportStyle}
</style>
</head>
<body>
<div class="wrap">
  <header>
    <h1 id="reportTitle"></h1>
    <div class="meta" id="metaBar"></div>
  </header>

  <div class="toolbar">
    <div class="btn-group" id="modelTabs"></div>
    <div class="btn-group" id="scopeBtns"></div>
    <div class="btn-group" id="langSwitch"></div>
  </div>
  <div class="toolbar">
    <div class="btn-group" id="armPills"></div>
  </div>

  <nav class="report-nav" id="reviewNav"></nav>
  <section class="panel" id="panel-overview">
    <div id="execSummary"></div>
    <div id="decisionHost"></div>
  </section>

  <section class="panel" id="panel-charts" hidden>
  <div class="charts-grid">
    <div class="chart-card">
      <h2 id="capTitle"></h2>
      <div class="chart-sub" id="capSub"></div>
      <div id="capChartHost"></div>
    </div>
    <div class="chart-card">
      <h2 id="engTitle"></h2>
      <div class="chart-sub" id="engSub"></div>
      <div id="engChartHost"></div>
    </div>
  </div>

  <div class="chart-card" id="paretoCard" style="margin-bottom:16px;">
    <h2 id="paretoTitle" data-help="paretoScatter"><span class="help-lbl" id="paretoTitleTxt"></span></h2>
    <div class="chart-sub" id="paretoSub"></div>
    <div id="paretoChartHost"></div>
  </div>

  <div class="table-card" id="leaderboardCard"></div>
  <div class="table-card" id="h2hCard"></div>
  </section>
  <section class="panel" id="panel-analysis" hidden>
    <div class="table-card" id="comparisonCard"></div>
    <p id="analysisEmpty"></p>
  </section>
  <section class="panel" id="panel-bench" hidden>
  <div class="table-card">
    <details open>
      <summary id="detailsTitle"></summary>
      <div class="filters">
        <label><span id="benchFilterLbl"></span> <select id="benchFilter"><option value="ALL">All</option></select></label>
        <label><input type="checkbox" id="anomalyOnly"/> <span id="anomalyOnlyLbl"></span></label>
      </div>
      <div id="benchTableHost"></div>
      <div id="anomalyHost" style="margin-top:12px;"></div>
      <div id="auditInfoHost"></div>
    </details>
  </div>
  </section>
</div>
<div id="tooltip"></div>

<script id="bench-data" type="application/json">${payloadJson}</script>
<script>
(function () {
  const DATA = JSON.parse(document.getElementById('bench-data').textContent);
  const MIN_GATE_PCT = ${MIN_FRONTIER_QUALITY_PCT};
  const QUALITY_EPS_PP = ${PARETO_QUALITY_EPS.toFixed(1)};
  const SAVED_EPS_PCT = ${PARETO_SAVED_PCT_EPS.toFixed(1)};
  ${darkenHexColor.toString().replace(/^export\s+/, '')}
  ${estimateParetoLabelSize.toString().replace(/^export\s+/, '')}
  ${computeParetoAxisSpec.toString().replace(/^export\s+/, '')}
  ${computeParetoScatterLayout.toString().replace(/^export\s+/, '')}
  const I18N = {
    en: {
      defaultTitle: 'Agent Compaction Benchmark Report',
      profile: 'Profile',
      assertions: 'Assertions',
      passedSuffix: 'passed',
      reasoning: 'Reasoning',
      modeNoDsh: 'Mode: --no-dsh (pure-algorithm)',
      modeDsh: 'Mode: DSH + baseline enabled',
      weightingLabel: 'Weighting',
      weightingDefault: 'task-count (default)',
      weightingCustomPrefix: 'custom',
      weightingNoteCustom: 'Custom weighting active — normalized effective weights:',
      cacheRoutingNoiseTitle: 'CACHE_ROUTING_NOISE',
      cacheRoutingNoiseBody: 'uncompressed baseline steady KV cache hit R2-R6 is {pct}% (< 50%, healthy direct routing is 90%+). Likely caused by upstream multi-node pool / high-concurrency routing jitter; avoid comparing R1 / R2-R6 cache hit rates across arms (accuracy, compression ratio R, and step counts remain valid).',
      baselineIncompleteTitle: 'BASELINE_INCOMPLETE',
      baselineIncompleteBody: 'uncompressed baseline is incomplete on non-P0 benchmark(s): {items}. Pooled Ret. %, Macro RoM %, and Section 1 retention ratios align strictly to completed baseline taskIds (competitor failures on those tasks still score 0); re-run with --resume to complete.',
      excludedArms: 'Excluded historical arms',
      modelLabel: 'Model:',
      scopeLabel: 'Bench Scope:',
      scopeAll: 'All Benchmarks',
      scopeOfficial: 'Official-Only (excl. P0/B04)',
      langLabel: 'Lang:',
      armsLabel: 'Arms:',
      capTitle: 'Capability Profile (Attempted Accuracy %)',
      capSubBar: 'Grouped horizontal bar view (shown when fewer than 3 active dimensions)',
      capSubRadar: 'Hover any vertex or legend item to highlight arm and inspect exact values',
      engTitle: 'Engineering Trade-offs (5-Dimension Normalized 0–100)',
      engSub: 'Speed=100/(1+log2(1+max(0,E2E Δ%))) · Comp=(1−1/R)/80% · Ref/sub-usable (<${MIN_FRONTIER_QUALITY_PCT}) arms dashed in arm color',
      paretoTitle: '2D Pareto Frontier (Quality Retention vs Token Savings %)',
      paretoSub: 'Top-right is ideal (higher retention × higher Token Savings %); dashed hull links usable (≥${MIN_FRONTIER_QUALITY_PCT}%) ★ Frontier arms (±${PARETO_SAVED_PCT_EPS.toFixed(1)}% dead-zone)',
      paretoXTitle: 'Token Savings % (Geo R)',
      paretoBaselineLbl: 'uncompressed baseline (0% / 1×, 100%)',
      paretoLegendFrontier: '★ Frontier (≥${MIN_FRONTIER_QUALITY_PCT}%, solid + hull)',
      paretoLegendOther: 'Non-Frontier / Ref / Sub-Usable (<${MIN_FRONTIER_QUALITY_PCT}%)',
      paretoLegendIncompat: 'Window-Incompat',
      ttRetLabel: 'Pooled Ret.',
      ttWeightedRetLabel: 'Weighted Ret.',
      ttSavedTok: 'Token Savings',
      ttCompR: 'Geo R',
      ttCumR: 'Cum R (ref)',
      ttE2e: 'Mean E2E / Δ%',
      ttCache: 'R2-R6 Cache',
      ttUsd: 'Total USD',
      ttStatus: 'Status',
      stBase: 'Baseline (100%)',
      stWinIncompat: 'Window-Incompatible',
      stBudgetDrift: 'Budget-Drift',
      stSubUsable: 'Sub-Usable (<${MIN_FRONTIER_QUALITY_PCT}%)',
      stNonFrontier: 'Non-Frontier',
      noActiveData: 'No active arms or dimensions selected.',
      lbTitleAll: 'Arena Leaderboard & Pareto Analysis (All Non-P0)',
      lbTitleOfficial: 'Arena Leaderboard & Pareto Analysis (Official-Only)',
      thRank: 'Rank',
      thEngine: 'Engine',
      thPareto: 'Pareto',
      thSignal: 'Signal Benches',
      thCompPct: 'Mean Completion %',
      thPooledAcc: 'Pooled Acc %',
      thPooled: 'Pooled Ret. %',
      thWeightedAcc: 'Weighted Acc %',
      thWeighted: 'Weighted Ret. %',
      thMacroRom: 'Macro RoM %',
      thAttAcc: 'Mean Att. Acc %',
      thDeltaPp: 'Pooled Δ pp',
      thMeanR: 'GeoMean R (×)',
      thCumR: 'Cum R (×)',
      thAvgAfterTok: 'Avg After Tok',
      thCompMs: 'Mean Comp ms',
      thE2eSec: 'Mean E2E (s)',
      thE2eDelta: 'E2E Δ%',
      thTotalUsd: 'Total USD',
      thCostDelta: 'Total Cost Δ%',
      thStepsDelta: 'Total Steps Δ%',
      frontier: '★ Frontier',
      partial: 'Partial',
      budgetDrift: 'Budget-Drift',
      subUsable: '— [Sub-Usable]',
      windowIncompatible: 'Window-Incompatible',
      windowIncompatibleNote: 'Compact-window incompatibility (&lt;= 40K strict limit, &gt;50% hard-window rejections): raw completion and scores remain intact while excluding the arm from compact-window Pareto dominance. Re-evaluate with <code>--profile long-100k</code> for a fair 100K same-scale comparison.',
      h2hTitle: 'Head-to-Head vs <code>dsh-basic</code> (5-Dimension Deltas)',
      h2hMissing: 'Baseline <code>dsh-basic</code> has no completed non-smoke records in this scope.',
      thCompetitor: 'Competitor',
      thPaired: 'Paired (Tasks)',
      thBenchWtl: 'Bench W-T-L',
      thTaskWtl: 'Task W-T-L',
      thDAcc: 'Δ Acc (pp)',
      thDR: 'Δ R (×)',
      thDComp: 'Δ Comp (ms)',
      thDE2e: 'Δ E2E (s / %)',
      thDCache: 'Δ Cache (pp)',
      thDCostSteps: 'Total Cost Δ% / Steps Δ%',
      detailsTitle: 'Per-Benchmark Metrics & Anomaly Alerts',
      benchFilter: 'Benchmark:',
      allOpt: 'All',
      anomalyOnly: 'Only warnings / failures / budget drift',
      thBench: 'Bench',
      thOrigin: 'Origin',
      thArm: 'Arm',
      thCompAtt: 'Comp/Att (Trig)',
      thCompleted: 'Completed %',
      thAttempted: 'Attempted %',
      thMacroCol: 'Macro %',
      thE2eCol: 'E2E (s)',
      thE2eDeltaCol: 'E2E Δ%',
      thSteps: 'R1 / R2-R6',
      thTools: 'Plugin Tools',
      originMap: { 'Official': 'Official', 'Official+Stress': 'Official+Stress', 'Synthetic': 'Synthetic', Adapted: 'Adapted' },
      noAlerts: 'No non-completed / protocol-error / threshold or budget drift alerts in current filter.',
      alertsHdr: 'Anomaly Alerts',
      driftSummary: 'NO_TRIGGER_DRIFT Summary:',
      budgetDriftSummary: 'POST_COMPACTION_BUDGET_DRIFT Summary:',
      windowOverflowSummary: 'WINDOW_OVERFLOW Summary:',
      auditInfoHdr: 'Internal Self-Audit Retries (Completed, Info Only)',
      auditRetryNote: 'Completed tasks with plugin internal auditRejectCount > 0 (not flagged as anomalies)',
      ttRaw: 'Raw',
      ttScore: 'Score',
      ttVsBase: 'vs uncompressed',
      ttVsDsh: 'vs dsh-basic',
    },
    zh: {
      defaultTitle: 'Agent 上下文压缩评测报告',
      profile: '评测档位',
      assertions: '前置断言',
      passedSuffix: '项通过',
      reasoning: '推理档位',
      modeNoDsh: '模式: --no-dsh (纯算法模式)',
      modeDsh: '模式: 已启用 DSH 与默认基线',
      weightingLabel: '计分权重',
      weightingDefault: '任务数加权（默认）',
      weightingCustomPrefix: '自定义',
      weightingNoteCustom: '已启用自定义计分权重 — 当前生效归一化权重:',
      cacheRoutingNoiseTitle: 'CACHE_ROUTING_NOISE',
      cacheRoutingNoiseBody: '该模型 uncompressed 无压缩基线自身平均稳态缓存命中率 R2-R6 仅 {pct}%（< 50%，正常单节点直连应为 90%+），大概率受上游多节点号池/高并发路由抖动影响；R1 / R2-R6 缓存命中率存在路由噪音，不建议用于横向比较缓存恢复能力（不影响准确率、压缩率 R 与步数结论）。',
      baselineIncompleteTitle: 'BASELINE_INCOMPLETE',
      baselineIncompleteBody: '无压缩基线 uncompressed 在以下非 P0 题库存在未完成题：{items}。为防缺题拉低分母虚抬保持率，Pooled Ret. %、Macro RoM % 与逐题库保持率已严格对齐至基线已完成任务集合（竞品失败仍计 0 分）；建议使用 --resume 补跑完整基线。',
      excludedArms: '已自动过滤历史残臂',
      modelLabel: '模型:',
      scopeLabel: '题库范围:',
      scopeAll: '全部题库',
      scopeOfficial: '仅公开官方题 (剔除 P0/B04)',
      langLabel: '语言:',
      armsLabel: '对比方案:',
      capTitle: '能力维度画像 (Attempted 准确率 %)',
      capSubBar: '分组横向条形视图（有效维度少于 3 个时自动切换）',
      capSubRadar: '鼠标悬浮节点或图例可高亮该方案并查看精确数值',
      engTitle: '五维工程权衡雷达 (0–100 归一化)',
      engSub: '端到端速度=100/(1+log2(1+max(0,E2E Δ%))) · 压缩=(1−1/R)/80% · 参考/低于可用线(<${MIN_FRONTIER_QUALITY_PCT})臂保留原色并以虚线显示',
      paretoTitle: '2D 帕累托前沿散点图（质量保持 vs Token 节省比例）',
      paretoSub: '越靠右上角越优（高质量保持 × 高省 Token 比例）；虚折线仅串联 ≥${MIN_FRONTIER_QUALITY_PCT}% 可用 ★ 前沿臂（Token 节省率 ±${PARETO_SAVED_PCT_EPS.toFixed(1)}% 死区）',
      paretoXTitle: 'Token 节省比例 %（括号为加权几何压缩率 R）',
      paretoBaselineLbl: 'uncompressed 基线 (0% / 1×, 100%)',
      paretoLegendFrontier: '★ 帕累托前沿 (≥${MIN_FRONTIER_QUALITY_PCT}%, 实心+虚折线)',
      paretoLegendOther: '非前沿 / 基线 / 低于可用线 (<${MIN_FRONTIER_QUALITY_PCT}%)',
      paretoLegendIncompat: '不适配紧凑硬窗',
      ttRetLabel: '池化保持率',
      ttWeightedRetLabel: '加权保持率',
      ttSavedTok: 'Token 节省',
      ttCompR: '压缩率 R',
      ttCumR: '累计 Cum R (参考)',
      ttE2e: '端到端 / Δ%',
      ttCache: '稳态 R2-R6',
      ttUsd: '总费用 USD',
      ttStatus: '帕累托状态',
      stBase: '裸跑基线 (100%)',
      stWinIncompat: '不适配紧凑硬窗',
      stBudgetDrift: '预算漂移',
      stSubUsable: '低于可用线 (<${MIN_FRONTIER_QUALITY_PCT}%)',
      stNonFrontier: '非前沿 (被支配)',
      noActiveData: '当前筛选条件下暂无可显示的对比臂或维度。',
      lbTitleAll: '竞技场总榜与帕累托前沿 (全非 P0 题库)',
      lbTitleOfficial: '竞技场总榜与帕累托前沿 (仅公开官方题)',
      thRank: '排名',
      thEngine: '压缩方案',
      thPareto: '帕累托',
      thSignal: '有效题库数',
      thCompPct: '平均完成率 %',
      thPooledAcc: '任务池化均分 %',
      thPooled: '任务池化保持 %',
      thWeightedAcc: '自定义加权均分 %',
      thWeighted: '自定义加权保持 %',
      thMacroRom: '等题库比值 %',
      thAttAcc: '平均绝对分 %',
      thDeltaPp: '池化 Δ pp',
      thMeanR: '加权几何 R (×)',
      thCumR: '累计 R (×)',
      thAvgAfterTok: '平均压后 Tok',
      thCompMs: '平均压缩耗时',
      thE2eSec: '平均端到端 (s)',
      thE2eDelta: '端到端 Δ%',
      thTotalUsd: '总费用 (USD)',
      thCostDelta: '总费用变化 %',
      thStepsDelta: '总步数 Δ%',
      frontier: '★ 前沿最优',
      partial: '残缺覆盖',
      budgetDrift: '预算漂移',
      subUsable: '— [低于可用线]',
      windowIncompatible: '不适配紧凑硬窗',
      windowIncompatibleNote: '紧凑硬窗不适配（平均严窗上限 &lt;= 40K 且超 50% 任务触发严格硬窗拒收）：表格如实保留原始完成率与准确率，但不参与紧凑窗帕累托支配；通常说明固定注入开销或异步压缩机制不适配 &lt;= 40K 小窗，建议改用 <code>--profile long-100k</code> 在 100K 严格硬窗下公平对比。',
      h2hTitle: '相对 <code>dsh-basic</code> 五维直面对比',
      h2hMissing: '当前范围内基线臂 <code>dsh-basic</code> 暂无已完成的非冒烟记录。',
      thCompetitor: '竞品方案',
      thPaired: '配对题库 (任务)',
      thBenchWtl: '题库 胜-平-负',
      thTaskWtl: '单题 胜-平-负',
      thDAcc: '准确率差值',
      thDR: '压缩率差值',
      thDComp: '压缩耗时差',
      thDE2e: '端到端耗时差 (s / %)',
      thDCache: '缓存命中差值',
      thDCostSteps: '总费用差 / 步数差',
      detailsTitle: '逐题库明细与异常告警诊断',
      benchFilter: '题库筛选:',
      allOpt: '全部',
      anomalyOnly: '仅看异常 / 失败 / 预算漂移',
      thBench: '题库',
      thOrigin: '来源',
      thArm: '方案',
      thCompAtt: '完成/尝试 (触发)',
      thCompleted: '完成准确率',
      thAttempted: '尝试准确率',
      thMacroCol: 'Macro %',
      thE2eCol: '端到端 (s)',
      thE2eDeltaCol: '端到端 Δ%',
      thSteps: 'R1 / R2-R6 缓存',
      thTools: '插件工具调用',
      originMap: { 'Official': '官方原题', 'Official+Stress': '官方+压力', 'Synthetic': '内置合成', Adapted: '公开题适配' },
      noAlerts: '当前筛选下无未完成、协议错误或阈值/预算漂移异常告警。',
      alertsHdr: '异常告警',
      driftSummary: 'NO_TRIGGER_DRIFT 阈值漂移汇总:',
      budgetDriftSummary: 'POST_COMPACTION_BUDGET_DRIFT 压后超窗汇总:',
      windowOverflowSummary: 'WINDOW_OVERFLOW 严窗溢出告警汇总:',
      auditInfoHdr: '插件内部审计自检重试记录（任务已完成，仅作信息参考）',
      auditRetryNote: '状态均为 completed 且内部自检重试 auditRejectCount > 0，不打异常红标',
      ttRaw: '实测原值',
      ttScore: '归一化分值',
      ttVsBase: '相对裸跑',
      ttVsDsh: '相对 dsh-basic',
    },
  };

  const HELP_GLOSSARY = {
    en: {
      pareto: {
        title: 'Pareto Frontier, [Partial] & [Sub-Usable]',
        desc: '2D ε-Pareto Frontier over Quality Retention (>= ${MIN_FRONTIER_QUALITY_PCT}% minimum usability threshold) and linear Token Savings % = (1 - 1/R) × 100. Best Quality leads quality; High R offers stronger compression beyond the ±${PARETO_SAVED_PCT_EPS.toFixed(1)}% Token Savings dead-zone. Arms below ${MIN_FRONTIER_QUALITY_PCT}% quality ([Sub-Usable]), budget-drift, window-incompatible, or [Partial] arms are excluded from Frontier dominance.',
        formula: 'Min usable quality: ${MIN_FRONTIER_QUALITY_PCT}% | Dead-zone: Quality ±${PARETO_QUALITY_EPS.toFixed(1)} pp, Token Savings ±${PARETO_SAVED_PCT_EPS.toFixed(1)}% (full-coverage non-P0)',
      },
      subUsable: {
        title: '[Sub-Usable] (< ${MIN_FRONTIER_QUALITY_PCT}% Minimum Quality Threshold)',
        desc: 'Neutral quality gate (MIN_FRONTIER_QUALITY_PCT = ${MIN_FRONTIER_QUALITY_PCT}%): prevents severely amnesic truncation baselines from claiming ★ Frontier (High R) solely via extreme compression while keeping full scores in the quality-sorted table.',
        formula: 'Quality Retention % < ${MIN_FRONTIER_QUALITY_PCT}% -> paretoOptimal = false ([Sub-Usable])',
      },
      baselineIncomplete: {
        title: '[BASELINE_INCOMPLETE] (Aligned Baseline Task Set)',
        desc: 'Fired when uncompressed failed or did not finish all attempted tasks on one or more non-P0 benchmarks. Retention ratios align strictly to completed uncompressed taskIds (competitor failures on those tasks score 0) so missing baseline runs cannot shrink the denominator or inflate retention.',
        formula: 'Aligned Retention = mean_baseCompleted(Arm%) / mean_baseCompleted(Base%) × 100%',
      },
      signalBenches: {
        title: 'Signal Benches',
        desc: 'Number of non-P0 benchmarks where uncompressed baseline > 0%. Floor (0%) benchmarks are still counted in pooled accuracy/retention and listed separately below.',
        formula: 'Count(bench != P0 && uncompressed > 0%)',
      },
      completion: {
        title: 'Mean Completion %',
        desc: 'Average task completion rate across ALL non-P0 benchmarks (both Signal and Floor). Timeouts, crashes, and budget stops directly penalize this score and cannot hide under Floor.',
        formula: 'mean_b( completed_b / attempted_b × 100% )',
      },
      pooledAcc: {
        title: 'Pooled Acc % (Task-Weighted Absolute Accuracy)',
        desc: 'Attempted accuracy across all non-P0 benchmarks weighted by task count (including B05 Floor rescues). Failed/incomplete tasks score 0%.',
        formula: 'Σ(n_b · AttAcc_{b,arm}) / Σ n_b',
      },
      weightedAcc: {
        title: 'Weighted Acc % (Custom Weighting)',
        desc: 'Attempted accuracy across active non-P0 benchmarks weighted by your custom --weights configuration. Failed/incomplete tasks score 0%.',
        formula: 'Σ(w_b · AttAcc_{b,arm}) / Σ w_b  (Σ w_b = 1.0)',
      },
      pooledRet: {
        title: 'Pooled Ret. % (Task-Weighted Retention Ratio)',
        desc: 'Primary ranking metric: sum-then-divide retention vs uncompressed across ALL non-P0 benchmarks. Note: >100% means the compactor outperformed the uncompressed baseline (NOT an absolute score >100). Prevents 2-task 200% ratio inversion.',
        formula: 'Σ(n_b · AttAcc_{b,arm}) / Σ(n_b · AttAcc_{b,base}) × 100%',
      },
      weightedRet: {
        title: 'Weighted Ret. % (Custom-Weighted Retention)',
        desc: 'Primary ranking metric under custom --weights: weighted ratio of Attempted Accuracy vs uncompressed across active non-P0 benchmarks. Note: >100% means beating uncompressed baseline.',
        formula: 'Σ(w_b · AttAcc_{b,arm}) / Σ(w_b · AttAcc_{b,base}) × 100%',
      },
      macroRom: {
        title: 'Macro RoM % (Equal-Benchmark Ratio of Means)',
        desc: 'Equal-benchmark perspective computed by averaging per-benchmark Attempted Accuracy first, then dividing by the baseline mean. Avoids small-denominator ratio explosion.',
        formula: 'mean_b(AttAcc_{b,arm}) / mean_b(AttAcc_{b,base}) × 100%',
      },
      attAcc: {
        title: 'Mean Att. Acc %',
        desc: 'Unweighted mean of Attempted Accuracy % across all non-P0 benchmarks (incomplete/failed tasks count as 0).',
        formula: 'mean_b( passed_b / attempted_b × 100% )',
      },
      deltaPp: {
        title: 'Pooled Δ pp (Survivor-Free Percentage-Point Delta)',
        desc: 'Task/weight-pooled score delta vs uncompressed on the exact same denominator as Pooled Ret. % (aligned to completed baseline taskIds, competitor crashes score 0, includes Floor 0->1 rescues). Prevents survivor-bias inversion.',
        formula: 'pooledAlignedArmAcc% − pooledAlignedBaseAcc%',
      },
      geoR: {
        title: 'GeoMean R (×) (Single-Step Steady Compression Ratio — Primary)',
        desc: 'Primary compression metric (drives Pareto Frontier, scatter X-axis, and Engineering Radar): task/weight-weighted geometric mean of same-scale single-step compression ratios across triggered tasks. Engineering Radar scores token savings: (1 − 1/R) / 0.80 × 100.',
        formula: 'exp( Σ(w_i · ln R_step_i) / Σ w_i ) | R_step = wireBeforeInput / wireAfterCompactionInput',
      },
      cumR: {
        title: 'Cum R (×) (Full-Session Cumulative Compression Ratio — Reference)',
        desc: 'Reference cross-paper metric only (does NOT affect Pareto Frontier or radar charts): geometric mean of full-session peak uncompressed input (or cumulative history/meter peak) divided by wireAfterCompactionInput, reflecting multi-round cumulative context reduction.',
        formula: 'exp( Σ(w_i · ln(uncompressedPeak_i / afterInput_i)) / Σ w_i )',
      },
      paretoScatter: {
        title: '2D Pareto Frontier Scatter (Quality Retention vs Token Savings %)',
        desc: 'Focuses the X-axis linearly on compacting arms Token Savings % = (1 - 1/R) * 100 (with Geo R ticks) against task-pooled / custom-weighted Retention % on the Y-axis, linking usable (>= ${MIN_FRONTIER_QUALITY_PCT}%) non-dominated ★ Frontier arms while marking the 100% uncompressed baseline reference line.',
        formula: 'X = (1 − 1/R) × 100% | Y = Pooled/Weighted Ret. % (Frontier requires Ret. ≥ ${MIN_FRONTIER_QUALITY_PCT}%, Savings ±${PARETO_SAVED_PCT_EPS.toFixed(1)}%)',
      },
      compMs: {
        title: 'Mean Comp ms (Task-Weighted)',
        desc: 'Task-weighted mean compaction wall time across all non-P0 triggered tasks (matches Mean E2E task weighting). Wire-intercept proxies show N/A (inline) when no separate compaction timer is emitted.',
        formula: 'Σ_{non-P0 triggered} totalCompactionWallMs / triggeredTasks (excl. N/A inline)',
      },
      inlineComp: {
        title: 'N/A (inline) Latency',
        desc: 'This arm runs via inline wire interception on the API request path without separate pre/post compaction timing. Compare Mean E2E (s) and E2E Δ% for true end-to-end latency.',
        formula: 'See Mean E2E (s) & E2E Δ% for wall-clock overhead',
      },
      e2e: {
        title: 'Mean E2E (s)',
        desc: 'Task-weighted true end-to-end wall-clock duration per completed task across all non-P0 benchmarks, capturing both LLM calls and inline proxy overhead.',
        formula: 'Σ totalEndToEndWallMs / (1000 · completedTasks)',
      },
      e2eDelta: {
        title: 'E2E Δ%',
        desc: 'Relative change in total end-to-end wall-clock time across paired tasks vs uncompressed baseline (+% = slower, -% = faster). Engineering Radar Axis 5 (E2E Speed) uses smooth log2 relative throughput 100 / (1 + log2(1 + max(0, E2E Δ%)/100)) without double-penalizing tool step counts.',
        formula: '(Σ armE2E_ms − Σ baseE2E_ms) / Σ baseE2E_ms × 100% | Speed = 100/(1+log2(1+max(0,Δ%)/100))',
      },
      totalUsd: {
        title: 'Total USD (Full Attempted Spend)',
        desc: 'Total real API USD spent across ALL non-P0 attempted tasks for this arm (INCLUDING failed/incomplete tasks so crash spend is never hidden). Empty if unpriced tokens-only mode.',
        formula: 'Σ_{b != P0, all attempted} armUsd',
      },
      totalCost: {
        title: 'Total Cost Δ% (Strictly Paired)',
        desc: 'Aggregated USD percentage delta summed strictly over mutually completed same-taskId pairs vs uncompressed, eliminating asymmetric failure distortion while keeping true total spend in Total USD.',
        formula: '(Σ_{both completed} armUsd − Σ_{both completed} baseUsd) / Σ_{both completed} baseUsd × 100%',
      },
      totalSteps: {
        title: 'Total Steps Δ%',
        desc: 'Aggregated total agent step percentage change across paired non-P0 tasks vs uncompressed. Prevents short 3-step tasks from skewing per-benchmark averages.',
        formula: '(Σ armSteps − Σ baseSteps) / Σ baseSteps × 100%',
      },
      h2hPaired: {
        title: 'Paired Benches (Tasks)',
        desc: 'Non-P0 benchmarks and individual tasks where both Competitor and dsh-basic have records (including failed/incomplete attempts scored as 0).',
        formula: 'Count(benches) ( Count(tasks) )',
      },
      h2hBenchWtl: {
        title: 'Bench W-T-L',
        desc: 'Benchmark-level Win-Tie-Loss record of Competitor vs dsh-basic by Attempted Accuracy (tie threshold ±0.01 pp).',
        formula: 'W: acc_arm > acc_dsh | T: |Δ|<=0.01pp | L: acc_arm < acc_dsh',
      },
      h2hTaskWtl: {
        title: 'Task W-T-L',
        desc: 'Task-level Win-Tie-Loss across all paired non-P0 tasks. Opponent crashes or incomplete tasks score 0 so stability wins count fairly.',
        formula: 'Completed task vs failed task (0) counts as Win',
      },
      h2hDAcc: {
        title: 'Δ Acc (pp) vs dsh-basic',
        desc: 'Task-weighted Attempted Accuracy delta (Competitor − dsh-basic). Paired over ALL attempted tasks (crashes count as 0) so sign stays consistent with Task W-T-L.',
        formula: 'Σ(Acc_{t,arm} − Acc_{t,dsh}) / pairedTasks',
      },
      h2hDR: {
        title: 'Δ R (×) vs dsh-basic',
        desc: 'Difference between task-weighted geometric mean compression ratio of Competitor minus dsh-basic on completed triggered pairs.',
        formula: 'GeoMean(R_arm) − GeoMean(R_dsh)',
      },
      h2hDComp: {
        title: 'Δ Comp (ms)',
        desc: 'Mean per-task compaction wall latency difference (Competitor − dsh-basic). Shows N/A (inline) when Competitor uses inline wire interception without separate timing.',
        formula: 'mean_t( compMs_arm − compMs_dsh )',
      },
      h2hDE2e: {
        title: 'Δ E2E (s / %)',
        desc: 'Mean end-to-end wall time difference in seconds per completed paired task and overall percentage change vs dsh-basic.',
        formula: 'Δs = (Σ armE2E − Σ dshE2E)/(1000·N) | % = ΔΣ / Σ dshE2E',
      },
      h2hDCache: {
        title: 'Δ Cache (pp) (Steady R2–R6)',
        desc: 'Difference in steady post-compaction KV cache hit rate (turns R2–R6 after compaction) between Competitor and dsh-basic.',
        formula: 'mean_t( R2ToR6_arm − R2ToR6_dsh )',
      },
      h2hDCostSteps: {
        title: 'Total Cost Δ% / Steps Δ%',
        desc: 'Aggregated total USD cost delta and aggregated total agent step delta vs dsh-basic across all completed paired tasks.',
        formula: 'Cost: ΔΣUsd / Σ dshUsd | Steps: ΔΣSteps / Σ dshSteps',
      },
      origin: {
        title: 'Benchmark Origin',
        desc: 'Official = unmodified upstream task; Official+Stress = upstream task + context padding/format checks (B02); Synthetic = built-in harness task (P0, B04).',
        formula: 'Toggle Official-Only above to exclude Synthetic tasks',
      },
      compAtt: {
        title: 'Comp/Att (Trig)',
        desc: 'Completed / Attempted tasks (Compaction-Triggered tasks). A red ! badge marks incomplete tasks, protocol errors, or NO_TRIGGER_DRIFT (never triggered by normal internal retries).',
        formula: 'completed / attempted (compactionTriggered)',
      },
      completedAcc: {
        title: 'Completed Accuracy %',
        desc: 'Mean accuracy over completed tasks only (does not penalize crashes). Compare with Attempted % to spot instability.',
        formula: 'mean(accuracyPct over completed tasks)',
      },
      attemptedAcc: {
        title: 'Attempted Accuracy %',
        desc: 'True reliability-aware accuracy over ALL attempted tasks: crashed, timed-out, or budget-capped tasks count as 0%.',
        formula: '(Σ accuracyPct_completed) / attemptedCount',
      },
      macroCol: {
        title: 'Macro % (Single-Benchmark Retention)',
        desc: 'Paired completed accuracy divided by uncompressed on this benchmark. N/A (Floor) means uncompressed === 0%; [Low-Base] flags 0 < base < 15% where small gains look >200%.',
        formula: 'pairedArmAcc / pairedBaseAcc × 100%',
      },
      r1r2: {
        title: 'R1 / R2-R6 KV Cache Hit %',
        desc: 'R1 = prompt cache hit on the very first turn right after compaction (sensitive to summary/prefix stability); R2-R6 = steady-state cache hit across subsequent turns 2–6. Engineering Radar KV Cache axis aggregates R2-R6 weighted by triggeredCount || completedCount across non-P0 benchmarks.',
        formula: 'cachedInputTokens / inputTokens × 100% | Radar: Σ(w_b · R2ToR6_b) / Σ w_b',
      },
      pluginTools: {
        title: 'Plugin Tool Calls',
        desc: 'Total dynamic calls (and non-empty hits) to tools registered by the compaction plugin during agent turns.',
        formula: 'totalCalls (hits; top tools)',
      },
      auditRetry: {
        title: 'AUDIT_RETRY (Info Only)',
        desc: 'Completed tasks where the plugin rejected an internal draft/audit attempt and retried before succeeding (auditRejectCount > 0). Not counted as a failure or anomaly.',
        formula: 'status === completed && auditRejectCount > 0',
      },
      noTriggerDrift: {
        title: 'NO_TRIGGER_DRIFT',
        desc: 'Threshold drift warning: the task peak wire input reached >= 1.25× alignedThresholdTokens without triggering compaction.',
        formula: 'peakWireInputTokens >= 1.25 × alignedThresholdTokens && !triggered',
      },
      avgAfterTok: {
        title: 'Avg After Tok (Post-Compaction Wire Tokens)',
        desc: 'Mean upstream prompt size actually observed right after compaction across non-P0 tasks. Helps detect arms that keep oversized post-compaction contexts to trade budget for accuracy.',
        formula: 'mean(wireAfterCompactionInput across non-P0 triggered tasks)',
      },
      budgetDrift: {
        title: 'POST_COMPACTION_BUDGET_DRIFT ([Budget-Drift])',
        desc: 'Fired when post-compaction upstream tokens stay > 1.15× alignedThresholdTokens or rolling replay peak wire input exceeds 1.75× alignedThresholdTokens. Arms exceeding budget across signal benchmarks are barred from ★ Frontier.',
        formula: 'after > 1.15×thr || (replay && peakWire > 1.75×thr)',
      },
      windowOverflow: {
        title: 'WINDOW_OVERFLOW (Strict Simulated Window Overflow)',
        desc: 'Fired under --strict-window when upstream actual prompt usage.inputTokens exceeded 1.12× strictWindowLimit on a main chat request.',
        formula: 'usage.inputTokens > 1.12 × round(alignedThresholdTokens / 0.80)',
      },
      windowIncompatible: {
        title: '[Window-Incompatible] (Compact Hard-Window Incompatibility)',
        desc: 'Assigned when >50% of non-P0 tasks fail with strict hard-window rejections under avg strictWindowLimit <= 40K. Preserves raw metrics verbatim while excluding the arm from compact-window Pareto dominance; re-test under --profile long-100k.',
        formula: 'nonP0WindowRejectRate > 50% && avgStrictWindowLimit <= 40000',
      },
    },
    zh: {
      pareto: {
        title: '帕累托前沿、[Partial] 与 [低于可用线]',
        desc: '在（质量保持率 >= ${MIN_FRONTIER_QUALITY_PCT}% 最低可用门槛, 线性 Token 节省率 (1 − 1/R)×100%）二维空间求 ε-帕累托前沿。“质量领先”质量最高，“高压缩”须突破 Token 节省率 ±${PARETO_SAVED_PCT_EPS.toFixed(1)}% 死区才获显著压缩优势。质量低于 ${MIN_FRONTIER_QUALITY_PCT}% 标 [低于可用线]、连同预算漂移/窗不适配/残缺臂均不参与抢占 Frontier。',
        formula: '最低可用质量门槛: ${MIN_FRONTIER_QUALITY_PCT}% | 噪声死区: 质量 ±${PARETO_QUALITY_EPS.toFixed(1)} pp、Token 节省率 ±${PARETO_SAVED_PCT_EPS.toFixed(1)}%',
      },
      subUsable: {
        title: '[低于可用线]（MIN_FRONTIER_QUALITY_PCT = ${MIN_FRONTIER_QUALITY_PCT}% 门槛）',
        desc: '中立可用性底线（${MIN_FRONTIER_QUALITY_PCT}%）：防止失忆截断或重损方案仅凭高压缩率夺取 ★ Frontier 并拉歪前沿包络；完整真实分值仍保留在主榜原质量排序位。',
        formula: '质量保持率 < ${MIN_FRONTIER_QUALITY_PCT}% -> paretoOptimal = false ([低于可用线])',
      },
      baselineIncomplete: {
        title: '[BASELINE_INCOMPLETE]（基线未全量完成对齐保护）',
        desc: '当 uncompressed 在某非 P0 题库因异常未全量完成时触发。该题库保持率分母与分子严格对齐到基线已完成的 taskId 集合（竞品在该集合内失败仍计 0 分），防止缺题拉低基线分母造成 190%+ 伪高保持率。',
        formula: '对齐保持率 = mean_基线完成集(方案分%) / mean_基线完成集(基线分%) × 100%',
      },
      signalBenches: {
        title: '有效信号题库数',
        desc: '裸跑基线 uncompressed > 0% 的非 P0 题库数量。裸跑为 0% 的 Floor 题库（如 B05）仍会正常计入总榜的任务池化均分与保持率。',
        formula: 'Count(bench != P0 且 uncompressed > 0%)',
      },
      completion: {
        title: '平均完成率 %',
        desc: '全部非 P0 题库（含 Signal 与 Floor）的平均任务完成率。报错、超时或预算熔断会直接拉低此指标，绝不借 Floor 分层隐藏崩溃惩罚。',
        formula: 'mean_b( 完成题数 / 尝试题数 × 100% )',
      },
      pooledAcc: {
        title: '任务池化均分 %（按任务数加权）',
        desc: '覆盖全部非 P0 题库（含 B05 Floor 救活得分），按各题库任务数加权的 Attempted 绝对准确率，失败/未完成按 0% 计分。',
        formula: 'Σ(n_b · AttAcc_{b,arm}) / Σ n_b',
      },
      weightedAcc: {
        title: '自定义加权均分 %',
        desc: '按 --weights 自定义权重加权的 Attempted 绝对准确率，失败/未完成按 0% 计分，顶部元信息与总榜上方已披露实际归一化占比。',
        formula: 'Σ(w_b · AttAcc_{b,arm}) / Σ w_b  (Σ w_b = 1.0)',
      },
      pooledRet: {
        title: '任务池化保持 %（主榜排序依据）',
        desc: '全非 P0 题库先按任务数加权求和、再与裸跑基线加权总和相除。注意：>100% 代表压缩后总体表现反超裸跑基线（并非绝对分超过 100），先求和再除彻底消除 2 题小样本 200% 倒挂总榜。',
        formula: 'Σ(n_b · AttAcc_{b,arm}) / Σ(n_b · AttAcc_{b,base}) × 100%',
      },
      weightedRet: {
        title: '自定义加权保持 %（主榜排序依据）',
        desc: '启用自定义 --weights 时的加权保持率：按各题库归一化权重先加权求和、再与基线加权总和相除。>100% 表示整体超越裸跑基线。',
        formula: 'Σ(w_b · AttAcc_{b,arm}) / Σ(w_b · AttAcc_{b,base}) × 100%',
      },
      macroRom: {
        title: '等题库比值 %（Macro RoM）',
        desc: '等题库权重视角：先分别计算所有非 P0 题库 Attempted 准确率的等权均值，再与裸跑等权均值相除，免疫单个小分母题库比值爆炸。',
        formula: 'mean_b(AttAcc_{b,arm}) / mean_b(AttAcc_{b,base}) × 100%',
      },
      attAcc: {
        title: '平均绝对分 %',
        desc: '全部非 P0 题库 Attempted 准确率（失败计 0%）的不加权算术均值，反映各题库等权下的平均得分水平。',
        formula: 'mean_b( passed_b / attempted_b × 100% )',
      },
      deltaPp: {
        title: '池化 Δ pp（无幸存者偏差得分差）',
        desc: '与 Pooled Ret. % 严格同分母的任务/权重池化百分点差值（对齐基线已完成题集、失败计 0 分并含 Floor 0→1 救活），彻底杜绝幸存者偏差导致的“高保持率低 Δ pp”倒挂。',
        formula: '池化对齐方案分% − 池化对齐基线分%',
      },
      geoR: {
        title: '加权几何压缩率 R (×)（单步稳态主口径）',
        desc: '主榜单帕累托前沿、散点图横轴与工程雷达图唯一主口径：按触发任务数/权重求单步稳态压缩比（wireBeforeInput / wireAfterCompactionInput）的几何均值。工程雷达按真实省 Token 比例计分：(1 − 1/R) / 0.80 × 100。',
        formula: 'exp( Σ(w_i · ln R_step_i) / Σ w_i ) | 雷达分 = (1 − 1/R) / 0.80 × 100',
      },
      cumR: {
        title: '累计压缩率 Cum R (×)（整场累计参考列）',
        desc: '跨论文对照参考口径（不改变帕累托前沿、散点图与雷达图）：用配对 uncompressed 无压缩峰值输入（或自身累计历史/Meter 峰值）除以 wireAfterCompactionInput 的几何均值，衡量多轮累计削减总跨度。',
        formula: 'exp( Σ(w_i · ln(uncompressedPeak_i / afterInput_i)) / Σ w_i )',
      },
      paretoScatter: {
        title: '2D 帕累托前沿散点图（质量保持 vs Token 节省比例）',
        desc: '横轴聚焦参评压缩臂的线性 Token 节省比例 (1 − 1/R) × 100%（动态刻度标注换算 R），纵轴为任务池化/自定义加权保持率，虚折线仅串联 ≥${MIN_FRONTIER_QUALITY_PCT}% 可用非支配 ★ Frontier 臂，顶部参考线标注 uncompressed 100% 基线。',
        formula: 'X = (1 − 1/R) × 100% | Y = Pooled/Weighted Ret. %（Frontier 需 ≥${MIN_FRONTIER_QUALITY_PCT}%，节省率死区 ±${PARETO_SAVED_PCT_EPS.toFixed(1)}%）',
      },
      compMs: {
        title: '平均压缩耗时 (ms，按任务数加权)',
        desc: '全部非 P0 已触发压缩任务上的任务加权压缩耗时均值（与相邻 Mean E2E 同加权口径）。内联 wire 代理类方案因无独立计时显示 N/A (inline)。',
        formula: 'Σ_{非 P0 触发任务} totalCompactionWallMs / 触发任务数（不含 N/A inline）',
      },
      inlineComp: {
        title: 'N/A (inline) 内联耗时说明',
        desc: '该插件通过请求链路内联拦截改写上下文，未产生独立压缩阶段计时（不以 0 ms 占便宜）。请结合“平均端到端 (s)”与“端到端 Δ%”评估真实延迟开销。',
        formula: '真实延迟请看：平均端到端 (s) 与 端到端 Δ%',
      },
      e2e: {
        title: '平均端到端 (s)',
        desc: '全部非 P0 题库按完成题数加权的单题真实端到端墙钟耗时（秒），完整包含模型推理与内联压缩/检索开销，所有方案完全同口径。',
        formula: 'Σ 总端到端毫秒 / (1000 × 总完成题数)',
      },
      e2eDelta: {
        title: '端到端 Δ%',
        desc: '全部已配对完成任务的总端到端时间相对裸跑的增减幅度（+% 代表变慢，-% 代表更快）。工程雷达图“端到端速度”轴采用平滑对数吞吐公式 100 / (1 + log2(1 + max(0, E2E Δ%)/100))，不重复叠加步数扣分。',
        formula: '(Σ 方案端到端 − Σ 裸跑端到端) / Σ 裸跑端到端 × 100% | 速度分 = 100/(1+log2(1+max(0,Δ%)/100))',
      },
      totalUsd: {
        title: '总费用 (USD，含失败全量真实支出)',
        desc: '该方案在全部非 P0 尝试任务上的真实 API 总美元账单（含失败/超时任务消耗，不隐藏崩溃账单；无单价模式显示未定价）。',
        formula: 'Σ_{b != P0, 全部尝试任务} armUsd',
      },
      totalCost: {
        title: '总费用 Δ%（严格同题配对）',
        desc: '仅对双方均 completed 的同 taskId 配对任务分别汇总美元再求变化幅度，杜绝非对称失败导致总费用比值失真；真实总花费请看左侧 Total USD。',
        formula: '(Σ_{双边完成} 方案USD − Σ_{双边完成} 基线USD) / Σ_{双边完成} 基线USD × 100%',
      },
      totalSteps: {
        title: '总步数 Δ%',
        desc: '先汇总全部非 P0 配对任务的总交互步数，再求相对裸跑的变化比例，消除 3 步短题库“多 1 步=+33%”带来的等权失真。',
        formula: '(Σ 方案总步数 − Σ 裸跑总步数) / Σ 裸跑总步数 × 100%',
      },
      h2hPaired: {
        title: '配对题库 (任务数)',
        desc: '竞品与 dsh-basic 均有尝试记录的非 P0 题库数与单题总数（含一方崩溃按 0 分计入的配对）。',
        formula: '配对题库数 (配对单题数)',
      },
      h2hBenchWtl: {
        title: '题库 胜-平-负',
        desc: '按题库级别 Attempted 准确率统计竞品相对 dsh-basic 的胜-平-负（±0.01 pp 以内算平局）。',
        formula: '胜: 方案 > dsh | 平: |差|<=0.01pp | 负: 方案 < dsh',
      },
      h2hTaskWtl: {
        title: '单题 胜-平-负',
        desc: '按单题统计的胜-平-负。含“Attempted 全配对”规则：对手崩溃/未完成记 0 分，我方做对即记 1 胜。',
        formula: '我方完成得分 vs 对手崩溃(0分) 记为胜',
      },
      h2hDAcc: {
        title: '准确率差值 Δ Acc (pp)',
        desc: '按全部配对任务数加权的 Attempted 准确率差值（竞品 − dsh-basic，崩溃题按 0 计），与单题胜-平-负方向严格一致。',
        formula: 'Σ(Acc_{t,竞品} − Acc_{t,dsh}) / 配对单题总数',
      },
      h2hDR: {
        title: '压缩率差值 Δ R (×)',
        desc: '在双方均完成并触发压缩的非 P0 任务上，竞品与 dsh-basic 加权几何平均压缩率 R 的差值。',
        formula: 'GeoMean(R_竞品) − GeoMean(R_dsh)',
      },
      h2hDComp: {
        title: '压缩耗时差 Δ Comp (ms)',
        desc: '双边已完成压缩阶段单题耗时差值（竞品 − dsh-basic）。内联代理若无独立耗时则标 N/A (inline)。',
        formula: 'mean_t( compMs_竞品 − compMs_dsh )',
      },
      h2hDE2e: {
        title: '端到端耗时差 (s / %)',
        desc: '双方均完成任务上的单题平均端到端秒数差值，以及全套总端到端墙钟时间相对 dsh-basic 的百分比差值。',
        formula: 'Δ秒 = (Σ 竞品E2E − Σ dshE2E)/(1000·N) | % = 差值 / Σ dshE2E',
      },
      h2hDCache: {
        title: '稳态缓存命中差值 Δ Cache (pp)',
        desc: '压缩后第 2–6 轮（R2–R6 稳态期）Prompt KV Cache 命中率的平均百分点差值（竞品 − dsh-basic）。',
        formula: 'mean_t( R2ToR6_竞品 − R2ToR6_dsh )',
      },
      h2hDCostSteps: {
        title: '总费用差 / 总步数差',
        desc: '在所有已完成配对任务上，相对 dsh-basic 的全套总美元开销变化 % 与总步数变化 %。',
        formula: '费用: ΔΣUSD / Σ dshUSD | 步数: ΔΣSteps / Σ dshSteps',
      },
      origin: {
        title: '题库来源分类',
        desc: '官方原题 = 未改造公开题库；官方+压力 = 公开题库叠加长日志填充与格式校验（B02）；内置合成 = 评测台合成题（P0、B04）。',
        formula: '可用上方“仅公开官方题”一键剔除内置合成题库',
      },
      compAtt: {
        title: '完成/尝试 (触发次数)',
        desc: '已完成 / 总尝试题数（实际触发压缩题数）。仅任务失败、协议错误或 NO_TRIGGER_DRIFT 才亮红标 !，正常内部审计重试不打红标。',
        formula: 'completed / attempted (triggered)',
      },
      completedAcc: {
        title: '完成准确率 %',
        desc: '仅统计 status=completed 题目的平均分（不扣崩溃惩罚），请与“尝试准确率 %”对照识别崩溃掩盖。',
        formula: 'mean(已完成样本 accuracyPct)',
      },
      attemptedAcc: {
        title: '尝试准确率 %',
        desc: '含稳定性的真实准确率：失败、超时、预算熔断的任务均按 0% 计入分母。',
        formula: '(Σ 已完成样本 accuracyPct) / 总尝试题数',
      },
      macroCol: {
        title: 'Macro %（单库保持率）',
        desc: '单题库配对保持率（方案 ÷ 裸跑 × 100%）。裸跑为 0% 时显示 N/A (Floor)；0 < 裸跑 < 15% 时标 [Low-Base] 并在老口径等权均值中剔除防 200% 虚高。',
        formula: 'pairedArmAcc / pairedBaseAcc × 100%',
      },
      r1r2: {
        title: 'R1 / R2-R6 KV 缓存命中率',
        desc: 'R1 = 压缩刚结束首轮的 KV 缓存命中率（最检验摘要/前缀锚点设计）；R2-R6 = 压缩后第 2–6 轮稳态缓存命中率。工程雷达图 KV 缓存恢复轴按各题库 triggeredCount || completedCount 加权汇总 R2-R6。',
        formula: 'cachedInputTokens / inputTokens × 100% | 雷达: Σ(w_b · R2ToR6_b) / Σ w_b',
      },
      pluginTools: {
        title: '插件工具调用次数',
        desc: '会话期间模型动态调用压缩插件注册工具的总次数（含非空有效命中数 hits 及高频工具名）。',
        formula: 'totalCalls (hits; 高频工具统计)',
      },
      auditRetry: {
        title: 'AUDIT_RETRY（内部自检重试，非报错）',
        desc: '任务最终 status=completed，仅表示插件内部先审计拦截并自动重写过摘要（auditRejectCount > 0），属于正常自检机制，不计入异常告警。',
        formula: 'status === completed && auditRejectCount > 0',
      },
      noTriggerDrift: {
        title: 'NO_TRIGGER_DRIFT（阈值未触发漂移）',
        desc: '单题真实请求输入峰值已达到对齐阈值的 1.25 倍以上，却整局未触发压缩，提示可能存在阈值换算或配置漂移。',
        formula: 'peakWireInputTokens >= 1.25 × alignedThresholdTokens && 未触发',
      },
      avgAfterTok: {
        title: '平均压后上下文大小（Avg After Tok）',
        desc: '非 P0 题库压缩触发后实际发往上游的 wireAfterCompactionInput 均值，用于直观识别“少压/超窗留更多上下文偷分”的失衡行为。',
        formula: 'mean(wireAfterCompactionInput across non-P0 triggered tasks)',
      },
      budgetDrift: {
        title: 'POST_COMPACTION_BUDGET_DRIFT（[预算漂移]）',
        desc: '压缩后发往上游的输入仍超过 1.15× 对齐阈值，或滚动注入期间上游峰值超过 1.75× 对齐阈值。有效信号题库预算超标的方案禁止以超窗上下文占据 ★ Frontier。',
        formula: '压后 > 1.15×thr || (滚动注入 && 峰值 > 1.75×thr)',
      },
      windowOverflow: {
        title: 'WINDOW_OVERFLOW（严窗溢出告警）',
        desc: '在严格模拟窗口（--strict-window）下，放行请求的上游实际 usage.inputTokens 仍超过 strictWindowLimit × 1.12。',
        formula: 'usage.inputTokens > 1.12 × round(alignedThresholdTokens / 0.80)',
      },
      windowIncompatible: {
        title: '[不适配紧凑硬窗]（<=40K 严窗超限标记）',
        desc: '当某臂在平均 strictWindowLimit <= 40K 的紧凑硬窗下超过 50% 非 P0 任务因严窗拒收失败时自动标注；表中保留其原始完成率与得分，但不参与紧凑窗帕累托支配，建议改用 --profile long-100k。',
        formula: '非 P0 严窗拒收率 > 50% && 平均 strictWindowLimit <= 40000',
      },
    },
  };

  const modelIds = Object.keys(DATA.modelsData || {});
  const state = {
    panel: 'overview',
    groups: new Set(['quality']),
    reference: 'uncompressed',
    lang: DATA.defaultLang === 'zh' ? 'zh' : 'en',
    modelId: modelIds[0] || null,
    scope: 'all',
    hiddenArms: new Set(),
    hoveredArm: null,
    benchFilter: 'ALL',
    anomalyOnly: false,
  };

  function tr() {
    return I18N[state.lang] || I18N.en;
  }

  function esc(s) {
    return String(s == null ? '' : s)
      .replaceAll('&', '&amp;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;')
      .replaceAll('"', '&quot;')
      .replaceAll("'", '&#39;');
  }

  function fmt(v, suffix, digits) {
    if (v === null || v === undefined || !Number.isFinite(v)) return '—';
    return Number(v).toFixed(digits === undefined ? 2 : digits) + (suffix || '');
  }

  function fmtSigned(v, suffix, digits) {
    if (v === null || v === undefined || !Number.isFinite(v)) return '—';
    return (v > 0 ? '+' : '') + Number(v).toFixed(digits === undefined ? 2 : digits) + (suffix || '');
  }

  function fmtUsd(v) {
    if (v === null || v === undefined || !Number.isFinite(v)) return '—';
    return '$' + Number(v).toFixed(2);
  }

  function wrapAxis(text, maxChars) {
    const s = String(text || '').trim();
    if (s.length <= maxChars) return [s];
    const parenIdx = s.indexOf(' (');
    if (parenIdx > 2 && parenIdx <= maxChars + 2) {
      return [s.slice(0, parenIdx).trim(), s.slice(parenIdx + 1).trim()];
    }
    const mid = Math.floor(s.length / 2);
    let bestIdx = -1;
    let bestDist = Infinity;
    for (let i = 1; i < s.length - 1; i++) {
      if (s[i] === ' ') {
        const d = Math.abs(i - mid);
        if (d < bestDist) { bestDist = d; bestIdx = i; }
      }
    }
    if (bestIdx > 0) return [s.slice(0, bestIdx).trim(), s.slice(bestIdx + 1).trim()];
    return [s.slice(0, maxChars).trim(), s.slice(maxChars).trim()];
  }

  function renderHeader() {
    const t = tr();
    document.documentElement.lang = state.lang === 'zh' ? 'zh-CN' : 'en';
    const titleStr = state.lang === 'zh'
      ? (DATA.defaultLang === 'zh' && DATA.title ? DATA.title : t.defaultTitle)
      : (DATA.defaultLang === 'en' && DATA.title ? DATA.title : t.defaultTitle);
    document.title = titleStr;
    document.getElementById('reportTitle').textContent = titleStr;
    const mBundle = DATA.modelsData[state.modelId];
    const scopeW = (mBundle && (state.scope === 'officialOnly' && mBundle.officialOnly ? mBundle.officialOnly.weighting : mBundle.all && mBundle.all.weighting)) || DATA.meta.weighting;
    const wText = scopeW && scopeW.mode === 'custom'
      ? (t.weightingCustomPrefix + ' (' + (scopeW.rawExpr || '') + ')' + (scopeW.effExpr ? ' -> ' + scopeW.effExpr : ''))
      : t.weightingDefault;
    const metaParts = [
      t.profile + ': ' + (DATA.meta.profile || 'n/a'),
      t.assertions + ': ' + (DATA.meta.selfCheckAssertionsPassed || 0) + ' ' + t.passedSuffix,
      t.reasoning + ': ' + (DATA.meta.reasoningEffort || 'n/a'),
      DATA.noDsh ? t.modeNoDsh : t.modeDsh,
      t.weightingLabel + ': ' + wText,
    ];
    const paper = DATA.meta.paperIdentity;
    if (paper) metaParts.unshift([state.lang === 'zh' ? '混编卷' : 'Mixed paper', paper.board,
      paper.round && '#' + paper.round, paper.partition, 'seed ' + paper.seed, 'n=' + paper.size,
      paper.checksum.slice(0, 16)].filter(Boolean).join(' · '));
    if (DATA.excludedExtraArms && DATA.excludedExtraArms.length) {
      metaParts.push(t.excludedArms + ': ' + DATA.excludedExtraArms.join(', '));
    }
    document.getElementById('metaBar').innerHTML = metaParts.map((p) => {
      const cls = p.indexOf(t.weightingCustomPrefix + ' (') >= 0 ? ' class="badge badge-frontier"' : '';
      return '<span' + cls + '>' + esc(p) + '</span>';
    }).join('');
  }

  const tooltip = document.getElementById('tooltip');
  function showTip(evt, html) {
    tooltip.innerHTML = html;
    tooltip.style.display = 'block';
    const tipW = tooltip.offsetWidth || 320;
    const tipH = tooltip.offsetHeight || 160;
    let x = evt.clientX + 14;
    let y = evt.clientY + 14;
    if (x + tipW + 8 > window.innerWidth) x = evt.clientX - tipW - 14;
    if (y + tipH + 8 > window.innerHeight) y = evt.clientY - tipH - 14;
    tooltip.style.left = Math.max(8, x) + 'px';
    tooltip.style.top = Math.max(8, y) + 'px';
  }
  function hideTip() {
    tooltip.style.display = 'none';
  }
  function thHelp(key, label) {
    return '<th data-help="' + esc(key) + '"><span class="help-lbl">' + esc(label) + '</span></th>';
  }
  function renderHelpTip(evt, key) {
    const dict = HELP_GLOSSARY[state.lang] || HELP_GLOSSARY.en;
    const item = dict && dict[key];
    if (!item) return;
    let html = '<div class="tt-arm">' + esc(item.title) + '</div>' +
      '<div class="tt-desc">' + esc(item.desc) + '</div>';
    if (item.formula) html += '<div class="tt-formula">' + esc(item.formula) + '</div>';
    showTip(evt, html);
  }
  document.addEventListener('mouseover', (evt) => {
    const el = evt.target && evt.target.closest ? evt.target.closest('[data-help]') : null;
    if (el) renderHelpTip(evt, el.getAttribute('data-help'));
  });
  document.addEventListener('mousemove', (evt) => {
    const el = evt.target && evt.target.closest ? evt.target.closest('[data-help]') : null;
    if (el && tooltip.style.display === 'block') renderHelpTip(evt, el.getAttribute('data-help'));
  });
  document.addEventListener('mouseout', (evt) => {
    const el = evt.target && evt.target.closest ? evt.target.closest('[data-help]') : null;
    if (el) {
      const next = evt.relatedTarget && evt.relatedTarget.closest ? evt.relatedTarget.closest('[data-help]') : null;
      if (next !== el) hideTip();
    }
  });

  function applyHoverHighlight(armName) {
    state.hoveredArm = armName;
    document.querySelectorAll('[data-arm]').forEach((el) => {
      const a = el.getAttribute('data-arm');
      if (!armName) {
        el.style.opacity = '';
      } else {
        el.style.opacity = a === armName ? '1' : '0.16';
      }
    });
  }

  function renderControls(scopeData) {
    const t = tr();
    const mHost = document.getElementById('modelTabs');
    mHost.innerHTML = '<span class="btn-label">' + esc(t.modelLabel) + '</span>' + modelIds.map((id) => {
      const disp = DATA.modelsData[id].modelDisplay || id;
      return '<button class="tab' + (id === state.modelId ? ' active' : '') + '" data-model="' + esc(id) + '">' + esc(disp) + '</button>';
    }).join('');
    mHost.querySelectorAll('button[data-model]').forEach((b) => {
      b.onclick = () => {
        state.modelId = b.getAttribute('data-model');
        renderAll();
      };
    });

    const mBundle = DATA.modelsData[state.modelId];
    const hasOfficial = Boolean(mBundle && mBundle.officialOnly);
    const sHost = document.getElementById('scopeBtns');
    sHost.innerHTML = '<span class="btn-label">' + esc(t.scopeLabel) + '</span>' +
      '<button class="scope-btn' + (state.scope === 'all' ? ' active' : '') + '" data-scope="all">' + esc(t.scopeAll) + '</button>' +
      (hasOfficial ? '<button class="scope-btn' + (state.scope === 'officialOnly' ? ' active' : '') + '" data-scope="officialOnly">' + esc(t.scopeOfficial) + '</button>' : '');
    sHost.querySelectorAll('button[data-scope]').forEach((b) => {
      b.onclick = () => {
        state.scope = b.getAttribute('data-scope');
        renderAll();
      };
    });

    const lHost = document.getElementById('langSwitch');
    lHost.innerHTML = '<span class="btn-label">' + esc(t.langLabel) + '</span>' +
      '<button class="lang-btn' + (state.lang === 'zh' ? ' active' : '') + '" data-lang="zh">中文</button>' +
      '<button class="lang-btn' + (state.lang === 'en' ? ' active' : '') + '" data-lang="en">EN</button>';
    lHost.querySelectorAll('button[data-lang]').forEach((b) => {
      b.onclick = () => {
        state.lang = b.getAttribute('data-lang');
        renderAll();
      };
    });

    const aHost = document.getElementById('armPills');
    const arms = scopeData.viz.armOrder || [];
    aHost.innerHTML = '<span class="btn-label">' + esc(t.armsLabel) + '</span>' + arms.map((armName) => {
      const st = scopeData.viz.armStyles[armName];
      const active = !state.hiddenArms.has(armName);
      return '<label class="arm-pill' + (active ? '' : ' inactive') + '" data-pill="' + esc(armName) + '">' +
        '<input type="checkbox" ' + (active ? 'checked' : '') + ' data-arm-chk="' + esc(armName) + '"/>' +
        '<span class="dot" style="background:' + esc(st.stroke) + '"></span>' + esc(armName) + '</label>';
    }).join('');
    aHost.querySelectorAll('input[data-arm-chk]').forEach((chk) => {
      chk.onchange = () => {
        const a = chk.getAttribute('data-arm-chk');
        if (chk.checked) state.hiddenArms.delete(a);
        else state.hiddenArms.add(a);
        renderAll();
      };
    });
  }

  function dimLabelFor(d) {
    return state.lang === 'zh' ? (d.labelZh || d.dimLabelZh || d.label || d.dimLabel) : (d.label || d.dimLabel);
  }

  function buildInteractiveChartSvg(chartSpec) {
    const t = tr();
    const dims = chartSpec.dimensions || [];
    const series = (chartSpec.series || []).filter((s) => !state.hiddenArms.has(s.armName));
    if (dims.length === 0 || series.length === 0) {
      return '<div style="color:#64748B;font-size:13px;padding:18px 0;">' + esc(t.noActiveData) + '</div>';
    }
    const W = 640;
    if (chartSpec.chartKind === 'bar') {
      const left = 180;
      const maxW = 290;
      const gH = Math.max(46, series.length * 22 + 12);
      const barH = Math.max(200, 72 + dims.length * gH);
      let svg = '<svg class="interactive-svg" viewBox="0 0 ' + W + ' ' + barH + '">';
      for (const pct of [0, 25, 50, 75, 100]) {
        const gx = left + (maxW * pct) / 100;
        svg += '<line x1="' + gx + '" y1="20" x2="' + gx + '" y2="' + (24 + dims.length * gH) + '" stroke="#E2E8F0"/>';
        svg += '<text x="' + gx + '" y="' + (40 + dims.length * gH) + '" text-anchor="middle" font-size="10.5" fill="#64748B">' + pct + '%</text>';
      }
      let y = 26;
      dims.forEach((d, di) => {
        svg += '<text x="' + (left - 10) + '" y="' + (y + 14) + '" text-anchor="end" font-size="11.5" font-weight="600" fill="#1E293B">' + esc(dimLabelFor(d)) + '</text>';
        let by = y;
        series.forEach((s) => {
          const pt = s.points[di];
          const bw = Math.max(2, (maxW * Math.max(0, Math.min(100, pt.score))) / 100);
          svg += '<rect class="arm-poly" data-arm="' + esc(s.armName) + '" data-dim="' + di + '" x="' + left + '" y="' + by + '" width="' + bw.toFixed(1) + '" height="14" rx="2" fill="' + esc(s.style.stroke) + '" fill-opacity="' + (s.armName === 'uncompressed' ? '0.3' : '0.85') + '"/>';
          svg += '<text class="arm-node" data-arm="' + esc(s.armName) + '" data-dim="' + di + '" x="' + (left + bw + 6).toFixed(1) + '" y="' + (by + 11) + '" font-size="11" fill="#334155">' + esc(s.armName + ': ' + pt.rawText) + '</text>';
          by += 20;
        });
        y += gH;
      });
      svg += '</svg>';
      return svg;
    }

    const cx = W / 2; // 320 -> symmetric 188px left/right label clearance beyond labelR
    const cy = 202;
    const rad = 110;
    const labelR = 132;
    const n = dims.length;
    const legTop = cy + rad + 48;
    const legRows = Math.max(1, Math.ceil(series.length / 2));
    const H = legTop + 14 + legRows * 36 + 12;

    const polar = (r, i) => {
      const ang = -Math.PI / 2 + (i * 2 * Math.PI) / n;
      return [cx + r * Math.cos(ang), cy + r * Math.sin(ang)];
    };
    let svg = '<svg class="interactive-svg" viewBox="0 0 ' + W + ' ' + H + '">';
    for (const pct of [20, 40, 60, 80, 100]) {
      const r = (rad * pct) / 100;
      const pts = dims.map((_, i) => polar(r, i).map((v) => v.toFixed(1)).join(',')).join(' ');
      svg += '<polygon points="' + pts + '" fill="none" stroke="#E2E8F0" stroke-width="' + (pct === 100 ? '1.3' : '1') + '"/>';
      svg += '<text x="' + (cx + 4) + '" y="' + (cy - r + 3).toFixed(1) + '" font-size="9.5" fill="#64748B">' + pct + '</text>';
    }
    dims.forEach((d, i) => {
      const [ax, ay] = polar(rad, i);
      svg += '<line x1="' + cx + '" y1="' + cy + '" x2="' + ax.toFixed(1) + '" y2="' + ay.toFixed(1) + '" stroke="#CBD5E1"/>';
      const [rawLx, rawLy] = polar(labelR, i);
      const cos = Math.cos(-Math.PI / 2 + (i * 2 * Math.PI) / n);
      const sin = Math.sin(-Math.PI / 2 + (i * 2 * Math.PI) / n);
      const anchor = Math.abs(cos) < 0.18 ? 'middle' : (cos > 0 ? 'start' : 'end');
      const lx = Math.max(12, Math.min(W - 12, rawLx));
      const ly = Math.max(20, Math.min(legTop - 12, rawLy + (sin > 0.45 ? 10 : sin < -0.45 ? -4 : 4)));
      const lines = wrapAxis(dimLabelFor(d), state.lang === 'zh' ? 10 : 14);
      if (lines.length <= 1) {
        svg += '<text x="' + lx.toFixed(1) + '" y="' + ly.toFixed(1) + '" text-anchor="' + anchor + '" font-size="11" font-weight="600" fill="#334155">' + esc(lines[0]) + '</text>';
      } else {
        svg += '<text x="' + lx.toFixed(1) + '" y="' + (ly - 6).toFixed(1) + '" text-anchor="' + anchor + '" font-size="11" font-weight="600" fill="#334155">' +
          '<tspan x="' + lx.toFixed(1) + '" dy="0">' + esc(lines[0]) + '</tspan>' +
          '<tspan x="' + lx.toFixed(1) + '" dy="13">' + esc(lines[1]) + '</tspan></text>';
      }
    });

    const orderedSeries = series.slice().sort(
      (a, b) => ((a.style && (a.style.isReferenceOutline || a.style.dash)) ? 0 : 1) - ((b.style && (b.style.isReferenceOutline || b.style.dash)) ? 0 : 1),
    );
    orderedSeries.forEach((s) => {
      const pts = s.points.map((pt, i) => {
        const r = (rad * Math.max(0, Math.min(100, pt.score))) / 100;
        return polar(r, i);
      });
      const polyStr = pts.map((p) => p[0].toFixed(1) + ',' + p[1].toFixed(1)).join(' ');
      const dash = s.style.dash ? ' stroke-dasharray="' + s.style.dash + '"' : '';
      const nodeR = (s.style && s.style.isReferenceOutline) ? '3.4' : '4.5';
      svg += '<polygon class="arm-poly" data-arm="' + esc(s.armName) + '" points="' + polyStr + '" fill="' + esc(s.style.fill) + '" fill-opacity="' + s.style.fillOpacity + '" stroke="' + esc(s.style.stroke) + '" stroke-width="' + s.style.strokeWidth + '"' + dash + ' stroke-linejoin="round"/>';
      pts.forEach((p, di) => {
        svg += '<circle class="arm-node" data-arm="' + esc(s.armName) + '" data-dim="' + di + '" cx="' + p[0].toFixed(1) + '" cy="' + p[1].toFixed(1) + '" r="' + nodeR + '" fill="' + esc(s.style.stroke) + '" stroke="#FFFFFF" stroke-width="1.2"/>';
      });
    });

    // Bottom 2-column compact interactive legend (never crowds axis labels)
    svg += '<rect x="16" y="' + legTop + '" width="' + (W - 32) + '" height="' + (14 + legRows * 36) + '" rx="6" fill="#F8FAFC" stroke="#E2E8F0"/>';
    series.forEach((s, idx) => {
      const col = idx % 2;
      const row = Math.floor(idx / 2);
      const lx = col === 0 ? 30 : 332;
      const ly = legTop + 20 + row * 36;
      const dash = s.style.dash ? ' stroke-dasharray="' + s.style.dash + '"' : '';
      svg += '<g class="leg-item" data-arm="' + esc(s.armName) + '">';
      svg += '<line x1="' + lx + '" y1="' + ly + '" x2="' + (lx + 20) + '" y2="' + ly + '" stroke="' + esc(s.style.stroke) + '" stroke-width="3"' + dash + '/>';
      svg += '<circle cx="' + (lx + 10) + '" cy="' + ly + '" r="3.2" fill="' + esc(s.style.stroke) + '"/>';
      svg += '<text x="' + (lx + 26) + '" y="' + (ly + 4) + '" font-size="11.5" font-weight="600" fill="#0F172A">' + esc(s.armName) + '</text>';
      svg += '<text x="' + (lx + 26) + '" y="' + (ly + 17) + '" font-size="10.2" fill="#475569">' + esc(s.points.slice(0, 3).map((p) => p.rawText).join(' · ')) + '</text>';
      svg += '</g>';
    });
    svg += '</svg>';
    return svg;
  }

  function bindChartHover(host, chartSpec) {
    const t = tr();
    host.querySelectorAll('[data-arm]').forEach((el) => {
      el.addEventListener('mouseenter', (evt) => {
        const armName = el.getAttribute('data-arm');
        const dimIdxAttr = el.getAttribute('data-dim');
        applyHoverHighlight(armName);
        const s = (chartSpec.series || []).find((x) => x.armName === armName);
        if (!s) return;
        if (dimIdxAttr !== null) {
          const pt = s.points[Number(dimIdxAttr)];
          if (!pt) return;
          const ptLabel = state.lang === 'zh' ? (pt.dimLabelZh || pt.dimLabel) : pt.dimLabel;
          let html = '<div class="tt-arm" style="color:' + esc(s.style.stroke) + '">' + esc(armName) + '</div>' +
            '<div class="tt-dim">' + esc(ptLabel) + '</div>' +
            '<div class="tt-row"><span>' + esc(t.ttRaw) + ':</span><strong>' + esc(pt.rawText) + '</strong></div>' +
            '<div class="tt-row"><span>' + esc(t.ttScore) + ':</span><strong>' + Number(pt.score).toFixed(1) + ' / 100</strong></div>';
          if (pt.cumRText) html += '<div class="tt-row"><span>' + esc(t.ttCumR) + ':</span><strong>' + esc(pt.cumRText) + '</strong></div>';
          if (pt.deltaVsBase) html += '<div class="tt-row"><span>' + esc(t.ttVsBase) + ':</span><strong>' + esc(pt.deltaVsBase) + '</strong></div>';
          if (pt.deltaVsDsh) html += '<div class="tt-row"><span>' + esc(t.ttVsDsh) + ':</span><strong>' + esc(pt.deltaVsDsh) + '</strong></div>';
          showTip(evt, html);
        } else {
          let html = '<div class="tt-arm" style="color:' + esc(s.style.stroke) + '">' + esc(armName) + '</div>';
          s.points.forEach((pt) => {
            const ptLabel = state.lang === 'zh' ? (pt.dimLabelZh || pt.dimLabel) : pt.dimLabel;
            html += '<div class="tt-row"><span>' + esc(ptLabel) + '</span><strong>' + esc(pt.rawText) + '</strong></div>';
          });
          showTip(evt, html);
        }
      });
      el.addEventListener('mousemove', (evt) => {
        if (tooltip.style.display === 'block') showTip(evt, tooltip.innerHTML);
      });
      el.addEventListener('mouseleave', () => {
        applyHoverHighlight(null);
        hideTip();
      });
    });
  }

  ${qualityViewTables.toString()}
  ${comparisonTables.toString()}
  ${decisionTables.toString()}
  ${evidenceLine.toString()}
  ${overviewHtml.toString()}

  function renderOverview(scopeData) {
    const zh = state.lang === 'zh';
    const data = scopeData.comparisons?.decision;
    const panels = zh ? {overview:'决策概览',charts:'图表与总榜',analysis:'分项诊断',bench:'题库与异常'}
      : {overview:'Overview',charts:'Charts and rankings',analysis:'Diagnostics',bench:'Benchmarks and alerts'};
    const nav = document.getElementById('reviewNav');
    nav.innerHTML = Object.entries(panels).map(([key,label]) => '<button data-panel="'+key+
      '" aria-controls="panel-'+key+'">'+label+'</button>').join('');
    const show = key => {
      state.panel = key;
      for (const p of Object.keys(panels)) document.getElementById('panel-'+p).hidden = p !== key;
      nav.querySelectorAll('button').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.panel === key)));
    };
    show(state.panel);
    nav.querySelectorAll('button').forEach(b => {
      b.onclick = () => {
        const top = nav.getBoundingClientRect().top;
        show(b.dataset.panel);
        if (top <= 1) nav.scrollIntoView();
      };
    });
    const host = document.getElementById('decisionHost');
    if (!data) { host.innerHTML = ''; return; }
    host.innerHTML = overviewHtml(data,decisionTables(data,zh,state.hiddenArms),evidenceLine(data,zh),zh,esc,scopeData.viz.armStyles);
    host.querySelectorAll('[data-bench],[data-drill]').forEach(button => {
      button.onclick = () => {
        const key = button.dataset.drill;
        if (button.dataset.bench || key === 'bench') {
          state.benchFilter = button.dataset.bench || 'ALL';
          state.anomalyOnly = false;
          document.getElementById('anomalyOnly').checked = false;
          renderTables(scopeData);
          show('bench');
          document.getElementById('detailsTitle').parentElement.open = true;
          document.getElementById('benchFilter').focus({preventScroll:true});
          document.getElementById('panel-bench').scrollIntoView();
        } else {
          const target = document.getElementById('group-'+key) ||
            (key === 'session' && document.getElementById('group-latency'));
          show(target ? 'analysis' : 'charts');
          if (target) {
            target.open = true;
            target.querySelector('summary').focus({preventScroll:true});
            target.scrollIntoView();
          } else nav.scrollIntoView();
        }
      };
    });
  }

  function renderComparisons(scopeData, rows) {
    const card = document.getElementById('comparisonCard');
    const empty = document.getElementById('analysisEmpty');
    empty.textContent = state.lang === 'zh' ? '当前选择没有可用的诊断数据。' : 'No diagnostics available for this selection.';
    card.hidden = !scopeData.comparisons || (!rows.length && !scopeData.comparisons.externalCoverage?.length);
    empty.hidden = !card.hidden;
    if (card.hidden) { card.innerHTML = ''; return; }
    const zh = state.lang === 'zh';
    const choices = ['uncompressed', ...rows.map(r => r.armName)].filter(a => !state.hiddenArms.has(a));
    if (!choices.includes(state.reference)) state.reference = choices[0];
    const options = choices.map(a => '<option' + (a === state.reference ? ' selected' : '') + '>' + esc(a) + '</option>');
    const controls = '<div class="filters"><label>' + (zh ? '对照方案 ' : 'Reference arm ') +
      '<select id="comparisonReference">' + options.join('') + '</select></label>' +
      (state.reference === 'uncompressed' ? (zh ? '质量差对照可见方案中排名最高的合格方案，费用对照未压缩基线。' :
        'Quality uses the highest ranked visible eligible arm. Costs use uncompressed.') : '') + '</div>';
    const row = (cells, tag) => '<tr>' + cells.map(c => '<' + tag + '>' + esc(c) + '</' + tag + '>').join('') + '</tr>';
    const tables = comparisonTables(scopeData.comparisons, rows, zh, state.reference);
    const names = zh ? {quality:'任务质量与排名稳定性',session:'压缩续航与资源',continuity:'任务连续性与工具',latency:'用量与等待',cost:'费用与缓存'}
      : {quality:'Quality and ranking stability',session:'Compression and resources',continuity:'Continuity and tools',latency:'Usage and latency',cost:'Cost and cache'};
    empty.hidden = tables.length > 0;
    card.innerHTML = '<h2>' + (zh ? '质量稳定性与费用对照' : 'Quality stability and spend') + '</h2>' + controls +
      Object.entries(names).map(([group,label]) => {
        const list = tables.filter(t => t.group === group);
        if (!list.length) return '';
        return '<details class="group" id="group-'+group+'" data-group="'+group+'"'+(state.groups.has(group)?' open':'')+
          '><summary class="group-title">'+label+'<small>'+list.length+(zh?' 张表':' tables')+'</small></summary>'+
          list.map(t => '<h3>' + esc(t.title) + '</h3><p>' + esc(t.note) + '</p><div class="table-scroll" tabindex="0"><table><thead>' +
            row(t.columns, 'th') + '</thead><tbody>' + t.values.map(v => row(v, 'td')).join('') + '</tbody></table></div>').join('')+'</details>';
      }).join('');
    card.querySelectorAll('[data-group]').forEach(group => {
      group.ontoggle = () => {
        if (!group.isConnected) return;
        if (group.open) state.groups.add(group.dataset.group);
        else state.groups.delete(group.dataset.group);
      };
    });
    document.getElementById('comparisonReference').onchange = event => {
      state.reference = event.target.value;
      renderComparisons(scopeData, rows);
      document.getElementById('comparisonReference').focus();
    };
  }

  function renderTables(scopeData) {
    const t = tr();
    const lines = (scopeData.summaryLinesByLang && scopeData.summaryLinesByLang[state.lang])
      ? scopeData.summaryLinesByLang[state.lang]
      : (scopeData.summaryLines || []);
    const sumHtml = lines.map((line) => {
      const clean = esc(line.replace(/^- /, '')).replace(/\\*\\*(.+?)\\*\\*/g, '<strong>$1</strong>').replace(/\`([^\`]+)\`/g, '<code>$1</code>');
      return '<li>' + clean + '</li>';
    }).join('');
    const cn = DATA.modelsData?.[state.modelId]?.cacheRoutingNoise;
    const noiseBannerHtml = (cn && cn.detected && cn.uncompressedMeanR2ToR6Pct !== null)
      ? '<div class="drift-banner" style="margin-bottom:10px;"><span class="badge badge-partial" style="margin-right:8px;">[' + esc(t.cacheRoutingNoiseTitle) + ']</span>' +
        esc(t.cacheRoutingNoiseBody.replace('{pct}', Number(cn.uncompressedMeanR2ToR6Pct).toFixed(1))) + '</div>'
      : '';
    const biList = scopeData.baselineIncomplete || (DATA.modelsData?.[state.modelId]?.baselineIncomplete) || [];
    const biBannerHtml = biList.length > 0
      ? '<div class="drift-banner" style="margin-bottom:10px;"><span class="badge badge-partial" data-help="baselineIncomplete" style="margin-right:8px;">[' + esc(t.baselineIncompleteTitle) + ']</span>' +
        esc(t.baselineIncompleteBody.replace('{items}', biList.map((x) => x.benchId + ' (' + x.completedCount + '/' + x.attemptedCount + ')').join(', '))) + '</div>'
      : '';
    document.getElementById('execSummary').innerHTML = noiseBannerHtml + biBannerHtml +
      '<details class="review-notes"><summary>'+(state.lang === 'zh' ? '查看全榜摘要与口径说明' : 'Full ranking notes and methodology')+
      '</summary><div class="summary-box"><ul>' + sumHtml + '</ul></div></details>';

    const lbRows = (scopeData.leaderboard || []).filter((r) => !state.hiddenArms.has(r.armName));
    const scopeWeighting = scopeData.weighting || DATA.meta.weighting;
    const isCustomW = Boolean(scopeWeighting && scopeWeighting.mode === 'custom');
    const accHdr = isCustomW ? t.thWeightedAcc : t.thPooledAcc;
    const retHdr = isCustomW ? t.thWeighted : t.thPooled;
    let lbHtml = '<h2>' + esc(state.scope === 'officialOnly' ? t.lbTitleOfficial : t.lbTitleAll) + '</h2>';
    if (isCustomW) {
      lbHtml += '<div style="margin:-4px 0 8px;font-size:12px;color:#1D4ED8;"><strong>' + esc(t.weightingNoteCustom) + '</strong> ' + esc(scopeWeighting.effExpr || scopeWeighting.rawExpr || '') + '</div>';
    }
    lbHtml += '<table><thead><tr>' +
      '<th>' + esc(t.thRank) + '</th><th>' + esc(t.thEngine) + '</th>' + thHelp('pareto', t.thPareto) + thHelp('signalBenches', t.thSignal) +
      thHelp('completion', t.thCompPct) + thHelp(isCustomW ? 'weightedAcc' : 'pooledAcc', accHdr) + thHelp(isCustomW ? 'weightedRet' : 'pooledRet', retHdr) + thHelp('macroRom', t.thMacroRom) + thHelp('attAcc', t.thAttAcc) +
      thHelp('deltaPp', t.thDeltaPp) + thHelp('geoR', t.thMeanR) + thHelp('cumR', t.thCumR) + thHelp('avgAfterTok', t.thAvgAfterTok) + thHelp('compMs', t.thCompMs) +
      thHelp('e2e', t.thE2eSec) + thHelp('e2eDelta', t.thE2eDelta) +
      thHelp('totalUsd', t.thTotalUsd) + thHelp('totalCost', t.thCostDelta) + thHelp('totalSteps', t.thStepsDelta) +
      '</tr></thead><tbody>';
    lbRows.forEach((r) => {
      const fLabel = state.lang === 'zh' ? (r.frontierRoleZh || r.frontierRole || t.frontier) : (r.frontierRole || t.frontier);
      const pareto = r.isPartial
        ? '<span class="badge badge-partial" data-help="pareto">' + esc(t.partial) + '</span>'
        : r.windowIncompatible
          ? '<span class="badge badge-partial" data-help="windowIncompatible">' + esc(t.windowIncompatible) + '</span>'
          : r.isBudgetDrift
            ? '<span class="badge badge-partial" data-help="budgetDrift">' + esc(t.budgetDrift) + '</span>'
            : r.isSubUsable
              ? '<span class="badge badge-partial" data-help="subUsable">' + esc(t.subUsable) + '</span>'
              : (r.paretoOptimal ? '<span class="badge badge-frontier" data-help="pareto">' + esc(fLabel) + '</span>' : '—');
      const rVal = r.weightedGeoMeanR !== undefined ? r.weightedGeoMeanR : r.meanR;
      const afterTokStr = (typeof r.avgAfterTokens === 'number' && Number.isFinite(r.avgAfterTokens) && r.avgAfterTokens > 0)
        ? (r.avgAfterTokens >= 1000 ? (r.avgAfterTokens / 1000).toFixed(1) + 'k' : String(Math.round(r.avgAfterTokens)))
        : '—';
      const pAcc = r.pooledAttemptedAccPct !== undefined ? r.pooledAttemptedAccPct : r.pooledAccPct;
      const pRet = r.pooledAttemptedRetentionPct !== undefined ? r.pooledAttemptedRetentionPct : r.pooledRetentionPct;
      const mRom = r.macroRatioOfMeansPct !== undefined ? r.macroRatioOfMeansPct : r.macroRomPct;
      const deltaVal = r.pooledDeltaPp !== undefined ? r.pooledDeltaPp : r.meanDeltaPp;
      const stepsDelta = r.totalStepsDeltaPct !== undefined ? r.totalStepsDeltaPct : r.meanStepsDeltaPct;
      const isInlineMs = r.wireInterceptMode && r.meanCompMs === null;
      const cmsHtml = isInlineMs ? '<span class="help-lbl" data-help="inlineComp">N/A (inline)</span>' : esc(fmt(r.meanCompMs, ' ms', 0));
      const costDelta = r.totalCostDeltaPct !== undefined ? r.totalCostDeltaPct : r.meanCostDeltaPct;
      lbHtml += '<tr><td>' + (r.rank ?? '—') + '</td><td><code>' + esc(r.armName) + '</code>' + (r.isPartial ? ' <span class="badge badge-partial" data-help="pareto">' + esc(t.partial) + '</span>' : '') + (r.windowIncompatible ? ' <span class="badge badge-partial" data-help="windowIncompatible">' + esc(t.windowIncompatible) + '</span>' : '') + (r.isBudgetDrift ? ' <span class="badge badge-partial" data-help="budgetDrift">' + esc(t.budgetDrift) + '</span>' : '') + '</td><td>' + pareto + '</td><td>' + r.signalBenches + '</td>' +
        '<td>' + fmt(r.meanCompletionPct, '%') + '</td><td>' + fmt(pAcc, '%') + '</td><td>' + fmt(pRet, '%') + '</td><td>' + fmt(mRom, '%') + '</td><td>' + fmt(r.meanAttemptedAccPct, '%') + '</td>' +
        '<td>' + fmtSigned(deltaVal, ' pp') + '</td><td>' + fmt(rVal, '×') + '</td><td>' + fmt(r.cumulativeGeoMeanR, '×') + '</td><td>' + esc(afterTokStr) + '</td><td>' + cmsHtml + '</td>' +
        '<td>' + fmt(r.meanE2eSec, ' s', 1) + '</td><td>' + fmtSigned(r.e2eDeltaPct, '%', 1) + '</td>' +
        '<td>' + esc(fmtUsd(r.totalArmUsd)) + '</td><td>' + fmtSigned(costDelta, '%', 1) + '</td><td>' + fmtSigned(stepsDelta, '%', 1) + '</td></tr>';
    });
    lbHtml += '</tbody></table>';
    const diagnosticRows = lbRows.filter(r => r.diagnostics);
    if (diagnosticRows.length) {
      const zh = state.lang === 'zh';
      const headers = zh
        ? ['方案', '缺失 / 未决', '同题质量 Δ pp [95% 区间]', '配对数', '触发 / 完成', '溢出或拒收', '到达 1/3/5/10 次', '整场输入节省 (配对数)', '前台压缩 P50/P95 ms', '端到端 P50/P95 ms', '缓存实报 / 请求', '未计价请求']
        : ['Arm', 'Missing / unresolved', 'Paired Δ pp [95% CI]', 'Pairs', 'Triggered / completed', 'Overflow or reject', 'Reached 1/3/5/10', 'Input saved (pairs)', 'Foreground P50/P95 ms', 'E2E P50/P95 ms', 'Cache reported / requests', 'Unpriced requests'];
      lbHtml += '<h3>' + (zh ? '任务连续性与整场消耗' : 'Continuity and whole-task usage') + '</h3><table><thead><tr>' +
        headers.map(s => '<th>' + esc(s) + '</th>').join('') + '</tr></thead><tbody>';
      const latency = v => v.n ? v.p50 + '/' + v.p95 : '—';
      for (const r of diagnosticRows) {
        const d = r.diagnostics;
        const q = d.pairedQuality;
        const cells = [r.armName, r.missingTasks + '/' + r.unresolvedTasks,
          fmtSigned(q.deltaPp, ' pp') + (q.ci95Pp ? ' [' + q.ci95Pp.join(', ') + ']' : ''), q.tasks,
          d.triggered + '/' + d.completed, d.overflowTasks, d.depth.map(v => v.reached).join('/'),
          fmt(d.pairedInputSavingsPct, '%') + ' (' + d.pairedInputTasks + ')',
          latency(d.foregroundCompactionMs), latency(d.endToEndMs),
          d.requests ? d.cacheReported + '/' + d.requests : '—', d.requests ? d.unpriced : '—'];
        lbHtml += '<tr>' + cells.map(s => '<td>' + esc(String(s)) + '</td>').join('') + '</tr>';
      }
      lbHtml += '</tbody></table><p>' + (zh
        ? '质量差按任务计权，对照未压缩基线。到达次数只反映快照覆盖。请求统计取每题选中的尝试，费用按已知用量估算。'
        : 'Task-weighted quality versus uncompressed. Reach counts snapshots only. Request counts cover selected attempts. Costs are estimates using known usage.') + '</p>';
    }
    const hasWinIncompat = lbRows.some((r) => r.windowIncompatible);
    if (hasWinIncompat) {
      lbHtml += '<div class="drift-banner" style="margin-top:8px;"><span class="badge badge-partial" data-help="windowIncompatible">' + esc(t.windowIncompatible) + '</span> ' + t.windowIncompatibleNote + '</div>';
    }
    document.getElementById('leaderboardCard').innerHTML = lbHtml;
    renderComparisons(scopeData, lbRows);

    const h2hCard = document.getElementById('h2hCard');
    if (DATA.noDsh || state.hiddenArms.has('dsh-basic')) {
      h2hCard.style.display = 'none';
    } else {
      h2hCard.style.display = '';
      const h2h = scopeData.vsDshBasic;
      if (!h2h || !h2h.hasBaseline) {
        h2hCard.innerHTML = '<h2>' + t.h2hTitle + '</h2><div style="color:#92400E;font-size:13px;">' + t.h2hMissing + '</div>';
      } else {
        const comps = (h2h.competitors || []).filter((c) => !state.hiddenArms.has(c.armName));
        let hHtml = '<h2>' + t.h2hTitle + '</h2><table><thead><tr>' +
          '<th>' + esc(t.thCompetitor) + '</th>' + thHelp('h2hPaired', t.thPaired) + thHelp('h2hBenchWtl', t.thBenchWtl) + thHelp('h2hTaskWtl', t.thTaskWtl) +
          thHelp('h2hDAcc', t.thDAcc) + thHelp('h2hDR', t.thDR) + thHelp('h2hDComp', t.thDComp) + thHelp('h2hDE2e', t.thDE2e) + thHelp('h2hDCache', t.thDCache) + thHelp('h2hDCostSteps', t.thDCostSteps) +
          '</tr></thead><tbody>';
        comps.forEach((c) => {
          const isInlineH2h = c.wireInterceptMode && c.deltas.compactionWallMs === null;
          const compHtml = isInlineH2h ? '<span class="help-lbl" data-help="inlineComp">N/A (inline)</span>' : esc(fmtSigned(c.deltas.compactionWallMs, ' ms', 0));
          const e2eStr = (c.deltas.e2eDeltaSec === null && c.deltas.e2eDeltaPct === null)
            ? '—'
            : fmtSigned(c.deltas.e2eDeltaSec, ' s', 1) + ' (' + fmtSigned(c.deltas.e2eDeltaPct, '%', 1) + ')';
          hHtml += '<tr><td><code>' + esc(c.armName) + '</code></td><td>' + c.pairedBenchCount + ' (' + c.pairedTaskCount + ')</td>' +
            '<td>' + c.benchRecord.win + 'W-' + c.benchRecord.tie + 'T-' + c.benchRecord.loss + 'L</td>' +
            '<td>' + c.taskRecord.win + 'W-' + c.taskRecord.tie + 'T-' + c.taskRecord.loss + 'L</td>' +
            '<td>' + fmtSigned(c.deltas.accuracyPp, ' pp') + '</td><td>' + fmtSigned(c.deltas.compressionRatioX, '×') + '</td>' +
            '<td>' + compHtml + '</td><td>' + esc(e2eStr) + '</td><td>' + fmtSigned(c.deltas.cacheHitPp, ' pp') + '</td>' +
            '<td>' + fmtSigned(c.deltas.costDeltaPct, '%', 1) + ' / ' + fmtSigned(c.deltas.stepsDeltaPct, '%', 1) + '</td></tr>';
        });
        hHtml += '</tbody></table>';
        h2hCard.innerHTML = hHtml;
      }
    }

    document.getElementById('detailsTitle').textContent = t.detailsTitle;
    document.getElementById('benchFilterLbl').textContent = t.benchFilter;
    document.getElementById('anomalyOnlyLbl').textContent = t.anomalyOnly;

    const sel = document.getElementById('benchFilter');
    const allBids = (scopeData.benchRows || []).map((r) => r.benchId).filter((v, i, a) => a.indexOf(v) === i);
    sel.innerHTML = '<option value="ALL">' + esc(t.allOpt) + ' (' + allBids.length + ')</option>' + allBids.map((b) => '<option value="' + esc(b) + '">' + esc(b) + '</option>').join('');
    if (allBids.includes(state.benchFilter)) sel.value = state.benchFilter;
    else state.benchFilter = 'ALL';

    const rows = (scopeData.benchRows || []).filter((r) => {
      if (state.hiddenArms.has(r.armName)) return false;
      if (state.benchFilter !== 'ALL' && r.benchId !== state.benchFilter) return false;
      if (state.anomalyOnly && !r.hasWarning) return false;
      return true;
    });
    let bHtml = '<table><thead><tr>' +
      '<th>' + esc(t.thBench) + '</th>' + thHelp('origin', t.thOrigin) + '<th>' + esc(t.thArm) + '</th>' + thHelp('compAtt', t.thCompAtt) +
      thHelp('completedAcc', t.thCompleted) + thHelp('attemptedAcc', t.thAttempted) + thHelp('macroCol', t.thMacroCol) + thHelp('deltaPp', t.thDeltaPp) +
      thHelp('geoR', 'R (×)') + thHelp('compMs', t.thCompMs) + thHelp('e2e', t.thE2eCol) + thHelp('e2eDelta', t.thE2eDeltaCol) + thHelp('r1r2', t.thSteps) + thHelp('pluginTools', t.thTools) +
      '</tr></thead><tbody>';
    rows.forEach((r) => {
      const originTxt = (t.originMap && t.originMap[r.originLabel]) || r.originLabel;
      const rowCompHtml = r.compMsLabel === 'N/A (inline)' ? '<span class="help-lbl" data-help="inlineComp">N/A (inline)</span>' : esc(r.compMsLabel);
      bHtml += '<tr><td>' + esc(r.benchId) + '</td><td>' + esc(originTxt) + '</td><td><code>' + esc(r.armName) + '</code></td>' +
        '<td>' + r.completedCount + '/' + r.attemptedCount + ' (' + r.triggeredCount + ')' + (r.hasWarning ? ' <span class="badge badge-err">!</span>' : '') + '</td>' +
        '<td>' + fmt(r.completedAccuracyPct, '%') + '</td><td>' + fmt(r.attemptedAccuracyPct, '%') + '</td>' +
        '<td>' + esc(r.macroLabel) + '</td><td>' + fmtSigned(r.deltaPp, ' pp') + '</td>' +
        '<td>' + fmt(r.rVal, '×') + '</td><td>' + rowCompHtml + '</td><td>' + esc(r.e2eSecLabel || '—') + '</td><td>' + esc(r.e2eDeltaLabel || '—') + '</td><td>' + esc(r.cacheLabel) + '</td><td>' + esc(r.pluginToolsLabel) + '</td></tr>';
    });
    bHtml += '</tbody></table>';
    document.getElementById('benchTableHost').innerHTML = bHtml;

    const anoms = (scopeData.anomalies || []).filter((a) => !state.hiddenArms.has(a.arm) && (state.benchFilter === 'ALL' || a.benchId === state.benchFilter));
    const driftCounts = new Map();
    const budgetDriftCounts = new Map();
    const overflowCounts = new Map();
    anoms.forEach((a) => {
      if (a._drift || a.code === 'NO_TRIGGER_DRIFT') {
        const k = a.benchId + '/' + a.arm;
        driftCounts.set(k, (driftCounts.get(k) || 0) + 1);
      }
      if (a._budgetDrift || a.code === 'POST_COMPACTION_BUDGET_DRIFT') {
        const k = a.benchId + '/' + a.arm;
        budgetDriftCounts.set(k, (budgetDriftCounts.get(k) || 0) + 1);
      }
      if (a._windowOverflow || a.code === 'WINDOW_OVERFLOW') {
        const k = a.benchId + '/' + a.arm;
        overflowCounts.set(k, (overflowCounts.get(k) || 0) + 1);
      }
    });
    const aHost = document.getElementById('anomalyHost');
    if (anoms.length === 0) {
      aHost.innerHTML = '<div style="color:#166534;font-size:12.5px;">' + esc(t.noAlerts) + '</div>';
    } else {
      let driftHtml = '';
      if (driftCounts.size > 0) {
        const pills = Array.from(driftCounts.entries()).map(([k, n]) => '<span class="badge badge-partial" data-help="noTriggerDrift" style="margin-right:6px;">' + esc(k + ' ×' + n) + '</span>').join('');
        driftHtml += '<div class="drift-banner"><strong data-help="noTriggerDrift"><span class="help-lbl">' + esc(t.driftSummary) + '</span></strong> ' + pills + '</div>';
      }
      if (budgetDriftCounts.size > 0) {
        const pills = Array.from(budgetDriftCounts.entries()).map(([k, n]) => '<span class="badge badge-partial" data-help="budgetDrift" style="margin-right:6px;">' + esc(k + ' ×' + n) + '</span>').join('');
        driftHtml += '<div class="drift-banner"><strong data-help="budgetDrift"><span class="help-lbl">' + esc(t.budgetDriftSummary) + '</span></strong> ' + pills + '</div>';
      }
      if (overflowCounts.size > 0) {
        const pills = Array.from(overflowCounts.entries()).map(([k, n]) => '<span class="badge badge-partial" data-help="windowOverflow" style="margin-right:6px;">' + esc(k + ' ×' + n) + '</span>').join('');
        driftHtml += '<div class="drift-banner"><strong data-help="windowOverflow"><span class="help-lbl">' + esc(t.windowOverflowSummary) + '</span></strong> ' + pills + '</div>';
      }
      aHost.innerHTML = driftHtml +
        '<div style="font-weight:600;font-size:13px;margin-bottom:4px;">' + esc(t.alertsHdr) + ' (' + anoms.length + ')</div>' +
        '<ul style="margin:0;padding-left:18px;font-size:12px;">' + anoms.slice(0, 60).map((a) => {
          const codeAttr = a.code === 'NO_TRIGGER_DRIFT'
            ? ' data-help="noTriggerDrift"'
            : (a.code === 'POST_COMPACTION_BUDGET_DRIFT'
                ? ' data-help="budgetDrift"'
                : (a.code === 'WINDOW_OVERFLOW' ? ' data-help="windowOverflow"' : ''));
          return '<li><strong>' + esc(a.benchId + ' / ' + a.taskId + ' / ' + a.arm) + '</strong>: status=<code>' + esc(a.status) + '</code>, code=<code' + codeAttr + '>' + esc(a.code) + '</code>' + (a.note ? ' — ' + esc(a.note) : '') + '</li>';
        }).join('') + '</ul>';
    }

    const audits = (scopeData.auditRetries || []).filter((a) => !state.hiddenArms.has(a.arm) && (state.benchFilter === 'ALL' || a.benchId === state.benchFilter));
    const auditHost = document.getElementById('auditInfoHost');
    if (audits.length === 0) {
      auditHost.innerHTML = '';
    } else {
      auditHost.innerHTML = '<div class="audit-info-box"><div style="font-weight:600;margin-bottom:4px;"><span class="badge badge-info" data-help="auditRetry">AUDIT_RETRY</span> ' + esc(t.auditInfoHdr) + ' (' + audits.length + ')</div>' +
        '<div style="color:#64748B;margin-bottom:4px;">' + esc(t.auditRetryNote) + '</div>' +
        '<ul style="margin:0;padding-left:18px;">' + audits.slice(0, 40).map((a) =>
          '<li><strong>' + esc(a.benchId + ' / ' + a.taskId + ' / ' + a.arm) + '</strong>: status=<code>completed</code>, code=<code data-help="auditRetry">AUDIT_RETRY</code>, auditReject=' + esc(a.auditRejectCount ?? 1) + '</li>'
        ).join('') + '</ul></div>';
    }
  }

  document.getElementById('benchFilter').onchange = (e) => {
    state.benchFilter = e.target.value;
    renderAll();
  };
  document.getElementById('anomalyOnly').onchange = (e) => {
    state.anomalyOnly = e.target.checked;
    renderAll();
  };

  function buildInteractiveParetoSvg(paretoSpec, scopeData) {
    const t = tr();
    const rawPts = (paretoSpec && paretoSpec.points ? paretoSpec.points : []).filter((p) =>
      !state.hiddenArms.has(p.armName) &&
      (typeof p.savedTokPct === 'number' || typeof p.geoR === 'number') &&
      typeof p.retentionPct === 'number' && isFinite(p.retentionPct),
    );
    if (rawPts.length === 0) {
      return '<div style="color:#64748B;font-size:13px;padding:18px 0;">' + esc(t.noActiveData) + '</div>';
    }
    const W = 960;
    const H = 380;
    const padL = 68;
    const padR = 30;
    const padT = 26;
    const padB = 86;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;
    const y0 = padT + plotH;

    const layout = computeParetoScatterLayout(rawPts, {
      plotLeft: padL,
      plotTop: padT,
      plotW,
      plotH,
      lang: state.lang,
      minGatePct: MIN_GATE_PCT,
    });

    const scopeWeighting = scopeData && scopeData.weighting ? scopeData.weighting : DATA.meta.weighting;
    const isCustomW = Boolean((paretoSpec && paretoSpec.isCustomWeight) || (scopeWeighting && scopeWeighting.mode === 'custom'));
    const yAxisLbl = isCustomW ? t.thWeighted : t.thPooled;

    let svg = '<svg class="interactive-svg" viewBox="0 0 ' + W + ' ' + H + '">';
    layout.yTicks.forEach((yt) => {
      const gy = yt.y;
      const isBaseLine = yt.val === 100;
      svg += '<line x1="' + padL + '" y1="' + gy.toFixed(1) + '" x2="' + (padL + plotW) + '" y2="' + gy.toFixed(1) + '" stroke="' + (isBaseLine ? '#94A3B8' : '#E2E8F0') + '" stroke-width="' + (isBaseLine ? '1.3' : '1') + '"' + (isBaseLine ? ' stroke-dasharray="5 4"' : '') + '/>';
      svg += '<text x="' + (padL - 8) + '" y="' + (gy + 3.5).toFixed(1) + '" text-anchor="end" font-size="10.5" fill="#64748B">' + yt.val + '%</text>';
    });
    if (layout.gateY !== null) {
      svg += '<line x1="' + padL + '" y1="' + layout.gateY.toFixed(1) + '" x2="' + (padL + plotW) + '" y2="' + layout.gateY.toFixed(1) + '" stroke="#CBD5E1" stroke-width="1.2" stroke-dasharray="2 4"/>';
    }
    if (layout.gateLabel) {
      svg += '<text x="' + layout.gateLabel.x.toFixed(1) + '" y="' + layout.gateLabel.y.toFixed(1) + '" text-anchor="start" font-size="9.5" fill="#64748B">' + esc(layout.gateLabel.text) + '</text>';
    }
    if (layout.baselineLabel) {
      svg += '<text x="' + layout.baselineLabel.x.toFixed(1) + '" y="' + layout.baselineLabel.y.toFixed(1) + '" text-anchor="end" font-size="10.5" fill="#64748B">' + esc(t.paretoBaselineLbl) + '</text>';
    }

    layout.xTicks.forEach((xt) => {
      const gx = xt.x;
      svg += '<line x1="' + gx.toFixed(1) + '" y1="' + padT + '" x2="' + gx.toFixed(1) + '" y2="' + y0 + '" stroke="#F1F5F9"/>';
      svg += '<text x="' + gx.toFixed(1) + '" y="' + (y0 + 16) + '" text-anchor="middle" font-size="10.5" fill="#64748B">' + esc(xt.label) + '</text>';
    });

    svg += '<line x1="' + padL + '" y1="' + padT + '" x2="' + padL + '" y2="' + y0 + '" stroke="#CBD5E1" stroke-width="1.2"/>';
    svg += '<line x1="' + padL + '" y1="' + y0 + '" x2="' + (padL + plotW) + '" y2="' + y0 + '" stroke="#CBD5E1" stroke-width="1.2"/>';
    svg += '<text x="' + (padL + plotW / 2).toFixed(1) + '" y="' + (y0 + 36) + '" text-anchor="middle" font-size="11.5" font-weight="600" fill="#334155">' + esc(t.paretoXTitle) + '</text>';
    svg += '<text x="18" y="' + (padT + plotH / 2).toFixed(1) + '" text-anchor="middle" transform="rotate(-90 18 ' + (padT + plotH / 2).toFixed(1) + ')" font-size="11.5" font-weight="600" fill="#334155">' + esc(yAxisLbl) + '</text>';

    if (layout.frontierLine) {
      svg += '<polyline points="' + layout.frontierLine + '" fill="none" stroke="#0F766E" stroke-width="2" stroke-dasharray="5 4" opacity="0.78"/>';
    }

    layout.items.forEach((it) => {
      if (it.leader) {
        svg += '<line x1="' + it.leader.x1.toFixed(1) + '" y1="' + it.leader.y1.toFixed(1) + '" x2="' + it.leader.x2.toFixed(1) + '" y2="' + it.leader.y2.toFixed(1) + '" stroke="' + esc(it.strokeColor) + '" stroke-opacity="0.45" stroke-width="1.1" stroke-dasharray="2.5 2"/>';
      }
    });

    layout.items.forEach((it) => {
      const p = it.point;
      const px = it.cx;
      const py = it.cy;
      const col = it.strokeColor;
      svg += '<g class="pareto-pt" data-arm="' + esc(it.armName) + '" style="cursor:pointer;">';
      svg += '<circle cx="' + px.toFixed(1) + '" cy="' + py.toFixed(1) + '" r="12" fill="transparent"/>';
      if (p.windowIncompatible) {
        svg += '<line x1="' + (px - 5.5).toFixed(1) + '" y1="' + (py - 5.5).toFixed(1) + '" x2="' + (px + 5.5).toFixed(1) + '" y2="' + (py + 5.5).toFixed(1) + '" stroke="#94A3B8" stroke-width="2.2" stroke-linecap="round"/>';
        svg += '<line x1="' + (px + 5.5).toFixed(1) + '" y1="' + (py - 5.5).toFixed(1) + '" x2="' + (px - 5.5).toFixed(1) + '" y2="' + (py + 5.5).toFixed(1) + '" stroke="#94A3B8" stroke-width="2.2" stroke-linecap="round"/>';
      } else if (it.isFrontier) {
        svg += '<circle cx="' + px.toFixed(1) + '" cy="' + py.toFixed(1) + '" r="10" fill="none" stroke="' + esc(col) + '" stroke-width="1.5" stroke-opacity="0.32"/>';
        svg += '<circle cx="' + px.toFixed(1) + '" cy="' + py.toFixed(1) + '" r="6.5" fill="' + esc(col) + '" stroke="#FFFFFF" stroke-width="1.8"/>';
      } else if (p.isBase) {
        svg += '<circle cx="' + px.toFixed(1) + '" cy="' + py.toFixed(1) + '" r="5.5" fill="#FFFFFF" stroke="#334155" stroke-width="2.2"/>';
      } else if (p.isSubUsable || p.isDegraded) {
        svg += '<circle cx="' + px.toFixed(1) + '" cy="' + py.toFixed(1) + '" r="5.2" fill="#FFFFFF" stroke="' + esc(col) + '" stroke-width="1.9" stroke-dasharray="2.5 2" opacity="0.9"/>';
      } else {
        svg += '<circle cx="' + px.toFixed(1) + '" cy="' + py.toFixed(1) + '" r="5.8" fill="#FFFFFF" stroke="' + esc(col) + '" stroke-width="2.2"/>';
      }
      svg += '</g>';
    });

    layout.items.forEach((it) => {
      const b = it.box;
      const p = it.point;
      const midY = (b.y1 + b.y2) / 2;
      const swX = b.x1 + it.swatchOffset;
      const txtX = b.x1 + it.textOffset;
      svg += '<g class="pareto-lbl" data-arm="' + esc(it.armName) + '" data-label-box="' + b.x1.toFixed(1) + ',' + b.y1.toFixed(1) + ',' + b.x2.toFixed(1) + ',' + b.y2.toFixed(1) + '" style="cursor:pointer;">';
      svg += '<rect x="' + b.x1.toFixed(1) + '" y="' + b.y1.toFixed(1) + '" width="' + it.boxW + '" height="' + it.boxH + '" rx="3" fill="#FFFFFF" fill-opacity="0.86"/>';
      if (p.windowIncompatible) {
        svg += '<line x1="' + (swX - 2.6).toFixed(1) + '" y1="' + (midY - 2.6).toFixed(1) + '" x2="' + (swX + 2.6).toFixed(1) + '" y2="' + (midY + 2.6).toFixed(1) + '" stroke="#94A3B8" stroke-width="1.6" stroke-linecap="round"/>';
        svg += '<line x1="' + (swX + 2.6).toFixed(1) + '" y1="' + (midY - 2.6).toFixed(1) + '" x2="' + (swX - 2.6).toFixed(1) + '" y2="' + (midY + 2.6).toFixed(1) + '" stroke="#94A3B8" stroke-width="1.6" stroke-linecap="round"/>';
      } else {
        const swFill = it.isFrontier ? it.strokeColor : '#FFFFFF';
        const swDash = p.isSubUsable || p.isDegraded ? ' stroke-dasharray="1.8 1.4"' : '';
        svg += '<circle cx="' + swX.toFixed(1) + '" cy="' + midY.toFixed(1) + '" r="3.1" fill="' + esc(swFill) + '" stroke="' + esc(it.strokeColor) + '" stroke-width="1.5"' + swDash + '/>';
      }
      svg += '<text x="' + txtX.toFixed(1) + '" y="' + (midY + 3.6).toFixed(1) + '" text-anchor="start" font-size="10.5" font-weight="' + (it.isFrontier ? '700' : '600') + '" fill="' + esc(it.labelColor) + '">' + esc(it.labelText) + '</text>';
      svg += '</g>';
    });

    const legY = H - 22;
    svg += '<rect x="' + padL + '" y="' + (legY - 13) + '" width="' + plotW + '" height="26" rx="6" fill="#F8FAFC" stroke="#E2E8F0"/>';
    svg += '<circle cx="' + (padL + 18) + '" cy="' + legY + '" r="5.2" fill="#0F766E" stroke="#FFFFFF" stroke-width="1.2"/>';
    svg += '<text x="' + (padL + 28) + '" y="' + (legY + 4) + '" font-size="11" fill="#334155">' + esc(t.paretoLegendFrontier) + '</text>';
    svg += '<circle cx="' + (padL + 290) + '" cy="' + legY + '" r="4.8" fill="#FFFFFF" stroke="#64748B" stroke-width="2"/>';
    svg += '<text x="' + (padL + 300) + '" y="' + (legY + 4) + '" font-size="11" fill="#334155">' + esc(t.paretoLegendOther) + '</text>';
    svg += '<line x1="' + (padL + 600) + '" y1="' + (legY - 4.5) + '" x2="' + (padL + 609) + '" y2="' + (legY + 4.5) + '" stroke="#94A3B8" stroke-width="2" stroke-linecap="round"/>';
    svg += '<line x1="' + (padL + 609) + '" y1="' + (legY - 4.5) + '" x2="' + (padL + 600) + '" y2="' + (legY + 4.5) + '" stroke="#94A3B8" stroke-width="2" stroke-linecap="round"/>';
    svg += '<text x="' + (padL + 617) + '" y="' + (legY + 4) + '" font-size="11" fill="#334155">' + esc(t.paretoLegendIncompat) + '</text>';
    svg += '</svg>';
    return svg;
  }

  function bindParetoHover(host, paretoSpec, scopeData) {
    const t = tr();
    const pts = paretoSpec && paretoSpec.points ? paretoSpec.points : [];
    const scopeWeighting = scopeData && scopeData.weighting ? scopeData.weighting : DATA.meta.weighting;
    const isCustomW = Boolean((paretoSpec && paretoSpec.isCustomWeight) || (scopeWeighting && scopeWeighting.mode === 'custom'));
    const retLbl = isCustomW ? t.ttWeightedRetLabel : t.ttRetLabel;
    host.querySelectorAll('[data-arm]').forEach((el) => {
      el.addEventListener('mouseenter', (evt) => {
        const armName = el.getAttribute('data-arm');
        applyHoverHighlight(armName);
        const p = pts.find((x) => x.armName === armName);
        if (!p) return;
        const stStr = p.isBase
          ? t.stBase
          : (p.windowIncompatible
              ? t.stWinIncompat
              : (p.isPartial
                  ? t.partial
                  : (p.isBudgetDrift
                      ? t.stBudgetDrift
                      : (p.isSubUsable
                          ? t.stSubUsable
                          : (p.paretoOptimal
                              ? (state.lang === 'zh' ? (p.frontierRoleZh || p.frontierRole || t.frontier) : (p.frontierRole || t.frontier))
                              : t.stNonFrontier)))));
        const savedStr = p.savedTokPct !== null && p.savedTokPct !== undefined
          ? (Number(p.savedTokPct).toFixed(1) + '%')
          : (p.geoR !== null && p.geoR > 0 ? ((1 - 1 / p.geoR) * 100).toFixed(1) + '%' : '—');
        const e2eStr = (p.e2eSec !== null && p.e2eSec !== undefined ? Number(p.e2eSec).toFixed(1) + 's' : '—') +
          (p.e2eDeltaPct !== null && p.e2eDeltaPct !== undefined ? ' (' + (p.e2eDeltaPct >= 0 ? '+' : '') + Number(p.e2eDeltaPct).toFixed(1) + '%)' : '');
        const col = p.style && p.style.stroke ? p.style.stroke : '#2563EB';
        const html = '<div class="tt-arm" style="color:' + esc(col) + '">' + esc(p.armName) + '</div>' +
          '<div class="tt-dim">' + esc(stStr) + '</div>' +
          '<div class="tt-row"><span>' + esc(retLbl) + ':</span><strong>' + fmt(p.retentionPct, '%') + '</strong></div>' +
          '<div class="tt-row"><span>' + esc(t.ttSavedTok) + ':</span><strong>' + esc(savedStr) + '</strong></div>' +
          '<div class="tt-row"><span>' + esc(t.ttCompR) + ':</span><strong>' + fmt(p.geoR, '×') + '</strong></div>' +
          (p.cumR !== null && p.cumR !== undefined ? '<div class="tt-row"><span>' + esc(t.ttCumR) + ':</span><strong>' + fmt(p.cumR, '×') + '</strong></div>' : '') +
          '<div class="tt-row"><span>' + esc(t.ttE2e) + ':</span><strong>' + esc(e2eStr) + '</strong></div>' +
          '<div class="tt-row"><span>' + esc(t.ttCache) + ':</span><strong>' + fmt(p.r2ToR6Pct, '%', 1) + '</strong></div>' +
          '<div class="tt-row"><span>' + esc(t.ttUsd) + ':</span><strong>' + esc(fmtUsd(p.totalUsd)) + '</strong></div>';
        showTip(evt, html);
      });
      el.addEventListener('mousemove', (evt) => {
        if (tooltip.style.display === 'block') showTip(evt, tooltip.innerHTML);
      });
      el.addEventListener('mouseleave', () => {
        applyHoverHighlight(null);
        hideTip();
      });
    });
  }

  function renderAll() {
    if (!state.modelId || !DATA.modelsData[state.modelId]) return;
    if (!DATA.modelsData[state.modelId][state.scope]) state.scope = 'all';
    const t = tr();
    renderHeader();
    const bundle = DATA.modelsData[state.modelId];
    const scopeData = bundle[state.scope] || bundle.all;
    renderControls(scopeData);
    renderOverview(scopeData);

    document.getElementById('capTitle').textContent = t.capTitle;
    document.getElementById('capSub').textContent = scopeData.viz.capability.chartKind === 'bar' ? t.capSubBar : t.capSubRadar;
    document.getElementById('engTitle').textContent = t.engTitle;
    document.getElementById('engSub').textContent = t.engSub;
    document.getElementById('paretoTitleTxt').textContent = t.paretoTitle;
    document.getElementById('paretoSub').textContent = t.paretoSub;

    const capHost = document.getElementById('capChartHost');
    capHost.innerHTML = buildInteractiveChartSvg(scopeData.viz.capability);
    bindChartHover(capHost, scopeData.viz.capability);

    const engHost = document.getElementById('engChartHost');
    engHost.innerHTML = buildInteractiveChartSvg(scopeData.viz.engineering);
    bindChartHover(engHost, scopeData.viz.engineering);

    const paretoHost = document.getElementById('paretoChartHost');
    paretoHost.innerHTML = buildInteractiveParetoSvg(scopeData.viz.pareto, scopeData);
    bindParetoHover(paretoHost, scopeData.viz.pareto, scopeData);

    renderTables(scopeData);
  }

  renderAll();
})();
</script>
</body>
</html>
`;
}
