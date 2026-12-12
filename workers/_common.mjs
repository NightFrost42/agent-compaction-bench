import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { validJudgeResult, invalidJudgeError } from '../lib/dataset-utils.mjs';
import { recordJudgeInput, timeJudge } from '../lib/episode-telemetry.mjs';
import { readIndexedItems } from '../lib/dataset-index.mjs';
import {
  callModelWithRetry,
  createOpenAiPiAdapter,
  createOpenAiWire,
  createStandaloneHost,
  createStandaloneOpenAiAdapter,
  loadHostModules,
  makeRedactor,
  resolveApiKey,
} from '../lib/openai-wire.mjs';

/**
 * Parse standard worker CLI arguments (`--config-file`, `--task`, `--model-id`, `--arm`, optional `--trial`).
 */
export function parseWorkerArgs(benchId, argv = process.argv.slice(2)) {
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
  const configFile = flags['config-file'];
  const taskId = flags.task;
  const modelId = flags['model-id'];
  const armName = flags.arm;
  const trial = flags.trial ? Number(flags.trial) : 1;

  if (!configFile || !taskId || !modelId || !armName) {
    throw new Error(
      `Usage: node workers/${benchId.toLowerCase()}.mjs --config-file <path> --task <taskId> --model-id <id> --arm <arm>`,
    );
  }
  const runConfig = JSON.parse(fs.readFileSync(path.resolve(String(configFile)), 'utf8'));
  const modelSpec = (runConfig.models ?? []).find((m) => m.id === modelId);
  if (!modelSpec) {
    throw new Error(`Model "${modelId}" not found in resolved config ${configFile}`);
  }
  const matchedArm = (runConfig.arms ?? []).find((a) => (typeof a === 'string' ? a === armName : a?.id === armName));
  const armSpec = matchedArm
    ? (typeof matchedArm === 'string' ? { id: matchedArm, adapter: matchedArm } : matchedArm)
    : { id: String(armName), adapter: String(armName) };
  const benchMeta = runConfig.manifest?.benchmarks?.[benchId] ?? {};
  return { runConfig, taskId: String(taskId), modelSpec, armName: String(armName), armSpec, trial, benchMeta };
}

/**
 * Load a cached public benchmark dataset from `runConfig.cacheDir` (supports `.json` arrays, `{ items }`, or `.jsonl`).
 */
export function loadBenchDataset(runConfig, benchId, candidateRelPaths, requestedIds = null) {
  const roots = [path.join(runConfig.cacheDir, 'datasets'), runConfig.cacheDir];
  for (const rel of candidateRelPaths) {
    for (const root of roots) {
      const p = path.join(root, rel);
      if (!fs.existsSync(p)) continue;
      const index = runConfig.datasetIndexes?.[benchId];
      if (index && requestedIds) return { path: p, items: readIndexedItems(p, index, requestedIds) };
      if (p.endsWith('.jsonl')) {
        const items = [];
        for (const line of fs.readFileSync(p, 'utf8').split(/\r?\n/)) {
          if (!line.trim()) continue;
          try { items.push(JSON.parse(line)); } catch {}
        }
        return { path: p, items };
      }
      const raw = JSON.parse(fs.readFileSync(p, 'utf8'));
      const items = Array.isArray(raw) ? raw : Array.isArray(raw?.items) ? raw.items : [];
      return { path: p, items };
    }
  }
  throw new Error(
    `${benchId} dataset not found in ${runConfig.cacheDir}. Run: node cli.mjs prepare --benchmarks ${benchId}`,
  );
}

export function parseJudgeJson(txt) {
  const raw = String(txt ?? '').trim();
  if (!raw) return null;

  const tryParseObject = (s) => {
    try {
      const obj = JSON.parse(s);
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) return obj;
    } catch {}
    return null;
  };

  const direct = tryParseObject(raw);
  if (direct) return direct;

  const fenced = [...raw.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)];
  for (let i = fenced.length - 1; i >= 0; i--) {
    const parsed = tryParseObject(fenced[i][1].trim());
    if (parsed) return parsed;
  }

  // Extract outermost complete JSON objects using a string/escape-aware brace stack.
  const openStack = [];
  const validSpans = [];
  let inString = false;
  let escaped = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === '{') {
      openStack.push(i);
    } else if (ch === '}' && openStack.length > 0) {
      const start = openStack.pop();
      const obj = tryParseObject(raw.slice(start, i + 1));
      if (obj) validSpans.push({ start, end: i, obj });
    }
  }

  if (validSpans.length === 0) return null;
  const maximal = validSpans.filter(
    (a) => !validSpans.some((b) => b.start <= a.start && b.end >= a.end && (b.start < a.start || b.end > a.end)),
  );
  return maximal.length > 0 ? maximal[maximal.length - 1].obj : null;
}

