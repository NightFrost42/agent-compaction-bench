#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { aggregateBillingEvents, readBillingEvents } from '../lib/billing.mjs';
import {
  BENCHMARKS_ROOT,
  loadCuratedManifest,
  resolveBenchmarkConfig,
} from '../lib/config.mjs';
import { selectTaskIds } from '../lib/sampling.mjs';
import { runConcurrentJobs } from '../lib/scheduler.mjs';
import { loadBenchRecords, loadCompletedKeys } from '../lib/session-runner.mjs';

const HERE = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const REPO_ROOT = path.resolve(HERE, '..');
const WORKERS_DIR = path.join(REPO_ROOT, 'workers');

const WORKER_FILE_MAP = {
  P0: 'smoke.mjs',
  B01: 'b01.mjs',
  B02: 'b02.mjs',
  B03: 'b03.mjs',
  B04: 'b04.mjs',
  B05: 'b05.mjs',
  B06: 'b06.mjs',
  B07: 'b07.mjs',
  B08: 'b08.mjs',
  B09: 'b09.mjs',
  B10: 'b10.mjs',
  B11: 'b11.mjs',
  B12: 'b12.mjs',
  B13: 'b13.mjs',
  B14: 'b14.mjs',
};

const DATASET_CANDIDATES = {
  B01: { files: ['b01_longmemeval.json', 'longmemeval_s_cleaned.json'], idField: 'question_id' },
  B02: { files: ['b02_complexif.json', 'sorted_dialogue450.json'], idField: 'main_id' },
  B03: { files: ['b03_compact_bench.json', 'compact_bench_sessions.jsonl', 'compact-bench/e2/sessions.jsonl'], idField: 'sample_id' },
  B05: { files: ['b05_terminal_bench.json', 'terminal_bench.json'], idField: 'task_id' },
  B06: { files: ['b06_swebench_verified.json', 'swebench_verified.json'], idField: 'instance_id' },
  B07: { files: ['b07_multi_swebench_mini.json', 'multi_swebench_mini.json'], idField: 'instance_id' },
  B08: { files: ['b08_swebench_pro.json', 'swebench_pro.json'], idField: 'instance_id' },
  B11: { files: ['b11_locomo.json'], idField: 'id' },
  B12: { files: ['b12_ornn8_rp.json'], idField: 'id' },
  B13: { files: ['b13_mrcr.json'], idField: 'id' },
  B14: { files: ['b14_memory_agent_bench.json'], idField: 'id' },
};

function readCachedPoolIds(benchId, runConfig, manifest) {
  const bMeta = manifest.benchmarks[benchId];
  if (!bMeta) throw new Error(`Unknown benchmark ${benchId}`);
  if (benchId === 'P0' || benchId === 'B04' || benchId === 'B09' || benchId === 'B10') {
    return bMeta.curatedTaskIds ?? [];
  }
  const spec = DATASET_CANDIDATES[benchId];
  if (!spec) return bMeta.curatedTaskIds ?? [];
  const roots = [path.join(runConfig.cacheDir, 'datasets'), runConfig.cacheDir];
  for (const rel of spec.files) {
    for (const root of roots) {
      const p = path.join(root, rel);
      if (!fs.existsSync(p)) continue;
      if (p.endsWith('.jsonl')) {
        const ids = [];
        for (const line of fs.readFileSync(p, 'utf8').split(/\r?\n/)) {
          if (!line.trim()) continue;
          try {
            const obj = JSON.parse(line);
            if (obj[spec.idField] !== undefined) ids.push(String(obj[spec.idField]));
          } catch {}
        }
        if (ids.length > 0) return ids;
      } else {
        const raw = JSON.parse(fs.readFileSync(p, 'utf8'));
        const arr = Array.isArray(raw) ? raw : Array.isArray(raw?.items) ? raw.items : [];
        const ids = arr.map((x) => x[spec.idField]).filter((v) => v !== undefined).map(String);
        if (ids.length > 0) return ids;
      }
    }
  }
  return bMeta.curatedTaskIds ?? [];
}

function parseCli(argv = process.argv.slice(2)) {
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const k = a.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        flags[k] = next;
        i += 1;
      } else {
        flags[k] = true;
      }
    }
  }
  return flags;
}

/**
 * Deterministically classify task discrimination between `uncompressed` and extreme-amnesia `head-drop`.
 */
export function classifyDiscriminationTask({ uncompressed, headDrop }) {
  if (!headDrop || headDrop.status !== 'completed') {
    return headDrop && !headDrop.compactionTriggered ? 'NO_TRIG' : 'INCOMPLETE';
  }
  if (!headDrop.compactionTriggered) {
    return 'NO_TRIG';
  }
  if (!uncompressed || uncompressed.status !== 'completed') {
    return 'INCOMPLETE';
  }
  const uAcc = Number(uncompressed.accuracyPct ?? 0);
  const hAcc = Number(headDrop.accuracyPct ?? 0);
  if (uAcc === 0) {
    return 'DEAD_TASK';
  }
  const gap = uAcc - hAcc;
  if (hAcc >= 70 && gap < 15) {
    return 'LEAK_SUSPECT';
  }
  if (uAcc >= 60 && gap >= 25) {
    return 'GOOD_SIGNAL';
  }
  return 'WEAK_SIGNAL';
}

