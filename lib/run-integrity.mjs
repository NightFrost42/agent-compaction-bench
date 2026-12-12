import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { BENCHMARKS_ROOT } from './config.mjs';
import { resolvePluginEntry } from '../adapters/dsh-plugin.mjs';

function canonicalPath(file) {
  let parent = path.resolve(file);
  const rest = [];
  while (!fs.existsSync(parent)) {
    const next = path.dirname(parent);
    if (next === parent) throw new Error('Cannot resolve output path');
    rest.unshift(path.basename(parent));
    parent = next;
  }
  return path.resolve(fs.realpathSync(parent), ...rest);
}

export function assertReadOnlyOutput(source, target) {
  const root = canonicalPath(source);
  for (const dir of [target, path.join(target, 'charts')]) {
    const rel = path.relative(root, canonicalPath(dir));
    if (!rel || (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep))) {
      throw new Error('READ_ONLY_RESULTS: choose an output directory outside the source results tree.');
    }
  }
}

function digest(value) {
  const json = JSON.stringify(value, (_, v) => v && typeof v === 'object' && !Array.isArray(v)
    ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v);
  return createHash('sha256').update(json).digest('hex');
}

// Stream large fixture files rather than retaining a second dataset in memory.
export function fileDigest(file) {
  const hash = createHash('sha256');
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.allocUnsafe(Math.min(1024 * 1024, Math.max(1, fs.fstatSync(fd).size)));
    let n;
    while ((n = fs.readSync(fd, buf, 0, buf.length, null))) hash.update(buf.subarray(0, n));
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

function sourceDigest(root) {
  if (!fs.statSync(root).isDirectory()) return fileDigest(root);
  const entries = [];
  function collect(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!entry.name.startsWith('.') && !['node_modules', 'runs', 'coverage', 'test', 'docs'].includes(entry.name)) collect(file);
      } else if (entry.isFile() && (/\.(?:[mc]?js|ts|py|wasm)$/.test(entry.name) ||
          ['package.json', 'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock'].includes(entry.name))) {
        entries.push([path.relative(root, file), fileDigest(file)]);
      }
    }
  }
  collect(root);
  return digest(entries.sort(([a], [b]) => a.localeCompare(b)));
}

function armDigest(arm) {
  const { label, ...spec } = arm;
  let source = null;
  if (arm.entry && !/^(?:builtin:)?(?:sliding-window|naive-summary)$/.test(arm.entry)) {
    let file = arm.entry;
    if (!fs.existsSync(file)) {
      const { specifier, packageDir } = resolvePluginEntry(file, { subpath: arm.subpath });
      file = packageDir ?? fileURLToPath(specifier.startsWith('file:') ? specifier : import.meta.resolve(specifier));
    }
    source = sourceDigest(file);
  }
  return digest({ spec, source });
}

function runtimeEvidence(config) {
  const packages = {};
  if (config.hostModules) {
    for (const name of ['cordis', 'dsh-session', 'dsh-session-store', 'dsh-session-projection', 'dsh-llm', 'dsh-llm-pi-ai',
      'dsh-compaction-basic', 'dsh-compaction-tool-result-pruner', 'dsh-token-meter']) {
      const dir = path.join(config.hostModules, '@deepseek-ai', name);
      if (fs.existsSync(dir)) packages[name] = sourceDigest(dir);
    }
  }
  const external = config.benchmarks.filter(id => /^B(0[5-9]|10)$/.test(id));
  return { node: process.versions.node, platform: process.platform, arch: process.arch, packages,
    external, environmentSha256: config.environmentSha256 ?? null };
}

// Raw result rows cannot authenticate an edited run plan. Preserve the
// association between the frozen paper and the actual scheduled IDs on disk.
export function paperPlanFingerprint(config, samplingMap = config.samplingMap) {
  return digest({ paper: config.paperIdentity, split: config.splitIdentity, samplingMap });
}

export function assertPaperPlan(config) {
  if (!config) return;
  const expected = config.experimentIdentity?.paperPlan;
  if (!expected && !config.paperIdentity && !Object.values(config.samplingMap ?? {}).some(m => m?.paperChecksum)) return;
  if (!config.paperIdentity || !config.samplingMap || expected !== paperPlanFingerprint(config)) {
    throw new Error('PAPER_PLAN_MISMATCH: restore the original resolved config and sampling plan.');
  }
}

export function experimentIdentity(config, samplingMap, datasetFiles = {}) {
  const { models, judge, benchmarks, manifest, strictWindow, enforceHardWireCap, effectiveWindow,
    windowOverride, maxTokens, reasoningEffort, hostModules } = config;
  const inputs = benchmarks.map(id => ({
    id, definition: manifest.benchmarks[id], taskIds: samplingMap[id].taskIds,
    seed: samplingMap[id].seed, files: (datasetFiles[id] ?? []).map(fileDigest),
  }));
  for (const { id, files } of inputs) {
    const index = config.datasetIndexes?.[id];
    if ((index && index.sha256 !== files[0]) || (samplingMap[id].sourceSha256 && samplingMap[id].sourceSha256 !== files[0])) {
      throw new Error('DATASET_CHANGED: ' + id + ' changed between sampling and preflight. Repeat preflight.');
    }
  }
  const runner = ['cli.mjs', 'lib', 'workers', 'adapters'].map(dir => sourceDigest(path.join(BENCHMARKS_ROOT, dir)));
  const comparable = m => m && Object.fromEntries(Object.entries(m).filter(([key]) => key !== 'label'));
  const runtime = runtimeEvidence(config);
  const controls = {
    runner: digest(runner), runtime: digest(runtime),
    datasets: digest(inputs.map(({ id, definition, files }) => ({ id, definition, files }))),
    models: digest({ models: models.map(comparable), judge: comparable(judge), reasoningEffort }),
    window: digest({ strictWindow, enforceHardWireCap, effectiveWindow, windowOverride, maxTokens }),
    protocol: digest({ noRecall: Boolean(config.noRecall), depthProbes: Boolean(config.depthProbes),
      jobRetries: config.jobRetries, splitIdentity: config.splitIdentity, paperIdentity: config.paperIdentity,
      externalProtocol:config.externalProtocol }),
  };
  const base = digest({ controls, inputs, hostModules });
  return { version: 2, base, controls, runtime, arms: Object.fromEntries(config.arms.map(a => [a.id, armDigest(a)])),
    ...(config.paperIdentity ? { paperPlan: paperPlanFingerprint(config, samplingMap) } : {}) };
}

export function assertResumeCompatible(outDir, identity, resume) {
  const results = path.join(outDir, 'results');
  const hasData = (fs.existsSync(results) && fs.readdirSync(results).some(f => f.endsWith('.jsonl'))) ||
    fs.existsSync(path.join(outDir, 'billing-events.jsonl')) || fs.existsSync(path.join(outDir, 'budget-inflight.json'));
  if (!hasData) return;
  if (!resume) throw new Error('RUN_EXISTS: use --resume for the same experiment or choose a new --out-dir.');
  const cfg = path.join(outDir, 'resolved-config.json');
  const previous = fs.existsSync(cfg) && JSON.parse(fs.readFileSync(cfg, 'utf8'));
  assertPaperPlan(previous);
  const old = previous?.experimentIdentity;
  if (!old || old.version !== identity.version || old.base !== identity.base || !old.arms ||
      Object.entries(old.arms).some(([id, hash]) => identity.arms[id] !== hash)) {
    throw new Error('RESUME_MISMATCH: changed or unverified inputs, model, scorer, window or arm. Use a new --out-dir. Existing results remain readable via report.');
  }
}
