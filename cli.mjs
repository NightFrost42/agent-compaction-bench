#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { aggregateBillingEvents, billingEvents, materializeBilling } from './lib/billing.mjs';
import {
  BENCHMARKS_ROOT,
  loadCuratedManifest,
  parseWeightsSpec,
  resolveBenchmarkConfig,
  resolveHostModules,
  tryResolveHostModules,
} from './lib/config.mjs';
import { formatDoctorReport, runDoctor } from './lib/doctor.mjs';
import { parseChainTaskId } from './lib/dataset-utils.mjs';
import { datasetIndex, selectIndexRows } from './lib/dataset-index.mjs';
import { atomicWriteFileSync } from './lib/file-lock.mjs';
import { runInit } from './lib/init.mjs';
import { generateReport } from './lib/report.mjs';
import { buildPreflightPlan, formatPreflightPlan } from './lib/preflight.mjs';
import { selectTaskIds } from './lib/sampling.mjs';
import { runConcurrentJobs } from './lib/scheduler.mjs';
import { loadResumeSkipState } from './lib/session-runner.mjs';
import { assertPaperPlan, assertReadOnlyOutput, assertResumeCompatible, experimentIdentity, fileDigest } from './lib/run-integrity.mjs';
import { summarizeResultsDir } from './lib/summarize.mjs';
import { prepareDatasets } from './scripts/prepare-datasets.mjs';
import { DATASET_CANDIDATES } from './lib/dataset-paths.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WORKERS_DIR = path.join(HERE, 'workers');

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
  B15: 'b15.mjs',
  B16: 'b16.mjs',
};

function parseCli(argv = process.argv.slice(2)) {
  const command = argv[0] && !argv[0].startsWith('--') ? argv[0] : 'help';
  const rest = command === 'help' && !argv[0]?.startsWith('--') ? argv.slice(1) : (argv[0]?.startsWith('--') ? argv : argv.slice(1));
  const flags = {};
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === '-y') {
      flags.yes = true;
      continue;
    }
    if (a === '-h') {
      flags.h = true;
      continue;
    }
    if (a.startsWith('--')) {
      const k = a.slice(2);
      const next = rest[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        flags[k] = next;
        i += 1;
      } else {
        flags[k] = true;
      }
    }
  }
  return { command, flags };
}