/**
 * Execute an OpenAI-compatible LLM judge call routed through `runConfig.judge`, recording usage & cost in billing.
 */
export function runLlmJudge(options) {
  return timeJudge(jobAttemptId => invokeLlmJudge(options, jobAttemptId));
}

async function invokeLlmJudge({
  runConfig,
  benchId,
  taskId,
  armName,
  prompt,
  maxTokens = 512,
  expectedItems = null,
  host = null,
  reasoningEffort = null,
}, jobAttemptId) {
  const baseJudgeSpec = runConfig.judge ?? runConfig.models?.[0];
  if (!baseJudgeSpec) throw new Error(`No judge or primary model configured for ${benchId}`);
  const judgeSpec = reasoningEffort ? { ...baseJudgeSpec, reasoningEffort } : baseJudgeSpec;
  const resolvedHost = host ?? (runConfig.hostModules ? await loadHostModules(runConfig.hostModules) : createStandaloneHost());
  const apiKey = resolveApiKey(judgeSpec.apiKeyEnv);
  const redact = makeRedactor(apiKey);
  const wire = createOpenAiWire({
    benchId,
    taskId: String(taskId),
    modelSpec: judgeSpec,
    armName: `${armName}:judge`,
    jobAttemptId,
    apiKey,
    runDir: runConfig.outDir,
    budget: runConfig.budget,
    redact,
  });
  wire.setPhase('judge');
  const port = await wire.listen();
  const baseURL = `http://127.0.0.1:${port}/r/judge/v1`;
  const piWrap = resolvedHost.isStandalone
    ? createStandaloneOpenAiAdapter(baseURL, judgeSpec, { apiKey })
    : createOpenAiPiAdapter(resolvedHost, baseURL, judgeSpec, { apiKey, redact }, () => {});
  const effectiveMaxTokens = Math.max(maxTokens, Number(judgeSpec.maxTokens ?? 4096));
  const invokeJudge = async (userPrompt, tokenCap, suffix = '') => {
    const res = await callModelWithRetry(
      resolvedHost,
      piWrap.adapter,
      {
        provider: 'bench',
        model: judgeSpec.model,
        ...(judgeSpec.reasoningEffort && judgeSpec.reasoningEffort !== 'none'
          ? { reasoningEffort: judgeSpec.reasoningEffort }
          : {}),
        sessionId: `judge-${benchId}-${taskId}-${armName}${suffix}`,
        messages: [{ role: 'user', content: [{ type: 'text', text: userPrompt }] }],
        maxTokens: tokenCap,
        purpose: 'judge',
      },
      { modelSpec: judgeSpec, stripReasoningModels: wire.stripReasoningModels },
    );
    recordJudgeInput(userPrompt, tokenCap, judgeSpec.reasoningEffort, wire.wireCalls.at(-1)?.modelRouteUsed ?? judgeSpec.model);
    const txt = res.asm.blocks().filter((b) => b.type === 'text').map((b) => b.text).join('');
    return { text: txt, parsed: parseJudgeJson(txt) };
  };
  try {
    let out = await invokeJudge(prompt, effectiveMaxTokens);
    if (!validJudgeResult(benchId, out.parsed, expectedItems)) {
      out = await invokeJudge(
        `${prompt}\n\nIMPORTANT: Keep internal reasoning very brief and output ONLY the final valid single-line JSON object immediately.`,
        Math.max(effectiveMaxTokens * 2, 8192),
        '-retry',
      );
    }
    await wire.flushWire();
    if (!validJudgeResult(benchId, out.parsed, expectedItems)) throw invalidJudgeError(benchId);
    return {
      ...out,
      usage: wire.wireCalls.at(-1)?.usage ?? null,
    };
  } finally {
    piWrap.dispose();
    wire.close();
  }
}

export const PYTHON_MODULE_PROBE_TIMEOUT_MS = 45000;

