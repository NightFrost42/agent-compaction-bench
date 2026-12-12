import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { hasDshSessionRuntime } from './dsh-session-compat.mjs';

export const BENCHMARKS_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const MANIFEST_PATH = path.join(BENCHMARKS_ROOT, 'manifests', 'curated.json');

export const VALID_ADAPTER_TYPES = new Set(['uncompressed', 'dsh-basic', 'dsh-plugin', 'generic-fn', 'head-drop']);

export const DEFAULT_ARMS = Object.freeze([
  { id: 'uncompressed', adapter: 'uncompressed' },
  { id: 'dsh-basic', adapter: 'dsh-basic' },
  { id: 'sliding-window', adapter: 'generic-fn', entry: 'sliding-window' },
]);

export const DEFAULT_NO_DSH_ARMS = Object.freeze([
  { id: 'uncompressed', adapter: 'uncompressed' },
  { id: 'sliding-window', adapter: 'generic-fn', entry: 'sliding-window' },
]);

export const CAPABILITY_CATEGORY_BENCH_MAP = Object.freeze({
  memory: ['B01', 'B11', 'B12'],
  precision: ['B13', 'B14', 'B16'],
  instruction: ['B02'],
  fidelity: ['B03', 'B04', 'B15'],
  coding: ['B05', 'B06', 'B07', 'B08'],
  policy: ['B09', 'B10'],
});

export function loadCuratedManifest() {
  return JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));
}

/**
 * Parse a numeric flag as finite number or return `null` when unset.
 */