function printHelp() {
  console.log(`agent-compaction-bench CLI

Usage:
  node cli.mjs doctor [--cache-dir <dir>] [--host-modules <dir>] [--json]
  node cli.mjs init [--type dsh-plugin|generic-fn] [--entry <path>] [--no-dsh] [--out-dir <dir>] [--force]
  node cli.mjs prepare [--profile <smoke|core|roleplay|long-100k|quick|b01-b10|b01-b14|full>] [--benchmarks <csv>] [--pull-docker] [--list] [--force] [--cache-dir <dir>]
  node cli.mjs run [options]
  node cli.mjs diagnose --input <body-free-observations.json>
  node cli.mjs replay-trace --input <redacted.json> [--arms <csv>] [--config <file>] [--no-dsh | --host-modules <path>] [--idle-ms <n>] [--out-dir <dir>] [--lang zh] [--dry-run]
  node cli.mjs report --results-dir <dir> --out-dir <dir> [--ledger <billing.json>] [--weights <csv>] [--official-only] [--no-charts] [--lang <en|zh>]
  node cli.mjs report --run-dir <dir> [--out-dir <dir>] [--weights <csv>] [--include-extra-arms] [--official-only] [--no-charts] [--lang <en|zh>]
  node cli.mjs replay --from <resultsDir> [--ledger <billing.json>] [--out <outDir>] [--weights <csv>] [--official-only] [--no-charts] [--lang <en|zh>]
  node cli.mjs analyze|stability --run-dir <dir> [--weights <csv>] [--official-only] [--group-file <split.json>] [--out-dir <dir>]
  node cli.mjs compare --base-run <dir> --candidate-run <dir> --base-arm <id> --candidate-arm <id> [--margin-pp <n>] [--out-dir <dir>]
  node cli.mjs series --run-dirs <dir,dir,...> [--out-dir <dir>]
  node cli.mjs run --sampling random --seeds <csv> --repeats <n> --out-dir <dir> [--environment-file <file>] [--dry-run]
  node cli.mjs audit-dataset|split [--cache-dir <dir>] [--history-dir <dir>] [--benchmarks <csv>] [--seed <n>] [--out-dir <dir>]
  node cli.mjs audit-source --list
  node cli.mjs prepare-source --source contextbench|longbench-v2 --cache-dir <root> [--dry-run]
  node cli.mjs audit-source --source contextbench|longbench-v2 --source-dir <snapshot> [--out-dir <dir>] [--lang zh]
  node cli.mjs run --split <split.json> --partition development|validation|holdout --benchmarks <csv> [--dry-run]
  node cli.mjs paper --split <split.json> --partition <name> --size <n> [--board fixed|rolling] [--round <n>] [--exclude-paper <fixed.json>] [--seed <n>] [--categories <csv>] [--benchmarks <csv>] [--out-dir <dir>]
  node cli.mjs run --paper <paper.json> --split <split.json> [--profile <name>] [--dry-run]

Run Options:
  --config <path>                    JSON config file (see config.example.json & config.arena.example.json)
  --profile <name>                   Preset suite (default: core = P0,B01..B04,B11..B14; long-100k = 100K 6-dim track)
  --depth-probes                     B04 only. Repeat its original first question at observed depths 1, 3, 5, 10
  --no-recall                        Disable registered history tools during model turns
  --window-scale <100k>              Override contextWindow/thresholdRatio/retainRatio across all selected benchmarks (100k => 100K/0.80/0.10)
  --benchmarks <csv>                 Override benchmarks (e.g. P0,B01,B11,B13)
  --arms <csv>                       Arm IDs from config or shorthands (default: uncompressed,dsh-basic,sliding-window; supports naive-summary, generic-fn:<path>, dsh-plugin:<path>)
  --no-dsh                           Pure-algorithm mode without DSH (defaults arms to uncompressed,sliding-window; skips vs dsh-basic table)
  --reasoning-effort <lvl>           low | medium | high | none (default: high)
  --concurrency <1..64>              Controlled parallel workers (default: 2)
  --docker-concurrency <1..16>       Max concurrent Docker containers (default: 4)
  --job-retries <0..5>               Requeue transient upstream job failures to tail (default: 2)
  --resume                           Resume a matching experiment in --out-dir (new arms allowed)
  --retry-failed                     Re-run deterministic non-transient failures on --resume instead of skipping them
  --lang <en|zh>                     Report output, preflight & default HTML language (default: en)
  --weights <csv>                    Optional scoring weights (e.g. B01:2,B06:3 or coding:30,memory:25,precision:15,instruction:10,fidelity:10,policy:10)
  --budget-usd <num>                 Reserve each attempt against known and uncertain costs (90% warning / 97.5% stop)
  --enforce-hard-wire-cap            Enforce synthetic 1.8x alignedThresholdTokens context cap on non-uncompressed wire requests
  --no-strict-window                 Disable default strict simulated context window wall (round(threshold / 0.80) * 1.08)
  --dry-run                          Show Storage & API Cost Preflight only and exit (zero downloads, zero API spend)
  -y, --yes                          Skip interactive confirmation prompt and auto-prepare missing datasets/envs
  --no-auto-prepare                  Do not auto-download/prepare missing datasets; fail with manual "prepare" command

Mirrors (Optional env vars):
  HF_ENDPOINT                        HuggingFace mirror (e.g. https://hf-mirror.com)
  HF_DATASETS_SERVER                 datasets-server mirror override
  PIP_INDEX_URL                      PyPI mirror for B09/B10 Python venv setup
  GITHUB_MIRROR                      Optional GitHub URL prefix mirror for B05/B10 clones

Model A (Primary):
  --base-url <url>                   OpenAI-compatible base URL (default: https://api.openai.com/v1)
  --api-key-env <ENV_VAR>            Env var name holding API key (default: OPENAI_API_KEY)
  --model <slug>                     Primary model ID
  --model-label <name>               Display name in report
  --context-window <int>             Native context window tokens
  --price-input / --price-cached / --price-cache-write / --price-output   Optional USD per 1M tokens

Model B (Optional Paired Model):
  --model-b-base-url / --model-b-api-key-env / --model-b-model / --model-b-label / --model-b-context-window
  --model-b-price-input / --model-b-price-cached / --model-b-price-cache-write / --model-b-price-output

Sampling & Datasets:
  --sampling <curated|random|custom> Sampling mode (default: curated)
  --seed <int>                       PRNG seed for --sampling random (default: 42)
  --limit <int>                      Max tasks per benchmark
  --bench-limits <csv>               Per-benchmark task count overrides (e.g. B01:6,B06:4; overrides --limit)
  --tasks <csv>                      Explicit task IDs for --sampling custom
  --document-mode replay|native      B16 only. Replay the original in chunks or send one full document
  --cache-dir <dir>                  Dataset/venv cache directory (default: .cache)
  --out-dir <dir>                    Run output directory (default: runs/run-<ts>)
  --host-modules <dir>               Optional path to DSH node_modules (required only for dsh-basic / dsh-plugin)`);
}