export function summarizeCalibrationRecords(records, billingSummary = null) {
  const byBenchModel = new Map();
  for (const r of records) {
    const key = `${r.benchId}::${r.modelId ?? r.model}`;
    if (!byBenchModel.has(key)) {
      byBenchModel.set(key, { benchId: r.benchId, modelId: r.modelId ?? r.model, byTask: new Map() });
    }
    const bucket = byBenchModel.get(key);
    const tKey = String(r.taskId);
    if (!bucket.byTask.has(tKey)) bucket.byTask.set(tKey, {});
    bucket.byTask.get(tKey)[r.arm] = r;
  }

  const rows = [];
  const counts = { GOOD_SIGNAL: 0, LEAK_SUSPECT: 0, DEAD_TASK: 0, NO_TRIG: 0, WEAK_SIGNAL: 0, INCOMPLETE: 0 };
  let headDropTotal = 0;
  let headDropTriggered = 0;

  for (const bucket of byBenchModel.values()) {
    for (const [taskId, arms] of bucket.byTask.entries()) {
      const uncompressed = arms.uncompressed ?? null;
      const headDrop = arms['head-drop'] ?? null;
      if (headDrop) {
        headDropTotal += 1;
        if (headDrop.compactionTriggered) headDropTriggered += 1;
      }
      const label = classifyDiscriminationTask({ uncompressed, headDrop });
      counts[label] = (counts[label] ?? 0) + 1;
      const uAcc = uncompressed?.status === 'completed' ? Number(uncompressed.accuracyPct ?? 0) : null;
      const hAcc = headDrop?.status === 'completed' ? Number(headDrop.accuracyPct ?? 0) : null;
      rows.push({
        benchId: bucket.benchId,
        modelId: bucket.modelId,
        taskId,
        uncompressedAccPct: uAcc,
        headDropAccPct: hAcc,
        gapPp: uAcc !== null && hAcc !== null ? Math.round((uAcc - hAcc) * 100) / 100 : null,
        headDropTriggered: Boolean(headDrop?.compactionTriggered),
        headDropPeakMeter: headDrop?.peakMeterTokens ?? null,
        headDropPeakWire: headDrop?.peakWireInputTokens ?? null,
        headDropRatio: headDrop?.compressionRatio ?? null,
        label,
        uncStatus: uncompressed?.status ?? 'missing',
        hdStatus: headDrop?.status ?? 'missing',
      });
    }
  }

  rows.sort((a, b) => a.benchId.localeCompare(b.benchId) || a.taskId.localeCompare(b.taskId));
  return {
    generatedAt: new Date().toISOString(),
    rows,
    counts,
    headDropTotal,
    headDropTriggered,
    headDropTriggerPct: headDropTotal > 0 ? Math.round((headDropTriggered / headDropTotal) * 10000) / 100 : 0,
    leakSuspectCount: counts.LEAK_SUSPECT,
    noTrigCount: counts.NO_TRIG,
    billing: billingSummary,
  };
}

export function renderCalibrationMarkdown(summary) {
  const lines = [];
  lines.push('# Anti-Leakage & Compression Sensitivity Calibration (`uncompressed` vs `head-drop`)');
  lines.push('');
  lines.push(`- **Generated**: ${summary.generatedAt}`);
  lines.push(`- **Head-Drop Trigger Rate**: ${summary.headDropTriggered}/${summary.headDropTotal} (${summary.headDropTriggerPct}%)`);
  lines.push(
    `- **Labels**: GOOD_SIGNAL=${summary.counts.GOOD_SIGNAL}, LEAK_SUSPECT=${summary.counts.LEAK_SUSPECT}, DEAD_TASK=${summary.counts.DEAD_TASK}, NO_TRIG=${summary.counts.NO_TRIG}, WEAK_SIGNAL=${summary.counts.WEAK_SIGNAL}, INCOMPLETE=${summary.counts.INCOMPLETE}`,
  );
  if (summary.billing) {
    lines.push(
      `- **Total USD Spent**: $${Number(summary.billing.globalUsd ?? 0).toFixed(4)} (${summary.billing.totalRequests ?? 0} requests)`,
    );
  }
  lines.push('');
  lines.push('| Bench | Task ID | Model | Uncompressed % | Head-Drop % | Gap (pp) | HD Trigger | HD Peak Meter | Label |');
  lines.push('|---|---|---|---:|---:|---:|:---:|---:|:---:|');
  for (const r of summary.rows) {
    lines.push(
      `| ${r.benchId} | \`${r.taskId}\` | \`${r.modelId}\` | ${r.uncompressedAccPct ?? r.uncStatus} | ${r.headDropAccPct ?? r.hdStatus} | ${r.gapPp ?? '—'} | ${r.headDropTriggered ? 'YES' : 'NO'} | ${r.headDropPeakMeter ?? '—'} | **${r.label}** |`,
    );
  }
  lines.push('');
  return lines.join('\n');
}