function optNum(val) {
  if (val === undefined || val === null || val === '') return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

/**
 * Build pricing per-token rates from per-1M USD flags, or return `null` when unpriced.
 */
export function buildPricingSpec({ inputPer1M, cachedPer1M, cacheWritePer1M, outputPer1M } = {}) {
  const inp = optNum(inputPer1M);
  const out = optNum(outputPer1M);
  if ([inputPer1M, outputPer1M, cachedPer1M, cacheWritePer1M].every(v => v == null || v === '')) return null;
  const cached = optNum(cachedPer1M);
  const write = optNum(cacheWritePer1M);
  if (inp == null || out == null || [inp, out, cached, write].some(n => n != null && n < 0) ||
      (cachedPer1M != null && cachedPer1M !== '' && cached == null) ||
      (cacheWritePer1M != null && cacheWritePer1M !== '' && write == null)) {
    throw new Error('Pricing requires finite nonnegative input and output rates. Use explicit 0 for free tokens.');
  }
  return {
    inputPer1M: inp ?? 0,
    cachedPer1M: cached ?? inp ?? 0,
    cacheWritePer1M: write ?? (inp ?? 0),
    outputPer1M: out ?? 0,
    prompt: (inp ?? 0) / 1e6,
    input_cache_read: (cached ?? inp ?? 0) / 1e6,
    input_cache_write: (write ?? (inp ?? 0)) / 1e6,
    completion: (out ?? 0) / 1e6,
  };
}

/**
 * Compute USD cost for a single wire call, or `null` when pricing was not supplied.
 */
export function computeUsd(usage, pricing) {
  if (!pricing || usage?.invalidCacheUsage || !Number.isFinite(usage?.inputTokens) || !Number.isFinite(usage?.outputTokens)) return null;
  const cached = Math.min(usage.inputTokens, usage.cachedInputTokens ?? 0);
  const write = Math.min(Math.max(0, usage.inputTokens - cached), usage.cacheWriteTokens ?? 0);
  const nonCached = Math.max(0, usage.inputTokens - cached - write);
  const usd =
    nonCached * pricing.prompt +
    cached * (pricing.input_cache_read ?? pricing.prompt) +
    write * (pricing.input_cache_write ?? pricing.prompt) +
    usage.outputTokens * pricing.completion;
  return Math.round(usd * 1e7) / 1e7;
}

function listHostModuleCandidates(explicitPath = null) {
  const candidates = [
    explicitPath,
    process.env.DSH_HOST_MODULES,
    process.env.DSH_TEST_NODE_MODULES,
    path.join(BENCHMARKS_ROOT, 'node_modules'),
  ].filter(Boolean);

  const home = os.homedir();
  const localApp = process.env.LOCALAPPDATA ?? path.join(home, 'AppData', 'Local');
  candidates.push(
    path.join(localApp, 'Programs', 'DeepSeek Harness', 'resources', 'app.asar.unpacked', 'node_modules'),
    path.join(localApp, 'Programs', 'DeepSeek Harness', 'resources', 'app', 'node_modules'),
    '/Applications/DeepSeek Harness.app/Contents/Resources/app/node_modules',
    '/opt/DeepSeek Harness/resources/app/node_modules',
    path.join(home, '.local', 'share', 'deepseek-harness', 'node_modules'),
  );
  return candidates;
}

/**
 * Locate DeepSeek Harness runtime `node_modules` containing `@deepseek-ai/*`, returning `null` if unavailable.
 */
export function tryResolveHostModules(explicitPath = null) {
  for (const cand of listHostModuleCandidates(explicitPath)) {
    const resolved = path.resolve(cand);
    if (hasDshSessionRuntime(resolved)) {
      return resolved;
    }
  }
  return null;
}

/**
 * Locate DeepSeek Harness runtime `node_modules` containing `@deepseek-ai/*`, throwing if not found.
 */
export function resolveHostModules(explicitPath = null) {
  const resolved = tryResolveHostModules(explicitPath);
  if (resolved) return resolved;
  throw new Error(
    'DSH host runtime modules not found. Pass --host-modules <path> or set DSH_HOST_MODULES / DSH_TEST_NODE_MODULES to a directory containing @deepseek-ai/dsh-session or @deepseek-ai/dsh-session-store.',
  );
}

function resolveEntryPath(entry, configDir) {
  if (!entry) return undefined;
  const raw = String(entry).trim();
  if (!raw) return undefined;
  if (raw === 'sliding-window' || raw === 'builtin:sliding-window') return raw;
  if (path.isAbsolute(raw)) return raw;
  const baseDir = configDir ? path.resolve(configDir) : process.cwd();
  const candidate = path.resolve(baseDir, raw);
  if (raw.startsWith('.') || raw.startsWith('/') || raw.startsWith('\\') || fs.existsSync(candidate)) {
    return candidate;
  }
  return raw;
}

/**
 * Normalize a single arm specification (object or shorthand string) into `{ id, adapter, entry?, exportName?, subpath?, config?, label? }`.
 */
export function normalizeArmSpec(rawArm, { configDir = null, declaredArmsMap = null } = {}) {
  if (typeof rawArm === 'string') {
    const key = rawArm.trim();
    if (!key) throw new Error('Empty arm entry in --arms.');
    if (declaredArmsMap?.has(key)) {
      return declaredArmsMap.get(key);
    }
    if (key === 'uncompressed') return { id: 'uncompressed', adapter: 'uncompressed' };
    if (key === 'dsh-basic') return { id: 'dsh-basic', adapter: 'dsh-basic' };
    if (key === 'head-drop') return { id: 'head-drop', adapter: 'head-drop' };
    if (key === 'sliding-window' || key === 'builtin:sliding-window') {
      return { id: 'sliding-window', adapter: 'generic-fn', entry: 'sliding-window' };
    }
    if (key === 'naive-summary' || key === 'builtin:naive-summary') {
      return { id: 'naive-summary', adapter: 'generic-fn', entry: 'naive-summary' };
    }
    if (key.startsWith('generic-fn:')) {
      const entryRaw = key.slice('generic-fn:'.length).trim();
      if (!entryRaw) throw new Error(`Invalid arm shorthand "${key}": missing entry path or package.`);
      const entry = resolveEntryPath(entryRaw, configDir);
      const id = path.basename(entry, path.extname(entry)) || 'generic-fn';
      return { id, adapter: 'generic-fn', entry };
    }
    if (key.startsWith('dsh-plugin:')) {
      const entryRaw = key.slice('dsh-plugin:'.length).trim();
      if (!entryRaw) throw new Error(`Invalid arm shorthand "${key}": missing plugin path or package.`);
      const entry = resolveEntryPath(entryRaw, configDir);
      const id = path.basename(entry) || 'dsh-plugin';
      return { id, adapter: 'dsh-plugin', entry };
    }
    throw new Error(
      `Unknown arm shorthand "${key}". Use one of: uncompressed, dsh-basic, sliding-window, naive-summary, generic-fn:<entry>, dsh-plugin:<entry>, or declare { "id": "${key}", "adapter": "...", "entry": "..." } in config.json.`,
    );
  }

  if (!rawArm || typeof rawArm !== 'object') {
    throw new Error(`Invalid arm specification: expected string or object, got ${typeof rawArm}.`);
  }
  const id = String(rawArm.id ?? '').trim();
  const adapter = String(rawArm.adapter ?? '').trim();
  if (!id) throw new Error('Arm object must specify a non-empty `id`.');
  if (!VALID_ADAPTER_TYPES.has(adapter)) {
    throw new Error(
      `Invalid adapter "${adapter}" for arm "${id}". Expected one of: ${[...VALID_ADAPTER_TYPES].join(', ')}.`,
    );
  }
  const entry = rawArm.entry !== undefined && rawArm.entry !== null
    ? resolveEntryPath(rawArm.entry, configDir)
    : undefined;
  if ((adapter === 'dsh-plugin' || adapter === 'generic-fn') && !entry) {
    throw new Error(`Arm "${id}" with adapter "${adapter}" requires a non-empty \`entry\`.`);
  }
  return {
    id,
    adapter,
    ...(entry ? { entry } : {}),
    ...(rawArm.exportName ? { exportName: String(rawArm.exportName) } : {}),
    ...(rawArm.subpath ? { subpath: String(rawArm.subpath) } : {}),
    ...(rawArm.label ? { label: String(rawArm.label) } : {}),
    ...(rawArm.config && typeof rawArm.config === 'object' ? { config: structuredClone(rawArm.config) } : {}),
  };
}

/**
 * Normalize CLI `--arms` + config file `arms` array (objects or strings) into deduplicated arm objects.
 */
export function normalizeArms({ flagsArms = null, fileArms = null, configDir = null, noDsh = false } = {}) {
  const declaredArmsMap = new Map();
  if (Array.isArray(fileArms)) {
    for (const item of fileArms) {
      if (item && typeof item === 'object' && item.id) {
        declaredArmsMap.set(String(item.id).trim(), normalizeArmSpec(item, { configDir }));
      }
    }
  }

  let rawList;
  if (flagsArms !== null && flagsArms !== undefined && flagsArms !== '' && flagsArms !== true) {
    rawList = Array.isArray(flagsArms)
      ? flagsArms
      : String(flagsArms).split(',').map((s) => s.trim()).filter(Boolean);
  } else if (Array.isArray(fileArms) && fileArms.length > 0) {
    rawList = fileArms;
  } else if (typeof fileArms === 'string' && fileArms.trim()) {
    rawList = fileArms.split(',').map((s) => s.trim()).filter(Boolean);
  } else {
    rawList = noDsh ? [...DEFAULT_NO_DSH_ARMS] : [...DEFAULT_ARMS];
  }

  const normalized = rawList.map((item) => normalizeArmSpec(item, { configDir, declaredArmsMap }));
  const seen = new Set();
  for (const arm of normalized) {
    if (seen.has(arm.id)) {
      throw new Error(`Duplicate arm id "${arm.id}" in arms configuration.`);
    }
    seen.add(arm.id);
    if (noDsh && (arm.adapter === 'dsh-basic' || (arm.adapter === 'dsh-plugin' && !arm.config?.standaloneHost))) {
      throw Object.assign(
        new Error(
          `NO_DSH_CONFLICT: arm "${arm.id}" (adapter="${arm.adapter}") requires DSH runtime modules and cannot be used with --no-dsh.`,
        ),
        { code: 'NO_DSH_CONFLICT', armId: arm.id, adapter: arm.adapter },
      );
    }
  }
  return normalized;
}

/**
 * Parse a `K:V,K2:V2` CSV string or plain object into `[key, rawValue]` pairs.
 */
function parseKeyValEntries(raw, flagName) {
  if (raw === true || Array.isArray(raw)) {
    throw new Error(`${flagName} requires key:value pairs (e.g. "B01:6,B06:4").`);
  }
  const pairs = [];
  const seenRaw = new Set();
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return [];
    for (const part of trimmed.split(',')) {
      const token = part.trim();
      if (!token) throw new Error(`Invalid empty entry in ${flagName}: "${raw}".`);
      const colonIdx = token.indexOf(':');
      if (colonIdx <= 0 || colonIdx === token.length - 1) {
        throw new Error(`Invalid ${flagName} entry "${token}". Expected "<key>:<number>".`);
      }
      const k = token.slice(0, colonIdx).trim();
      const v = token.slice(colonIdx + 1).trim();
      if (seenRaw.has(k.toLowerCase())) {
        throw new Error(`Duplicate key "${k}" in ${flagName}.`);
      }
      seenRaw.add(k.toLowerCase());
      pairs.push([k, v, true]);
    }
    return pairs;
  }
  if (typeof raw === 'object' && raw !== null) {
    for (const [k, v] of Object.entries(raw)) {
      pairs.push([String(k).trim(), v, false]);
    }
    return pairs;
  }
  throw new Error(`Invalid ${flagName} value: expected key:value string or object.`);
}

