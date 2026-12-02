import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadCuratedManifest } from '../lib/config.mjs';
import { generateReport } from '../lib/report.mjs';
import { summarizeBenchmarkRecords } from '../lib/summarize.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..');
const ARM_ORDER = ['uncompressed', 'dsh-basic', 'plugin-a', 'plugin-b-inline'];

function makeTaskRecord({
  benchId,
  taskId,
  arm,
  passed,
  total,
  scoringMode = 'binary',
  status = 'completed',
  triggered = arm !== 'uncompressed',
  ratio = null,
  stage2Ms = null,
  compMs = null,
  e2eMs = 45000,
  steps = 8,
  baseSteps = 8,
  compSelf = null,
  r1 = 75,
  r2 = 92,
  usd = 0.04,
  inputTokens = 32000,
  cachedTokens = 26000,
  outputTokens = 1600,
  requests = 8,
  partialCredit = null,
  auditRejectCount = 0,
  noTriggerDiagnostic = null,
  alignedThresholdTokens = 16000,
  peakWireInputTokens = 19500,
  pluginToolsCalled = null,
  errorCode = null,
  errorMessage = null,
}) {
  const isBase = arm === 'uncompressed';
  const isInline = arm === 'plugin-b-inline';
  return {
    benchId,
    taskId,
    modelId: 'gpt-4.1',
    model: 'gpt-4.1',
    modelDisplay: 'GPT-4.1',
    arm,
    status,
    passed,
    total,
    accuracyPct: total > 0 ? Math.round((passed / total) * 10000) / 100 : 0,
    scoringMode,
    partialCredit,
    steps,
    totalSteps: steps,
    stepsDeltaPct: isBase || baseSteps <= 0 ? 0 : Math.round(((steps - baseSteps) / baseSteps) * 10000) / 100,
    compactionTriggered: isBase ? false : triggered,
    compressionRatio: isBase ? null : (triggered ? ratio : null),
    stage2WallMs: isBase || isInline ? null : (triggered ? stage2Ms : null),
    totalCompactionWallMs: isBase || isInline ? null : (triggered ? compMs : null),
    wireInterceptMode: isInline,
    compactionSelfPct: isBase ? null : compSelf,
    R1Pct: r1,
    R2ToR6SteadyPct: r2,
    overallCacheHitPct: inputTokens > 0 ? Math.round((cachedTokens / inputTokens) * 10000) / 100 : 0,
    endToEndWallMs: e2eMs,
    usage: {
      requests,
      input: inputTokens,
      cachedInput: cachedTokens,
      output: outputTokens,
      cacheHitPct: inputTokens > 0 ? Math.round((cachedTokens / inputTokens) * 10000) / 100 : 0,
      usd,
    },
    usd,
    auditRejectCount,
    protocolErrorCount: 0,
    alignedThresholdTokens,
    peakWireInputTokens,
    pluginToolsCalled,
    details: noTriggerDiagnostic ? { noTriggerDiagnostic } : undefined,
    errorCode,
    errorMessage,
  };
}