async function main() {
  const flags = parseCli();
  if (flags.help || flags.h) {
    console.log(
      'Usage: node scripts/calibrate-discrimination.mjs [--config <path>] [--benchmarks P0,B02,B03,B04,B10] [--limit 2] [--model <id>] [--budget-usd 1.5] [--concurrency 2] [--out-dir runs/calibration] [--resume]',
    );
    return;
  }

  const manifest = loadCuratedManifest();
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const outDir = path.resolve(String(flags['out-dir'] ?? path.join(BENCHMARKS_ROOT, 'runs', `calibration-${stamp}`)));
  const effFlags = {
    ...flags,
    benchmarks: flags.benchmarks ?? 'P0,B02,B03,B04,B10',
    limit: flags.limit ?? '2',
    concurrency: flags.concurrency ?? '2',
    'budget-usd': flags['budget-usd'] ?? '1.5',
    'out-dir': outDir,
    arms: 'uncompressed,head-drop',
  };

  const runConfig = resolveBenchmarkConfig(effFlags, manifest);
  if (flags.model && flags.config) {
    const wanted = new Set(String(flags.model).split(',').map((s) => s.trim()).filter(Boolean));
    const filtered = runConfig.models.filter((m) => wanted.has(m.id) || wanted.has(m.model));
    if (filtered.length > 0) runConfig.models = filtered;
  }
  if (runConfig.models.length === 0) {
    throw new Error('No models configured. Pass --config <file> or --model <slug>.');
  }
  runConfig.arms = [
    { id: 'uncompressed', adapter: 'uncompressed' },
    { id: 'head-drop', adapter: 'head-drop' },
  ];
  runConfig.outDir = outDir;

  fs.mkdirSync(outDir, { recursive: true });
  const configFilePath = path.join(outDir, 'resolved-config.json');
  fs.writeFileSync(configFilePath, JSON.stringify(runConfig, null, 2) + '\n', 'utf8');

  const resultsDir = path.join(outDir, 'results');
  const completedKeys = new Set();
  if (flags.resume) {
    for (const bid of runConfig.benchmarks) {
      const done = loadCompletedKeys(resultsDir, bid);
      for (const k of done.keys()) completedKeys.add(`${bid}::${k}`);
    }
  }

  const singleTrial = Boolean(flags['single-trial']);
  const jobs = [];
  for (const bid of runConfig.benchmarks) {
    const poolIds = readCachedPoolIds(bid, runConfig, manifest);
    const { taskIds } = selectTaskIds({
      benchId: bid,
      poolIds,
      mode: runConfig.sampling.mode,
      seed: runConfig.sampling.seed,
      limit: runConfig.sampling.limit,
      benchLimits: runConfig.sampling.benchLimits ?? null,
      customTasks: runConfig.sampling.customTasks,
      manifest,
      profile: runConfig.profile,
    });
    const workerPath = path.join(WORKERS_DIR, WORKER_FILE_MAP[bid]);
    const kTrials = singleTrial ? 1 : Number(manifest.benchmarks[bid]?.kTrials ?? 1);
    for (const taskId of taskIds) {
      for (let trial = 1; trial <= kTrials; trial++) {
        const effTaskId = kTrials > 1 ? `${taskId}_t${trial}` : taskId;
        for (const armSpec of runConfig.arms) {
          for (const modelSpec of runConfig.models) {
            const key = `${bid}::${effTaskId}::${modelSpec.id}::${armSpec.id}`;
            if (completedKeys.has(key)) continue;
            jobs.push({
              benchId: bid,
              taskId,
              completedLookupId: effTaskId,
              modelSpec,
              armName: armSpec.id,
              armSpec,
              workerPath,
              extraArgs: kTrials > 1 ? ['--trial', String(trial)] : [],
            });
          }
        }
      }
    }
  }

  console.log(
    `[CALIBRATE] outDir=${outDir} | benchmarks=${runConfig.benchmarks.join(',')} | ` +
      `models=${runConfig.models.map((m) => m.id).join(',')} | jobs=${jobs.length} | budget=$${runConfig.budget?.totalUsd ?? 'none'}`,
  );

  await runConcurrentJobs({ runConfig, configFilePath, jobs, completedKeys });

  const allRecords = [];
  for (const bid of runConfig.benchmarks) {
    allRecords.push(...loadBenchRecords(resultsDir, bid));
  }
  const billingSummary = aggregateBillingEvents(readBillingEvents(outDir));
  const summary = summarizeCalibrationRecords(allRecords, billingSummary);
  const md = renderCalibrationMarkdown(summary);

  fs.writeFileSync(path.join(outDir, 'calibration.json'), JSON.stringify(summary, null, 2) + '\n', 'utf8');
  fs.writeFileSync(path.join(outDir, 'calibration.md'), md, 'utf8');
  console.log('\n' + md);
}

const isEntrypoint = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isEntrypoint) {
  main().catch((err) => {
    console.error('[CALIBRATE FATAL]', err?.stack || err?.message || err);
    process.exit(1);
  });
}