/**
 * Parse & validate per-benchmark sampling limits (`benchLimits` / `--bench-limits B01:6,B06:4`).
 */
export function parseBenchLimitsSpec(raw, manifest = loadCuratedManifest()) {
  if (raw === undefined || raw === null || raw === '') return null;
  const pairs = parseKeyValEntries(raw, '--bench-limits');
  if (pairs.length === 0) return null;
  const out = {};
  for (const [rawKey, rawVal, fromString] of pairs) {
    const benchId = rawKey.toUpperCase();
    if (!manifest?.benchmarks?.[benchId]) {
      throw new Error(
        `Unknown benchmark "${rawKey}" in benchLimits/--bench-limits. Known benchmarks: ${Object.keys(manifest?.benchmarks ?? {}).join(', ')}.`,
      );
    }
    if (fromString && !/^\d+$/.test(String(rawVal))) {
      throw new Error(`Invalid benchLimits count for "${benchId}": expected positive integer >= 1, got "${rawVal}".`);
    }
    const n = Number(rawVal);
    if (!Number.isInteger(n) || n < 1) {
      throw new Error(`Invalid benchLimits count for "${benchId}": expected positive integer >= 1, got ${JSON.stringify(rawVal)}.`);
    }
    if (Object.hasOwn(out, benchId)) {
      throw new Error(`Duplicate benchmark "${benchId}" in benchLimits/--bench-limits.`);
    }
    out[benchId] = n;
  }
  return Object.keys(out).length > 0 ? out : null;
}

