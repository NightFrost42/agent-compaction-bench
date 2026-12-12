import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { createCompactionAdapter } from '../adapters/index.mjs';
import { createDshSession } from './dsh-session-compat.mjs';
import { withFileLock } from './file-lock.mjs';
import { assertThresholdAlignment, computeAlignedBudget, estimateFullMessageTokens } from '../adapters/base.mjs';
import { createLongSession, observeResources, inspectSurface, compareSurface } from './long-session.mjs';
import { isDeterministicNonTransientFailure } from './scheduler.mjs';
import { StandaloneSession } from './standalone-session.mjs';
import { cacheSegments, phaseCachePct, snapshotCounters, usageTimeline, usageTotals } from './diagnostics.mjs';
import { loadDedupRecords } from './summarize.mjs';
import { createTurnMeter, phaseTimings, withEpisodeTiming } from './episode-telemetry.mjs';
import { inspectToolGroups } from './continuity.mjs';
import {
  CONTENT_FILTER_RE,
  callModelWithRetry,
  createOpenAiPiAdapter,
  createOpenAiWire,
  createStandaloneHost,
  createStandaloneOpenAiAdapter,
  loadHostModules,
  makeRedactor,
  resolveApiKey,
} from './openai-wire.mjs';

/**
 * Detect wire-level prompt-token drops corresponding to upstream/proxy compaction events.
 */
export function countWireCompactionDrops(calls, { wireInterceptMode = false, replayCheckpointCount = 0 } = {}) {
  const wireDrops = [];
  if (!wireInterceptMode || !Array.isArray(calls)) return wireDrops;
  let runningPeak = 0;
  for (let i = 0; i < calls.length; i++) {
    const phase = String(calls[i]?.phase ?? '');
    if (replayCheckpointCount > 0 && (phase.startsWith('before') || phase === 'pre-compact-probe')) {
      continue;
    }
    const curIn = calls[i]?.usage?.inputTokens ?? 0;
    if (curIn <= 0) continue;
    if (runningPeak > 0 && curIn <= runningPeak * 0.85 && runningPeak - curIn >= 1000) {
      wireDrops.push({ index: i, beforeInput: runningPeak, afterInput: curIn });
      runningPeak = curIn;
    } else if (curIn > runningPeak) {
      runningPeak = curIn;
    }
  }
  return wireDrops;
}

export function appendJsonl(resultsDir, benchId, record) {
  fs.mkdirSync(resultsDir, { recursive: true });
  const p = path.join(resultsDir, `${benchId}.jsonl`);
  withFileLock(p, () => {
    fs.appendFileSync(p, JSON.stringify(record) + '\n', 'utf8');
  });
}

export function loadCompletedKeys(resultsDir, benchId) {
  const p = path.join(resultsDir, `${benchId}.jsonl`);
  const map = new Map();
  if (!fs.existsSync(p)) return map;
  for (const line of fs.readFileSync(p, 'utf8').split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const obj = JSON.parse(line);
      if (obj.status === 'completed') {
        const modelKey = obj.modelId ?? obj.model;
        map.set(`${obj.taskId}::${modelKey}::${obj.arm}`, obj);
      }
    } catch {}
  }
  return map;
}

export function loadBenchRecords(resultsDir, benchId) {
  return loadDedupRecords(path.join(resultsDir, `${benchId}.jsonl`));
}

/**
 * Compute `--resume` skip sets across `resultsDir/<benchId>.jsonl` using the latest record per key:
 * - Always skips `status === 'completed'`.
 * - Unless `retryFailed` is true, also skips deterministic non-transient failures
 *   (while preserving transient upstream/timeout/abort errors and `budget-capped` for automatic rerun).
 */
export function loadResumeSkipState(resultsDir, benchIds = [], { retryFailed = false } = {}) {
  const completedKeys = new Set();
  const terminalFailKeys = new Set();
  const skipKeys = new Set();
  if (!resultsDir || !fs.existsSync(resultsDir)) {
    return {
      completedKeys,
      terminalFailKeys,
      skipKeys,
      skippedCompletedCount: 0,
      skippedTerminalFailCount: 0,
    };
  }
  for (const bid of benchIds) {
    for (const rec of loadBenchRecords(resultsDir, bid)) {
      const modelKey = rec.modelId ?? rec.model;
      const fullKey = `${bid}::${rec.taskId}::${modelKey}::${rec.arm}`;
      if (rec.status === 'completed') {
        completedKeys.add(fullKey);
        skipKeys.add(fullKey);
      } else if (!retryFailed && isDeterministicNonTransientFailure(rec)) {
        terminalFailKeys.add(fullKey);
        skipKeys.add(fullKey);
      }
    }
  }
  return {
    completedKeys,
    terminalFailKeys,
    skipKeys,
    skippedCompletedCount: completedKeys.size,
    skippedTerminalFailCount: terminalFailKeys.size,
  };
}

export function createBenchSession(host, { benchId, taskId, modelSpec, maxTokens = 16384, systemPrompt = 'You are a helpful AI assistant.', customTools = [] }) {
  const session = createDshSession(host, `${benchId}-${taskId}-${modelSpec.id}-${randomUUID().slice(0, 8)}`);
  const headerCfg = {
    provider: 'bench',
    model: modelSpec.model,
    maxTokens,
  };
  if (modelSpec.reasoningEffort && modelSpec.reasoningEffort !== 'none') {
    headerCfg.reasoningEffort = modelSpec.reasoningEffort;
  }
  session.append('request/header', {
    header: {
      config: headerCfg,
      ...(customTools.length > 0
        ? { tools: customTools.map((t) => ({ name: t.name, description: t.description, parameters: t.parameters })) }
        : {}),
    },
    reason: 'initial',
  });
  session.append('system/message', {
    message: {
      id: randomUUID(),
      role: 'system',
      content: [{ type: 'text', text: systemPrompt }],
      source: { kind: 'system-prompt' },
    },
  }, { surfaceOp: 'append' });
  return session;
}

const SESSION_USED_CALL_IDS = new WeakMap();

function allocateUniqueSyntheticCallId(session, rawId) {
  let used = SESSION_USED_CALL_IDS.get(session);
  if (!used) {
    used = new Set();
    SESSION_USED_CALL_IDS.set(session, used);
  }
  const base = String(rawId);
  if (!used.has(base)) {
    used.add(base);
    return base;
  }
  let suffix = 2;
  let candidate = `${base}__${suffix}`;
  while (used.has(candidate)) {
    suffix += 1;
    candidate = `${base}__${suffix}`;
  }
  used.add(candidate);
  return candidate;
}

