import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { BENCHMARKS_ROOT, loadCuratedManifest, tryResolveHostModules } from './config.mjs';
import { DATASET_CANDIDATES } from './dataset-paths.mjs';

const API_KEY_VARS = ['OPENAI_API_KEY', 'DEEPSEEK_API_KEY', 'ANTHROPIC_API_KEY', 'OPENROUTER_API_KEY'];

const DATASET_FILE_CANDIDATES = {
  B01: ['b01_longmemeval.json', 'longmemeval_s_cleaned.json'],
  B02: ['b02_complexif.json', 'sorted_dialogue450.json'],
  B03: ['b03_compact_bench.json', 'compact_bench_sessions.jsonl', 'compact-bench/e2/sessions.jsonl'],
  B05: ['b05_terminal_bench.json', 'terminal_bench.json'],
  B06: ['b06_swebench_verified.json', 'swebench_verified.json'],
  B07: ['b07_multi_swebench_mini.json', 'multi_swebench_mini.json'],
  B08: ['b08_swebench_pro.json', 'swebench_pro.json'],
  B11: ['b11_locomo.json'],
  B12: ['b12_ornn8_rp.json'],
  B13: ['b13_mrcr.json'],
  B14: ['b14_memory_agent_bench.json'],
};

function defaultCheckDocker() {
  try {
    const out = execFileSync('docker', ['info', '--format', '{{.ServerVersion}}'], {
      encoding: 'utf8',
      timeout: 3000,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    }).trim();
    return { available: true, version: out || 'unknown' };
  } catch (err) {
    const msg = String(err?.stderr || err?.message || 'Docker daemon unavailable').trim().split(/\r?\n/)[0];
    return { available: false, reason: msg || 'Docker daemon unavailable' };
  }
}