/**
 * Parse & validate custom scoring weights (`weights` / `--weights`) by benchmark ID or capability category.
 */
export function parseWeightsSpec(raw, manifest = loadCuratedManifest()) {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw === 'object' && raw !== null && !Array.isArray(raw) && typeof raw.kind === 'string' && raw.raw && typeof raw.raw === 'object') {
    return parseWeightsSpec(raw.raw, manifest);
  }
  const pairs = parseKeyValEntries(raw, '--weights');
  if (pairs.length === 0) return null;

  const out = {};
  let detectedKind = null;
  const nonP0Benches = Object.keys(manifest?.benchmarks ?? {}).filter((b) => b !== 'P0');
  const categoryNames = Object.keys(CAPABILITY_CATEGORY_BENCH_MAP);

  for (const [rawKey, rawVal] of pairs) {
    const lower = rawKey.toLowerCase();
    const upper = rawKey.toUpperCase();
    let keyKind = null;
    let normKey = null;

    if (Object.hasOwn(CAPABILITY_CATEGORY_BENCH_MAP, lower)) {
      keyKind = 'category';
      normKey = lower;
    } else if (upper !== 'P0' && manifest?.benchmarks?.[upper]) {
      keyKind = 'benchmark';
      normKey = upper;
    } else {
      throw new Error(
        `Unknown weights key "${rawKey}". Expected non-P0 benchmarks (${nonP0Benches.join(', ')}) or categories (${categoryNames.join(', ')}).`,
      );
    }

    if (detectedKind && detectedKind !== keyKind) {
      throw new Error(`Cannot mix benchmark IDs and capability categories in --weights ("${rawKey}" conflicts with ${detectedKind} mode).`);
    }
    detectedKind = keyKind;

    const num = Number(rawVal);
    if (rawVal === '' || rawVal === null || rawVal === undefined || typeof rawVal === 'boolean' || !Number.isFinite(num) || num <= 0) {
      throw new Error(`Invalid weight for "${normKey}": expected positive finite number > 0, got ${JSON.stringify(rawVal)}.`);
    }
    if (Object.hasOwn(out, normKey)) {
      throw new Error(`Duplicate key "${normKey}" in weights/--weights.`);
    }
    out[normKey] = num;
  }

  return detectedKind ? { kind: detectedKind, raw: out } : null;
}

const WINDOW_SCALES = Object.freeze({
  '100k': Object.freeze({ scale: '100k', contextWindow: 100000, thresholdRatio: 0.80, retainRatio: 0.10 }),
});

/**
 * Parse optional `--window-scale` / `windowScale` override (currently supports `100k`).
 */
export function parseWindowScaleSpec(raw) {
  if (raw === undefined || raw === null || raw === '' || raw === false) return null;
  if (typeof raw === 'boolean') {
    throw new Error('--window-scale requires a value (supported: 100k).');
  }
  const key = String(raw).trim().toLowerCase();
  if (!key) return null;
  const spec = WINDOW_SCALES[key];
  if (!spec) {
    throw new Error(`Invalid --window-scale "${raw}". Expected one of: ${Object.keys(WINDOW_SCALES).join(', ')}.`);
  }
  return { ...spec };
}

/**
 * Normalize scoring weights across active non-P0 benchmarks so `sum(w_b) = 1.0`.
 */