export function buildPythonModuleProbeScript(requiredModule) {
  const mod = String(requiredModule ?? '').trim();
  if (!/^[A-Za-z_][A-Za-z0-9_.]*$/.test(mod)) {
    throw new Error(`Invalid requiredModule name: "${requiredModule}"`);
  }
  return `import importlib.util, sys; sys.exit(0 if importlib.util.find_spec(${JSON.stringify(mod)}) is not None else 1)`;
}

function defaultProbePythonModule(pythonExe, requiredModule, { timeoutMs = PYTHON_MODULE_PROBE_TIMEOUT_MS } = {}) {
  const script = buildPythonModuleProbeScript(requiredModule);
  try {
    execFileSync(pythonExe, ['-c', script], {
      env: {
        ...process.env,
        LITELLM_LOCAL_MODEL_COST_MAP: process.env.LITELLM_LOCAL_MODEL_COST_MAP ?? 'True',
      },
      stdio: ['ignore', 'ignore', 'pipe'],
      timeout: timeoutMs,
      windowsHide: true,
    });
    return { ok: true, timedOut: false };
  } catch (err) {
    const timedOut = err?.code === 'ETIMEDOUT' || err?.errno === 'ETIMEDOUT' || /ETIMEDOUT/i.test(String(err?.message ?? ''));
    const stderrText = Buffer.isBuffer(err?.stderr)
      ? err.stderr.toString('utf8')
      : String(err?.stderr ?? '');
    const lines = stderrText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const reason = timedOut
      ? `probe timed out (${timeoutMs}ms: ETIMEDOUT)`
      : (lines.length > 0 ? lines[lines.length - 1] : String(err?.message ?? 'find_spec failed')).slice(0, 160);
    return { ok: false, timedOut, reason };
  }
}

/**
 * Resolve a Python interpreter executable across env overrides, cache venvs, and system PATH.
 * When `requiredModule` is specified, candidates are probed with lightweight `importlib.util.find_spec`
 * metadata checks and incomplete venvs are skipped until a working interpreter is found.
 */
export function resolvePythonExecutable(
  runConfig,
  envVars = [],
  subdirCandidates = [],
  { requiredModule = null, probeModule = null } = {},
) {
  const roots = runConfig?.cacheDir
    ? [runConfig.cacheDir, path.join(runConfig.cacheDir, 'venvs'), path.dirname(runConfig.cacheDir)]
    : [];

  if (!requiredModule) {
    for (const key of envVars) {
      const v = process.env[key];
      if (v && fs.existsSync(v)) return v;
    }
    for (const r of roots) {
      for (const sub of subdirCandidates) {
        for (const rel of [
          path.join(r, sub, 'Scripts', 'python.exe'),
          path.join(r, sub, 'bin', 'python'),
          path.join(r, sub, 'bin', 'python3'),
        ]) {
          if (fs.existsSync(rel)) return rel;
        }
      }
    }
    return process.platform === 'win32' ? 'python' : 'python3';
  }

  const candidates = [];
  const seen = new Set();
  const failures = [];
  const addCandidate = (candidatePath, isFile, { fromEnvVar = false, envKey = null } = {}) => {
    const dedupKey = isFile
      ? (process.platform === 'win32' ? path.resolve(candidatePath).toLowerCase() : path.resolve(candidatePath))
      : candidatePath;
    if (seen.has(dedupKey)) return;
    seen.add(dedupKey);
    candidates.push({ path: candidatePath, fromEnvVar, envKey });
  };

  for (const key of envVars) {
    const v = String(process.env[key] ?? '').trim();
    if (!v) continue;
    if (fs.existsSync(v)) {
      addCandidate(v, true, { fromEnvVar: true, envKey: key });
    } else {
      failures.push({ candidate: `${key}=${v}`, reason: 'path does not exist' });
    }
  }
  for (const r of roots) {
    for (const sub of subdirCandidates) {
      for (const rel of [
        path.join(r, sub, 'Scripts', 'python.exe'),
        path.join(r, sub, 'bin', 'python'),
        path.join(r, sub, 'bin', 'python3'),
      ]) {
        if (fs.existsSync(rel)) addCandidate(rel, true);
      }
    }
  }
  for (const sysPy of (process.platform === 'win32' ? ['python', 'python3'] : ['python3', 'python'])) {
    addCandidate(sysPy, false);
  }

  const probe = typeof probeModule === 'function' ? probeModule : defaultProbePythonModule;
  const isTimedOutResult = (r) => Boolean(r && typeof r === 'object' && r.timedOut) || /ETIMEDOUT/i.test(String(r?.reason ?? ''));
  for (const candidate of candidates) {
    let res = probe(candidate.path, requiredModule);
    let ok = res === true || Boolean(res?.ok);
    if (ok) return candidate.path;
    if (candidate.fromEnvVar && isTimedOutResult(res)) {
      // Retry once under concurrency I/O contention; if still ETIMEDOUT, trust explicit env override instead of rejecting it.
      res = probe(candidate.path, requiredModule);
      ok = res === true || Boolean(res?.ok);
      if (ok) return candidate.path;
      if (isTimedOutResult(res)) {
        process.stderr.write(
          `[PY-PROBE WARN] ${candidate.envKey || 'ENV'}=${candidate.path} timed out probing "${requiredModule}" (ETIMEDOUT); trusting explicit env override.\n`,
        );
        return candidate.path;
      }
    }
    failures.push({
      candidate: candidate.path,
      reason: (res && typeof res === 'object' ? res.reason : null) || `failed to locate ${requiredModule}`,
    });
  }

  const envHint = envVars.length > 0 ? envVars.join(' / ') : 'APPWORLD_PYTHON / TAU2_PYTHON';
  const benchHint = requiredModule === 'appworld' ? 'B09' : requiredModule === 'tau2' ? 'B10' : 'B09|B10';
  const checkedSummary = failures.map((f) => `  - ${f.candidate}: ${f.reason}`).join('\n');
  throw new Error(
    `No Python interpreter could import required module "${requiredModule}".\n` +
    `Checked candidates:\n${checkedSummary}\n` +
    `Fix: set ${envHint} to a working Python executable, or run: node cli.mjs prepare --benchmarks ${benchHint}`,
  );
}