export function appendSyntheticTurn(session, { turn, userText, userSource = { kind: 'user' }, assistantText, toolCalls = [], modelSpec }) {
  session.append('turn/start', { turn });
  if (userText !== undefined && userText !== null) {
    session.append('user/message', {
      id: randomUUID(),
      role: 'user',
      content: [{ type: 'text', text: String(userText) }],
      source: userSource,
    }, { surfaceOp: 'append' });
  }
  if (toolCalls.length > 0) {
    for (let i = 0; i < toolCalls.length; i++) {
      const step = i + 1;
      const tc = toolCalls[i];
      session.append('step/start', { turn, step });
      const rawCallId =
        typeof tc.id === 'string' && tc.id.trim().length > 0
          ? tc.id.trim()
          : `tc_${turn}_${step}_${randomUUID().slice(0, 6)}`;
      const callId = allocateUniqueSyntheticCallId(session, rawCallId);
      session.append('assistant/message', {
        turn,
        step,
        stream: [],
        usage: { inputTokens: 0, outputTokens: 0 },
        message: {
          id: randomUUID(),
          role: 'assistant',
          content: [{ type: 'tool-call', id: callId, name: tc.name, arguments: typeof tc.arguments === 'string' ? tc.arguments : JSON.stringify(tc.arguments ?? {}) }],
          source: { kind: 'model', provider: 'bench', model: modelSpec.model },
        },
      }, { surfaceOp: 'append' });
      const isStandaloneSession = session instanceof StandaloneSession;
      const toolSource =
        tc.source && typeof tc.source === 'object'
          ? { ...tc.source, kind: isStandaloneSession ? (tc.source.kind ?? 'tool-result') : 'tool', callId }
          : { kind: isStandaloneSession ? 'tool-result' : 'tool', callId, toolName: tc.name };
      session.append('tool/result', {
        turn,
        step,
        message: {
          id: randomUUID(),
          role: isStandaloneSession ? 'toolResult' : 'tool',
          toolCallId: callId,
          content: [{ type: 'text', text: String(tc.result ?? '') }],
          isError: Boolean(tc.isError),
          source: toolSource,
        },
      }, { surfaceOp: 'append' });
      session.append('step/end', { turn, step });
    }
    if (assistantText) {
      const step = toolCalls.length + 1;
      session.append('step/start', { turn, step });
      session.append('assistant/message', {
        turn,
        step,
        stream: [],
        usage: { inputTokens: 0, outputTokens: 0 },
        message: {
          id: randomUUID(),
          role: 'assistant',
          content: [{ type: 'text', text: String(assistantText) }],
          source: { kind: 'model', provider: 'bench', model: modelSpec.model },
        },
      }, { surfaceOp: 'append' });
      session.append('step/end', { turn, step });
    }
  } else if (assistantText) {
    session.append('step/start', { turn, step: 1 });
    session.append('assistant/message', {
      turn,
      step: 1,
      stream: [],
      usage: { inputTokens: 0, outputTokens: 0 },
      message: {
        id: randomUUID(),
        role: 'assistant',
        content: [{ type: 'text', text: String(assistantText) }],
        source: { kind: 'model', provider: 'bench', model: modelSpec.model },
      },
    }, { surfaceOp: 'append' });
    session.append('step/end', { turn, step: 1 });
  }
  session.append('turn/end', { turn });
}

/**
 * Classify terminal error chains so `BUDGET_HARD_STOP` nested inside compaction capacity wrappers
 * always surfaces deterministically as `{ status: 'budget-capped', errorCode: 'BUDGET_HARD_STOP' }`.
 */
export function classifySessionError(err) {
  const queue = [err];
  const seen = new Set();
  const parts = [];
  while (queue.length > 0 && seen.size < 16) {
    const cur = queue.shift();
    if (!cur || typeof cur !== 'object' || seen.has(cur)) continue;
    seen.add(cur);
    const code = String(cur.code ?? '');
    const msg = String(cur.message ?? '');
    if (/BUDGET_HARD_STOP/i.test(code) || /BUDGET_HARD_STOP/i.test(msg)) {
      return { status: 'budget-capped', errorCode: 'BUDGET_HARD_STOP' };
    }
    if (code) parts.push(code);
    if (msg) parts.push(msg);
    if (cur.cause) queue.push(cur.cause);
    if (cur.originalError) queue.push(cur.originalError);
    if (Array.isArray(cur.errors)) queue.push(...cur.errors);
  }
  const rawStr = String(err ?? '');
  if (/BUDGET_HARD_STOP/i.test(rawStr)) {
    return { status: 'budget-capped', errorCode: 'BUDGET_HARD_STOP' };
  }
  const combined = `${parts.join(' ')} ${rawStr}`;
  if (/context_length_exceeded|CONTEXT_LENGTH_EXCEEDED/i.test(combined)) {
    return { status: 'failed', errorCode: 'CONTEXT_LENGTH_EXCEEDED' };
  }
  if (CONTENT_FILTER_RE.test(combined) || /UPSTREAM_CONTENT_FILTER/i.test(combined)) {
    return { status: 'failed', errorCode: 'UPSTREAM_CONTENT_FILTER' };
  }
  if (/UPSTREAM_GATEWAY_ERROR|\b(?:408|500|502|503|504|520|521|522|523|524|530)\b|bad gateway|gateway timeout|service unavailable/i.test(combined)) {
    return { status: 'failed', errorCode: 'UPSTREAM_GATEWAY_ERROR' };
  }
  return { status: 'failed', errorCode: err?.code ?? 'ERROR' };
}

function resolveArmSpec({ runConfig, armName, armSpec }) {
  if (armSpec && typeof armSpec === 'object') return armSpec;
  const matched = (runConfig.arms ?? []).find((a) => (typeof a === 'string' ? a === armName : a?.id === armName));
  if (matched) {
    return typeof matched === 'string' ? { id: matched, adapter: matched } : matched;
  }
  if (armName === 'sliding-window') {
    return { id: 'sliding-window', adapter: 'generic-fn', entry: 'sliding-window' };
  }
  return { id: armName, adapter: armName };
}