export function resolveBenchmarkWeights(weightsSpec, activeBenchMeta = [], manifest = loadCuratedManifest()) {
  const byId = new Map();
  for (const item of activeBenchMeta ?? []) {
    const bid = String(item?.benchId ?? '').toUpperCase();
    const att = Number(item?.attemptedCount ?? 0);
    if (!bid || bid === 'P0' || !Number.isFinite(att) || att <= 0) continue;
    byId.set(bid, Math.max(byId.get(bid) ?? 0, att));
  }
  const active = [...byId.entries()].map(([benchId, attemptedCount]) => ({ benchId, attemptedCount }));
  const totalTasks = active.reduce((s, b) => s + b.attemptedCount, 0);

  const spec = weightsSpec ? parseWeightsSpec(weightsSpec, manifest) : null;
  if (!spec) {
    const weightsByBench = {};
    const normalizedByBench = {};
    for (const b of active) {
      const w = totalTasks > 0 ? b.attemptedCount / totalTasks : 0;
      weightsByBench[b.benchId] = w;
      normalizedByBench[b.benchId] = Number(w.toFixed(6));
    }
    return {
      mode: 'task-count',
      kind: 'task-count',
      raw: null,
      weightsByBench,
      normalizedByBench,
      rawExpr: null,
      effExpr: active.map((b) => `${b.benchId}:${((weightsByBench[b.benchId] ?? 0) * 100).toFixed(1)}%`).join(', '),
      disclosureEn: 'task-count (default)',
      disclosureZh: '任务数加权（默认）',
    };
  }

  const rawWeights = {};
  for (const b of active) rawWeights[b.benchId] = 0;

  if (spec.kind === 'benchmark') {
    for (const b of active) {
      if (Object.hasOwn(spec.raw, b.benchId)) {
        rawWeights[b.benchId] = spec.raw[b.benchId];
      }
    }
  } else {
    for (const [cat, catWeight] of Object.entries(spec.raw)) {
      const catBenches = active.filter((b) => CAPABILITY_CATEGORY_BENCH_MAP[cat].includes(b.benchId));
      const catTasks = catBenches.reduce((s, b) => s + b.attemptedCount, 0);
      if (catTasks <= 0) continue;
      for (const b of catBenches) {
        rawWeights[b.benchId] += catWeight * (b.attemptedCount / catTasks);
      }
    }
  }

  const totalRaw = Object.values(rawWeights).reduce((s, v) => s + v, 0);
  if (active.length > 0 && totalRaw <= 0) {
    throw new Error(
      `Custom weights (${Object.keys(spec.raw).join(', ')}) matched 0 active non-P0 benchmarks (${active.map((b) => b.benchId).join(', ')}).`,
    );
  }

  const weightsByBench = {};
  const normalizedByBench = {};
  for (const b of active) {
    const w = totalRaw > 0 ? rawWeights[b.benchId] / totalRaw : 0;
    weightsByBench[b.benchId] = w;
    normalizedByBench[b.benchId] = Number(w.toFixed(6));
  }

  const rawExpr = Object.entries(spec.raw).map(([k, v]) => `${k}:${v}`).join(', ');
  const effExpr = active
    .filter((b) => weightsByBench[b.benchId] > 0)
    .map((b) => `${b.benchId}:${(weightsByBench[b.benchId] * 100).toFixed(1)}%`)
    .join(', ');

  return {
    mode: 'custom',
    kind: spec.kind,
    raw: { ...spec.raw },
    weightsByBench,
    normalizedByBench,
    rawExpr,
    effExpr,
    disclosureEn: `custom (${rawExpr})`,
    disclosureZh: `自定义 (${rawExpr})`,
  };
}

/**
 * Normalize CLI flags + optional JSON config file into a deterministic resolved config.
 */