/**
 * Spawn a line-delimited JSON stdin/stdout bridge subprocess (AppWorld / tau2-bench).
 */
export function startJsonBridge(pythonExe, scriptPath, args, { env = {}, label = 'bridge' } = {}) {
  const child = spawn(pythonExe, [scriptPath, ...args], {
    env: { ...process.env, ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const rl = readline.createInterface({ input: child.stdout });
  const queue = [];
  let stderr = '';
  child.stderr.on('data', (d) => { stderr += d.toString(); });
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) return;
    const resolver = queue.shift();
    if (resolver) {
      try {
        resolver.resolve(JSON.parse(trimmed));
      } catch (err) {
        resolver.reject(new Error(`${label} invalid JSON line: ${err.message}`));
      }
    }
  });
  child.on('close', (code) => {
    while (queue.length) {
      queue.shift().reject(new Error(`${label} exited (${code}): ${stderr.slice(-500)}`));
    }
  });
  const nextLine = () => new Promise((resolve, reject) => queue.push({ resolve, reject }));
  const sendOp = async (obj) => {
    const p = nextLine();
    child.stdin.write(JSON.stringify(obj) + '\n');
    return p;
  };
  return {
    nextLine,
    sendOp,
    kill: () => {
      try { rl.close(); } catch {}
      try { child.kill(); } catch {}
    },
  };
}

export function extractJsonObject(text) {
  const cleaned = String(text ?? '').replace(/```(?:json)?\s*/gi, '').replace(/```/g, '').trim();
  const s = cleaned.indexOf('{');
  const e = cleaned.lastIndexOf('}');
  if (s < 0 || e <= s) return null;
  try { return JSON.parse(cleaned.slice(s, e + 1)); } catch { return null; }
}

export function printWorkerSummary(rec, extra = {}) {
  console.log(JSON.stringify({
    done: `${rec.benchId}/${rec.taskId}/${rec.modelId}/${rec.arm}`,
    adapter: rec.adapter,
    status: rec.status,
    acc: `${rec.passed}/${rec.total} (${rec.accuracyPct}%)`,
    partialCredit: rec.partialCredit ? `${rec.partialCredit.passed}/${rec.partialCredit.total}` : null,
    comp: rec.compactionCount,
    s1: rec.stage1OnlyCount,
    s2: rec.stage2SummaryCount,
    steps: rec.totalSteps,
    R: rec.compressionRatio,
    peakMeter: rec.peakMeterTokens,
    peakWire: rec.peakWireInputTokens,
    usd: rec.usd,
    err: rec.errorCode,
    ...extra,
  }));
}