export async function runIsolatedArm({
  runConfig,
  benchId,
  taskId,
  modelSpec,
  armName,
  armSpec = null,
  systemPrompt,
  customTools = [],
  thresholdRatio,
  retainRatio,
  wireFetchImpl = null,
  episodeFn,
}) {
  const effArmSpec = resolveArmSpec({ runConfig, armName, armSpec });
  const effArmId = effArmSpec.id;
  const compactionAdapter = createCompactionAdapter(effArmSpec);

  let host;
  if (compactionAdapter.requiresDshHost) {
    host = await loadHostModules(runConfig.hostModules);
  } else if (compactionAdapter.type === 'generic-fn' || compactionAdapter.type === 'head-drop' || !runConfig.hostModules) {
    host = createStandaloneHost();
  } else {
    host = await loadHostModules(runConfig.hostModules);
  }

  const benchMeta = runConfig.manifest?.benchmarks?.[benchId] ?? {};
  const windowOverride = runConfig.windowOverride ?? null;
  const effBenchContextWindow = windowOverride?.contextWindow ?? benchMeta.contextWindow ?? runConfig.effectiveWindow ?? 200000;
  const effThresholdRatio = windowOverride?.thresholdRatio ?? thresholdRatio ?? benchMeta.thresholdRatio ?? 0.14;
  const effRetainRatio = windowOverride?.retainRatio ?? retainRatio ?? benchMeta.retainRatio ?? 0.03;
  const configuredOutput = modelSpec.maxTokens ?? runConfig.maxTokens ?? 16384;
  const external = runConfig.externalProtocol?.[benchId];
  const trackLimit = Math.min(modelSpec.contextWindow ?? effBenchContextWindow,effBenchContextWindow);
  const rawMaxTokens = external ? (benchId === 'B15' ? 2048 : Math.min(2048,configuredOutput)) : configuredOutput;
  const maxMessageBudgetForThreshold = effBenchContextWindow - Math.floor(effBenchContextWindow * effThresholdRatio);
  const maxTokens = (effBenchContextWindow < 200000 && maxMessageBudgetForThreshold > 1024 && rawMaxTokens > maxMessageBudgetForThreshold)
    ? maxMessageBudgetForThreshold
    : rawMaxTokens;
  const apiKey = resolveApiKey(modelSpec.apiKeyEnv);
  const redact = makeRedactor(apiKey);

  const resultsDir = path.join(runConfig.outDir, 'results');
  const safeTask = String(taskId).replace(/[^a-zA-Z0-9._-]+/g, '_');
  const shortTask = safeTask.length > 32 ? safeTask.slice(0, 24) : safeTask;
  const runId = `${benchId}-${shortTask}-${modelSpec.id}-${effArmId}-${randomUUID().slice(0, 8)}`.replace(/[^a-zA-Z0-9._-]+/g, '_');
  const scratchDir = path.join(runConfig.outDir, 'scratch', runId);
  fs.mkdirSync(scratchDir, { recursive: true });
  const resources = observeResources(scratchDir);
  const lifetime = createLongSession({messageBudget:trackLimit-maxTokens});

  const wire = createOpenAiWire({
    benchId,
    taskId,
    modelSpec,
    armName: effArmId,
    apiKey,
    jobAttemptId: runId,
    runDir: runConfig.outDir,
    budget: runConfig.budget,
    redact,
    ...(wireFetchImpl ? { fetchImpl: wireFetchImpl } : {}),
  });
  const wirePort = wireFetchImpl ? 0 : await wire.listen();
  const baseURL = `http://127.0.0.1:${wirePort}/r/${encodeURIComponent(runId)}/v1`;

  const diagnostics = [];
  const sessionOverrides = {};
  let piWrap = null;
  let compPiWrap = null;
  let mounted = null;
  let strictWindowLimit = null;
  const startedAt = performance.now();

  let stage1OnlyCount = 0;
  let stage2SummaryCount = 0;
  let compactionCount = 0;
  let stage1WallMs = 0;
  let stage2WallMs = 0;
  let totalSteps = 0;
  let protocolErrorCount = 0;
  let peakMeterTokens = 0;
  const compactionSnapshots = [];
  const beforeProbeWaitMs = [];
  const timing = { jobAttemptId: runId, judge: [], foreground: [], probe: [] };
  const turnMeter = createTurnMeter();
  const surfaceHealth = { steps: 0, openGroups: 0, orphanResults: 0, duplicateIds: 0, unchangedRepeats: 0, toolErrors: 0 };
  let turnIndex = 0;
  const usageFields = () => {
    const cpu = process.cpuUsage();
    const totals = usageTotals(wire.attempts);
    const timeline = usageTimeline(wire.attempts);
    return {
      jobAttemptId: runId, usageTotals: totals, usageTimeline: timeline,
      localResources:resources.result(),
      ...(mounted && !mounted.wireInterceptMode ? {longSession:lifetime.result()} : {}),
      ...(external ? {materialGroup:runConfig.samplingMap?.[benchId]?.materialGroups?.[taskId] ??
        runConfig.externalSources[benchId].groups?.[taskId]} : {}),
      ...(timing.judgeInputHash ? { judgeInputHash: timing.judgeInputHash } : {}),
      depthProbes: Boolean(runConfig.depthProbes), noRecall: Boolean(runConfig.noRecall),
      surfaceHealth: surfaceHealth.steps ? surfaceHealth : null,
      workerResources: { cpuMs: (cpu.user + cpu.system) / 1000,
        peakRssKiB: process.resourceUsage().maxRSS },
      phaseTimings: phaseTimings(timing, wire.attempts), turnLandmarks: turnMeter.marks,
      cacheSegments: cacheSegments(timeline, compactionSnapshots.length),
      ...(compactionSnapshots.length ? {
        R1Pct: phaseCachePct(timeline.filter(r => r.postTurn === 1)),
        R2ToR6SteadyPct: phaseCachePct(timeline.filter(r => r.postTurn >= 2 && r.postTurn <= 6)),
      } : {}),
      totalInputTokens: totals.inputTokens, totalCachedInputTokens: totals.cachedInputTokens,
      totalOutputTokens: totals.outputTokens, overallCacheHitPct: totals.cacheHitPct, usd: totals.knownUsd,
      beforeProbeWaitMs, compactionSnapshots,
      windowBudget: {
        modelWindow: modelSpec.contextWindow ?? null, trackWindow: effBenchContextWindow,
        configuredMaxOutput: configuredOutput, reservedOutput: maxTokens,
        ...(external ? { protocol:external.mode, sourceRevision:runConfig.externalSources[benchId].revision,
          effectiveWindow:trackLimit, outputLimit:Math.min(configuredOutput,maxTokens),
          threshold:mounted?.thresholdTokens ?? null } : {}),
        messageBudget: external ? trackLimit - maxTokens : mounted?.contextWindow != null ? mounted.contextWindow - maxTokens : null,
      },
    };
  };
  const pluginToolsCalled = { totalCalls: 0, hits: 0, byTool: {} };

  try {
    let llmAdapter = null;
    let compLlmAdapter = null;
    const session = createBenchSession(host, { benchId, taskId, modelSpec, maxTokens, systemPrompt, customTools });
    const customToolMap = new Map(customTools.map((t) => [t.name, t]));

    const effectiveContextWindow = trackLimit;

    const llmCtxObj = {
      async resolveModelInfo() {
        return {
          context: { contextWindow: mounted?.contextWindow ?? effectiveContextWindow },
          defaultMaxTokens: maxTokens,
        };
      },
      async *stream(opts) {
        const activeCompAdapter = compLlmAdapter ?? llmAdapter;
        if (!activeCompAdapter) throw new Error('LLM adapter accessed before mount completed');
        const res = await callModelWithRetry(
          host,
          activeCompAdapter,
          { ...opts, sessionId: runId },
          { modelSpec, sessionOverrides, stripReasoningModels: wire.stripReasoningModels },
        );
        protocolErrorCount += res.protocolErrors ?? 0;
        const text = res.asm.blocks().filter((b) => b.type === 'text').map((b) => b.text).join('');
        if (text) yield { type: 'text-delta', index: 0, text };
        if (res.asm.usage) yield { type: 'usage', usage: JSON.parse(JSON.stringify(res.asm.usage)) };
        yield { type: 'finish', reason: JSON.parse(JSON.stringify(res.asm.finish)) };
      },
    };

    const agentObj = () => ({
      session,
      options: {
        provider: 'bench',
        model: sessionOverrides.model ?? modelSpec.model,
        ...(modelSpec.reasoningEffort && modelSpec.reasoningEffort !== 'none'
          ? { reasoningEffort: modelSpec.reasoningEffort }
          : {}),
      },
      runMaintenance: (fn) => fn(new AbortController().signal),
    });

    const surfaceMessages = () =>
      session.surface.nodes.map((seq) => session.deriveEventMessage(session.eventAt(seq))).filter(Boolean);

    const activeToolDefsFn = (enableHistoryTools = true) => [
      ...customTools.map((t) => ({ name: t.name, description: t.description, parameters: t.parameters })),
      ...(enableHistoryTools && !runConfig.noRecall && mounted?.registeredTools?.size > 0
        ? [...mounted.registeredTools.values()].filter(t => !customToolMap.has(t.name))
          .map(({ name, description, parameters }) => ({ name, description, parameters }))
        : []),
    ];

    const adapterCtx = {
      host,
      session,
      runId,
      wirePort,
      wireBaseUrl: baseURL,
      scratchDir,
      modelSpec,
      effectiveWindow: effBenchContextWindow,
      maxTokens,
      thresholdRatio: effThresholdRatio,
      retainRatio: effRetainRatio,
      llmCtxObj,
      redact,
      diagnostics,
      agentObj,
      surfaceMessages,
      activeToolDefs: () => activeToolDefsFn(true),
    };

    resources.startMount();
    mounted = await compactionAdapter.mount(adapterCtx);
    resources.mounted();
    if (compactionAdapter.type !== 'uncompressed') {
      const track = computeAlignedBudget({
        contextWindow: effectiveContextWindow, effectiveWindow: effBenchContextWindow,
        maxTokens, thresholdRatio: effThresholdRatio, retainRatio: effRetainRatio,
      });
      assertThresholdAlignment({
        armId: effArmId, ...track,
        actualThresholdTokens: mounted.thresholdTokens, actualRetainTokens: mounted.retainTokens,
      });
    }
    const strictWindowEnabled = runConfig?.strictWindow !== false;
    strictWindowLimit = (
      strictWindowEnabled &&
      compactionAdapter.type !== 'uncompressed' &&
      mounted?.thresholdTokens > 0
    )
      ? Math.round(mounted.thresholdTokens / 0.80)
      : null;
    if (external) strictWindowLimit = trackLimit - maxTokens;
    if (strictWindowLimit) {
      wire.setStrictWindowLimit(strictWindowLimit);
    }
    if (runConfig?.enforceHardWireCap && compactionAdapter.type !== 'uncompressed' && mounted?.thresholdTokens > 0) {
      wire.setHardWireCapTokens(Math.ceil(mounted.thresholdTokens * 1.8));
    }
    const effectiveBaseUrl = mounted?.overrideBaseURL ?? baseURL;
    const extraHeaders = mounted?.extraHeaders ?? {};
    const compExtraHeaders = { ...extraHeaders, 'x-acb-wire-phase': 'compaction' };
    piWrap = host.isStandalone
      ? createStandaloneOpenAiAdapter(effectiveBaseUrl, modelSpec, {
          apiKey,
          extraHeaders,
          ...(wireFetchImpl ? { fetchImpl: wire.asFetch() } : {}),
        })
      : createOpenAiPiAdapter(host, effectiveBaseUrl, modelSpec, { apiKey, redact, extraHeaders }, (m) => diagnostics.push(m));
    compPiWrap = host.isStandalone
      ? createStandaloneOpenAiAdapter(effectiveBaseUrl, modelSpec, {
          apiKey,
          extraHeaders: compExtraHeaders,
          ...(wireFetchImpl ? { fetchImpl: wire.asFetch() } : {}),
        })
      : createOpenAiPiAdapter(host, effectiveBaseUrl, modelSpec, { apiKey, redact, extraHeaders: compExtraHeaders }, (m) => diagnostics.push(m));
    llmAdapter = piWrap.adapter;
    compLlmAdapter = compPiWrap.adapter;

    const updatePeakMeter = () => {
      try {
        const m = mounted?.meterFn?.measure?.(session);
        if (m && Number.isFinite(m.totalTokens) && m.totalTokens > peakMeterTokens) {
          peakMeterTokens = m.totalTokens;
        }
        return m;
      } catch {
        return null;
      }
    };

    let lastMeterTokens = updatePeakMeter()?.totalTokens ?? 0;
    let cumulativeHistoryTokens = lastMeterTokens;
    let lastProxyCheckpointTokens = 0;
    let lastProxyObservedWireTokens = 0;
    let lastNoOpReplayTokens = 0;
    let replayCompactionCount = 0;
    let replayCheckpointCount = 0;
    let replayHookUsed = false;

    let observeSurface;
    const triggerCompactionIfNeeded = async (trigger = 'pressure') => {
      if (compactionAdapter.type === 'uncompressed') return null;
      const beforeM = updatePeakMeter();
      const beforeMeasure = beforeM?.totalTokens ?? mounted.meterFn.measure(session).totalTokens;
      const beforeState = observeSurface?.(surfaceMessages());
      const surface = !mounted.wireInterceptMode && (trigger !== 'pressure' || beforeMeasure >= mounted.thresholdTokens)
        ? inspectSurface(surfaceMessages()) : null;
      const resourceStart = resources.sample();
      const callsBefore = wire.wireCalls.length;
      const tComp = performance.now();
      wire.setPhase('compaction');
      let outcome = { compacted: false, result: null };
      try {
        await compactionAdapter.beforeStep(adapterCtx);
        outcome = await compactionAdapter.compactIfNeeded(adapterCtx, trigger, AbortSignal.timeout(600000));
      } finally {
        await wire.flushWire().catch(() => {});
        wire.setPhase('chat');
        timing.foreground.push([tComp, performance.now()]);
      }
      const wallMs = Math.round(performance.now() - tComp);
      const spent = resources.diff(resourceStart,resources.sample());
      const callsAfter = wire.wireCalls.length;
      const compCalls = wire.wireCalls.slice(callsBefore, callsAfter).filter((c) => c.phase === 'compaction');
      const afterMeasure = mounted.meterFn.measure(session).totalTokens;
      lastMeterTokens = afterMeasure;

      if (outcome?.compacted || afterMeasure < beforeMeasure) {
        compactionCount += 1;
        wire.setGeneration(compactionCount);
        const sessionMemoryReused = outcome?.result?.sessionMemoryReused ?? null;
        if (compCalls.length === 0 && !sessionMemoryReused) {
          stage1OnlyCount += 1;
          stage1WallMs += wallMs;
        } else {
          stage2SummaryCount += 1;
          stage2WallMs += wallMs;
        }
        const selection = surface ? compareSurface(surface,inspectSurface(surfaceMessages())) : null;
        if (!mounted.wireInterceptMode) lifetime.compact({beforeMeasure,afterMeasure,threshold:mounted.thresholdTokens,
          position:selection?.position ?? 'unknown',estimatedPrefixTokens:selection?.estimatedPrefixTokens ?? null});
        compactionSnapshots.push({
          selection,resources:spent,
          compactionNumber: compactionCount,
          trigger,
          beforeMeasure,
          afterMeasure,
          ...(beforeState ? { beforeState, afterState:observeSurface(surfaceMessages()) } : {}),
          stage2Calls: compCalls.length,
          wallMs,
          stage1Only: compCalls.length === 0 && !sessionMemoryReused,
          ...snapshotCounters(outcome?.result),
          headroomToThreshold: mounted.thresholdTokens - afterMeasure,
          wireCallsStartIndex: callsBefore,
          wireCallsEndIndex: callsAfter,
        });
      }
      return outcome?.result ?? null;
    };

    const runTurn = async ({
      turnNum,
      userText,
      userSource = { kind: 'user' },
      phaseName = 'chat',
      append = true,
      maxSteps = 8,
      enableHistoryTools = true,
      enableTools = true,
      autoCompactBeforeStep = true,
      observeEvidence = null,
      stepKey = null,
      maxTokens: turnMaxTokens = maxTokens,
    }) => {
      const tTurn = performance.now();
      if (
        mounted?.wireInterceptMode &&
        autoCompactBeforeStep === false &&
        !append &&
        String(phaseName).startsWith('before') &&
        replayCheckpointCount > 0
      ) {
        diagnostics.push(`[info] Skipped over-window ${phaseName} after ${replayCheckpointCount} wireIntercept replay checkpoint(s)`);
        return { text: '{"ready":true}', toolTraces: [], wallMs: 0, skippedOverWindowProbe: true };
      }
      wire.setTurnIndex(++turnIndex);
      let generationAtFirstAction = null;
      let preAction = null;
      const turnStart = wire.wireCalls.length;
      if (append) {
        session.append('turn/start', { turn: turnNum });
        session.append('user/message', {
          id: randomUUID(),
          role: 'user',
          content: [{ type: 'text', text: userText }],
          source: userSource,
        }, { surfaceOp: 'append' });
      }

      let finalText = '';
      const turnToolTraces = [];
      let lastToolOutput;
      const loopExtraMsgs = append ? [] : [{
        id: randomUUID(),
        role: 'user',
        content: [{ type: 'text', text: userText }],
        source: userSource,
      }];

      mounted.setTurnMode?.({ phaseName, autoCompactBeforeStep });
      let endedOnToolCall = false;
      let lastStep = 0;
      for (let step = 1; step <= maxSteps; step++) {
        lastStep = step;
        if (append) session.append('step/start', { turn: turnNum, step });
        updatePeakMeter();
        if (autoCompactBeforeStep && append) {
          await triggerCompactionIfNeeded('pressure');
        }
        wire.setPhase(phaseName);
        const turnMsgs = [...surfaceMessages(), ...loopExtraMsgs];
        if (!mounted.wireInterceptMode) {
          const health = inspectToolGroups(turnMsgs);
          surfaceHealth.steps++;
          for (const key of ['openGroups', 'orphanResults', 'duplicateIds']) surfaceHealth[key] += Number(health[key] > 0);
        }
        if (step === 1 && !mounted.wireInterceptMode) {
          generationAtFirstAction = compactionCount;
          preAction = turnMeter.snapshot(wire.attempts);
          if (observeEvidence) {
            for (const msg of turnMsgs) {
              for (const block of Array.isArray(msg.content) ? msg.content : []) {
                if (block.type === 'text') observeEvidence('visible', block.text, msg);
              }
            }
          }
        }
        const activeToolDefs = enableTools ? activeToolDefsFn(enableHistoryTools) : [];

        let res;
        try {
          res = await callModelWithRetry(
            host,
            llmAdapter,
            {
              provider: 'bench',
              model: sessionOverrides.model ?? modelSpec.model,
              ...(modelSpec.reasoningEffort && modelSpec.reasoningEffort !== 'none'
                ? { reasoningEffort: modelSpec.reasoningEffort }
                : {}),
              sessionId: runId,
              messages: turnMsgs,
              ...(activeToolDefs.length > 0 ? { tools: activeToolDefs } : {}),
              maxTokens: turnMaxTokens,
              purpose: 'chat',
            },
            { modelSpec, sessionOverrides, stripReasoningModels: wire.stripReasoningModels },
          );
          protocolErrorCount += res.protocolErrors ?? 0;
        } catch (err) {
          protocolErrorCount += err.protocolErrors ?? 0;
          if (append) {
            session.append('step/end', { turn: turnNum, step });
            session.append('turn/end', { turn: turnNum, reason: { kind: 'error' } });
          }
          throw err;
        }

        totalSteps += 1;
        const blocks = res.asm.blocks();
        const txt = blocks.filter((b) => b.type === 'text').map((b) => b.text).join('');
        if (txt) finalText = txt;
        const calls = blocks.filter((b) => b.type === 'tool-call');
        const astMsg = res.asm.message({
          provider: 'bench',
          model: res.modelUsed,
          replayState: res.asm.replayState,
        });

        if (append) {
          session.append('assistant/message', {
            turn: turnNum,
            step,
            message: astMsg,
            stream: [],
            ...(res.asm.usage ? { usage: res.asm.usage } : {}),
          }, { surfaceOp: 'append' });
        } else {
          loopExtraMsgs.push(astMsg);
        }

        if (calls.length === 0) {
          endedOnToolCall = false;
          if (append) session.append('step/end', { turn: turnNum, step });
          break;
        }
        endedOnToolCall = true;

        for (const call of calls) {
          let parsedArgs = {};
          try { parsedArgs = JSON.parse(call.arguments || '{}'); } catch {}
          let toolOutput = '';
          let isError = false;
          const isStandaloneHost = Boolean(host.isStandalone);
          let toolSource = { kind: isStandaloneHost ? 'tool-result' : 'tool', callId: call.id, toolName: call.name };

          if (enableTools && enableHistoryTools && !runConfig.noRecall && !customToolMap.has(call.name) && mounted.registeredTools.has(call.name)) {
            const spec = mounted.registeredTools.get(call.name);
            toolOutput = String(await spec.execute(parsedArgs, { session: { id: session.id } }));
            pluginToolsCalled.totalCalls += 1;
            observeEvidence?.('retrieved', toolOutput);
            pluginToolsCalled.byTool[call.name] = (pluginToolsCalled.byTool[call.name] ?? 0) + 1;
            if (!/no match|not found|empty|0 result/i.test(toolOutput) && toolOutput.trim().length > 20) {
              pluginToolsCalled.hits += 1;
            }
          } else if (enableTools && customToolMap.has(call.name)) {
            const custom = customToolMap.get(call.name);
            try {
              const out = await custom.execute(parsedArgs, { session, scratchDir, turnNum, step });
              if (out && typeof out === 'object' && 'text' in out) {
                toolOutput = String(out.text ?? '');
                isError = Boolean(out.isError);
                if (out.source) toolSource = { ...toolSource, ...out.source };
              } else {
                toolOutput = String(out ?? '');
              }
            } catch (toolErr) {
              toolOutput = `Tool error: ${toolErr?.message ?? String(toolErr)}`;
              isError = true;
            }
          } else {
            toolOutput = `Unknown tool ${call.name}`;
            isError = true;
          }

          const previous = turnToolTraces.at(-1);
          const unchanged = previous?.tool === call.name && previous?.isError === isError &&
            lastToolOutput === toolOutput && isDeepStrictEqual(previous.args, parsedArgs);
          lastToolOutput = toolOutput;
          if (unchanged) surfaceHealth.unchangedRepeats++;
          if (isError) surfaceHealth.toolErrors++;
          turnToolTraces.push({ step, tool: call.name, args: parsedArgs, resultLen: toolOutput.length, isError,
            ...(unchanged ? { unchangedRepeat: true } : {}),
            ...(!customToolMap.has(call.name) && mounted.registeredTools.has(call.name) && !isError ? { history: true } : {}) });
          const finalSource = isStandaloneHost ? toolSource : { ...toolSource, kind: 'tool', callId: call.id };
          const tMsg = {
            id: randomUUID(),
            role: isStandaloneHost ? 'toolResult' : 'tool',
            toolCallId: call.id,
            content: [{ type: 'text', text: toolOutput }],
            isError,
            source: finalSource,
          };
          if (append) {
            session.append('tool/result', { turn: turnNum, step, message: tMsg }, { surfaceOp: 'append' });
            if (turnToolTraces.at(-1).history) lifetime.recall(estimateFullMessageTokens(tMsg));
          } else {
            loopExtraMsgs.push(tMsg);
          }
        }
        if (append) {
          session.append('step/end', { turn: turnNum, step });
          await compactionAdapter.afterStep({ ...adapterCtx, turnNum, step });
        }
      }
      if (endedOnToolCall) {
        const finalStep = lastStep + 1;
        if (append) session.append('step/start', { turn: turnNum, step: finalStep });
        wire.setPhase(phaseName);
        const synthNotice = {
          id: randomUUID(),
          role: 'user',
          content: [{
            type: 'text',
            text: 'Tool call step limit reached. Do not call any more tools. Based on all information gathered so far, provide your complete final answer now.',
          }],
          source: { kind: 'user' },
        };
        let finalRes;
        try {
          finalRes = await callModelWithRetry(
            host,
            llmAdapter,
            {
              provider: 'bench',
              model: sessionOverrides.model ?? modelSpec.model,
              ...(modelSpec.reasoningEffort && modelSpec.reasoningEffort !== 'none'
                ? { reasoningEffort: modelSpec.reasoningEffort }
                : {}),
              sessionId: runId,
              messages: [...surfaceMessages(), ...loopExtraMsgs, synthNotice],
              maxTokens: turnMaxTokens,
              purpose: 'chat',
            },
            { modelSpec, sessionOverrides, stripReasoningModels: wire.stripReasoningModels },
          );
          protocolErrorCount += finalRes.protocolErrors ?? 0;
        } catch (err) {
          protocolErrorCount += err.protocolErrors ?? 0;
          if (append) {
            session.append('step/end', { turn: turnNum, step: finalStep });
            session.append('turn/end', { turn: turnNum, reason: { kind: 'error' } });
          }
          throw err;
        }
        totalSteps += 1;
        const blocks = finalRes.asm.blocks();
        const txt = blocks.filter((b) => b.type === 'text').map((b) => b.text).join('');
        if (txt) finalText = txt;
        const astMsg = finalRes.asm.message({
          provider: 'bench',
          model: finalRes.modelUsed,
          replayState: finalRes.asm.replayState,
        });
        if (append) {
          session.append('assistant/message', {
            turn: turnNum,
            step: finalStep,
            message: astMsg,
            stream: [],
            ...(finalRes.asm.usage ? { usage: finalRes.asm.usage } : {}),
          }, { surfaceOp: 'append' });
          session.append('step/end', { turn: turnNum, step: finalStep });
          await compactionAdapter.afterStep({ ...adapterCtx, turnNum, step: finalStep });
        } else {
          loopExtraMsgs.push(astMsg);
        }
      }
      if (append) {
        updatePeakMeter();
        session.append('turn/end', { turn: turnNum });
        await compactionAdapter.afterTurn({ ...adapterCtx, turnNum });
      }
      wire.setTurnIndex(null);
      if (!mounted.wireInterceptMode) {
        const count = turnMeter.marks.length;
        turnMeter.mark(wire.attempts, { turnNum, phaseName, generation: generationAtFirstAction, stepKey, preAction });
        if (append && turnMeter.marks.length > count && compactionCount > 0) {
          const first = wire.wireCalls.slice(turnStart).find(c => c.phase === phaseName && c.status >= 200 && c.status < 300);
          lifetime.turn({generation:generationAtFirstAction,afterTokens:updatePeakMeter()?.totalTokens,
            firstInputTokens:first?.usage?.inputTokens});
        }
      }
      return {
        text: finalText, toolTraces: turnToolTraces, wallMs: Math.round(performance.now() - tTurn),
        generationAtFirstAction, generationAtAnswer: mounted.wireInterceptMode ? null : compactionCount,
      };
    };

    const maybeCompactDuringReplay = async ({ turnNum } = {}) => {
      replayHookUsed = true;
      const curTokens = updatePeakMeter()?.totalTokens ?? 0;
      if (curTokens > lastMeterTokens) {
        cumulativeHistoryTokens += curTokens - lastMeterTokens;
      }
      lastMeterTokens = curTokens;

      if (
        compactionAdapter.type === 'uncompressed' ||
        !mounted?.thresholdTokens ||
        curTokens < (mounted.wireInterceptMode ? Math.round(mounted.thresholdTokens * 0.90) : mounted.thresholdTokens)
      ) {
        return { compacted: false, currentTokens: curTokens };
      }

      if (mounted.wireInterceptMode) {
        if (lastProxyCheckpointTokens > 0) {
          const addedSinceLast = curTokens - lastProxyCheckpointTokens;
          const minCooldownStep = Math.max(500, Math.round(mounted.thresholdTokens * 0.25));
          const estBase = lastProxyObservedWireTokens > 0
            ? lastProxyObservedWireTokens
            : Math.min(mounted.retainTokens || 0, Math.round(mounted.thresholdTokens * 0.4));
          const estimatedProxyTokens = estBase + addedSinceLast;
          const dueByDelta = addedSinceLast >= mounted.thresholdTokens * 0.5;
          const dueByWaterLevel = addedSinceLast >= minCooldownStep && estimatedProxyTokens >= mounted.thresholdTokens * 0.90;
          if (!dueByDelta && !dueByWaterLevel) {
            return { compacted: false, currentTokens: curTokens };
          }
        }
        lastProxyCheckpointTokens = curTokens;
        replayCheckpointCount += 1;
        const callsBefore = wire.wireCalls.length;
        await runTurn({
          turnNum: Number.isFinite(turnNum) ? turnNum : 0,
          phaseName: 'replay-checkpoint',
          userText: 'Thanks for sharing those details. No action is needed yet—please briefly acknowledge that you have noted the context so far and are ready to continue.',
          append: false,
          maxSteps: 1,
          enableTools: true,
          enableHistoryTools: true,
          autoCompactBeforeStep: true,
        });
        await wire.flushWire().catch(() => {});
        const newCalls = wire.wireCalls.slice(callsBefore);
        const obsIn = [...newCalls].reverse().find((c) => (c?.usage?.inputTokens ?? 0) > 0)?.usage?.inputTokens;
        if (Number.isFinite(obsIn) && obsIn > 0) {
          lastProxyObservedWireTokens = obsIn;
        }
        return { compacted: true, checkpoint: true, currentTokens: curTokens, observedWireTokens: lastProxyObservedWireTokens || null };
      }

      const noopStep = Math.max(1000, Math.round(mounted.thresholdTokens * 0.25));
      if (lastNoOpReplayTokens > 0 && curTokens < lastNoOpReplayTokens + noopStep) {
        return { compacted: false, currentTokens: curTokens };
      }

      const mTurn = Number.isFinite(turnNum) ? turnNum : 0;
      mounted.setTurnMode?.({ phaseName: 'replay-compaction', autoCompactBeforeStep: true });
      session.append('turn/start', { turn: mTurn });
      let didCompact = false;
      try {
        const beforeCount = compactionCount;
        await triggerCompactionIfNeeded('pressure');
        didCompact = compactionCount > beforeCount;
      } finally {
        session.append('turn/end', { turn: mTurn });
      }
      const afterTokens = mounted?.meterFn?.measure?.(session)?.totalTokens ?? curTokens;
      lastMeterTokens = afterTokens;
      if (didCompact && afterTokens < curTokens) {
        lastNoOpReplayTokens = 0;
        replayCompactionCount += 1;
      } else {
        lastNoOpReplayTokens = curTokens;
      }
      return { compacted: didCompact, beforeTokens: curTokens, afterTokens };
    };

    const getCompactionStats = () => {
      const wireDropCount = countWireCompactionDrops(wire.wireCalls, {
        wireInterceptMode: Boolean(mounted?.wireInterceptMode),
        replayCheckpointCount,
      }).length;
      return {
        compactionCount,
        stage1OnlyCount,
        stage2SummaryCount,
        replayCompactionCount,
        replayCheckpointCount,
        wireDropCount,
        compactionTriggered: compactionCount > 0 || wireDropCount > 0,
      };
    };

    const evalRes = await withEpisodeTiming(timing, () => episodeFn({
      session,
      runTurn,
      triggerCompactionIfNeeded,
      maybeCompactDuringReplay,
      beforeProbe: async () => {
        const start = performance.now();
        try { return await compactionAdapter.beforeProbe(adapterCtx); }
        finally {
          const end = performance.now();
          beforeProbeWaitMs.push(Math.round(end - start));
          timing.probe.push([start, end]);
        }
      },
      getCompactionStats,
      observeCompactionState(fn) { observeSurface = fn; },
      episodeBudget: { window:effectiveContextWindow, reserve:maxTokens, outputLimit:Math.min(maxTokens,configuredOutput) },
      adapter: compactionAdapter,
      agentObj,
      mounted,
      wire,
      modelSpec,
      scratchDir,
      host,
    }));

    await wire.flushWire();
    const calls = wire.wireCalls;
    const endToEndWallMs = Math.round(performance.now() - startedAt);

    const preCalls = calls.filter((c) => c.phase.startsWith('before') || c.phase === 'pre-compact-probe');
    const compCalls = calls.filter((c) => c.phase === 'compaction');
    const postCalls = calls.filter((c) => c.phase.startsWith('after') || c.phase === 'post-compact');

    const peakWireInputTokens = calls.reduce((mx, c) => Math.max(mx, c.usage?.inputTokens ?? 0), 0);

    updatePeakMeter();

    // Detect wire-level compaction drops for wireInterceptMode plugins/proxies
    const wireDrops = countWireCompactionDrops(calls, {
      wireInterceptMode: Boolean(mounted?.wireInterceptMode),
      replayCheckpointCount,
    });

    const validPreCalls = preCalls.filter((c) => (c.usage?.inputTokens ?? 0) > 0);
    const validPostCalls = postCalls.filter((c) => (c.usage?.inputTokens ?? 0) > 0);
    const preBaselineInput = (validPreCalls.at(-1) ?? preCalls.at(-1))?.usage?.inputTokens ?? null;
    const isOpenLoopCompacted = preBaselineInput === null && compactionSnapshots.length > 0;
    const firstSnap = compactionSnapshots[0] ?? null;
    const openLoopPreCalls = isOpenLoopCompacted
      ? calls
          .slice(0, firstSnap.wireCallsStartIndex ?? 0)
          .filter((c) => c.phase !== 'compaction' && (c.usage?.inputTokens ?? 0) > 0)
      : [];
    const openLoopPostCalls = isOpenLoopCompacted
      ? calls
          .slice(firstSnap.wireCallsEndIndex ?? 0)
          .filter((c) => c.phase !== 'compaction' && (c.usage?.inputTokens ?? 0) > 0)
      : [];
    const effectivePostPool = isOpenLoopCompacted
      ? openLoopPostCalls
      : (validPostCalls.length > 0 ? validPostCalls : postCalls);
    let postAfterIdx = 0;
    if (mounted?.wireInterceptMode && preBaselineInput && effectivePostPool.length > 1) {
      const dropIdx = effectivePostPool.findIndex(
        (c) => (c.usage?.inputTokens ?? 0) > 0 && c.usage.inputTokens < preBaselineInput * 0.9,
      );
      if (dropIdx >= 0) postAfterIdx = dropIdx;
    }

    // Measure single-window compaction ratio (geometric mean across compaction generations when multi-gen)
    const geoMean = (arr) => Math.exp(arr.reduce((s, r) => s + Math.log(r), 0) / arr.length);
    let wireBeforeInput = null;
    let wireAfterCompactionInput = null;
    let compressionRatio = null;
    let effectiveCompressionPct = null;
    let compressionRatioSource = null;

    const validSnaps = compactionSnapshots.filter((s) => s.beforeMeasure > 0 && s.afterMeasure > 0);
    const s2Snaps = validSnaps.filter((s) => !s.stage1Only);
    const chosenSnaps = s2Snaps.length > 0 ? s2Snaps : validSnaps;
    const validDrops = wireDrops.filter((d) => d.beforeInput > 0 && d.afterInput > 0);
    const closedLoopAfter = effectivePostPool[postAfterIdx]?.usage?.inputTokens ?? null;

    if (!mounted?.wireInterceptMode && chosenSnaps.length >= 1) {
      const gm = geoMean(chosenSnaps.map((s) => s.beforeMeasure / s.afterMeasure));
      compressionRatio = Math.round(gm * 1000) / 1000;
      wireBeforeInput = Math.round(chosenSnaps.reduce((s, x) => s + x.beforeMeasure, 0) / chosenSnaps.length);
      wireAfterCompactionInput = Math.round(chosenSnaps.reduce((s, x) => s + x.afterMeasure, 0) / chosenSnaps.length);
      effectiveCompressionPct = Math.round((1 - 1 / gm) * 10000) / 100;
      compressionRatioSource = chosenSnaps.length > 1
        ? (s2Snaps.length > 0 ? 'stage2-snapshot-geomean' : 'stage1-snapshot-geomean')
        : (s2Snaps.length > 0 ? 'stage2-snapshot' : 'stage1-snapshot');
    } else if (mounted?.wireInterceptMode && validDrops.length >= 1) {
      const gm = geoMean(validDrops.map((d) => d.beforeInput / d.afterInput));
      compressionRatio = Math.round(gm * 1000) / 1000;
      wireBeforeInput = Math.round(validDrops.reduce((s, d) => s + d.beforeInput, 0) / validDrops.length);
      wireAfterCompactionInput = Math.round(validDrops.reduce((s, d) => s + d.afterInput, 0) / validDrops.length);
      effectiveCompressionPct = Math.round((1 - 1 / gm) * 10000) / 100;
      compressionRatioSource = validDrops.length > 1 ? 'wire-drop-geomean' : 'wire-drop';
    } else if (preBaselineInput > 0 && closedLoopAfter > 0) {
      wireBeforeInput = preBaselineInput;
      wireAfterCompactionInput = closedLoopAfter;
      compressionRatioSource = mounted?.wireInterceptMode ? 'wire-drop-paired' : 'wire-paired';
      effectiveCompressionPct = Math.round(((wireBeforeInput - wireAfterCompactionInput) / wireBeforeInput) * 10000) / 100;
      compressionRatio = Math.round((wireBeforeInput / wireAfterCompactionInput) * 1000) / 1000;
    }

    const pctFor = (arr) => {
      const valid = arr.filter((c) => (c.usage?.inputTokens ?? 0) > 0);
      if (!valid.length || arr.some(c => !Number.isFinite(c.usage?.cachedInputTokens) || c.usage?.inputTokens == null)) return null;
      const totIn = valid.reduce((s, c) => s + (c.usage.inputTokens ?? 0), 0);
      const totCached = valid.reduce((s, c) => s + (c.usage.cachedInputTokens ?? 0), 0);
      return totIn > 0 ? Math.round((totCached / totIn) * 10000) / 100 : null;
    };

    const preDropPostCalls = postAfterIdx > 0 ? postCalls.slice(0, postAfterIdx) : [];
    const effectiveCompCalls = compCalls.length ? compCalls : preDropPostCalls;
    const compactionSelfPct = effectiveCompCalls.length ? pctFor(effectiveCompCalls) : null;

    const r1Calls = calls.filter((c) => c.phase === 'after-R1');
    const r2to6Calls = calls.filter((c) => /^after-R[2-6]$/.test(c.phase));
    const effectiveR1Calls =
      mounted?.wireInterceptMode && postAfterIdx > 0 && r1Calls.length > 1
        ? [postCalls[postAfterIdx]]
        : r1Calls;
    const R1Pct = isOpenLoopCompacted && openLoopPostCalls.length > 0
      ? pctFor([openLoopPostCalls[0]])
      : effectiveR1Calls.length
        ? pctFor(effectiveR1Calls)
        : (postCalls[postAfterIdx] ? pctFor([postCalls[postAfterIdx]]) : null);
    const R2ToR6SteadyPct = isOpenLoopCompacted && openLoopPostCalls.length > 1
      ? pctFor(openLoopPostCalls.slice(1))
      : r2to6Calls.length
        ? pctFor(r2to6Calls)
        : postCalls.length > postAfterIdx + 1
          ? pctFor(postCalls.slice(postAfterIdx + 1))
          : null;

    const adapterDiag = await compactionAdapter.extractDiagnostics({
      ...adapterCtx,
      peakMeterTokens,
      peakWireInputTokens,
      compactionCount,
    });
    if (mounted?.wireInterceptMode && compactionCount === 0) {
      const proxyCount = Number(adapterDiag?.wireProxyCompactionCount ?? 0);
      const dropCount = wireDrops.length;
      const ratioTriggered =
        wireBeforeInput && wireAfterCompactionInput && wireAfterCompactionInput < wireBeforeInput * 0.9 ? 1 : 0;
      const detectedWireCount = Math.max(
        Number.isFinite(proxyCount) ? proxyCount : 0,
        dropCount,
        ratioTriggered,
      );
      if (detectedWireCount > 0) {
        compactionCount = detectedWireCount;
        stage2SummaryCount = Math.max(stage2SummaryCount, detectedWireCount);
      }
    }
    const isWireIntercept = Boolean(mounted?.wireInterceptMode);
    let repStage1WallMs = stage1WallMs;
    let repStage2WallMs = stage2WallMs;
    let totalCompactionWallMs = stage1WallMs + stage2WallMs;
    if (isWireIntercept) {
      const proxyWallMs = Number.isFinite(adapterDiag?.wireProxyCompactionWallMs) && adapterDiag.wireProxyCompactionWallMs > 0
        ? Math.round(adapterDiag.wireProxyCompactionWallMs)
        : null;
      repStage1WallMs = null;
      repStage2WallMs = null;
      totalCompactionWallMs = proxyWallMs;
    }

    let noTriggerDiagnostic = adapterDiag?.noTriggerDiagnostic ?? null;
    if (
      compactionAdapter.type !== 'uncompressed' &&
      compactionCount === 0 &&
      mounted.thresholdTokens > 0 &&
      peakWireInputTokens >= Math.ceil(mounted.thresholdTokens * 1.25)
    ) {
      noTriggerDiagnostic = {
        ...(noTriggerDiagnostic && typeof noTriggerDiagnostic === 'object' ? noTriggerDiagnostic : {}),
        reason: isWireIntercept ? 'WIRE_PROXY_NO_TRIGGER_OVER_THRESHOLD' : 'NO_TRIGGER_OVER_WIRE_THRESHOLD',
        peakWireInputTokens,
        peakMeterTokens,
        alignedThresholdTokens: mounted.thresholdTokens,
        ratioOverThreshold: Math.round((peakWireInputTokens / mounted.thresholdTokens) * 100) / 100,
        wireInterceptMode: isWireIntercept,
      };
    }

    let postCompactionBudgetDrift = null;
    if (compactionAdapter.type !== 'uncompressed' && mounted.thresholdTokens > 0) {
      const afterLimitTokens = Math.ceil(mounted.thresholdTokens * 1.15);
      const peakLimitTokens = Math.ceil(mounted.thresholdTokens * 1.75);
      const ruleA = compactionCount > 0 && typeof wireAfterCompactionInput === 'number' && wireAfterCompactionInput > afterLimitTokens;
      const ruleB = replayHookUsed && typeof peakWireInputTokens === 'number' && peakWireInputTokens > peakLimitTokens;
      if (ruleA || ruleB) {
        postCompactionBudgetDrift = {
          code: 'POST_COMPACTION_BUDGET_DRIFT',
          reasons: [
            ...(ruleA ? ['POST_COMPACTION_OVER_THRESHOLD'] : []),
            ...(ruleB ? ['REPLAY_PEAK_OVER_WINDOW'] : []),
          ],
          wireAfterCompactionInput,
          peakWireInputTokens,
          alignedThresholdTokens: mounted.thresholdTokens,
          afterLimitTokens,
          peakLimitTokens,
          replayHookUsed,
          wireInterceptMode: isWireIntercept,
        };
      }
    }

    const windowOverflowCount = calls.filter((c) => c.windowOverflow).length;
    const hardWindowRejectCount = calls.filter((c) => c.hardWindowRejected).length;

    const sessionMemoryReusedModes = compactionSnapshots.map((s) => s.sessionMemoryReused).filter(Boolean);
    const sessionMemoryReusedCount = sessionMemoryReusedModes.length;
    const sessionMemoryBgCalls = Number.isFinite(adapterDiag?.sessionMemory?.totalCallsUsed)
      ? adapterDiag.sessionMemory.totalCallsUsed
      : null;

    const auditRejectCount = adapterDiag?.auditRejectCount ?? 0;
    const auditRetryCount = Math.max(0, compCalls.length - stage2SummaryCount - (sessionMemoryBgCalls ?? 0));
    const routesUsed = [...new Set(calls.map((c) => c.modelRouteUsed).filter(Boolean))];
    const usedFallbackRoute = calls.some((c) => c.usedFallbackRoute);
    const extraDiagDetails = {
      ...(noTriggerDiagnostic ? { noTriggerDiagnostic } : {}),
      ...(postCompactionBudgetDrift ? { postCompactionBudgetDrift } : {}),
      ...(adapterDiag?.sessionMemory ? { sessionMemory: adapterDiag.sessionMemory } : {}),
    };
    const mergedDetails = Object.keys(extraDiagDetails).length > 0
      ? { ...(evalRes.details ?? {}), ...extraDiagDetails }
      : (evalRes.details ?? null);

    const record = {
      benchId,
      taskId: String(taskId),
      modelId: modelSpec.id,
      model: modelSpec.id,
      modelName: modelSpec.model,
      modelDisplay: modelSpec.label ?? modelSpec.model,
      arm: effArmId,
      adapter: compactionAdapter.type,
      wireInterceptMode: isWireIntercept,
      modelRouteUsed: routesUsed.join(',') || modelSpec.model,
      usedFallbackRoute,
      controlledContextWindow: external ? trackLimit : mounted.contextWindow,
      alignedThresholdTokens: mounted.thresholdTokens,
      alignedRetainTokens: mounted.retainTokens,
      passed: evalRes.passed,
      total: evalRes.total,
      accuracyPct: evalRes.accuracyPct ?? (evalRes.total > 0 ? Math.round((evalRes.passed / evalRes.total) * 10000) / 100 : 0),
      partialCredit: evalRes.partialCredit ?? null,
      wireBeforeInput,
      wireAfterCompactionInput,
      effectiveCompressionPct,
      compressionRatio,
      compressionRatioSource,
      compactionTriggered: compactionCount > 0,
      compactionCount,
      stage1OnlyCount,
      stage2SummaryCount,
      stage1WallMs: repStage1WallMs,
      stage2WallMs: repStage2WallMs,
      totalCompactionWallMs,
      endToEndWallMs,
      compactionSelfPct,
      R1Pct,
      R2ToR6SteadyPct,
      ...usageFields(),
      peakMeterTokens,
      cumulativeHistoryTokens: Math.max(cumulativeHistoryTokens, peakMeterTokens),
      peakWireInputTokens,
      totalSteps,
      stepsDeltaPct: null,
      pluginToolsCalled,
      pluginToolHitMethod: 'length-and-negative-pattern-heuristic',
      auditRejectCount,
      auditRetryCount,
      sessionMemoryReusedCount,
      sessionMemoryBgCalls,
      protocolErrorCount,
      replayHookUsed,
      replayCompactionCount,
      strictWindowLimit,
      windowOverflowCount,
      hardWindowRejectCount,
      postCompactionBudgetDrift,
      details: mergedDetails,
      diagnosticsTail: diagnostics.slice(-20),
      status: external && evalRes.externalFailure ? 'failed' : 'completed',
      errorCode: external ? evalRes.externalFailure ?? null : null,
      completedAt: new Date().toISOString(),
    };

    appendJsonl(resultsDir, benchId, record);
    return record;
  } catch (err) {
    await wire.flushWire().catch(() => {});
    const calls = wire.wireCalls;
    const { status: errStatus, errorCode: normErrCode } = classifySessionError(err);
    const record = {
      benchId,
      taskId: String(taskId),
      modelId: modelSpec.id,
      model: modelSpec.id,
      modelName: modelSpec.model,
      modelDisplay: modelSpec.label ?? modelSpec.model,
      arm: effArmId,
      adapter: compactionAdapter.type,
      modelRouteUsed: sessionOverrides.model ?? modelSpec.model,
      usedFallbackRoute: Boolean(modelSpec.fallbackModel && (sessionOverrides.model ?? modelSpec.model) === modelSpec.fallbackModel),
      controlledContextWindow: external ? trackLimit : mounted?.contextWindow ?? null,
      alignedThresholdTokens: mounted?.thresholdTokens ?? null,
      alignedRetainTokens: mounted?.retainTokens ?? null,
      strictWindowLimit,
      windowOverflowCount: calls.filter((c) => c.windowOverflow).length,
      hardWindowRejectCount: calls.filter((c) => c.hardWindowRejected).length,
      passed: 0,
      total: 1,
      accuracyPct: 0,
      partialCredit: null,
      compactionTriggered: compactionCount > 0,
      compactionCount,
      stage1OnlyCount,
      stage2SummaryCount,
      stage1WallMs,
      stage2WallMs,
      totalCompactionWallMs: stage1WallMs + stage2WallMs,
      endToEndWallMs: Math.round(performance.now() - startedAt),
      ...usageFields(),
      peakMeterTokens,
      peakWireInputTokens: calls.reduce((mx, c) => Math.max(mx, c.usage?.inputTokens ?? 0), 0),
      totalSteps,
      pluginToolsCalled,
      auditRejectCount: 0,
      auditRetryCount: 0,
      protocolErrorCount: protocolErrorCount + (err?.protocolErrors ?? 0),
      status: errStatus,
      errorCode: normErrCode,
      errorMessage: redact(err?.message ?? String(err)).slice(0, 400),
      completedAt: new Date().toISOString(),
    };
    appendJsonl(resultsDir, benchId, record);
    return record;
  } finally {
    await compactionAdapter.dispose().catch(() => {});
    compPiWrap?.dispose?.();
    piWrap?.dispose?.();
    wire.close();
  }
}