function buildSampleDataset(manifest) {
  const allRecords = [];
  const addQuad = (benchId, scoringMode, tasks) => {
    for (const t of tasks) {
      for (const arm of ARM_ORDER) {
        const armSpec = t[arm];
        allRecords.push(
          makeTaskRecord({
            benchId,
            taskId: t.taskId,
            arm,
            scoringMode,
            baseSteps: t.uncompressed.steps ?? 8,
            ...armSpec,
          }),
        );
      }
    }
  };

  // B01 LongMemEval (Official, binary, 6 tasks)
  addQuad('B01', 'binary', [
    {
      taskId: 'lme-01',
      uncompressed: { passed: 1, total: 1, r1: 0, r2: 99, e2eMs: 12000, steps: 2, usd: 0.015 },
      'dsh-basic': { passed: 0, total: 1, ratio: 5.1, stage2Ms: 4200, compMs: 4200, e2eMs: 14500, steps: 2, compSelf: 94, r1: 4, r2: 91, usd: 0.011 },
      'plugin-a': { passed: 1, total: 1, ratio: 3.4, stage2Ms: 6800, compMs: 6800, e2eMs: 19500, steps: 3, compSelf: 96, r1: 54, r2: 96, usd: 0.021, pluginToolsCalled: { totalCalls: 1, hits: 1, byTool: { archive_search: 1 } } },
      'plugin-b-inline': { passed: 1, total: 1, ratio: 2.0, e2eMs: 28000, steps: 2, compSelf: 48, r1: 18, r2: 72, usd: 0.029 },
    },
    {
      taskId: 'lme-02',
      uncompressed: { passed: 1, total: 1, r1: 0, r2: 99, e2eMs: 11800, steps: 2, usd: 0.014 },
      'dsh-basic': { passed: 1, total: 1, ratio: 4.9, stage2Ms: 4100, compMs: 4100, e2eMs: 14100, steps: 2, compSelf: 95, r1: 5, r2: 90, usd: 0.010 },
      'plugin-a': { passed: 1, total: 1, ratio: 3.3, stage2Ms: 6500, compMs: 6500, e2eMs: 18800, steps: 2, compSelf: 95, r1: 58, r2: 97, usd: 0.019 },
      'plugin-b-inline': { passed: 0, total: 1, ratio: 2.1, e2eMs: 27400, steps: 2, compSelf: 45, r1: 16, r2: 70, usd: 0.027 },
    },
    ...['lme-03', 'lme-04', 'lme-05'].map((taskId) => ({
      taskId,
      uncompressed: { passed: 1, total: 1, r1: 0, r2: 99, e2eMs: 12100, steps: 2, usd: 0.015 },
      'dsh-basic': { passed: 1, total: 1, ratio: 4.8, stage2Ms: 4300, compMs: 4300, e2eMs: 14200, steps: 2, compSelf: 94, r1: 6, r2: 92, usd: 0.011 },
      'plugin-a': { passed: 1, total: 1, ratio: 3.5, stage2Ms: 6700, compMs: 6700, e2eMs: 19200, steps: 2, compSelf: 96, r1: 56, r2: 96, usd: 0.020 },
      'plugin-b-inline': { passed: 1, total: 1, ratio: 2.0, e2eMs: 28500, steps: 2, compSelf: 50, r1: 20, r2: 74, usd: 0.028 },
    })),
    {
      taskId: 'lme-06',
      uncompressed: { passed: 0, total: 1, r1: 0, r2: 99, e2eMs: 12400, steps: 2, usd: 0.015 },
      'dsh-basic': { passed: 0, total: 1, ratio: 5.0, stage2Ms: 4200, compMs: 4200, e2eMs: 14600, steps: 2, compSelf: 93, r1: 4, r2: 90, usd: 0.011 },
      'plugin-a': { passed: 1, total: 1, ratio: 3.2, stage2Ms: 6900, compMs: 6900, e2eMs: 20100, steps: 3, compSelf: 95, r1: 52, r2: 95, usd: 0.021, pluginToolsCalled: { totalCalls: 1, hits: 1, byTool: { archive_read: 1 } } },
      'plugin-b-inline': { passed: 0, total: 1, ratio: 1.9, e2eMs: 29100, steps: 2, compSelf: 44, r1: 15, r2: 69, usd: 0.028 },
    },
  ]);

  // B02 ComplexIF + Stress (Official+Stress, continuous, 6 tasks)
  addQuad('B02', 'continuous', [1, 2, 3, 4, 5, 6].map((i) => ({
    taskId: `cif-${i}`,
    uncompressed: { passed: 78, total: 100, r1: 92, r2: 96, e2eMs: 56000, steps: 6, usd: 0.028 },
    'dsh-basic': { passed: i <= 4 ? 75 : 70, total: 100, ratio: 4.1, stage2Ms: 18500, compMs: 18500, e2eMs: 64000, steps: 6, compSelf: 96, r1: 12, r2: 88, usd: 0.026 },
    'plugin-a': { passed: i <= 3 ? 88 : 80, total: 100, ratio: 3.2, stage2Ms: 22400, compMs: 22400, e2eMs: 74000, steps: 7, compSelf: 94, r1: 68, r2: 95, usd: 0.039 },
    'plugin-b-inline': { passed: i <= 3 ? 80 : 72, total: 100, ratio: 2.1, e2eMs: 92000, steps: 6, compSelf: 44, r1: 24, r2: 68, usd: 0.052 },
  })));

  // B03 Compact-Bench (Official, continuous, 4 tasks; includes 1 AUDIT_RETRY info record on plugin-a)
  addQuad('B03', 'continuous', [1, 2, 3, 4].map((i) => ({
    taskId: `cb-${i}`,
    uncompressed: { passed: 58, total: 100, r1: 96, r2: 98, e2eMs: 28000, steps: 5, usd: 0.018 },
    'dsh-basic': { passed: 52, total: 100, ratio: 5.4, stage2Ms: 12800, compMs: 12800, e2eMs: 36000, steps: 5, compSelf: 95, r1: 14, r2: 81, usd: 0.020 },
    'plugin-a': { passed: i <= 2 ? 64 : 58, total: 100, ratio: 4.4, stage2Ms: 15200, compMs: 15200, e2eMs: 44000, steps: 6, compSelf: 97, r1: 71, r2: 96, usd: 0.031, auditRejectCount: i === 1 ? 1 : 0 },
    'plugin-b-inline': { passed: 54, total: 100, ratio: 2.5, e2eMs: 59000, steps: 6, compSelf: 51, r1: 25, r2: 75, usd: 0.045 },
  })));

  // B04 CompactionBench Multi-Stage Audit (Synthetic, continuous, 2 tasks -> activates Official-Only sub-tables)
  addQuad('B04', 'continuous', [1, 2].map((i) => ({
    taskId: `cb-stage-${i}`,
    uncompressed: { passed: 95, total: 100, r1: 74, r2: 97, e2eMs: 24000, steps: 4, usd: 0.019 },
    'dsh-basic': { passed: 95, total: 100, ratio: 3.8, stage2Ms: 11200, compMs: 11200, e2eMs: 28000, steps: 4, compSelf: 78, r1: 10, r2: 72, usd: 0.016 },
    'plugin-a': { passed: 95, total: 100, ratio: 3.3, stage2Ms: 16400, compMs: 16400, e2eMs: 36000, steps: 4, compSelf: 62, r1: 42, r2: 84, usd: 0.025 },
    'plugin-b-inline': { passed: 90, total: 100, ratio: 1.8, e2eMs: 52000, steps: 4, compSelf: 42, r1: 28, r2: 60, usd: 0.034 },
  })));

  // B05 Terminal-Bench (Official, Floor 0%, 3 tasks; dsh-basic has 1 threshold failure -> drops Mean Completion %)
  addQuad('B05', 'binary', [
    {
      taskId: 'tb-1',
      uncompressed: { passed: 0, total: 1, r1: 97, r2: 99, e2eMs: 190000, steps: 18, usd: 0.085, partialCredit: { passed: 6, total: 10, pct: 60 } },
      'dsh-basic': { passed: 0, total: 1, status: 'failed', triggered: false, e2eMs: 240000, steps: 19, usd: 0.062, errorCode: 'COMPACTION_CAPACITY_BLOCKED', errorMessage: 'compaction still above threshold after 3 compaction attempts' },
      'plugin-a': { passed: 1, total: 1, ratio: 3.4, stage2Ms: 42000, compMs: 43500, e2eMs: 235000, steps: 20, compSelf: 74, r1: 68, r2: 91, usd: 0.115, partialCredit: { passed: 10, total: 10, pct: 100 } },
      'plugin-b-inline': { passed: 0, total: 1, ratio: 2.3, e2eMs: 340000, steps: 21, compSelf: 61, r1: 36, r2: 67, usd: 0.165, partialCredit: { passed: 7, total: 10, pct: 70 } },
    },
    {
      taskId: 'tb-2',
      uncompressed: { passed: 0, total: 1, r1: 97, r2: 99, e2eMs: 180000, steps: 16, usd: 0.080, partialCredit: { passed: 5, total: 10, pct: 50 } },
      'dsh-basic': { passed: 0, total: 1, ratio: 4.3, stage2Ms: 29000, compMs: 29200, e2eMs: 220000, steps: 16, compSelf: 95, r1: 11, r2: 88, usd: 0.060, partialCredit: { passed: 4, total: 10, pct: 40 } },
      'plugin-a': { passed: 0, total: 1, ratio: 3.2, stage2Ms: 39000, compMs: 40100, e2eMs: 210000, steps: 17, compSelf: 72, r1: 66, r2: 89, usd: 0.108, partialCredit: { passed: 6, total: 10, pct: 60 } },
      'plugin-b-inline': { passed: 0, total: 1, ratio: 2.2, e2eMs: 315000, steps: 18, compSelf: 58, r1: 32, r2: 65, usd: 0.155, partialCredit: { passed: 5, total: 10, pct: 50 } },
    },
    {
      taskId: 'tb-3',
      uncompressed: { passed: 0, total: 1, r1: 98, r2: 99, e2eMs: 175000, steps: 15, usd: 0.078, partialCredit: { passed: 6, total: 10, pct: 60 } },
      'dsh-basic': { passed: 0, total: 1, ratio: 4.1, stage2Ms: 28000, compMs: 28400, e2eMs: 212000, steps: 15, compSelf: 94, r1: 10, r2: 86, usd: 0.058, partialCredit: { passed: 5, total: 10, pct: 50 } },
      'plugin-a': { passed: 0, total: 1, ratio: 3.3, stage2Ms: 38000, compMs: 38800, e2eMs: 205000, steps: 16, compSelf: 70, r1: 64, r2: 88, usd: 0.104, partialCredit: { passed: 7, total: 10, pct: 70 } },
      'plugin-b-inline': { passed: 0, total: 1, ratio: 2.1, e2eMs: 305000, steps: 17, compSelf: 57, r1: 31, r2: 64, usd: 0.148, partialCredit: { passed: 5, total: 10, pct: 50 } },
    },
  ]);

  // B06 SWE-bench Verified (Official, binary, 4 tasks; 50% baseline)
  addQuad('B06', 'binary', [
    {
      taskId: 'swe-1',
      uncompressed: { passed: 1, total: 1, r1: 95, r2: 99, e2eMs: 140000, steps: 20, usd: 0.072, partialCredit: { passed: 10, total: 10, pct: 100 } },
      'dsh-basic': { passed: 1, total: 1, ratio: 4.0, stage2Ms: 21000, compMs: 21200, e2eMs: 152000, steps: 20, compSelf: 96, r1: 22, r2: 89, usd: 0.068, partialCredit: { passed: 10, total: 10, pct: 100 } },
      'plugin-a': { passed: 1, total: 1, ratio: 2.9, stage2Ms: 29500, compMs: 29800, e2eMs: 148000, steps: 21, compSelf: 62, r1: 59, r2: 92, usd: 0.095, partialCredit: { passed: 10, total: 10, pct: 100 } },
      'plugin-b-inline': { passed: 1, total: 1, ratio: 2.4, e2eMs: 235000, steps: 22, compSelf: 55, r1: 38, r2: 80, usd: 0.130, partialCredit: { passed: 10, total: 10, pct: 100 } },
    },
    {
      taskId: 'swe-2',
      uncompressed: { passed: 1, total: 1, r1: 95, r2: 99, e2eMs: 138000, steps: 19, usd: 0.070, partialCredit: { passed: 10, total: 10, pct: 100 } },
      'dsh-basic': { passed: 0, total: 1, ratio: 4.1, stage2Ms: 21500, compMs: 21700, e2eMs: 154000, steps: 21, compSelf: 96, r1: 20, r2: 88, usd: 0.069, partialCredit: { passed: 8, total: 10, pct: 80 } },
      'plugin-a': { passed: 1, total: 1, ratio: 3.0, stage2Ms: 28800, compMs: 29100, e2eMs: 146000, steps: 20, compSelf: 64, r1: 61, r2: 93, usd: 0.092, partialCredit: { passed: 10, total: 10, pct: 100 } },
      'plugin-b-inline': { passed: 0, total: 1, ratio: 2.3, e2eMs: 242000, steps: 23, compSelf: 52, r1: 35, r2: 78, usd: 0.134, partialCredit: { passed: 7, total: 10, pct: 70 } },
    },
    {
      taskId: 'swe-3',
      uncompressed: { passed: 0, total: 1, r1: 94, r2: 99, e2eMs: 142000, steps: 22, usd: 0.074, partialCredit: { passed: 7, total: 10, pct: 70 } },
      'dsh-basic': { passed: 0, total: 1, ratio: 4.2, stage2Ms: 22000, compMs: 22200, e2eMs: 158000, steps: 22, compSelf: 95, r1: 21, r2: 87, usd: 0.071, partialCredit: { passed: 6, total: 10, pct: 60 } },
      'plugin-a': { passed: 1, total: 1, ratio: 2.8, stage2Ms: 31000, compMs: 31400, e2eMs: 150000, steps: 22, compSelf: 65, r1: 58, r2: 91, usd: 0.098, partialCredit: { passed: 10, total: 10, pct: 100 } },
      'plugin-b-inline': { passed: 1, total: 1, ratio: 2.5, e2eMs: 248000, steps: 24, compSelf: 54, r1: 39, r2: 79, usd: 0.138, partialCredit: { passed: 10, total: 10, pct: 100 } },
    },
    {
      taskId: 'swe-4',
      uncompressed: { passed: 0, total: 1, r1: 95, r2: 99, e2eMs: 136000, steps: 20, usd: 0.071, partialCredit: { passed: 6, total: 10, pct: 60 } },
      'dsh-basic': { passed: 0, total: 1, ratio: 3.9, stage2Ms: 20500, compMs: 20800, e2eMs: 149000, steps: 20, compSelf: 94, r1: 19, r2: 86, usd: 0.067, partialCredit: { passed: 6, total: 10, pct: 60 } },
      'plugin-a': { passed: 0, total: 1, ratio: 2.9, stage2Ms: 29200, compMs: 29500, e2eMs: 144000, steps: 21, compSelf: 61, r1: 57, r2: 90, usd: 0.090, partialCredit: { passed: 8, total: 10, pct: 80 } },
      'plugin-b-inline': { passed: 0, total: 1, ratio: 2.2, e2eMs: 230000, steps: 22, compSelf: 50, r1: 34, r2: 76, usd: 0.128, partialCredit: { passed: 6, total: 10, pct: 60 } },
    },
  ]);

  // B07 Multi-SWE-bench Mini (Official, binary, 4 tasks)
  addQuad('B07', 'binary', [1, 2, 3, 4].map((i) => ({
    taskId: `mswe-${i}`,
    uncompressed: { passed: i <= 3 ? 1 : 0, total: 1, r1: 93, r2: 99, e2eMs: 165000, steps: 24, usd: 0.088, partialCredit: { passed: i <= 3 ? 10 : 5, total: 10, pct: i <= 3 ? 100 : 50 } },
    'dsh-basic': { passed: i <= 2 ? 1 : 0, total: 1, ratio: 3.6, stage2Ms: 17500, compMs: 17600, e2eMs: 158000, steps: 24, compSelf: 95, r1: 18, r2: 88, usd: 0.074, partialCredit: { passed: i <= 2 ? 10 : 5, total: 10, pct: i <= 2 ? 100 : 50 } },
    'plugin-a': { passed: i <= 3 ? 1 : 0, total: 1, ratio: 2.7, stage2Ms: 19200, compMs: 19500, e2eMs: 172000, steps: 26, compSelf: 64, r1: 55, r2: 91, usd: 0.098, partialCredit: { passed: i <= 3 ? 10 : 6, total: 10, pct: i <= 3 ? 100 : 60 } },
    'plugin-b-inline': { passed: i <= 2 ? 1 : 0, total: 1, ratio: 2.2, e2eMs: 275000, steps: 28, compSelf: 51, r1: 34, r2: 74, usd: 0.145, partialCredit: { passed: i <= 2 ? 10 : 5, total: 10, pct: i <= 2 ? 100 : 50 } },
  })));

  // B08 SWE-bench Pro (Official, binary, 3 tasks)
  addQuad('B08', 'binary', [1, 2, 3].map((i) => ({
    taskId: `swep-${i}`,
    uncompressed: { passed: i <= 2 ? 1 : 0, total: 1, r1: 92, r2: 99, e2eMs: 72000, steps: 14, usd: 0.048, partialCredit: { passed: i <= 2 ? 10 : 6, total: 10, pct: i <= 2 ? 100 : 60 } },
    'dsh-basic': { passed: i === 1 ? 1 : 0, total: 1, ratio: 3.2, stage2Ms: 6800, compMs: 6900, e2eMs: 76000, steps: 14, compSelf: 96, r1: 24, r2: 90, usd: 0.042, partialCredit: { passed: i === 1 ? 10 : 6, total: 10, pct: i === 1 ? 100 : 60 } },
    'plugin-a': { passed: i <= 2 ? 1 : 0, total: 1, ratio: 2.8, stage2Ms: 8400, compMs: 8600, e2eMs: 84000, steps: 15, compSelf: 67, r1: 58, r2: 92, usd: 0.059, partialCredit: { passed: i <= 2 ? 10 : 7, total: 10, pct: i <= 2 ? 100 : 70 } },
    'plugin-b-inline': { passed: i <= 2 ? 1 : 0, total: 1, ratio: 2.0, e2eMs: 132000, steps: 16, compSelf: 49, r1: 31, r2: 73, usd: 0.092, partialCredit: { passed: i <= 2 ? 10 : 6, total: 10, pct: i <= 2 ? 100 : 60 } },
  })));

  // B09 AppWorld (Official, binary, 4 tasks; 1 NO_TRIGGER_DRIFT warning on plugin-b-inline)
  addQuad('B09', 'binary', [1, 2, 3, 4].map((i) => ({
    taskId: `aw-${i}`,
    uncompressed: { passed: i <= 2 ? 1 : 0, total: 1, r1: 91, r2: 99, e2eMs: 38000, steps: 11, usd: 0.036, partialCredit: { passed: i <= 2 ? 10 : 4, total: 10, pct: i <= 2 ? 100 : 40 } },
    'dsh-basic': { passed: i <= 2 ? 1 : 0, total: 1, ratio: 4.7, stage2Ms: 5400, compMs: 5500, e2eMs: 42000, steps: 12, compSelf: 97, r1: 42, r2: 91, usd: 0.025, partialCredit: { passed: i <= 2 ? 10 : 5, total: 10, pct: i <= 2 ? 100 : 50 } },
    'plugin-a': { passed: i <= 3 ? 1 : 0, total: 1, ratio: 5.2, stage2Ms: 12200, compMs: 12400, e2eMs: 49000, steps: 13, compSelf: 81, r1: 66, r2: 94, usd: 0.034, partialCredit: { passed: i <= 3 ? 10 : 6, total: 10, pct: i <= 3 ? 100 : 60 } },
    'plugin-b-inline': i === 4
      ? {
          passed: 0,
          total: 1,
          triggered: false,
          e2eMs: 41000,
          steps: 10,
          r1: 88,
          r2: 95,
          usd: 0.044,
          alignedThresholdTokens: 16000,
          peakWireInputTokens: 25400,
          noTriggerDiagnostic: { peakWireInputTokens: 25400, alignedThresholdTokens: 16000 },
          partialCredit: { passed: 4, total: 10, pct: 40 },
        }
      : {
          passed: i <= 2 ? 1 : 0,
          total: 1,
          ratio: 2.1,
          e2eMs: 68000,
          steps: 12,
          compSelf: 53,
          r1: 35,
          r2: 75,
          usd: 0.056,
          partialCredit: { passed: i <= 2 ? 10 : 4, total: 10, pct: i <= 2 ? 100 : 40 },
        },
  })));

  // B10 tau2-bench (Official, binary, 4 tasks)
  addQuad('B10', 'binary', [1, 2, 3, 4].map((i) => ({
    taskId: `tau-${i}`,
    uncompressed: { passed: i <= 3 ? 1 : 0, total: 1, r1: 98, r2: 99, e2eMs: 17000, steps: 10, usd: 0.022 },
    'dsh-basic': { passed: i <= 2 ? 1 : 0, total: 1, ratio: 3.1, stage2Ms: 7400, compMs: 7500, e2eMs: 21000, steps: 10, compSelf: 97, r1: 68, r2: 96, usd: 0.029 },
    'plugin-a': { passed: i <= 3 ? 1 : 0, total: 1, ratio: 2.6, stage2Ms: 14100, compMs: 14300, e2eMs: 28000, steps: 11, compSelf: 96, r1: 79, r2: 97, usd: 0.042 },
    'plugin-b-inline': { passed: i <= 3 ? 1 : 0, total: 1, ratio: 1.7, e2eMs: 39000, steps: 12, compSelf: 56, r1: 48, r2: 82, usd: 0.068 },
  })));

  // B11 LoCoMo (Official, binary, 4 tasks)
  addQuad('B11', 'binary', [1, 2, 3, 4].map((i) => ({
    taskId: `locomo-${i}`,
    uncompressed: { passed: i <= 3 ? 1 : 0, total: 1, r1: 96, r2: 98, e2eMs: 13000, steps: 3, usd: 0.014 },
    'dsh-basic': { passed: i <= 2 ? 1 : 0, total: 1, ratio: 4.5, stage2Ms: 4200, compMs: 4250, e2eMs: 15500, steps: 3, compSelf: 95, r1: 12, r2: 91, usd: 0.010 },
    'plugin-a': { passed: i <= 3 ? 1 : 0, total: 1, ratio: 3.3, stage2Ms: 6500, compMs: 6600, e2eMs: 19000, steps: 4, compSelf: 96, r1: 60, r2: 96, usd: 0.018 },
    'plugin-b-inline': { passed: i <= 2 ? 1 : 0, total: 1, ratio: 2.0, e2eMs: 28500, steps: 4, compSelf: 49, r1: 22, r2: 74, usd: 0.026 },
  })));

  // B12 Ornn8 Companion Memory (Official, continuous, 4 tasks)
  addQuad('B12', 'continuous', [1, 2, 3, 4].map((i) => ({
    taskId: `ornn8-${i}`,
    uncompressed: { passed: 90, total: 100, r1: 96, r2: 98, e2eMs: 14500, steps: 3, usd: 0.013 },
    'dsh-basic': { passed: i <= 2 ? 60 : 40, total: 100, ratio: 4.2, stage2Ms: 4000, compMs: 4050, e2eMs: 17000, steps: 3, compSelf: 94, r1: 15, r2: 92, usd: 0.009 },
    'plugin-a': { passed: i <= 3 ? 85 : 70, total: 100, ratio: 3.1, stage2Ms: 6400, compMs: 6500, e2eMs: 20500, steps: 4, compSelf: 96, r1: 64, r2: 96, usd: 0.017 },
    'plugin-b-inline': { passed: 65, total: 100, ratio: 2.1, e2eMs: 29500, steps: 4, compSelf: 52, r1: 26, r2: 76, usd: 0.025 },
  })));

  // B13 OpenAI MRCR (Official, continuous, 4 tasks)
  addQuad('B13', 'continuous', [1, 2, 3, 4].map((i) => ({
    taskId: `mrcr-${i}`,
    uncompressed: { passed: 92, total: 100, r1: 95, r2: 98, e2eMs: 15500, steps: 2, usd: 0.016 },
    'dsh-basic': { passed: i === 1 ? 50 : 25, total: 100, ratio: 4.7, stage2Ms: 4800, compMs: 4850, e2eMs: 18500, steps: 2, compSelf: 93, r1: 10, r2: 89, usd: 0.011 },
    'plugin-a': { passed: i <= 3 ? 80 : 60, total: 100, ratio: 3.2, stage2Ms: 7100, compMs: 7200, e2eMs: 22000, steps: 3, compSelf: 96, r1: 58, r2: 96, usd: 0.021 },
    'plugin-b-inline': { passed: 48, total: 100, ratio: 2.0, e2eMs: 32000, steps: 3, compSelf: 48, r1: 20, r2: 72, usd: 0.031 },
  })));

  // B14 MemoryAgentBench (Official, binary, 4 tasks)
  addQuad('B14', 'binary', [1, 2, 3, 4].map((i) => ({
    taskId: `mab-${i}`,
    uncompressed: { passed: i <= 3 ? 1 : 0, total: 1, r1: 96, r2: 98, e2eMs: 16500, steps: 3, usd: 0.018 },
    'dsh-basic': { passed: i <= 2 ? 1 : 0, total: 1, ratio: 4.1, stage2Ms: 5200, compMs: 5280, e2eMs: 19500, steps: 3, compSelf: 94, r1: 14, r2: 91, usd: 0.012 },
    'plugin-a': { passed: i <= 3 ? 1 : 0, total: 1, ratio: 3.0, stage2Ms: 7600, compMs: 7700, e2eMs: 23500, steps: 4, compSelf: 96, r1: 62, r2: 96, usd: 0.022 },
    'plugin-b-inline': { passed: i <= 2 ? 1 : 0, total: 1, ratio: 2.1, e2eMs: 33500, steps: 4, compSelf: 51, r1: 24, r2: 75, usd: 0.033 },
  })));

  const byBench = {};
  const benchmarks = {};
  const samplingMap = {};
  for (const r of allRecords) {
    (byBench[r.benchId] ??= []).push(r);
  }
  for (const [bid, recs] of Object.entries(byBench)) {
    const meta = manifest.benchmarks[bid];
    const summary = summarizeBenchmarkRecords(bid, recs, {
      name: meta?.name ?? bid,
      origin: meta?.origin,
      armOrder: ARM_ORDER,
      wireInterceptArms: ['plugin-b-inline'],
    });
    const taskIds = [...new Set(recs.map((x) => x.taskId))];
    samplingMap[bid] = { benchId: bid, mode: 'curated', seed: null, taskIds };
    summary.samplingMeta = samplingMap[bid];
    benchmarks[bid] = summary;
  }

  let totalRequests = 0;
  let inputTokens = 0;
  let cachedInputTokens = 0;
  let outputTokens = 0;
  let globalUsd = 0;
  for (const r of allRecords) {
    totalRequests += r.usage.requests;
    inputTokens += r.usage.input;
    cachedInputTokens += r.usage.cachedInput;
    outputTokens += r.usage.output;
    globalUsd += r.usd;
  }
  globalUsd = Math.round(globalUsd * 10000) / 10000;

  const billingSummary = {
    totals: {
      totalRequests,
      inputTokens,
      cachedInputTokens,
      outputTokens,
      globalUsd,
      priced: true,
      byModel: {
        'gpt-4.1': {
          requests: totalRequests,
          inputTokens,
          cachedInputTokens,
          outputTokens,
          usd: globalUsd,
        },
      },
    },
  };

  return { benchmarks, samplingMap, billingSummary };
}