function defaultCheckPythonEnv(benchId, { cacheDir, env }) {
  const envVar = benchId === 'B09' ? 'APPWORLD_PYTHON' : 'TAU2_PYTHON';
  const dataEnvVar = benchId === 'B09' ? 'APPWORLD_ROOT' : 'TAU2_DATA_DIR';
  const defaultDataDir = benchId === 'B09'
    ? path.join(cacheDir, 'datasets', 'b09_appworld')
    : path.join(cacheDir, 'datasets', 'tau2-bench', 'data');
  const subdirs = benchId === 'B09'
    ? ['appworld', '.venv-appworld', '.venv']
    : ['tau2', '.venv-tau2', '.venv'];

  let pythonExe = null;
  if (env[envVar] && fs.existsSync(env[envVar])) {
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

  const dataDir = path.resolve(env[dataEnvVar] ?? defaultDataDir);
  const dataReady = fs.existsSync(dataDir);
  return {
    available: Boolean(pythonExe && dataReady),
    pythonExe,
    envVar,
    dataDir,
    dataReady,
    dataEnvVar,
  };
}

function findDatasetInCache(benchId, cacheDir, env) {
  if (benchId === 'P0' || benchId === 'B04') {
    return { ready: true, source: 'built-in', path: null };
  }
  if (benchId === 'B09') {
    const p = path.resolve(env.APPWORLD_ROOT ?? path.join(cacheDir, 'datasets', 'b09_appworld'));
    return { ready: fs.existsSync(p), source: 'directory', path: fs.existsSync(p) ? p : null };
  }
  if (benchId === 'B10') {
    const p = path.resolve(env.TAU2_DATA_DIR ?? path.join(cacheDir, 'datasets', 'tau2-bench', 'data'));
    return { ready: fs.existsSync(p), source: 'directory', path: fs.existsSync(p) ? p : null };
  }
  const cands = DATASET_FILE_CANDIDATES[benchId] ?? [];
  const roots = [path.join(cacheDir, 'datasets'), cacheDir];
  for (const rel of cands) {
    for (const r of roots) {
      const full = path.join(r, rel);
      if (fs.existsSync(full)) {
        return { ready: true, source: 'cached', path: full };
      }
    }
  }
  return { ready: false, source: 'missing', path: null };
}

/**
 * Inspect local environment readiness (Node.js, API keys, DSH runtime, Core/Ext datasets, Docker, Python).
 * Never exposes secret API key values in its return object.
 */
export function runDoctor({
  cacheDir = null,
  hostModules = null,
  env = process.env,
  nodeVersion = process.versions.node,
  resolveHostFn = tryResolveHostModules,
  checkDockerFn = defaultCheckDocker,
  checkPythonFn = null,
} = {}) {
  const major = Number.parseInt(String(nodeVersion).split('.')[0], 10);
  const nodeOk = Number.isFinite(major) && major >= 20;

  const keyVars = {};
  const presentKeys = [];
  for (const k of API_KEY_VARS) {
    const isSet = Boolean(env?.[k] && String(env[k]).trim().length > 0);
    keyVars[k] = { set: isSet };
    if (isSet) presentKeys.push(k);
  }
  const apiKeys = {
    anySet: presentKeys.length > 0,
    presentVars: presentKeys,
    vars: keyVars,
    fixHints: presentKeys.length > 0
      ? []
      : [
          'Bash/Zsh   : export OPENAI_API_KEY="sk-..."',
          'PowerShell : $env:OPENAI_API_KEY="sk-..."',
        ],
  };

  const explicitHost = hostModules ?? env?.DSH_HOST_MODULES ?? env?.DSH_TEST_NODE_MODULES ?? null;
  const resolvedHostPath = resolveHostFn(explicitHost);
  const dshHost = resolvedHostPath
    ? { status: 'ok', available: true, path: resolvedHostPath, fixHints: [] }
    : {
        status: 'warn',
        available: false,
        path: null,
        fixHints: [
          'Pass --no-dsh to evaluate standalone generic-fn algorithms without DSH',
          'Or install DeepSeek Harness / pass --host-modules <path-to-dsh-node_modules> (or set DSH_HOST_MODULES)',
        ],
      };

  const resolvedCacheDir = path.resolve(cacheDir ?? path.join(BENCHMARKS_ROOT, '.cache'));
  const manifest = loadCuratedManifest();
  const coreIds = manifest.profiles?.core?.benchmarks ?? ['P0', 'B01', 'B02', 'B03', 'B04'];
  const coreSet = new Set(coreIds);
  const extIds = Object.keys(manifest.benchmarks).filter((id) => !coreSet.has(id) && !manifest.benchmarks[id].optIn);
  const optional = Object.fromEntries(Object.entries(DATASET_CANDIDATES).filter(([,s]) => s.source).map(([id,s]) =>
    [id,{ source:s.source, indexPresent:[resolvedCacheDir,path.join(resolvedCacheDir,'datasets')]
      .some(base => fs.existsSync(path.join(base,s.files[0]))) }]));

  const core = {};
  const missingCore = [];
  for (const bid of coreIds) {
    const info = findDatasetInCache(bid, resolvedCacheDir, env);
    core[bid] = { name: manifest.benchmarks[bid]?.name ?? bid, ...info };
    if (!info.ready) missingCore.push(bid);
  }

  const extensions = {};
  const missingExtensions = [];
  for (const bid of extIds) {
    const info = findDatasetInCache(bid, resolvedCacheDir, env);
    extensions[bid] = {
      name: manifest.benchmarks[bid]?.name ?? bid,
      requiresDocker: Boolean(manifest.benchmarks[bid]?.requiresDocker),
      ...info,
    };
    if (!info.ready) missingExtensions.push(bid);
  }

  const docker = checkDockerFn ? checkDockerFn() : defaultCheckDocker();
  const pyCheck = checkPythonFn ?? ((bid) => defaultCheckPythonEnv(bid, { cacheDir: resolvedCacheDir, env }));
  const python = {
    B09: pyCheck('B09'),
    B10: pyCheck('B10'),
  };

  const suggestions = [];
  if (!apiKeys.anySet) {
    suggestions.push('Set an API key before live runs: export OPENAI_API_KEY="sk-..." (PowerShell: $env:OPENAI_API_KEY="sk-...")');
  }
  if (missingCore.length > 0) {
    suggestions.push(`node cli.mjs prepare --benchmarks ${missingCore.join(',')}${cacheDir ? ` --cache-dir "${resolvedCacheDir}"` : ''}`);
  }
  if (!dshHost.available) {
    suggestions.push('node cli.mjs init --type generic-fn --no-dsh');
    suggestions.push('node cli.mjs run --model gpt-4.1 --profile smoke --no-dsh');
  } else {
    suggestions.push('node cli.mjs init --type dsh-plugin --entry .');
  }
  if (missingExtensions.some((id) => ['B06', 'B07', 'B08'].includes(id))) {
    suggestions.push(`node cli.mjs prepare --benchmarks B06,B07,B08${docker.available ? ' --pull-docker' : ''}`);
  }

  return {
    ok: nodeOk && apiKeys.anySet,
    node: {
      version: String(nodeVersion),
      major,
      ok: nodeOk,
      minMajor: 20,
    },
    apiKeys,
    dshHost,
    cacheDir: resolvedCacheDir,
    datasets: {
      core,
      extensions,
      optional,
      coreReadyCount: coreIds.length - missingCore.length,
      coreTotal: coreIds.length,
      missingCore,
      extReadyCount: extIds.length - missingExtensions.length,
      extTotal: extIds.length,
      missingExtensions,
    },
    docker,
    python,
    suggestions,
  };
}

/**
 * Format `runDoctor()` output into a human-friendly checklist with copy-pasteable fixes.
 */
export function formatDoctorReport(report) {
  const lines = [];
  lines.push('=== agent-compaction-bench doctor ===');
  lines.push(`Cache Dir : ${report.cacheDir}`);
  lines.push('');

  lines.push(`[${report.node.ok ? 'OK' : 'MISS'}] Node.js : v${report.node.version} (requires >= v${report.node.minMajor})`);
  lines.push(
    report.apiKeys.anySet
      ? `[OK] API Keys : ${report.apiKeys.presentVars.join(', ')} detected`
      : '[WARN] API Keys : none of OPENAI_API_KEY / DEEPSEEK_API_KEY / ANTHROPIC_API_KEY / OPENROUTER_API_KEY set',
  );
  if (!report.apiKeys.anySet) {
    for (const h of report.apiKeys.fixHints) lines.push(`       -> ${h}`);
  }

  lines.push(
    report.dshHost.available
      ? `[OK] DSH Host : ${report.dshHost.path}`
      : '[WARN] DSH Host : not found (ok for --no-dsh pure-algorithm runs; needed for dsh-basic / dsh-plugin)',
  );
  if (!report.dshHost.available) {
    for (const h of report.dshHost.fixHints) lines.push(`       -> ${h}`);
  }

  lines.push('');
  lines.push(`Core Datasets (${report.datasets.coreReadyCount}/${report.datasets.coreTotal} ready — Pure Node + API):`);
  for (const [bid, info] of Object.entries(report.datasets.core)) {
    const tag = info.ready ? 'OK' : 'MISS';
    lines.push(`  [${tag}] ${bid} (${info.name}) — ${info.ready ? info.source : 'not cached'}`);
  }

  lines.push('');
  lines.push(`Extensions (${report.datasets.extReadyCount}/${report.datasets.extTotal} datasets ready — Optional Docker / Python):`);
  lines.push(
    report.docker.available
      ? `  [OK] Docker Daemon : running (server ${report.docker.version})`
      : `  [WARN] Docker Daemon : unavailable (${report.docker.reason}) — needed only for B05-B08`,
  );
  for (const [bid, info] of Object.entries(report.datasets.extensions)) {
    const tag = info.ready ? 'OK' : 'MISS';
    lines.push(`  [${tag}] ${bid} (${info.name}) — ${info.ready ? info.source : 'not cached'}`);
  }

  for (const bid of ['B09', 'B10']) {
    const py = report.python[bid];
    const tag = py.available ? 'OK' : 'WARN';
    const detail = py.available
      ? `python=${py.pythonExe}`
      : `python=${py.pythonExe ?? 'missing'}, data=${py.dataReady ? 'ready' : 'missing'} (set ${py.envVar} & ${py.dataEnvVar})`;
    lines.push(`  [${tag}] ${bid} Python Env : ${detail}`);
  }

  if (report.suggestions.length > 0) {
    lines.push('');
    lines.push('Suggested Next Commands:');
    for (const cmd of report.suggestions) {
      lines.push(`  ${cmd}`);
    }
  }
  return lines.join('\n');
}
