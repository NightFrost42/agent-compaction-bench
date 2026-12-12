import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { readIndexedItems } from './dataset-index.mjs';
import {
  parseChainTaskId,
  resolveB06DockerImage,
  resolveB07DockerImage,
  resolveB08DockerImage,
} from './dataset-utils.mjs';
import { DATASET_CANDIDATES } from './dataset-paths.mjs';

export const DATASET_FILE_CANDIDATES = Object.freeze(Object.fromEntries(
  Object.entries(DATASET_CANDIDATES).map(([id, spec]) => [id, spec.files]),
));

/**
 * Empirical per-benchmark disk and single-job (1 task × 1 arm × 1 model) token profiles.
 */
export const BENCH_RESOURCE_PROFILES = Object.freeze({
  P0: {
    datasetMb: 0,
    dockerMbPerTask: 0,
    pythonVenvMb: 0,
    avgInputTokens: 185000,
    avgOutputTokens: 2500,
    typicalCacheRatio: 0.65,
    requiresDocker: false,
    requiresPython: false,
  },
  B01: {
    datasetMb: 35,
    dockerMbPerTask: 0,
    pythonVenvMb: 0,
    avgInputTokens: 116000,
    avgOutputTokens: 3200,
    typicalCacheRatio: 0.65,
    requiresDocker: false,
    requiresPython: false,
  },
  B02: {
    datasetMb: 5,
    dockerMbPerTask: 0,
    pythonVenvMb: 0,
    avgInputTokens: 126000,
    avgOutputTokens: 11000,
    typicalCacheRatio: 0.65,
    requiresDocker: false,
    requiresPython: false,
  },
  B03: {
    datasetMb: 2,
    dockerMbPerTask: 0,
    pythonVenvMb: 0,
    avgInputTokens: 267000,
    avgOutputTokens: 14000,
    typicalCacheRatio: 0.65,
    requiresDocker: false,
    requiresPython: false,
  },
  B04: {
    datasetMb: 0,
    dockerMbPerTask: 0,
    pythonVenvMb: 0,
    avgInputTokens: 586000,
    avgOutputTokens: 5000,
    typicalCacheRatio: 0.65,
    requiresDocker: false,
    requiresPython: false,
  },
  B05: {
    datasetMb: 3,
    dockerMbPerTask: 1667,
    pythonVenvMb: 0,
    avgInputTokens: 594000,
    avgOutputTokens: 73000,
    typicalCacheRatio: 0.65,
    requiresDocker: true,
    requiresPython: false,
  },
  B06: {
    datasetMb: 4,
    dockerMbPerTask: 2000,
    pythonVenvMb: 0,
    avgInputTokens: 558000,
    avgOutputTokens: 15000,
    typicalCacheRatio: 0.65,
    requiresDocker: true,
    requiresPython: false,
  },
  B07: {
    datasetMb: 4,
    dockerMbPerTask: 2000,
    pythonVenvMb: 0,
    avgInputTokens: 441000,
    avgOutputTokens: 11000,
    typicalCacheRatio: 0.65,
    requiresDocker: true,
    requiresPython: false,
  },
  B08: {
    datasetMb: 4,
    dockerMbPerTask: 3500,
    pythonVenvMb: 0,
    avgInputTokens: 348000,
    avgOutputTokens: 11000,
    typicalCacheRatio: 0.65,
    requiresDocker: true,
    requiresPython: false,
  },
  B09: {
    datasetMb: 0,
    dockerMbPerTask: 0,
    pythonVenvMb: 1536,
    avgInputTokens: 268000,
    avgOutputTokens: 3000,
    typicalCacheRatio: 0.65,
    requiresDocker: false,
    requiresPython: true,
  },
  B10: {
    datasetMb: 0,
    dockerMbPerTask: 0,
    pythonVenvMb: 512,
    avgInputTokens: 143000,
    avgOutputTokens: 1800,
    typicalCacheRatio: 0.65,
    requiresDocker: false,
    requiresPython: true,
  },
  B11: {
    datasetMb: 4,
    dockerMbPerTask: 0,
    pythonVenvMb: 0,
    avgInputTokens: 65000,
    avgOutputTokens: 1200,
    typicalCacheRatio: 0.65,
    requiresDocker: false,
    requiresPython: false,
  },
  B12: {
    datasetMb: 4,
    dockerMbPerTask: 0,
    pythonVenvMb: 0,
    avgInputTokens: 55000,
    avgOutputTokens: 1500,
    typicalCacheRatio: 0.65,
    requiresDocker: false,
    requiresPython: false,
  },
  B13: {
    datasetMb: 12,
    dockerMbPerTask: 0,
    pythonVenvMb: 0,
    avgInputTokens: 70000,
    avgOutputTokens: 1800,
    typicalCacheRatio: 0.65,
    requiresDocker: false,
    requiresPython: false,
  },
  B14: {
    datasetMb: 8,
    dockerMbPerTask: 0,
    pythonVenvMb: 0,
    avgInputTokens: 90000,
    avgOutputTokens: 1000,
    typicalCacheRatio: 0.65,
    requiresDocker: false,
    requiresPython: false,
  },
});