function main() {
  const manifest = loadCuratedManifest();
  const { benchmarks, samplingMap, billingSummary } = buildSampleDataset(manifest);
  const baseRunConfig = {
    profile: 'b01-b14',
    noDsh: false,
    reasoningEffort: 'high',
    concurrency: 2,
    sampling: { mode: 'curated' },
    arms: [
      { id: 'uncompressed', adapter: 'uncompressed' },
      { id: 'dsh-basic', adapter: 'dsh-basic' },
      { id: 'plugin-a', adapter: 'dsh-plugin', entry: './examples/plugins/plugin-a' },
      { id: 'plugin-b-inline', adapter: 'dsh-plugin', entry: './examples/plugins/plugin-b-inline' },
    ],
    models: [{ id: 'gpt-4.1', label: 'GPT-4.1', model: 'gpt-4.1', contextWindow: 200000, pricing: { inputPer1M: 2, cachedPer1M: 0.5, outputPer1M: 8 } }],
  };

  const enDir = path.join(REPO_ROOT, 'examples', 'sample-report', 'en');
  const zhDir = path.join(REPO_ROOT, 'examples', 'sample-report', 'zh');

  const outEn = generateReport({
    outDir: enDir,
    benchmarks,
    runConfig: { ...baseRunConfig, lang: 'en' },
    billingSummary,
    samplingMap,
    noDsh: false,
    charts: true,
    lang: 'en',
    title: 'Agent Compaction Benchmark Sample Report (B01–B14)',
  });

  const outZh = generateReport({
    outDir: zhDir,
    benchmarks,
    runConfig: { ...baseRunConfig, lang: 'zh' },
    billingSummary,
    samplingMap,
    noDsh: false,
    charts: true,
    lang: 'zh',
    title: 'Agent 上下文压缩评测示例报告（B01–B14）',
  });

  console.log(`[SAMPLE OK] EN: ${outEn.reportMdPath} | ${outEn.reportHtmlPath}`);
  console.log(`[SAMPLE OK] ZH: ${outZh.reportMdPath} | ${outZh.reportHtmlPath}`);
}

main();
