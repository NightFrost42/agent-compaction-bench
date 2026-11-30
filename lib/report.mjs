import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteFileSync } from './file-lock.mjs';
import {
  assertMacroRetentionInvariants,
  classifyFloorBenchmark,
  computeHeadToHeadVsBaseline,
  computeParetoFrontier,
} from './metrics.mjs';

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

/**
 * Generate `summary.json` and `report.md` from summarized benchmarks.
 * Strictly aborts if ANY of the 3 mandatory Metrics v2 invariants fail (`1e-6` tolerance).
 */
export function generateReport({
  outDir,
  benchmarks,
  runConfig = null,
  billingSummary = null,
  samplingMap = {},
  noDsh = Boolean(runConfig?.noDsh),
  title = 'Agent Compaction Benchmark Report',
}) {
  const benchIds = Object.keys(benchmarks);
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

  const modelIds = [...new Set(benchIds.flatMap((bid) => Object.keys(benchmarks[bid].byModel ?? {})))];
  const leaderboardByModel = {};
  const vsDshBasicByModel = {};
  const md = [];
  md.push(`# ${title}`);
  md.push('');
  md.push(`> Generated: ${new Date().toISOString()} | Self-Check: **\`[SELF-CHECK PASS]\` (${assertionCount} paired assertions passed)** | Profile: \`${runConfig?.profile ?? 'replay'}\` | Reasoning Effort: \`${runConfig?.reasoningEffort ?? 'n/a'}\` | Concurrency: \`${runConfig?.concurrency ?? 'n/a'}\`${noDsh ? ' | Mode: `--no-dsh (pure-algorithm)`' : ''}`);
  md.push('');

  if (Array.isArray(runConfig?.arms) && runConfig.arms.length > 0) {
    md.push('## Evaluated Arms');
    md.push('');
    md.push('| Arm ID | Adapter | Entry |');
    md.push('|---|---|---|');
    for (const a of runConfig.arms) {
      const id = typeof a === 'string' ? a : a.id;
      const adapter = typeof a === 'string' ? a : a.adapter;
      const entry = typeof a === 'string' ? '—' : sanitizeArmEntry(a.entry);
      md.push(`| \`${id}\` | \`${adapter}\` | \`${entry}\` |`);
    }
    md.push('');
  }

  md.push('## Sampling & Reproducibility Manifest');
  md.push('');
  if (runConfig?.sampling) {
    md.push(`- **Sampling Mode**: \`${runConfig.sampling.mode}\`${runConfig.sampling.mode === 'random' ? ` (seed=\`${runConfig.sampling.seed}\`)` : ''}${runConfig.sampling.limit ? ` | limit=\`${runConfig.sampling.limit}\`` : ''}`);
  }
  md.push('');
  md.push('| Benchmark | Name | Mode | Seed | Selected `taskIds` |');
  md.push('|---|---|---|---|---|');
  for (const bid of benchIds) {
    const sm = benchmarks[bid].samplingMeta ?? samplingMap[bid] ?? {};
    const tids = sm.taskIds ?? [...new Set((benchmarks[bid].records ?? []).map((r) => r.taskId))];
    md.push(`| ${bid} | ${benchmarks[bid].name} | \`${sm.mode ?? runConfig?.sampling?.mode ?? 'replay'}\` | ${sm.seed ?? '—'} | \`${tids.join(', ')}\` |`);
  }
  md.push('');

  md.push('## Metrics Protocol (Anti-Distortion Summary)');
  md.push('');
  md.push('- **Macro Ratio (`Macro %`)**: Ratio of aggregate accuracy on completed paired intersection (`pairedArmAcc / pairedBaseAcc * 100`) with absolute `Δ pp`; `N/A (Floor)` when `pairedBaseAcc === 0` (excluded from Effective-Signal Pareto); `[Low-Base]` flagged when `0 < pairedBaseAcc < 15`.');
  md.push('- **Attempted Disclosure (`Attempted %` & `Attempted Retention %`)**: Failed/capacity-blocked/timeout runs count equally as `0` in denominator; any `completed < attempted` arm is marked with `⚠️`.');
  md.push('- **Paired Flip & Fidelity**: `1→1 / 1→0 / 0→1 / 0→0` + `Baseline-Solved Fidelity` for binary tasks; `↑ / = / ↓ / 0` for continuous scores; `Partial Credit %` when subtest counts exist.');
  md.push('');

  for (const modelId of modelIds) {
    const sampleDisplay = benchIds.map((bid) => benchmarks[bid].byModel?.[modelId]?.modelDisplay).find(Boolean) ?? modelId;
    const mBil = billingSummary?.totals?.byModel?.[modelId];
    md.push(`## Model: ${sampleDisplay} (\`${modelId}\`)`);
    md.push('');
    if (mBil) {
      const hitPct = mBil.inputTokens > 0 ? ((mBil.cachedInputTokens / mBil.inputTokens) * 100).toFixed(2) : '0.00';
      md.push(`- Requests: **${mBil.requests}** | Input: ${mBil.inputTokens.toLocaleString()} tok (Cached: ${mBil.cachedInputTokens.toLocaleString()} tok, **${hitPct}%**) | Output: ${mBil.outputTokens.toLocaleString()} tok | Cost: **${fmtUsd(mBil.usd)}**`);
      md.push('');
    }

    md.push('### 1. All-Samples Comparison Table');
    md.push('');
    md.push('| Bench | Band | Arm | Comp/Att (Trig) | Completed % | Attempted % | Attempted Retention % | Paired Avg (Arm vs Base) | Δ pp | Macro Retention % | 2×2 Flip / Dist | Baseline Fidelity | Partial Credit % | R (×) | S2 / Total ms | CompSelf / R1 / R2-R6 | Cost Δ% | Steps Δ% |');
    md.push('|---|---|---|---:|---:|---:|---:|---|---:|---:|---|---|---:|---:|---|---|---:|---:|');

    for (const bid of benchIds) {
      const m = benchmarks[bid].byModel?.[modelId];
      if (!m) continue;
      const cls = m.floorClassification ?? classifyFloorBenchmark((benchmarks[bid].records ?? []).filter((r) => r.modelId === modelId && r.arm === 'uncompressed'));
      const bandLabel = cls.band === 'floor' ? 'Floor (0%)' : cls.band === 'low-base' ? 'Low-Base (<15%)' : 'Signal';
      const baseUsd = m.arms?.['uncompressed']?.allSamples?.usd ?? null;

      for (const [armName, arm] of Object.entries(m.arms ?? {})) {
        const s = arm.allSamples;
        const trig = arm.compactionTriggeredOnly;
        const att = arm.attemptedCount;
        const warn = arm.completedCount < att ? ' ⚠️' : '';
        const isBase = armName === 'uncompressed';
        const rShow = isBase ? s?.avgCompressionRatio : (trig?.avgCompressionRatio ?? s?.avgCompressionRatio);
        const s2Show = trig?.avgStage2WallMs ?? s?.avgStage2WallMs;
        const totShow = trig?.avgTotalCompactionWallMs ?? s?.avgTotalCompactionWallMs;
        const csShow = trig?.avgCompactionSelfPct ?? s?.avgCompactionSelfPct;
        const r1Show = trig?.avgR1Pct ?? s?.avgR1Pct;
        const r2Show = trig?.avgR2ToR6SteadyPct ?? s?.avgR2ToR6SteadyPct;
        const costDelta = isBase ? 0 : fmtPctChange(s?.usd, baseUsd);
        const stepsDelta = isBase ? 0 : (trig?.avgStepsDeltaPct ?? s?.avgStepsDeltaPct);

        md.push(
          `| ${bid} | ${bandLabel} | \`${armName}\` | ${arm.completedCount}/${att} (${arm.triggeredCount})${warn} | ` +
          `${fmtNum(arm.completedAccuracyPct, '%')} | ${fmtNum(arm.attemptedAccuracyPct, '%')} | ` +
          `${isBase ? (cls.band === 'floor' ? 'N/A (Floor)' : '100.00%') : fmtAttemptedRetention(arm)} | ` +
          `${isBase ? `${fmtNum(s?.completedAccuracyPct, '%')} (Base)` : fmtPairedAcc(s)} | ` +
          `${isBase ? '0.00 pp' : fmtDeltaPp(s?.deltaPp)} | ` +
          `${isBase ? (cls.band === 'floor' ? 'N/A (Floor)' : '100.00%') : fmtMacroRetention(s)} | ` +
          `${isBase ? '— (Base)' : fmtFlip(s)} | ` +
          `${isBase ? '—' : fmtFidelity(s)} | ` +
          `${fmtNum(s?.partialCreditAvgPct, '%')} | ` +
          `${fmtNum(rShow, '×')} | ` +
          `${fmtNum(s2Show, '', 0)} / ${fmtNum(totShow, '', 0)} | ` +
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
      const m = benchmarks[bid].byModel?.[modelId];
      if (!m) continue;
      for (const [armName, arm] of Object.entries(m.arms ?? {})) {
        if (armName === 'uncompressed') continue;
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

    const signalRows = [];
    const floorRows = [];
    for (const bid of benchIds) {
      if (bid === 'P0') continue;
      const m = benchmarks[bid].byModel?.[modelId];
      if (!m) continue;
      const isFloorBench = m.floorClassification?.band === 'floor';
      const baseUsd = m.arms?.['uncompressed']?.allSamples?.usd ?? null;
      for (const [armName, arm] of Object.entries(m.arms ?? {})) {
        if (armName === 'uncompressed') continue;
        const trig = arm.compactionTriggeredOnly;
        const all = arm.allSamples;
        const paired = (trig && arm.triggeredCount > 0) ? trig : all;
        const entry = {
          bid,
          armName,
          completionRatePct: arm.completionRatePct,
          attemptedRetentionPct: arm.attemptedRetentionPct,
          completedCount: arm.completedCount,
          attemptedCount: arm.attemptedCount,
          triggeredCount: arm.triggeredCount,
          paired,
          avgR: trig?.avgCompressionRatio ?? all?.avgCompressionRatio ?? null,
          avgCompMs: trig?.avgTotalCompactionWallMs ?? all?.avgTotalCompactionWallMs ?? null,
          costDeltaPct: fmtPctChange(all?.usd, baseUsd),
          stepsDeltaPct: trig?.avgStepsDeltaPct ?? all?.avgStepsDeltaPct ?? null,
          partialCreditAvgPct: paired?.partialCreditAvgPct ?? all?.partialCreditAvgPct ?? null,
        };
        if (isFloorBench || entry.paired?.isFloorPaired) floorRows.push(entry);
        else signalRows.push(entry);
      }
    }

    const engineNames = [...new Set(signalRows.map((r) => r.armName))];
    const meanOf = (list, fn) => {
      const vals = list.map(fn).filter((v) => typeof v === 'number' && Number.isFinite(v));
      return vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : null;
    };

    const rawAggRows = engineNames.map((eName) => {
      const rows = signalRows.filter((r) => r.armName === eName && r.paired && r.paired.pairedCount > 0 && r.paired.macroRetentionPct !== null);
      const macroRows = rows.filter((r) => !r.paired.lowBaseFlag);
      return {
        armName: eName,
        signalBenches: rows.length,
        meanCompletionPct: meanOf(rows, (r) => r.completionRatePct),
        meanMacroPct: meanOf(macroRows, (r) => r.paired.macroRetentionPct),
        meanAttemptedRetentionPct: meanOf(macroRows, (r) => r.attemptedRetentionPct),
        meanDeltaPp: meanOf(rows, (r) => r.paired.deltaPp),
        meanR: meanOf(rows, (r) => r.avgR),
        meanCompMs: meanOf(rows, (r) => r.avgCompMs),
        meanCostDeltaPct: meanOf(rows, (r) => r.costDeltaPct),
        meanStepsDeltaPct: meanOf(rows, (r) => r.stepsDeltaPct),
      };
    });

    const rankedLeaderboard = computeParetoFrontier(rawAggRows);
    leaderboardByModel[modelId] = rankedLeaderboard;

    md.push('### 3. Arena Leaderboard & Pareto Analysis (Effective-Signal vs Floor/No-Signal Stratification)');
    md.push('');
    md.push('| Rank | Engine | Pareto | Signal Benches | Mean Completion % | Mean Macro % | Mean Attempted Retention % | Mean Δ pp | Mean R (×) | Mean Comp ms | Mean Cost Δ% | Mean Steps Δ% |');
    md.push('|---:|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|');
    for (const row of rankedLeaderboard) {
      md.push(
        `| ${row.rank} | \`${row.armName}\` | ${row.paretoOptimal ? '★ Frontier' : '—'} | ${row.signalBenches} | ` +
        `${fmtNum(row.meanCompletionPct, '%')} | ${fmtNum(row.meanMacroPct, '%')} | ` +
        `${fmtNum(row.meanAttemptedRetentionPct, '%')} | ${fmtDeltaPp(row.meanDeltaPp)} | ` +
        `${fmtNum(row.meanR, '×')} | ${fmtNum(row.meanCompMs, ' ms', 0)} | ` +
        `${fmtSignedPct(row.meanCostDeltaPct)} | ${fmtSignedPct(row.meanStepsDeltaPct)} |`,
      );
    }
    md.push('');
    md.push('> Note: Both `Mean Macro %` and `Mean Attempted Retention %` exclude `[Low-Base]` (`0 < pairedBaseAcc < 15%`) benchmarks to prevent low-denominator inflation; they remain included in `Mean Δ pp` and per-benchmark `[Low-Base]` badges. `★ Frontier` indicates non-dominated engines across `(Quality, Compression Ratio, Completion Rate)`.');
    md.push('');

    if (floorRows.length > 0) {
      md.push('#### Floor / No-Signal Benchmarks (`uncompressed === 0%`, excluded from Pareto averages)');
      md.push('');
      md.push('| Bench | Engine | Comp/Att (Trig) | `0→1` Rescues | Partial Credit % | R (×) | Comp ms | Cost Δ% | Steps Δ% |');
      md.push('|---|---|---:|---:|---:|---:|---:|---:|---:|');
      for (const r of floorRows) {
        const res = r.paired?.scoringMode === 'binary' ? (r.paired.pairedFlip?.rescue ?? 0) : (r.paired?.pairedFlip?.improved ?? 0);
        md.push(`| ${r.bid} | \`${r.armName}\` | ${r.completedCount}/${r.attemptedCount} (${r.triggeredCount}) | ${res} | ${fmtNum(r.partialCreditAvgPct, '%')} | ${fmtNum(r.avgR, '×')} | ${fmtNum(r.avgCompMs, '', 0)} | ${fmtSignedPct(r.costDeltaPct)} | ${fmtSignedPct(r.stepsDeltaPct)} |`);
      }
      md.push('');
    }

    if (!noDsh) {
      const h2h = computeHeadToHeadVsBaseline(benchmarks, modelId, { baselineArm: 'dsh-basic', excludeBenchIds: ['P0'] });
      vsDshBasicByModel[modelId] = h2h;
      md.push('### 4. Head-to-Head vs `dsh-basic` (Win/Tie/Loss & 5-Dimension Deltas)');
      md.push('');
      if (!h2h.hasBaseline) {
        md.push('> ⚠️ Baseline arm `dsh-basic` has no completed non-smoke records for this model. Keep `dsh-basic` enabled in `arms`, or pass `--no-dsh` for pure-algorithm mode.');
        md.push('');
      } else if (h2h.competitors.length === 0) {
        md.push('> *No additional competitor arms beyond `uncompressed` and `dsh-basic` were evaluated for this model.*');
        md.push('');
      } else {
        const fmtSigned = (v, suffix = '', digits = 2) => {
          if (v === null || v === undefined || !Number.isFinite(v)) return '—';
          return `${v > 0 ? '+' : ''}${Number(v).toFixed(digits)}${suffix}`;
        };
        md.push('| Competitor | Paired Benches (Tasks) | Bench W-T-L | Task W-T-L | Δ Acc (pp) | Δ R (×) | Δ Comp (ms) | Δ Cache (pp) | Δ Cost / Steps |');
        md.push('|---|---:|---|---|---:|---:|---:|---:|---|');
        for (const c of h2h.competitors) {
          const bRec = `${c.benchRecord.win}W-${c.benchRecord.tie}T-${c.benchRecord.loss}L`;
          const tRec = `${c.taskRecord.win}W-${c.taskRecord.tie}T-${c.taskRecord.loss}L`;
          const costStr = fmtSigned(c.deltas.costDeltaPct, '%', 1);
          const stepsStr = fmtSigned(c.deltas.stepsDeltaPct, '%', 1);
          md.push(
            `| \`${c.armName}\` | ${c.pairedBenchCount} (${c.pairedTaskCount}) | ${bRec} | ${tRec} | ` +
            `${fmtSigned(c.deltas.accuracyPp, ' pp', 2)} | ${fmtSigned(c.deltas.compressionRatioX, '×', 2)} | ` +
            `${fmtSigned(c.deltas.compactionWallMs, ' ms', 0)} | ${fmtSigned(c.deltas.cacheHitPp, ' pp', 2)} | ` +
            `${costStr} / ${stepsStr} |`,
          );
        }
        md.push('');
        md.push('> 5-Dimension Deltas (`Competitor − dsh-basic`, excluding `P0` smoke): (1) Accuracy `Δ Acc (pp)`, (2) Compression Ratio `Δ R (×)`, (3) Compaction Wall Latency `Δ Comp (ms)`, (4) Steady KV Cache Hit `Δ Cache (pp)`, (5) Cost & Steps `Δ Cost / Steps (%)`.');
        md.push('');
      }
    }
  }

  md.push('## Billing & Token Summary');
  md.push('');
  if (billingSummary?.totals) {
    const t = billingSummary.totals;
    md.push(`- **Global Requests**: ${t.totalRequests ?? 0} | **Total Cost**: ${t.priced ? fmtUsd(t.globalUsd) : 'Unpriced (tokens-only mode)'}`);
  } else {
    md.push('- *No billing summary supplied (token telemetry preserved per record).*');
  }
  md.push('');

  const anomalies = benchIds.flatMap((bid) =>
    (benchmarks[bid].records ?? [])
      .filter((r) => r.status !== 'completed' || (r.auditRejectCount ?? 0) > 0 || (r.protocolErrorCount ?? 0) > 0)
      .map((r) => ({ ...r, _bid: bid })),
  );
  md.push(`## Non-Completed / Audit Alerts (${anomalies.length})`);
  md.push('');
  for (const r of anomalies.slice(0, 100)) {
    md.push(`- **${r._bid} / ${r.taskId} / ${r.modelId} / \`${r.arm}\`**: status=\`${r.status}\`, code=\`${r.errorCode ?? 'OK'}\`, acc=${r.passed}/${r.total}, auditReject=${r.auditRejectCount ?? 0}, protoErr=${r.protocolErrorCount ?? 0}${r.errorMessage ? ` — ${String(r.errorMessage).replace(/\s+/g, ' ').slice(0, 160)}` : ''}`);
  }
  md.push('');

  const summaryOut = {
    generatedAt: new Date().toISOString(),
    selfCheckAssertionsPassed: assertionCount,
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
    leaderboard: leaderboardByModel,
    vsDshBasic: noDsh ? null : vsDshBasicByModel,
    benchmarks,
  };

  const summaryJsonPath = path.join(outDir, 'summary.json');
  const reportMdPath = path.join(outDir, 'report.md');
  atomicWriteFileSync(summaryJsonPath, JSON.stringify(summaryOut, null, 2) + '\n');
  atomicWriteFileSync(reportMdPath, md.join('\n') + '\n');
  return {
    summaryPath: summaryJsonPath,
    reportPath: reportMdPath,
    summaryJsonPath,
    reportMdPath,
    assertionCount,
    leaderboard: leaderboardByModel,
    vsDshBasic: noDsh ? null : vsDshBasicByModel,
  };
}