// Structural scenarios for opt-in corpora. No model usage is inferred from a source audit.
export function sourceScenario(bid, size) {
  if (bid === 'B15' && size?.operations > 0) {
    const n = size.operations;
    return { input:Math.ceil(size.streamedTokens * (n+1)/2 + 1024*n + 32*n*(n-1)/2), output:32*n };
  }
  if (bid === 'B16' && size?.contextBytes > 0) return {input:Math.ceil(size.contextBytes/3)+512,output:16};
  return null;
}

const REF_PRICING_LIGHT = Object.freeze({ inputPer1M: 0.25, cachedPer1M: 0.0625, outputPer1M: 1.0 });
const REF_PRICING_FLAGSHIP = Object.freeze({ inputPer1M: 2.5, cachedPer1M: 0.625, outputPer1M: 10.0 });

function defaultStatfs(targetDir) {
  let probe = path.resolve(targetDir);
  while (!fs.existsSync(probe)) {
    const parent = path.dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  return fs.statfsSync(probe);
}

export function getFreeDiskMb(targetDir, statfsFn = defaultStatfs) {
  try {
    const st = statfsFn(targetDir);
    if (!st || !Number.isFinite(Number(st.bavail)) || !Number.isFinite(Number(st.bsize))) return null;
    return Math.floor((Number(st.bavail) * Number(st.bsize)) / (1024 * 1024));
  } catch {
    return null;
  }
}

export function defaultCheckDockerDaemon() {
  try {
    const version = execFileSync('docker', ['info', '--format', '{{.ServerVersion}}'], {
      encoding: 'utf8',
      timeout: 4000,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    }).trim();
    return { ok: true, available: true, version: version || 'unknown', reason: null };
  } catch (err) {
    const msg = String(err?.stderr || err?.message || 'Docker daemon unavailable').trim().split(/\r?\n/)[0];
    return { ok: false, available: false, version: null, reason: msg || 'Docker daemon unavailable' };
  }
}

export function defaultListDockerImages() {
  try {
    const out = execFileSync('docker', ['images', '--format', '{{.Repository}}:{{.Tag}}'], {
      encoding: 'utf8',
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    return new Set(
      out
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter((s) => s && s !== '<none>:<none>'),
    );
  } catch {
    return new Set();
  }
}

export function defaultCheckBasePython() {
  const candidates = process.platform === 'win32' ? ['python', 'python3'] : ['python3', 'python'];
  for (const cmd of candidates) {
    try {
      const ver = execFileSync(
        cmd,
        ['-c', 'import sys; print(f"{sys.version_info[0]}.{sys.version_info[1]}.{sys.version_info[2]}")'],
        { encoding: 'utf8', timeout: 4000, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
      ).trim();
      const [maj, min] = ver.split('.').map((n) => Number.parseInt(n, 10));
      if (Number.isFinite(maj) && Number.isFinite(min) && (maj > 3 || (maj === 3 && min >= 10))) {
        return { ok: true, available: true, command: cmd, version: ver, reason: null };
      }
      if (ver) {
        return {
          ok: false,
          available: false,
          command: cmd,
          version: ver,
          reason: `Found ${cmd} ${ver}, requires Python >= 3.10`,
        };
      }
    } catch {}
  }
  return { ok: false, available: false, command: null, version: null, reason: 'python3 / python >= 3.10 not found in PATH' };
}

function findDatasetFile(benchId, cacheDir) {
  const cands = DATASET_FILE_CANDIDATES[benchId] ?? [];
  const roots = [path.join(cacheDir, 'datasets'), cacheDir];
  for (const rel of cands) {
    for (const r of roots) {
      const full = path.join(r, rel);
      if (fs.existsSync(full)) return full;
    }
  }
  return null;
}

function readDatasetItemsSafe(filePath) {
  try {
    if (filePath.endsWith('.jsonl')) {
      const out = [];
      for (const line of fs.readFileSync(filePath, 'utf8').split(/\r?\n/)) {
        if (!line.trim()) continue;
        try { out.push(JSON.parse(line)); } catch {}
      }
      return out;
    }
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return Array.isArray(raw) ? raw : raw.items ?? [];
  } catch {
    return [];
  }
}

export function sanitizeB05TagFragment(taskId) {
  return String(taskId)
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64) || 'task';
}

function resolveRequiredTaskDockerImages(benchId, taskId, item) {
  if (benchId === 'B05') {
    const safe = sanitizeB05TagFragment(taskId);
    const envImg = item?.env_image || `acb-b05-${safe}-env:latest`;
    const verImg = item?.verifier_image || `acb-b05-${safe}-verifier:latest`;
    return [envImg, verImg];
  }
  if (!item) return [];
  try {
    if (benchId === 'B06') return [item.docker_image || resolveB06DockerImage(item)];
    if (benchId === 'B07') return [item.docker_image || resolveB07DockerImage(item)];
    if (benchId === 'B08') return [item.docker_image_full || resolveB08DockerImage(item)];
  } catch {}
  return [];
}

function checkLocalPythonBenchEnv(benchId, { cacheDir, env = process.env }) {
  const envVar = benchId === 'B09' ? 'APPWORLD_PYTHON' : 'TAU2_PYTHON';
  const dataEnvVar = benchId === 'B09' ? 'APPWORLD_ROOT' : 'TAU2_DATA_DIR';
  const defaultDataDir = benchId === 'B09'
    ? path.join(cacheDir, 'datasets', 'b09_appworld')
    : path.join(cacheDir, 'datasets', 'tau2-bench', 'data');
  const subdirs = benchId === 'B09'
    ? ['appworld', '.venv-appworld', '.venv']
    : ['tau2', '.venv-tau2', '.venv'];

  let pythonExe = null;
  if (env?.[envVar] && fs.existsSync(env[envVar])) {
    pythonExe = env[envVar];
  } else {
    const roots = [cacheDir, path.join(cacheDir, 'venvs'), path.dirname(cacheDir)];
    for (const r of roots) {
      for (const sub of subdirs) {
        for (const rel of [
          path.join(r, sub, 'Scripts', 'python.exe'),
          path.join(r, sub, 'bin', 'python'),
          path.join(r, sub, 'bin', 'python3'),
        ]) {
          if (fs.existsSync(rel)) {
            pythonExe = rel;
            break;
          }
        }
        if (pythonExe) break;
      }
      if (pythonExe) break;
    }
  }
  const dataDir = path.resolve(env?.[dataEnvVar] ?? defaultDataDir);
  const dataReady = fs.existsSync(dataDir);
  return {
    venvReady: Boolean(pythonExe),
    dataReady,
    ready: Boolean(pythonExe && dataReady),
    pythonExe,
    dataDir,
  };
}

function estimateUsdForPricing(inputTokens, outputTokens, pricing, cacheHit) {
  if (!pricing) return null;
  const cachedRate = pricing.cachedPer1M ?? pricing.inputPer1M;
  const effInPer1M = (1 - cacheHit) * pricing.inputPer1M + cacheHit * cachedRate;
  return (inputTokens * effInPer1M + outputTokens * (pricing.outputPer1M ?? 0)) / 1_000_000;
}

/**
 * Compute pre-run storage readiness, blockers, job counts, token volumes & API cost estimates.
 */
export function buildPreflightPlan({
  runConfig,
  manifest,
  samplingMap = {},
  completedKeys = new Set(),
  terminalFailKeys = new Set(),
  env = process.env,
  statfsFn = defaultStatfs,
  checkDockerFn = defaultCheckDockerDaemon,
  listDockerImagesFn = defaultListDockerImages,
  checkPythonFn = defaultCheckBasePython,
} = {}) {
  const cacheDir = path.resolve(runConfig?.cacheDir ?? '.cache');
  const benchIds = runConfig?.benchmarks ?? [];
  const arms = runConfig?.arms ?? [];
  const models = runConfig?.models ?? [];

  const needsDocker = benchIds.some((bid) => BENCH_RESOURCE_PROFILES[bid]?.requiresDocker || manifest?.benchmarks?.[bid]?.requiresDocker);
  const needsPython = benchIds.some((bid) => bid === 'B15' || BENCH_RESOURCE_PROFILES[bid]?.requiresPython);

  const dockerStatus = needsDocker
    ? checkDockerFn()
    : { ok: true, available: true, skipped: true, version: null, reason: null };
  const localDockerImages = needsDocker && dockerStatus.ok
    ? new Set(listDockerImagesFn() ?? [])
    : new Set();

  let basePython = { ok: true, available: true, skipped: true, command: null, version: null, reason: null };
  let basePythonChecked = false;

  const selectedTaskIdsByBench = {};
  const benchSummaries = [];
  const missingBenchIds = [];
  const missingItems = [];
  let estimatedNewDiskMb = 0;

  let totalJobs = 0;
  let completedSkipped = 0;
  let terminalFailSkipped = 0;
  let remainingJobs = 0;
  let totalInputTokens = 0;
  let totalOutputTokens = 0;

  const perModelTokens = {};
  for (const m of models) {
    perModelTokens[m.id] = {
      id: m.id,
      label: m.label ?? m.model,
      model: m.model,
      pricing: m.pricing ?? null,
      remainingJobs: 0,
      estInputTokens: 0,
      estOutputTokens: 0,
      minUsd: null,
      maxUsd: null,
    };
  }

  for (const bid of benchIds) {
    const meta = manifest?.benchmarks?.[bid] ?? {};
    const prof = BENCH_RESOURCE_PROFILES[bid] ?? {
      datasetMb: 5,
      dockerMbPerTask: 0,
      pythonVenvMb: 0,
      avgInputTokens: 200000,
      avgOutputTokens: 5000,
      typicalCacheRatio: 0.65,
      requiresDocker: false,
      requiresPython: false,
    };
    const taskIds = samplingMap?.[bid]?.taskIds ?? meta.curatedTaskIds ?? [];
    selectedTaskIdsByBench[bid] = [...taskIds];
    const kTrials = Number(meta.kTrials ?? 1);

    let datasetReady = bid === 'P0' || bid === 'B04';
    let datasetPath = null;
    let dockerImagesMissing = 0;
    let dockerTasksMissing = 0;
    let venvReady = true;
    let newDiskMb = 0;

    if (bid === 'P0' || bid === 'B04') {
      datasetReady = true;
    } else if (bid === 'B09' || bid === 'B10') {
      const pyEnv = checkLocalPythonBenchEnv(bid, { cacheDir, env });
      datasetReady = pyEnv.dataReady;
      venvReady = pyEnv.venvReady;
      datasetPath = pyEnv.dataReady ? pyEnv.dataDir : null;
      if (!pyEnv.ready) {
        newDiskMb = prof.pythonVenvMb;
        if (!basePythonChecked) {
          basePython = checkPythonFn();
          basePythonChecked = true;
        }
      }
    } else {
      datasetPath = findDatasetFile(bid, cacheDir);
      datasetReady = Boolean(datasetPath);
      if (!datasetReady) {
        newDiskMb += prof.datasetMb;
      }
      if (prof.requiresDocker) {
        const uniqueSubIds = [...new Set(taskIds.flatMap((tid) => parseChainTaskId(tid).subTaskIds))];
        if (!datasetReady) {
          dockerTasksMissing = uniqueSubIds.length;
          dockerImagesMissing = bid === 'B05' ? uniqueSubIds.length * 2 : uniqueSubIds.length;
          newDiskMb += uniqueSubIds.length * prof.dockerMbPerTask;
        } else {
          const index = runConfig.datasetIndexes?.[bid];
          const items = index ? readIndexedItems(datasetPath, index, uniqueSubIds) : readDatasetItemsSafe(datasetPath);
          const idKey = bid === 'B05' ? 'task_id' : 'instance_id';
          const byId = new Map(items.map((x) => [String(x[idKey] ?? x.id), x]));
          const seenMissingImages = new Set();
          let missingSubDatasetItems = 0;
          for (const subId of uniqueSubIds) {
            const matchedItem = byId.get(String(subId));
            let reqImgs = resolveRequiredTaskDockerImages(bid, subId, matchedItem);
            if (!matchedItem && bid !== 'B05') {
              missingSubDatasetItems += 1;
              if (bid === 'B06' && String(subId).includes('__')) {
                reqImgs = resolveRequiredTaskDockerImages(bid, subId, { instance_id: subId });
              }
            }
            const missingForSub = dockerStatus.ok
              ? reqImgs.filter((img) => !localDockerImages.has(img))
              : reqImgs;
            if (missingForSub.length > 0 || (!matchedItem && reqImgs.length === 0)) {
              dockerTasksMissing += 1;
              for (const img of missingForSub) seenMissingImages.add(img);
              if (!matchedItem && reqImgs.length === 0) dockerImagesMissing += 1;
            }
          }
          dockerImagesMissing += seenMissingImages.size;
          if (missingSubDatasetItems > 0) {
            datasetReady = false;
            newDiskMb += prof.datasetMb;
          }
          newDiskMb += dockerTasksMissing * prof.dockerMbPerTask;
        }
      }
    }

    const ready = datasetReady && venvReady && dockerImagesMissing === 0;
    if (!ready) {
      missingBenchIds.push(bid);
      missingItems.push({
        benchId: bid,
        datasetMissing: !datasetReady,
        venvMissing: !venvReady,
        dockerTasksMissing,
        dockerImagesMissing,
        estimatedMb: Math.round(newDiskMb),
      });
    }
    estimatedNewDiskMb += newDiskMb;

    let benchRemainingJobs = 0;
    let benchInTok = 0;
    let benchOutTok = 0;
    for (const [i,tid] of taskIds.entries()) {
      const scenario = sourceScenario(bid,samplingMap[bid]?.taskSizes?.[i]);
      const chainFactor = Math.max(1, parseChainTaskId(tid).subTaskIds.length);
      // B10 chain shifts skip the 41K synthetic policy padding and accumulate real tool traces (~55% of padded single-ticket average per ticket)
      const baseTaskIn = bid === 'B10' && chainFactor > 1
        ? Math.round(prof.avgInputTokens * 0.55 * chainFactor)
        : prof.avgInputTokens * chainFactor;
      for (let trial = 1; trial <= kTrials; trial++) {
        const effTaskId = kTrials > 1 ? `${tid}_t${trial}` : tid;
        for (const armSpec of arms) {
          const depth = bid === 'B04' && runConfig.depthProbes && (armSpec.adapter ?? armSpec.id) !== 'uncompressed';
          // Four optional probes in addition to five pairs of regular turns.
          const estTaskIn = scenario?.input ?? Math.round(baseTaskIn * (depth ? 1.4 : 1));
          const estTaskOut = scenario?.output ?? Math.round(prof.avgOutputTokens * chainFactor * (depth ? 1.4 : 1));
          for (const modelSpec of models) {
            totalJobs += 1;
            const k = `${bid}::${effTaskId}::${modelSpec.id}::${armSpec.id}`;
            if (completedKeys.has(k)) {
              completedSkipped += 1;
              continue;
            }
            if (terminalFailKeys.has(k)) {
              terminalFailSkipped += 1;
              continue;
            }
            remainingJobs += 1;
            benchRemainingJobs += 1;
            totalInputTokens += estTaskIn;
            totalOutputTokens += estTaskOut;
            benchInTok += estTaskIn;
            benchOutTok += estTaskOut;
            const pm = perModelTokens[modelSpec.id];
            if (pm) {
              pm.remainingJobs += 1;
              pm.estInputTokens += estTaskIn;
              pm.estOutputTokens += estTaskOut;
            }
          }
        }
      }
    }

    benchSummaries.push({
      benchId: bid,
      name: meta.name ?? bid,
      tasksSelected: taskIds.length,
      kTrials,
      remainingJobs: benchRemainingJobs,
      ready,
      datasetReady,
      venvReady,
      dockerTasksMissing,
      dockerImagesMissing,
      estimatedNewDiskMb: Math.round(newDiskMb),
      estInputTokens: benchInTok,
      estOutputTokens: benchOutTok,
    });
  }

  estimatedNewDiskMb = Math.round(estimatedNewDiskMb);
  const freeDiskMb = getFreeDiskMb(cacheDir, statfsFn);
  const diskWarning = freeDiskMb !== null && estimatedNewDiskMb > 0 && freeDiskMb < Math.ceil(estimatedNewDiskMb * 1.3);

  const blockers = [];
  if (needsDocker && !dockerStatus.ok) {
    blockers.push({
      kind: 'docker',
      benches: benchIds.filter((bid) => BENCH_RESOURCE_PROFILES[bid]?.requiresDocker),
      messageEn: `Docker daemon is required for ${benchIds.filter((b) => BENCH_RESOURCE_PROFILES[b]?.requiresDocker).join(', ')} (${dockerStatus.reason}). Install/start Docker Desktop or Docker Engine first.`,
      messageZh: `${benchIds.filter((b) => BENCH_RESOURCE_PROFILES[b]?.requiresDocker).join(', ')} 需要运行中的 Docker（当前不可用: ${dockerStatus.reason}）。请先安装并启动 Docker Desktop / Docker Engine。`,
    });
  }
  const missingPyBenches = benchSummaries.filter((b) => (b.benchId === 'B09' || b.benchId === 'B10') && !b.ready).map((b) => b.benchId);
  if (missingPyBenches.length > 0 && basePythonChecked && !basePython.ok) {
    blockers.push({
      kind: 'python',
      benches: missingPyBenches,
      messageEn: `Python >= 3.10 is required to auto-setup ${missingPyBenches.join(', ')} (${basePython.reason}). Install Python 3.10+ first.`,
      messageZh: `自动配置 ${missingPyBenches.join(', ')} 需要 Python >= 3.10（当前检测失败: ${basePython.reason}）。请先安装 Python 3.10+。`,
    });
  }

  let allPriced = models.length > 0;
  let globalMinUsd = 0;
  let globalMaxUsd = 0;
  let unpricedInTokens = 0;
  let unpricedOutTokens = 0;

  for (const pm of Object.values(perModelTokens)) {
    if (pm.pricing) {
      pm.minUsd = Math.round(estimateUsdForPricing(pm.estInputTokens, pm.estOutputTokens, pm.pricing, 0.75) * 10000) / 10000;
      pm.maxUsd = Math.round(estimateUsdForPricing(pm.estInputTokens, pm.estOutputTokens, pm.pricing, 0.5) * 10000) / 10000;
      globalMinUsd += pm.minUsd;
      globalMaxUsd += pm.maxUsd;
    } else {
      allPriced = false;
      unpricedInTokens += pm.estInputTokens;
      unpricedOutTokens += pm.estOutputTokens;
    }
  }

  const budgetCapUsd = runConfig?.budget?.totalUsd ?? null;
  const needsJudge = benchIds.some(id => ['B01', 'B02', 'B11', 'B12', 'B14'].includes(id));
  if (budgetCapUsd !== null && (!allPriced || (needsJudge && runConfig.judge && !runConfig.judge.pricing))) {
    blockers.push({
      kind: 'pricing',
      messageEn: 'A USD budget requires pricing for every selected model and judge. Supply rates or omit the budget for token-only runs.',
      messageZh: '美元预算要求每个参评模型和评委已配置单价。请补齐单价，或移除预算并仅统计 Token。',
    });
  }
  const budgetWarning = Boolean(budgetCapUsd !== null && allPriced && globalMaxUsd > budgetCapUsd);
  const refLight = unpricedInTokens > 0 || !allPriced
    ? {
        minUsd: Math.round(estimateUsdForPricing(totalInputTokens, totalOutputTokens, REF_PRICING_LIGHT, 0.75) * 100) / 100,
        maxUsd: Math.round(estimateUsdForPricing(totalInputTokens, totalOutputTokens, REF_PRICING_LIGHT, 0.5) * 100) / 100,
      }
    : null;
  const refFlagship = unpricedInTokens > 0 || !allPriced
    ? {
        minUsd: Math.round(estimateUsdForPricing(totalInputTokens, totalOutputTokens, REF_PRICING_FLAGSHIP, 0.75) * 100) / 100,
        maxUsd: Math.round(estimateUsdForPricing(totalInputTokens, totalOutputTokens, REF_PRICING_FLAGSHIP, 0.5) * 100) / 100,
      }
    : null;

  return {
    cacheDir,
    profile: runConfig?.profile ?? 'custom',
    windowScale: runConfig?.windowScale ?? null,
    windowOverride: runConfig?.windowOverride ?? null,
    retryFailed: Boolean(runConfig?.retryFailed),
    depthProbes: Boolean(runConfig?.depthProbes), noRecall: Boolean(runConfig?.noRecall),
    externalScenarios: benchIds.filter(id => ['B15','B16'].includes(id)),
    benchmarks: benchSummaries,
    selectedTaskIdsByBench,
    missingBenchIds,
    missingItems,
    needsDocker,
    needsPython,
    docker: dockerStatus,
    python: basePython,
    blockers,
    estimatedNewDiskMb,
    freeDiskMb,
    diskWarning,
    jobs: {
      total: totalJobs,
      completedSkipped,
      terminalFailSkipped,
      remaining: remainingJobs,
    },
    tokens: {
      totalInputTokens,
      totalOutputTokens,
      totalTokens: totalInputTokens + totalOutputTokens,
    },
    cost: {
      allPriced,
      perModel: Object.values(perModelTokens),
      globalMinUsd: allPriced ? Math.round(globalMinUsd * 100) / 100 : null,
      globalMaxUsd: allPriced ? Math.round(globalMaxUsd * 100) / 100 : null,
      budgetCapUsd,
      budgetWarning,
      referenceTiers: {
        light: refLight,
        flagship: refFlagship,
      },
    },
  };
}

function fmtSizeMb(mb) {
  if (mb >= 1024) return `${(mb / 1024).toFixed(2)} GB`;
  return `${Math.round(mb)} MB`;
}

function fmtTokens(tok) {
  if (tok >= 1_000_000) return `${(tok / 1_000_000).toFixed(2)}M`;
  if (tok >= 1_000) return `${(tok / 1_000).toFixed(1)}k`;
  return String(tok);
}

/**
 * Format pre-run storage & cost preflight summary in English or Chinese.
 */
export function formatPreflightPlan(plan, { lang = 'en' } = {}) {
  const isZh = String(lang ?? 'en').toLowerCase() === 'zh';
  const lines = [];
  if (plan.depthProbes) lines.push(isZh
    ? '独立 B04 代次诊断。每个压缩臂每题最多额外复问 4 次，预估用量按 14/10 折算。工具循环与重试可能增加费用。'
    : 'Detached B04 diagnostics. Up to four extra probes per compacting arm and task. Estimates scale by 14/10. Tool loops and retries may cost more.');
  if (plan.noRecall) lines.push(isZh ? '已禁用注册的历史回查工具。' : 'Registered history tools are disabled.');
  lines.push(isZh
    ? '=== 运行前存储空间与 API 费用预检 (Preflight) ==='
    : '=== Storage & API Cost Preflight ===');
  const winNote = plan.windowOverride
    ? (isZh
        ? ` | 统一窗口: ${Math.round(plan.windowOverride.contextWindow / 1000)}K (触发 ${Math.round((plan.windowOverride.contextWindow * plan.windowOverride.thresholdRatio) / 1000)}K / 保留 ${Math.round((plan.windowOverride.contextWindow * plan.windowOverride.retainRatio) / 1000)}K)`
        : ` | Window: ${Math.round(plan.windowOverride.contextWindow / 1000)}K (threshold ${Math.round((plan.windowOverride.contextWindow * plan.windowOverride.thresholdRatio) / 1000)}K, retain ${Math.round((plan.windowOverride.contextWindow * plan.windowOverride.retainRatio) / 1000)}K)`)
    : '';
  lines.push(isZh
    ? `缓存目录: ${plan.cacheDir} | 套件档位: ${plan.profile}${winNote}`
    : `Cache Dir: ${plan.cacheDir} | Profile: ${plan.profile}${winNote}`);

  lines.push('');
  lines.push(isZh
    ? '题库就绪与新增磁盘估算:'
    : 'Benchmark Readiness & New Disk Estimate:');
  for (const b of plan.benchmarks) {
    const status = b.ready
      ? (isZh ? '[已就绪]' : '[READY]')
      : (isZh ? '[需准备]' : '[MISSING]');
    const extra = [];
    if (!b.datasetReady) extra.push(isZh ? '缺题库文件' : 'dataset');
    if (!b.venvReady) extra.push(isZh ? '缺 Python venv' : 'python venv');
    if (b.dockerTasksMissing > 0) extra.push(isZh ? `缺 ${b.dockerImagesMissing} 个镜像` : `${b.dockerImagesMissing} docker img(s)`);
    const diskStr = b.estimatedNewDiskMb > 0 ? `+${fmtSizeMb(b.estimatedNewDiskMb)}` : '0 MB';
    const trialStr = b.kTrials > 1 ? ` ×${b.kTrials} trials` : '';
    lines.push(`  ${b.benchId} ${status} tasks=${b.tasksSelected}${trialStr}, jobs=${b.remainingJobs}, disk=${diskStr}${extra.length ? ` (${extra.join(', ')})` : ''}`);
  }

  lines.push('');
  const freeStr = plan.freeDiskMb !== null ? fmtSizeMb(plan.freeDiskMb) : (isZh ? '未知' : 'unknown');
  lines.push(isZh
    ? `预计新增磁盘占用: ${fmtSizeMb(plan.estimatedNewDiskMb)} | 目标盘剩余空间: ${freeStr}`
    : `Estimated New Disk: ${fmtSizeMb(plan.estimatedNewDiskMb)} | Disk Free Space: ${freeStr}`);
  if (plan.diskWarning) {
    lines.push(isZh
      ? `[WARN] 目标磁盘剩余空间 (${freeStr}) 低于安全阈值（预计新增 × 1.3 = ${fmtSizeMb(Math.ceil(plan.estimatedNewDiskMb * 1.3))}），请清理磁盘或通过 --cache-dir 指向大空间分区！`
      : `[WARN] Free disk space (${freeStr}) is below 1.3x estimated new disk usage (${fmtSizeMb(Math.ceil(plan.estimatedNewDiskMb * 1.3))}). Free space or pass --cache-dir to another drive.`);
  }

  if (plan.blockers.length > 0) {
    lines.push('');
    for (const blk of plan.blockers) {
      lines.push(`[BLOCKER/${blk.kind.toUpperCase()}] ${isZh ? blk.messageZh : blk.messageEn}`);
    }
  }

  lines.push('');
  const termSkip = Number(plan.jobs.terminalFailSkipped ?? 0);
  lines.push(isZh
    ? `任务调度总量: ${plan.jobs.remaining} 个待执行 Job（总计 ${plan.jobs.total}，已跳过 --resume 完成项 ${plan.jobs.completedSkipped}${termSkip > 0 ? `，确定性失败 ${termSkip}` : ''}）`
    : `Jobs to Run: ${plan.jobs.remaining} remaining (total ${plan.jobs.total}, resume skipped completed=${plan.jobs.completedSkipped}${termSkip > 0 ? `, terminalFail=${termSkip}` : ''})`);
  if (termSkip > 0) {
    lines.push(isZh
      ? `[SKIP TERMINAL-FAIL] 已跳过 ${termSkip} 条非瞬态确定性失败历史记录（如需强制重跑请传 --retry-failed）`
      : `[SKIP TERMINAL-FAIL] Skipped ${termSkip} deterministic non-transient failure(s) from previous results (pass --retry-failed to force re-run).`);
  }
  if (plan.externalScenarios?.length) {
    const totals = 'Input ~' + fmtTokens(plan.tokens.totalInputTokens) + ' | Output ~' + fmtTokens(plan.tokens.totalOutputTokens);
    lines.push(totals, isZh
      ? '外部题按假设估算。B15 按逐步累积的完整历史和每轮 32 输出，B16 按每 3 字节 1 token 和 16 输出。费用假设缓存命中 50%–75%。未含额外压缩、回查和重试，实际可能更高或更低。'
      : 'Scenario only. B15 assumes growing full history and 32 output tokens per turn. B16 assumes 3 bytes per token and 16 output tokens. Prices assume 50–75% cache hits. Compaction, retrieval and retries can change costs.');
  } else lines.push(isZh
    ? `经验 Token 预估: Input ~${fmtTokens(plan.tokens.totalInputTokens)} | Output ~${fmtTokens(plan.tokens.totalOutputTokens)}（按真实多臂历史均值，含 50%–75% 缓存命中区间）`
    : `Estimated Tokens: Input ~${fmtTokens(plan.tokens.totalInputTokens)} | Output ~${fmtTokens(plan.tokens.totalOutputTokens)} (empirical multi-arm averages, 50%–75% cache hit range)`);

  for (const pm of plan.cost.perModel) {
    if (pm.pricing) {
      lines.push(isZh
        ? `  模型 [${pm.id}] (${pm.model}): 预估 $${pm.minUsd.toFixed(2)} – $${pm.maxUsd.toFixed(2)} USD`
        : `  Model [${pm.id}] (${pm.model}): est. $${pm.minUsd.toFixed(2)} – $${pm.maxUsd.toFixed(2)} USD`);
    } else {
      lines.push(isZh
        ? `  模型 [${pm.id}] (${pm.model}): 未配置单价（Input ~${fmtTokens(pm.estInputTokens)}, Output ~${fmtTokens(pm.estOutputTokens)}）`
        : `  Model [${pm.id}] (${pm.model}): unpriced (Input ~${fmtTokens(pm.estInputTokens)}, Output ~${fmtTokens(pm.estOutputTokens)})`);
    }
  }

  if (plan.cost.allPriced) {
    lines.push(isZh
      ? `预估总费用区间: $${plan.cost.globalMinUsd.toFixed(2)} – $${plan.cost.globalMaxUsd.toFixed(2)} USD${plan.cost.budgetCapUsd !== null ? ` (预算上限: $${plan.cost.budgetCapUsd.toFixed(2)})` : ''}`
      : `Estimated Total Cost: $${plan.cost.globalMinUsd.toFixed(2)} – $${plan.cost.globalMaxUsd.toFixed(2)} USD${plan.cost.budgetCapUsd !== null ? ` (Budget cap: $${plan.cost.budgetCapUsd.toFixed(2)})` : ''}`);
    if (plan.cost.budgetWarning) {
      lines.push(isZh
        ? `[WARN] 预估最高费用 ($${plan.cost.globalMaxUsd.toFixed(2)}) 已超过 --budget-usd ($${plan.cost.budgetCapUsd.toFixed(2)})，运行中可能提前触发熔断。`
        : `[WARN] Estimated upper cost ($${plan.cost.globalMaxUsd.toFixed(2)}) exceeds --budget-usd ($${plan.cost.budgetCapUsd.toFixed(2)}); budget guard may halt mid-run.`);
    }
  } else if (plan.cost.referenceTiers?.light && plan.cost.referenceTiers?.flagship) {
    const l = plan.cost.referenceTiers.light;
    const f = plan.cost.referenceTiers.flagship;
    lines.push(isZh
      ? `参考费用两档（未传模型单价）: 轻量档($0.25/$1.00 per 1M) ~$${l.minUsd.toFixed(2)}–$${l.maxUsd.toFixed(2)} | 旗舰档($2.50/$10.00 per 1M) ~$${f.minUsd.toFixed(2)}–$${f.maxUsd.toFixed(2)}。配置模型和评委单价后可用 --budget-usd <N> 预留每次请求费用。`
      : `Reference Cost Tiers (unpriced): Light ($0.25/$1.00 per 1M) ~$${l.minUsd.toFixed(2)}–$${l.maxUsd.toFixed(2)} | Flagship ($2.50/$10.00 per 1M) ~$${f.minUsd.toFixed(2)}–$${f.maxUsd.toFixed(2)}. Set model and judge rates to reserve each attempt with --budget-usd <N>.`);
  }
  lines.push('================================================');
  return lines.join('\n');
}