export function resolveBenchmarkConfig(flags = {}, manifest = loadCuratedManifest(), paper = null) {
  const configPath = flags.config ? path.resolve(String(flags.config)) : null;
  const configDir = configPath ? path.dirname(configPath) : process.cwd();
  const fileCfg = configPath ? JSON.parse(fs.readFileSync(configPath, 'utf8')) : {};

  const get = (k, def = undefined) => (flags[k] !== undefined ? flags[k] : fileCfg[k] !== undefined ? fileCfg[k] : def);

  const reasoningEffortRaw = String(get('reasoning-effort', get('reasoningEffort', 'high'))).toLowerCase();
  const VALID_EFFORTS = new Set(['low', 'medium', 'high', 'none']);
  if (!VALID_EFFORTS.has(reasoningEffortRaw)) {
    throw new Error(`Invalid --reasoning-effort "${reasoningEffortRaw}". Expected one of: low, medium, high, none.`);
  }

  const profile = String(get('profile', 'core')).toLowerCase();
  if (!manifest.profiles[profile]) {
    throw new Error(`Unknown --profile "${profile}". Expected one of: ${Object.keys(manifest.profiles).join(', ')}.`);
  }

  const benchListRaw = get('benchmarks', null);
  const benchmarks = paper ? [...new Set(paper.tasks.map(t => t.benchId))].sort() : benchListRaw
    ? String(benchListRaw).split(',').map((s) => s.trim().toUpperCase()).filter(Boolean)
    : [...manifest.profiles[profile].benchmarks];

  for (const b of benchmarks) {
    if (!manifest.benchmarks[b]) {
      throw new Error(`Unknown benchmark "${b}" in --benchmarks.`);
    }
  }

  const samplingMode = String(get('sampling', 'curated')).toLowerCase();
  if (!['curated', 'random', 'custom'].includes(samplingMode)) {
    throw new Error(`Invalid --sampling "${samplingMode}". Expected curated, random, or custom.`);
  }
  const seed = Number.parseInt(String(get('seed', 42)), 10);
  if (!Number.isFinite(seed)) throw new Error('Invalid --seed value.');
  const limitRaw = get('limit', null);
  const limit = limitRaw !== null && limitRaw !== undefined ? Number.parseInt(String(limitRaw), 10) : null;
  const fileBenchLimits = parseBenchLimitsSpec(fileCfg.benchLimits ?? fileCfg.sampling?.benchLimits ?? null, manifest);
  const cliBenchLimits = parseBenchLimitsSpec(flags['bench-limits'] ?? flags.benchLimits ?? null, manifest);
  const benchLimits = (fileBenchLimits || cliBenchLimits)
    ? { ...(fileBenchLimits ?? {}), ...(cliBenchLimits ?? {}) }
    : null;
  const fileWeights = parseWeightsSpec(fileCfg.weights ?? null, manifest);
  const cliWeights = parseWeightsSpec(flags.weights ?? null, manifest);
  const weights = cliWeights ?? fileWeights ?? null;
  const customTasksRaw = get('tasks', null);
  const customTasks = customTasksRaw
    ? String(customTasksRaw).split(',').map((s) => s.trim()).filter(Boolean)
    : [];

  // A scaffolded config carries an inactive curated seed. The paper replaces it.
  if (paper && (benchListRaw != null || flags.seed != null || flags.sampling != null || samplingMode !== 'curated' ||
      limitRaw != null || benchLimits || customTasks.length || flags.seeds != null)) {
    throw new Error('PAPER_CONFLICT: the frozen paper already determines its sources, sampling and round.');
  }

  const concurrencyRaw = Number.parseInt(String(get('concurrency', 2)), 10);
  if (!Number.isInteger(concurrencyRaw) || concurrencyRaw < 1 || concurrencyRaw > 64) {
    throw new Error(`--concurrency must be an integer between 1 and 64 (got ${get('concurrency', 2)}).`);
  }

  const dockerConcInput = get('docker-concurrency', get('dockerConcurrency', null));
  const dockerConcurrency = dockerConcInput !== null && dockerConcInput !== undefined && String(dockerConcInput).trim() !== ''
    ? Number.parseInt(String(dockerConcInput), 10)
    : null;
  if (dockerConcurrency !== null && (!Number.isInteger(dockerConcurrency) || dockerConcurrency < 1 || dockerConcurrency > 16)) {
    throw new Error(`--docker-concurrency must be an integer between 1 and 16 (got ${dockerConcInput}).`);
  }

  const jobRetriesRaw = Number.parseInt(String(get('job-retries', get('jobRetries', 2))), 10);
  if (!Number.isInteger(jobRetriesRaw) || jobRetriesRaw < 0 || jobRetriesRaw > 5) {
    throw new Error(`--job-retries must be an integer between 0 and 5 (got ${get('job-retries', get('jobRetries', 2))}).`);
  }

  const langRaw = String(get('lang', 'en')).toLowerCase();
  if (langRaw !== 'en' && langRaw !== 'zh') {
    throw new Error(`Invalid --lang "${langRaw}". Expected "en" or "zh".`);
  }

  const budgetUsd = optNum(get('budget-usd', get('budgetUsd', null)));
  if (get('budget-usd', get('budgetUsd', null)) != null && !(budgetUsd > 0)) {
    throw new Error('--budget-usd must be a positive number.');
  }
  const maxTokens = Number.parseInt(String(get('max-tokens', get('maxTokens', 16384))), 10);

  const windowScaleSpec = parseWindowScaleSpec(get('window-scale', get('windowScale', null)));
  const profileWindowOverride = manifest.profiles[profile]?.windowOverride ?? null;
  const windowOverride = windowScaleSpec
    ? {
        contextWindow: windowScaleSpec.contextWindow,
        thresholdRatio: windowScaleSpec.thresholdRatio,
        retainRatio: windowScaleSpec.retainRatio,
      }
    : (profileWindowOverride && typeof profileWindowOverride === 'object'
        ? {
            contextWindow: Number(profileWindowOverride.contextWindow),
            thresholdRatio: Number(profileWindowOverride.thresholdRatio),
            retainRatio: Number(profileWindowOverride.retainRatio),
          }
        : null);
  const windowScale = windowScaleSpec?.scale
    ?? (windowOverride ? `${Math.round(windowOverride.contextWindow / 1000)}k` : null);

  const hasExplicitEffectiveWindow =
    flags['effective-window'] !== undefined ||
    flags.effectiveWindow !== undefined ||
    fileCfg['effective-window'] !== undefined ||
    fileCfg.effectiveWindow !== undefined;
  const effectiveWindow = hasExplicitEffectiveWindow
    ? Number.parseInt(String(get('effective-window', get('effectiveWindow', 200000))), 10)
    : (windowOverride?.contextWindow ?? 200000);

  let effectiveManifest = manifest;
  if (windowOverride) {
    const clonedBenchmarks = {};
    for (const [bid, meta] of Object.entries(manifest.benchmarks ?? {})) {
      clonedBenchmarks[bid] = benchmarks.includes(bid)
        ? {
            ...meta,
            contextWindow: windowOverride.contextWindow,
            thresholdRatio: windowOverride.thresholdRatio,
            retainRatio: windowOverride.retainRatio,
          }
        : { ...meta };
    }
    effectiveManifest = {
      ...manifest,
      benchmarks: clonedBenchmarks,
    };
  }

  const noDshRaw = get('no-dsh', get('noDsh', false));
  const depthProbes = [true, 'true'].includes(get('depth-probes', get('depthProbes', false)));
  const noRecall = [true, 'true'].includes(get('no-recall', get('noRecall', false)));
  if (depthProbes && (benchmarks.length !== 1 || benchmarks[0] !== 'B04')) {
    throw new Error('--depth-probes requires an isolated --benchmarks B04 run.');
  }
  const noDsh = noDshRaw === true || noDshRaw === 'true';
  const retryFailedRaw = get('retry-failed', get('retryFailed', false));
  const retryFailed = retryFailedRaw === true || retryFailedRaw === 'true';
  const enforceHardWireCapRaw = get('enforce-hard-wire-cap', get('enforceHardWireCap', false));
  const enforceHardWireCap = enforceHardWireCapRaw === true || enforceHardWireCapRaw === 'true';
  const strictWindowRaw = (flags['no-strict-window'] === true || flags['no-strict-window'] === 'true')
    ? false
    : get('strict-window', get('strictWindow', true));
  const strictWindow = strictWindowRaw !== false && strictWindowRaw !== 'false';

  const arms = normalizeArms({
    flagsArms: flags.arms ?? null,
    fileArms: fileCfg.arms ?? null,
    configDir,
    noDsh,
  });

  const normalizePricingSpec = (rawPricing, flatRaw = {}) => {
    if (rawPricing && typeof rawPricing === 'object') {
      if (rawPricing.prompt != null || rawPricing.completion != null) {
        const perMillion = rate => rate == null ? null : rate * 1e6;
        return buildPricingSpec({
          inputPer1M: perMillion(rawPricing.prompt), outputPer1M: perMillion(rawPricing.completion),
          cachedPer1M: perMillion(rawPricing.input_cache_read), cacheWritePer1M: perMillion(rawPricing.input_cache_write),
        });
      }
      return buildPricingSpec({
        inputPer1M: rawPricing.inputPer1M ?? flatRaw.priceInput,
        cachedPer1M: rawPricing.cachedPer1M ?? flatRaw.priceCached,
        cacheWritePer1M: rawPricing.cacheWritePer1M ?? flatRaw.priceCacheWrite,
        outputPer1M: rawPricing.outputPer1M ?? flatRaw.priceOutput,
      });
    }
    return buildPricingSpec({
      inputPer1M: flatRaw.priceInput,
      cachedPer1M: flatRaw.priceCached,
      cacheWritePer1M: flatRaw.priceCacheWrite,
      outputPer1M: flatRaw.priceOutput,
    });
  };

  const fileModels = Array.isArray(fileCfg.models) ? fileCfg.models : [];
  const normalizeModel = (raw, fallbackId) => {
    const model = raw?.model;
    if (!model) return null;
    const baseUrl = String(raw.baseUrl ?? 'https://api.openai.com/v1').replace(/\/+$/, '');
    const apiKeyEnv = String(raw.apiKeyEnv ?? 'OPENAI_API_KEY');
    const contextWindow = Number.parseInt(String(raw.contextWindow ?? 200000), 10);
    const pricing = normalizePricingSpec(raw.pricing, raw);
    return {
      id: raw.id ?? fallbackId,
      label: raw.label ?? model,
      baseUrl,
      apiKeyEnv,
      model,
      fallbackModel: raw.fallbackModel ?? null,
      contextWindow,
      maxTokens: Number.parseInt(String(raw.maxTokens ?? maxTokens), 10),
      reasoningEffort: raw.reasoningEffort ?? reasoningEffortRaw,
      pricing,
    };
  };

  const models = [];
  const primarySpec = normalizeModel(
    {
      id: get('model-id', fileModels[0]?.id ?? 'model-a'),
      label: get('model-label', fileModels[0]?.label ?? get('model', fileModels[0]?.model)),
      baseUrl: get('base-url', fileModels[0]?.baseUrl),
      apiKeyEnv: get('api-key-env', fileModels[0]?.apiKeyEnv),
      model: get('model', fileModels[0]?.model),
      fallbackModel: get('fallback-model', fileModels[0]?.fallbackModel),
      contextWindow: get('context-window', fileModels[0]?.contextWindow),
      maxTokens: flags['max-tokens'] !== undefined ? maxTokens : fileModels[0]?.maxTokens,
      reasoningEffort: flags['reasoning-effort'] !== undefined ? reasoningEffortRaw : fileModels[0]?.reasoningEffort,
      priceInput: get('price-input', fileModels[0]?.priceInput),
      priceCached: get('price-cached', fileModels[0]?.priceCached),
      priceCacheWrite: get('price-cache-write', fileModels[0]?.priceCacheWrite),
      priceOutput: get('price-output', fileModels[0]?.priceOutput),
      pricing: fileModels[0]?.pricing,
    },
    'model-a',
  );
  if (primarySpec) models.push(primarySpec);

  const modelBName = get('model-b-model', fileModels[1]?.model);
  if (modelBName) {
    const bSpec = normalizeModel(
      {
        id: get('model-b-id', fileModels[1]?.id ?? 'model-b'),
        label: get('model-b-label', fileModels[1]?.label ?? modelBName),
        baseUrl: get('model-b-base-url', fileModels[1]?.baseUrl ?? primarySpec?.baseUrl),
        apiKeyEnv: get('model-b-api-key-env', fileModels[1]?.apiKeyEnv ?? primarySpec?.apiKeyEnv),
        model: modelBName,
        fallbackModel: get('model-b-fallback-model', fileModels[1]?.fallbackModel),
        contextWindow: get('model-b-context-window', fileModels[1]?.contextWindow ?? 200000),
        maxTokens: flags['model-b-max-tokens'] !== undefined ? flags['model-b-max-tokens'] : fileModels[1]?.maxTokens,
        reasoningEffort: flags['model-b-reasoning-effort'] !== undefined ? flags['model-b-reasoning-effort'] : fileModels[1]?.reasoningEffort,
        priceInput: get('model-b-price-input', fileModels[1]?.priceInput),
        priceCached: get('model-b-price-cached', fileModels[1]?.priceCached),
        priceCacheWrite: get('model-b-price-cache-write', fileModels[1]?.priceCacheWrite),
        priceOutput: get('model-b-price-output', fileModels[1]?.priceOutput),
        pricing: fileModels[1]?.pricing,
      },
      'model-b',
    );
    if (bSpec) models.push(bSpec);
  }

  for (let i = 2; i < fileModels.length; i++) {
    const extra = normalizeModel(fileModels[i], `model-${i + 1}`);
    if (extra) models.push(extra);
  }

  // Optional separate judge model (defaults to lowest-cost configured model or primary model)
  const judgeModelName = get('judge-model', fileCfg.judge?.model);
  let judge = null;
  if (judgeModelName) {
    judge = normalizeModel(
      {
        id: 'judge',
        label: judgeModelName,
        baseUrl: get('judge-base-url', fileCfg.judge?.baseUrl ?? models[0]?.baseUrl),
        apiKeyEnv: get('judge-api-key-env', fileCfg.judge?.apiKeyEnv ?? models[0]?.apiKeyEnv),
        model: judgeModelName,
        contextWindow: get('judge-context-window', fileCfg.judge?.contextWindow ?? 128000),
        maxTokens: get('judge-max-tokens', fileCfg.judge?.maxTokens),
        reasoningEffort: get('judge-reasoning-effort', fileCfg.judge?.reasoningEffort),
        priceInput: get('judge-price-input', fileCfg.judge?.priceInput),
        priceCached: get('judge-price-cached', fileCfg.judge?.priceCached),
        priceCacheWrite: get('judge-price-cache-write', fileCfg.judge?.priceCacheWrite),
        priceOutput: get('judge-price-output', fileCfg.judge?.priceOutput),
        pricing: fileCfg.judge?.pricing,
      },
      'judge',
    );
  } else if (models.length > 0) {
    const priced = models.filter((m) => m.pricing);
    judge = priced.length > 0
      ? [...priced].sort((a, b) => a.pricing.inputPer1M - b.pricing.inputPer1M)[0]
      : models[0];
  }

  const cacheDir = path.resolve(String(get('cache-dir', get('cacheDir', path.join(BENCHMARKS_ROOT, '.cache')))));
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const outDir = path.resolve(String(get('out-dir', get('outDir', path.join(BENCHMARKS_ROOT, 'runs', `run-${stamp}`)))));
  const hostModules = get('host-modules', get('hostModules', null));

  return {
    version: 2,
    createdAt: new Date().toISOString(),
    depthProbes, noRecall,
    profile,
    benchmarks,
    arms,
    noDsh,
    retryFailed,
    windowScale,
    windowOverride,
    enforceHardWireCap,
    strictWindow,
    reasoningEffort: reasoningEffortRaw,
    effectiveWindow,
    maxTokens,
    concurrency: concurrencyRaw,
    dockerConcurrency,
    jobRetries: jobRetriesRaw,
    lang: langRaw,
    benchLimits,
    weights,
    budget: budgetUsd !== null
      ? { totalUsd: budgetUsd, softRatio: 0.9, hardRatio: 0.975, softUsd: budgetUsd * 0.9, hardUsd: budgetUsd * 0.975 }
      : null,
    sampling: {
      mode: samplingMode,
      seed: paper?.seed ?? seed,
      limit,
      benchLimits,
      customTasks,
    },
    models,
    judge,
    cacheDir,
    outDir,
    hostModules,
    manifest: effectiveManifest,
  };
}