function readCachedPoolIds(benchId, runConfig, manifest, files, indexSession) {
  if (benchId === 'P0') return ['smoke-04'];
  if (benchId === 'B04') return ['cb-session-engine', 'cb-session-storage'];

  const spec = DATASET_CANDIDATES[benchId];
  if (spec?.source) {
    const entry = runConfig.externalSources[benchId];
    files.push(entry.index,...entry.files);
    return entry.ids;
  }
  if (spec) {
    const roots = [path.join(runConfig.cacheDir, 'datasets'), runConfig.cacheDir];
    for (const rel of spec.files) {
      for (const r of roots) {
        const p = path.join(r, rel);
        if (!fs.existsSync(p)) continue;
        files.push(p);
        const index = datasetIndex(p, benchId, { session: indexSession });
        if (index) {
          runConfig.datasetIndexes[benchId] = index;
          return index.rows.map(row => row.id);
        }
        let items = [];
        if (p.endsWith('.jsonl')) {
          for (const line of fs.readFileSync(p, 'utf8').split(/\r?\n/)) {
            if (!line.trim()) continue;
            try { items.push(JSON.parse(line)); } catch {}
          }
        } else {
          const raw = JSON.parse(fs.readFileSync(p, 'utf8'));
          items = Array.isArray(raw) ? raw : raw.items ?? [];
        }
        return items.map((x) => String(x[spec.idField] ?? x.id)).filter(Boolean);
      }
    }
  }
  const baseIds = manifest.benchmarks[benchId]?.curatedTaskIds ?? [];
  const profileOverrides = manifest.profiles?.[runConfig?.profile]?.taskOverrides?.[benchId] ?? [];
  const expandedOverrides = profileOverrides.flatMap((id) => parseChainTaskId(id).subTaskIds);
  if (benchId === 'B09') {
    const devListPath = path.join(runConfig.cacheDir, 'datasets', 'b09_appworld', 'data', 'datasets', 'dev.txt');
    if (fs.existsSync(devListPath)) files.push(devListPath);
    const localIds = fs.existsSync(devListPath)
      ? fs.readFileSync(devListPath, 'utf8').split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
      : [];
    return [...new Set([...baseIds, ...expandedOverrides, ...localIds])];
  }
  if (benchId === 'B10') {
    const tau2DomainsDir = path.join(runConfig.cacheDir, 'datasets', 'tau2-bench', 'data', 'tau2', 'domains');
    const localIds = [];
    for (const dom of ['airline', 'retail']) {
      const p = path.join(tau2DomainsDir, dom, 'tasks.json');
      if (!fs.existsSync(p)) continue;
      files.push(p);
      try {
        const arr = JSON.parse(fs.readFileSync(p, 'utf8'));
        for (const t of Array.isArray(arr) ? arr : []) {
          if (t?.id !== undefined && t?.id !== null) localIds.push(`${dom}:${t.id}`);
        }
      } catch {}
    }
    return [...new Set([...baseIds, ...expandedOverrides, ...localIds])];
  }
  return [...new Set([...baseIds, ...expandedOverrides])];
}

function extractNumericUsd(obj) {
  if (!obj || typeof obj !== 'object') return null;
  for (const k of ['usd', 'normalizedUsd', 'costUsd']) {
    if (typeof obj[k] === 'number' && Number.isFinite(obj[k])) return obj[k];
  }
  for (const [k, v] of Object.entries(obj)) {
    if (/usd$/i.test(k) && typeof v === 'number' && Number.isFinite(v)) return v;
  }
  return null;
}

/**
 * Convert legacy or current billing JSON files into the unified `billingSummary` shape expected by `report.mjs`.
 */
function adaptLedgerToBillingSummary(ledgerPath, fallbackEventsDir = null) {
  if (ledgerPath && fs.existsSync(ledgerPath)) {
    const raw = JSON.parse(fs.readFileSync(ledgerPath, 'utf8'));
    if (raw?.totals && 'globalUsd' in raw.totals) {
      return raw;
    }
    if (raw?.totals) {
      const globalKey = Object.keys(raw.totals).find((k) => /^global.*Usd$/i.test(k));
      const globalUsd = globalKey ? raw.totals[globalKey] : null;
      const byModel = {};
      for (const [mId, m] of Object.entries(raw.totals.byModel ?? {})) {
        byModel[mId] = {
          usd: extractNumericUsd(m),
          requests: m.requests ?? 0,
          inputTokens: m.inputTokens ?? 0,
          cachedInputTokens: m.cachedInputTokens ?? 0,
          outputTokens: m.outputTokens ?? 0,
        };
      }
      const byBench = {};
      for (const [bId, b] of Object.entries(raw.totals.byBench ?? {})) {
        byBench[bId] = {
          usd: extractNumericUsd(b),
          requests: b.requests ?? 0,
          inputTokens: b.inputTokens ?? 0,
          cachedInputTokens: b.cachedInputTokens ?? 0,
          outputTokens: b.outputTokens ?? 0,
        };
      }
      return {
        totals: {
          priced: globalUsd !== null && globalUsd !== undefined,
          totalRequests: Object.values(byModel).reduce((s, m) => s + (m.requests ?? 0), 0),
          globalUsd,
          byModel,
          byBench,
        },
      };
    }
  }
  if (fallbackEventsDir && fs.existsSync(path.join(fallbackEventsDir, 'billing-events.jsonl'))) {
    const events = billingEvents(fallbackEventsDir);
    return { totals: aggregateBillingEvents(events) };
  }
  return null;
}

function buildSamplingAndJobs(runConfig, manifest, indexSession) {
  runConfig.datasetIndexes = {};
  const samplingMap = {};
  const datasetFiles = {};
  const allJobs = [];
  for (const bid of runConfig.benchmarks) {
    datasetFiles[bid] = [];
    const poolIds = readCachedPoolIds(bid, runConfig, manifest, datasetFiles[bid], indexSession);
    const split = runConfig.splitTasks?.[bid];
    const { taskIds, meta } = selectTaskIds({
      benchId: bid,
      poolIds,
      mode: split ? 'custom' : runConfig.sampling.mode,
      seed: runConfig.sampling.seed,
      limit: runConfig.sampling.limit,
      benchLimits: runConfig.sampling.benchLimits ?? runConfig.benchLimits ?? null,
      customTasks: split?.taskIds ?? runConfig.sampling.customTasks,
      manifest,
      profile: runConfig.profile,
    });
    if (split) Object.assign(meta, { mode: runConfig.paperIdentity ? 'paper' : runConfig.splitIdentity.partition,
      seed: runConfig.paperIdentity?.seed ?? runConfig.splitIdentity.seed,
      limit: null, materialGroups: split.materialGroups, sourceSha256: split.sha256 });
    if (runConfig.paperIdentity) meta.paperChecksum = runConfig.paperIdentity.checksum;
    samplingMap[bid] = meta;
    if (runConfig.externalSources?.[bid]) {
      const entry = runConfig.externalSources[bid];
      if (!taskIds.length || taskIds.some(id => !entry.ids.includes(id))) {
        throw new Error('EXTERNAL_SELECTION: select original IDs via a paper, partition, --sampling custom --tasks or --sampling random --limit.');
      }
      meta.sourceSha256 = DATASET_CANDIDATES[bid].indexSha256;
      meta.sourceRevision = entry.revision;
      meta.materialGroups ??= Object.fromEntries(taskIds.map(id => [id,entry.groups[id]]));
      meta.taskSizes = taskIds.map(id => entry.sizes[id]);
    }
    if (runConfig.datasetIndexes[bid]) {
      const ids = taskIds.flatMap(id => parseChainTaskId(id).subTaskIds);
      runConfig.datasetIndexes[bid] = selectIndexRows(runConfig.datasetIndexes[bid], ids);
    }
    const workerPath = path.join(WORKERS_DIR, WORKER_FILE_MAP[bid]);
    const kTrials = Number(manifest.benchmarks[bid]?.kTrials ?? 1);

    for (const taskId of taskIds) {
      for (let trial = 1; trial <= kTrials; trial++) {
        const effTaskId = kTrials > 1 ? `${taskId}_t${trial}` : taskId;
        // Interleave arms outside models so dual-model jobs alternate across upstream routes
        for (const armSpec of runConfig.arms) {
          for (const modelSpec of runConfig.models) {
            allJobs.push({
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
  return { samplingMap, allJobs, datasetFiles };
}

async function cmdRun(flags, paper = null) {
  const started = performance.now();
  const cpuStart = process.cpuUsage();
  const indexSession = new Map();
  const phases = {};
  let lastPhase = started;
  const mark = name => {
    const now = performance.now();
    phases[name] = Math.round((now - lastPhase) * 100) / 100;
    lastPhase = now;
  };
  const manifest = loadCuratedManifest();
  const runConfig = resolveBenchmarkConfig(flags, manifest, paper);
  if (runConfig.benchmarks.some(b => DATASET_CANDIDATES[b]?.source)) {
    const { configureExternal } = await import('./lib/external-sources.mjs');
    configureExternal(runConfig,flags);
  } else if (flags['document-mode'] != null) throw new Error('--document-mode requires B16.');
  if (flags['environment-file']) runConfig.environmentSha256 = fileDigest(flags['environment-file']);
  if (flags.split || flags.partition || paper) {
    const { attachSplit } = await import('./lib/holdout.mjs');
    attachSplit(runConfig, flags, paper);
    console.log('[SPLIT] ' + runConfig.splitIdentity.partition + ' ' + runConfig.splitIdentity.checksum);
    if (paper) {
      const { paperIdentity } = await import('./lib/paper.mjs');
      runConfig.sampling.mode = 'paper';
      runConfig.paperIdentity = paperIdentity(paper);
      console.log('[PAPER] ' + [paper.board, paper.round, paper.size + ' tasks', paper.checksum].filter(Boolean).join(' · '));
      console.log('[PAPER] ' + paper.coverage.map(c => c.category + '=' + c.selected).join(' · '));
    }
  }
  if (runConfig.models.length === 0) {
    throw new Error('At least one model is required. Pass --model <name> or configure `models` in --config.');
  }

  const dryRun = Boolean(flags['dry-run']);
  const autoYes = Boolean(flags.yes || flags.y);
  const noAutoPrepare = Boolean(flags['no-auto-prepare']);
  const needsDshHost = !runConfig.noDsh && runConfig.arms.some(
    (a) => a.adapter === 'dsh-basic' || (a.adapter === 'dsh-plugin' && !a.config?.standaloneHost),
  );
  runConfig.hostModules = (runConfig.noDsh || dryRun)
    ? tryResolveHostModules(runConfig.hostModules)
    : needsDshHost
      ? resolveHostModules(runConfig.hostModules)
      : tryResolveHostModules(runConfig.hostModules);

  const preExistingResultsDir = path.join(runConfig.outDir, 'results');
  let { samplingMap, allJobs, datasetFiles } = buildSamplingAndJobs(runConfig, manifest, indexSession);
  const resume = flags.resume === true || flags.resume === 'true';
  const verifyRun = () => {
    runConfig.experimentIdentity = experimentIdentity(runConfig, samplingMap, datasetFiles);
    assertResumeCompatible(runConfig.outDir, runConfig.experimentIdentity, resume);
  };
  if (fs.existsSync(preExistingResultsDir) || ['billing-events.jsonl', 'budget-inflight.json']
    .some(file => fs.existsSync(path.join(runConfig.outDir, file)))) verifyRun();
  const { completedKeys, terminalFailKeys, skippedTerminalFailCount } = loadResumeSkipState(
    preExistingResultsDir,
    runConfig.benchmarks,
    { retryFailed: runConfig.retryFailed },
  );
  if (skippedTerminalFailCount > 0) {
    console.log(runConfig.lang === 'zh'
      ? `[SKIP TERMINAL-FAIL] --resume 默认跳过 ${skippedTerminalFailCount} 条非瞬态确定性失败（如需强制重跑请传 --retry-failed）。`
      : `[SKIP TERMINAL-FAIL] --resume skipping ${skippedTerminalFailCount} deterministic non-transient failure(s) (pass --retry-failed to force re-run).`);
  }

  const plan = buildPreflightPlan({ runConfig, manifest, samplingMap, completedKeys, terminalFailKeys });
  mark('samplingAndPreflightMs');
  console.log(formatPreflightPlan(plan, { lang: runConfig.lang }));

  if (dryRun) {
    console.log(runConfig.lang === 'zh'
      ? '[DRY-RUN] 预检完成；未执行任何下载或 API 调用。'
      : '[DRY-RUN] Preflight complete; zero files downloaded and zero API calls made.');
    return plan;
  }

  if (plan.blockers.length > 0) {
    const msgs = plan.blockers.map((b) => (runConfig.lang === 'zh' ? b.messageZh : b.messageEn));
    throw new Error(`PREFLIGHT_BLOCKED: ${msgs.join(' | ')}`);
  }

  if (plan.missingItems.length > 0) {
    const manualCmd = `node cli.mjs prepare --benchmarks ${plan.missingBenchIds.join(',')} --cache-dir "${runConfig.cacheDir}"${plan.needsDocker ? ' --pull-docker' : ''}`;
    if (noAutoPrepare) {
      throw new Error(`MISSING_DATASETS_OR_ENV (--no-auto-prepare): run \`${manualCmd}\` first.`);
    }
    if (process.stdin.isTTY && process.stdout.isTTY && !autoYes) {
      const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
      try {
        const q = runConfig.lang === 'zh'
          ? `\n检测到缺失项（预计新增磁盘 ${(plan.estimatedNewDiskMb / 1024).toFixed(2)} GB，预估 API 费用见上），是否继续自动准备并开始评测？[y/N] `
          : `\nMissing datasets/envs detected (+${(plan.estimatedNewDiskMb / 1024).toFixed(2)} GB disk). Proceed with auto-prepare & benchmark run? [y/N] `;
        const ans = (await rl.question(q)).trim().toLowerCase();
        if (ans !== 'y' && ans !== 'yes') {
          console.log(runConfig.lang === 'zh' ? '[CANCELLED] 已取消运行。' : '[CANCELLED] Run aborted before preparation.');
          return;
        }
      } finally {
        rl.close();
      }
    }
    console.log(runConfig.lang === 'zh'
      ? `[AUTO-PREPARE] 正在自动准备缺失项: ${plan.missingBenchIds.join(', ')}...`
      : `[AUTO-PREPARE] Preparing missing benchmarks/environments: ${plan.missingBenchIds.join(', ')}...`);
    await prepareDatasets({
      benchmarks: plan.missingBenchIds.join(','),
      cacheDir: runConfig.cacheDir,
      pullDocker: plan.needsDocker,
      setupPython: plan.needsPython,
      buildB05: plan.missingBenchIds.includes('B05'),
      taskIdsByBench: plan.selectedTaskIdsByBench,
      indexSession,
    });
    ({ samplingMap, allJobs, datasetFiles } = buildSamplingAndJobs(runConfig, manifest, indexSession));
  }

  indexSession.clear();
  mark('confirmationAndPrepareMs');
  verifyRun();
  fs.mkdirSync(runConfig.outDir, { recursive: true });
  fs.mkdirSync(path.join(runConfig.outDir, 'results'), { recursive: true });
  fs.mkdirSync(path.join(runConfig.outDir, 'scratch'), { recursive: true });

  runConfig.samplingMap = samplingMap;
  const configFilePath = path.join(runConfig.outDir, 'resolved-config.json');
  atomicWriteFileSync(configFilePath, JSON.stringify(runConfig, null, 2) + '\n');

  console.log('=== Sampling & Run Configuration ===');
  console.log(`Output Dir : ${runConfig.outDir}`);
  console.log(`Models     : ${runConfig.models.map((m) => `${m.id}=${m.model} (${m.baseUrl})`).join(' | ')}`);
  console.log(`Arms       : ${runConfig.arms.map((a) => `${a.id}(${a.adapter})`).join(', ')} | Effort: ${runConfig.reasoningEffort} | Concurrency: ${runConfig.concurrency}`);
  for (const [bid, m] of Object.entries(samplingMap)) {
    console.log(`  ${bid} (${m.mode}${m.seed ? `, seed=${m.seed}` : ''}): ${m.taskIds.join(', ')}`);
  }

  mark('verificationAndSetupMs');
  const scheduler = [];
  const runFailures = [];
  if (allJobs.length > 0 && !flags['no-canary']) {
    const firstBench = allJobs[0].benchId;
    const firstTask = allJobs[0].taskId;
    const canaryJobs = allJobs.filter((j) => j.benchId === firstBench && j.taskId === firstTask);
    const restJobs = allJobs.filter((j) => !(j.benchId === firstBench && j.taskId === firstTask));
    console.log(`[CANARY] Verifying ${firstBench}/${firstTask} before full parallel scheduling...`);
    const cRes = await runConcurrentJobs({
      runConfig: { ...runConfig, concurrency: 1 },
      configFilePath,
      jobs: canaryJobs,
      completedKeys,
      terminalFailKeys,
    });
    runFailures.push(...(cRes.failures ?? []));
    scheduler.push({ stage: 'canary', ...cRes.diagnostics });
    if (restJobs.length > 0) {
      const rRes = await runConcurrentJobs({
        runConfig,
        configFilePath,
        jobs: restJobs,
        completedKeys,
        terminalFailKeys,
      });
      runFailures.push(...(rRes.failures ?? []));
      scheduler.push({ stage: 'main', ...rRes.diagnostics });
    }
  } else {
    const rRes = await runConcurrentJobs({ runConfig, configFilePath, jobs: allJobs, completedKeys, terminalFailKeys });
    runFailures.push(...(rRes.failures ?? []));
    scheduler.push({ stage: 'main', ...rRes.diagnostics });
  }
  if (runFailures.length > 0) {
    console.warn(`[WARN] ${runFailures.length} worker job(s) failed and were excluded from completed results; generating report anyway.`);
  }

  mark('workersAndSchedulingMs');
  const resultsDir = path.join(runConfig.outDir, 'results');
  const billingSummary = materializeBilling(runConfig.outDir, { budget: runConfig.budget });
  mark('billingMs');
  const armOrder = runConfig.arms.map((a) => a.id);
  const wireInterceptArms = runConfig.arms
    .filter((a) => typeof a === 'object' && (a.config?.wireIntercept || a.config?.wireProxy))
    .map((a) => a.id);
  const officialOnly = flags['official-only'] === true || flags['official-only'] === 'true';
  const charts = !(flags['no-charts'] === true || flags['no-charts'] === 'true');
  const benchmarks = summarizeResultsDir({
    resultsDir,
    manifest,
    samplingMap,
    billingSummary,
    writePerBenchDir: resultsDir,
    plannedModels: runConfig.models.map(m => m.id),
    armOrder,
    allowedArms: flags['include-extra-arms'] ? null : armOrder,
    wireInterceptArms,
    officialOnly,
  });
  mark('summarizeMs');
  const out = generateReport({
    outDir: runConfig.outDir,
    benchmarks,
    runConfig,
    billingSummary,
    samplingMap,
    officialOnly,
    charts,
    lang: runConfig.lang,
    weights: runConfig.weights ?? null,
  });
  mark('reportMs');
  const cpu = process.cpuUsage(cpuStart);
  const harness = {
    version: 1, wallMs: Math.round(performance.now() - started), phases, scheduler,
    parent: { cpuUserMs: cpu.user / 1000, cpuSystemMs: cpu.system / 1000, peakRssKiB: process.resourceUsage().maxRSS },
  };
  atomicWriteFileSync(path.join(runConfig.outDir, 'harness.json'), JSON.stringify(harness, null, 2) + '\n');
  console.log(`[DONE] Summary: ${out.summaryPath} | Report: ${out.reportPath}`);
}

function resolveCliLang(flags, runConfig = null) {
  const raw = String(flags.lang ?? runConfig?.lang ?? 'en').toLowerCase();
  if (raw !== 'en' && raw !== 'zh') {
    throw new Error(`Invalid --lang "${raw}". Expected "en" or "zh".`);
  }
  return raw;
}

function cmdReport(flags) {
  const manifest = loadCuratedManifest();
  const flagNoDsh = flags['no-dsh'] === true || flags['no-dsh'] === 'true';
  const officialOnly = flags['official-only'] === true || flags['official-only'] === 'true';
  const charts = !(flags['no-charts'] === true || flags['no-charts'] === 'true');

  if (flags['results-dir']) {
    const lang = resolveCliLang(flags);
    const weights = flags.weights !== undefined ? parseWeightsSpec(flags.weights, manifest) : null;
    const resultsDir = path.resolve(String(flags['results-dir']));
    const outDir = path.resolve(String(flags['out-dir'] ?? flags.out ?? path.join(path.dirname(resultsDir), 'report-out')));
    assertReadOnlyOutput(resultsDir, outDir);
    const ledgerPath = flags.ledger ? path.resolve(String(flags.ledger)) : null;
    const billingSummary = adaptLedgerToBillingSummary(ledgerPath, null);
    // Strict read-only mode on resultsDir: writePerBenchDir MUST remain null
    const benchmarks = summarizeResultsDir({
      resultsDir,
      manifest,
      billingSummary,
      writePerBenchDir: null,
      officialOnly,
    });
    const samplingMap = {};
    for (const [bid, summary] of Object.entries(benchmarks)) {
      const tids = [...new Set((summary.records ?? []).map((r) => String(r.taskId)))];
      samplingMap[bid] = { benchId: bid, mode: 'report', seed: null, taskIds: tids };
      summary.samplingMeta = samplingMap[bid];
    }
    const out = generateReport({
      outDir,
      benchmarks,
      runConfig: { profile: flags.profile ?? 'report', noDsh: flagNoDsh, reasoningEffort: flags['reasoning-effort'] ?? 'n/a', concurrency: 'n/a', sampling: { mode: 'report' }, lang, weights },
      billingSummary,
      samplingMap,
      noDsh: flagNoDsh,
      officialOnly,
      charts,
      lang,
      weights,
      title: flags.title ?? (lang === 'zh' ? 'Agent 上下文压缩评测报告' : 'Agent Compaction Benchmark Report'),
    });
    console.log(`[DONE] Summary: ${out.summaryPath} | Report: ${out.reportPath}`);
    return;
  }

  const runDir = path.resolve(String(flags['run-dir'] ?? ''));
  if (!flags['run-dir']) {
    throw new Error('report requires either `--results-dir <dir> --out-dir <dir>` or `--run-dir <dir>`');
  }
  const outDir = path.resolve(String(flags['out-dir'] ?? flags.out ?? runDir));
  assertReadOnlyOutput(path.join(runDir, 'results'), outDir);
  const isReadOnlyRunDir = outDir !== runDir;
  const cfgPath = path.join(runDir, 'resolved-config.json');
  const runConfig = fs.existsSync(cfgPath) ? JSON.parse(fs.readFileSync(cfgPath, 'utf8')) : null;
  assertPaperPlan(runConfig);
  const lang = resolveCliLang(flags, runConfig);
  const weights = flags.weights !== undefined
    ? parseWeightsSpec(flags.weights, manifest)
    : (runConfig?.weights ? parseWeightsSpec(runConfig.weights, manifest) : null);
  const noDsh = Boolean(flagNoDsh || runConfig?.noDsh === true);
  const hasEvents = fs.existsSync(path.join(runDir, 'billing-events.jsonl'));
  const billingSummary = flags.ledger
    ? adaptLedgerToBillingSummary(path.resolve(String(flags.ledger)))
    : !hasEvents ? adaptLedgerToBillingSummary(path.join(runDir, 'billing-summary.json'))
    : isReadOnlyRunDir ? { totals: aggregateBillingEvents(billingEvents(runDir)) }
    : materializeBilling(runDir, { budget: runConfig?.budget ?? null });
  const samplingMap = runConfig?.samplingMap ?? {};
  const resultsDir = path.join(runDir, 'results');
  const armOrder = runConfig?.arms?.map((a) => (typeof a === 'string' ? a : a.id)) ?? null;
  const wireInterceptArms = runConfig?.arms
    ?.filter((a) => typeof a === 'object' && (a.config?.wireIntercept || a.config?.wireProxy))
    ?.map((a) => a.id) ?? null;
  const includeExtraArms = flags['include-extra-arms'] === true || flags['include-extra-arms'] === 'true';
  const benchmarks = summarizeResultsDir({
    resultsDir,
    manifest,
    samplingMap,
    billingSummary,
    writePerBenchDir: null,
    plannedModels: runConfig?.models?.map(m => m.id).filter(Boolean),
    armOrder,
    allowedArms: includeExtraArms || !armOrder?.length ? null : armOrder,
    wireInterceptArms,
    officialOnly,
  });
  const excludedExtraArms = [...new Set(Object.values(benchmarks).flatMap((b) => b.excludedExtraArms ?? []))].sort();
  if (excludedExtraArms.length > 0) {
    console.log(`[INFO] Excluded undeclared extra arm(s): ${excludedExtraArms.join(', ')} (pass --include-extra-arms to include)`);
  }
  const out = generateReport({
    outDir,
    benchmarks,
    runConfig: runConfig ? { ...runConfig, noDsh, lang, weights } : { noDsh, lang, weights },
    billingSummary,
    samplingMap,
    noDsh,
    officialOnly,
    charts,
    lang,
    weights,
    title: flags.title ?? (lang === 'zh' ? 'Agent 上下文压缩评测报告' : 'Agent Compaction Benchmark Report'),
  });
  console.log(`[DONE] Summary: ${out.summaryPath} | Report: ${out.reportPath}`);
}

function cmdReplay(flags) {
  const resultsDir = path.resolve(String(flags.from ?? ''));
  if (!flags.from) {
    throw new Error('replay requires --from <resultsDir>');
  }
  const outDir = path.resolve(String(flags.out ?? flags['out-dir'] ?? path.join(path.dirname(resultsDir), 'replay-report')));
  assertReadOnlyOutput(resultsDir, outDir);
  const ledgerPath = flags.ledger ? path.resolve(String(flags.ledger)) : null;
  const manifest = loadCuratedManifest();
  const billingSummary = adaptLedgerToBillingSummary(ledgerPath, path.dirname(resultsDir));
  const noDsh = flags['no-dsh'] === true || flags['no-dsh'] === 'true';
  const officialOnly = flags['official-only'] === true || flags['official-only'] === 'true';
  const charts = !(flags['no-charts'] === true || flags['no-charts'] === 'true');
  const lang = resolveCliLang(flags);
  const weights = flags.weights !== undefined ? parseWeightsSpec(flags.weights, manifest) : null;

  const benchmarks = summarizeResultsDir({
    resultsDir,
    manifest,
    billingSummary,
    writePerBenchDir: null,
    officialOnly,
  });
  const samplingMap = {};
  for (const [bid, summary] of Object.entries(benchmarks)) {
    const tids = [...new Set((summary.records ?? []).map((r) => String(r.taskId)))];
    samplingMap[bid] = { benchId: bid, mode: 'replay', seed: null, taskIds: tids };
    summary.samplingMeta = samplingMap[bid];
  }

  const out = generateReport({
    outDir,
    benchmarks,
    runConfig: { profile: flags.profile ?? 'replay', noDsh, reasoningEffort: flags['reasoning-effort'] ?? 'n/a', concurrency: 'n/a', sampling: { mode: 'replay' }, lang, weights },
    billingSummary,
    samplingMap,
    noDsh,
    officialOnly,
    charts,
    lang,
    weights,
    title: flags.title ?? (lang === 'zh' ? 'Agent 上下文压缩评测回放报告 (Metrics v2)' : 'Agent Compaction Benchmark Metrics v2 Replay Report'),
  });
  console.log(`[REPLAY OK] Summary: ${out.summaryPath} | Report: ${out.reportPath}`);
}

async function main() {
  const { command, flags } = parseCli();
  if (command === 'help' || flags.help || flags.h) {
    printHelp();
    return;
  }
  if (command === 'prepare-source') {
    const { prepareSource } = await import('./lib/external-sources.mjs');
    console.log(JSON.stringify(prepareSource(flags),null,2));
    return;
  }
  if (command !== 'audit-source' && (flags.source != null || flags['source-dir'] != null)) {
    throw new Error('Use audit-source only for snapshot inspection. Run external tasks with --benchmarks B15 or B16.');
  }
  if (['analyze', 'stability', 'compare', 'audit-dataset', 'audit-source', 'split', 'paper', 'series'].includes(command)) {
    const { studyCommand } = await import('./lib/study-cli.mjs');
    return studyCommand(command, flags);
  }
  if (command === 'replay-trace') {
    const { replayTrace } = await import('./lib/replay-trace.mjs');
    return replayTrace(flags);
  }
  if (command === 'diagnose') {
    if (typeof flags.input !== 'string') throw new Error('diagnose requires --input <file>');
    const { diagnoseTrace } = await import('./lib/trace-diagnostics.mjs');
    const raw = fs.readFileSync(flags.input, 'utf8');
    let input;
    try { input = JSON.parse(raw.replace(/^\uFEFF/, '')); }
    catch { throw new Error('INVALID_TRACE: invalid JSON'); }
    console.log(JSON.stringify(diagnoseTrace(input), null, 2));
    return;
  }
  if (command === 'doctor') {
    const report = runDoctor({
      cacheDir: flags['cache-dir'] ?? null,
      hostModules: flags['host-modules'] ?? null,
    });
    if (flags.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(formatDoctorReport(report));
    }
    return;
  }
  if (command === 'init') {
    const interactive = !flags.type && !flags.yes && Boolean(process.stdin.isTTY);
    const res = await runInit({
      type: flags.type ?? null,
      entry: flags.entry ?? null,
      armId: flags['arm-id'] ?? flags.id ?? null,
      noDsh: flags['no-dsh'] === true || flags['no-dsh'] === 'true',
      outDir: flags['out-dir'] ?? process.cwd(),
      configFile: flags['config-file'] ?? 'bench.config.json',
      compactorFile: flags['compactor-file'] ?? 'my-compactor.mjs',
      model: flags.model ?? 'gpt-4.1',
      baseUrl: flags['base-url'] ?? 'https://api.openai.com/v1',
      apiKeyEnv: flags['api-key-env'] ?? 'OPENAI_API_KEY',
      force: Boolean(flags.force),
      interactive,
    });
    console.log(`[INIT OK] Type: ${res.type}${res.noDsh ? ' (--no-dsh)' : ''}`);
    for (const f of res.createdFiles) {
      console.log(`  Created: ${f}`);
    }
    console.log('Next steps:');
    for (const cmd of res.nextCommands) {
      console.log(`  ${cmd}`);
    }
    return;
  }
  if (command === 'prepare') {
    const res = await prepareDatasets({
      benchmarks: flags.benchmarks ?? null,
      profile: flags.profile ?? null,
      cacheDir: flags['cache-dir'] ?? path.join(BENCHMARKS_ROOT, '.cache'),
      listOnly: Boolean(flags.list),
      pullDocker: Boolean(flags['pull-docker']),
      setupPython: !Boolean(flags['no-python']),
      buildB05: !Boolean(flags['no-b05']),
      force: Boolean(flags.force),
      maxRows: flags['max-rows'] ? Number(flags['max-rows']) : 500,
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }
  if (command === 'run') {
    if (['round','size','board','categories','exclude-paper'].some(k => flags[k] != null)) {
      throw new Error('PAPER_CONFLICT: freeze the selection with the paper command, then use run --paper.');
    }
    const paper = flags.paper == null ? null : (await import('./lib/paper.mjs')).readPaper(flags.paper);
    if (flags.seeds != null || flags.repeats != null) {
      const { seriesPlan } = await import('./lib/series.mjs');
      if (paper?.partition === 'holdout') throw new Error('HOLDOUT_REUSE: use development or validation for repeats.');
      const config = resolveBenchmarkConfig(flags, undefined, paper);
      const series = seriesPlan(config, flags);
      console.log('[SERIES] ' + series.length + ' runs. USD per run: ' + (series[0]['budget-usd'] ?? 'uncapped'));
      let blocked = false;
      for (const cell of series) {
        console.log('[SERIES] ' + cell['out-dir']);
        const plan = await cmdRun({ ...cell, 'dry-run': true }, paper);
        blocked ||= plan.blockers.length > 0;
      }
      if (flags['dry-run']) return;
      if (blocked) throw new Error('PREFLIGHT_BLOCKED: check the series plans.');
      for (const cell of series) await cmdRun(cell, paper);
      return;
    }
    await cmdRun(flags, paper);
    return;
  }
  if (command === 'report') {
    cmdReport(flags);
    return;
  }
  if (command === 'replay') {
    cmdReplay(flags);
    return;
  }
  throw new Error(`Unknown command "${command}". Run with --help for usage.`);
}

main().catch((err) => {
  console.error(`[FATAL] ${err?.stack ?? err?.message ?? err}`);
  process.exit(1);
});
