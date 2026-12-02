import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { createCompactionAdapter } from '../adapters/index.mjs';
import { withFileLock } from './file-lock.mjs';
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
  const p = path.join(resultsDir, `${benchId}.jsonl`);
  if (!fs.existsSync(p)) return [];
  const byKey = new Map();
  for (const line of fs.readFileSync(p, 'utf8').split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const obj = JSON.parse(line);
      const modelKey = obj.modelId ?? obj.model;
      const k = `${obj.taskId}::${modelKey}::${obj.arm}`;
      const prev = byKey.get(k);
      if (!prev || obj.status === 'completed' || prev.status !== 'completed') {
        byKey.set(k, obj);
      }
    } catch {}
  }
  return [...byKey.values()];
}

export function createBenchSession(host, { benchId, taskId, modelSpec, maxTokens = 16384, systemPrompt = 'You are a helpful AI assistant.', customTools = [] }) {
  const { Session } = host;
  const session = Session.create(`${benchId}-${taskId}-${modelSpec.id}-${randomUUID().slice(0, 8)}`);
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
      const callId = tc.id ?? `tc_${turn}_${step}_${randomUUID().slice(0, 6)}`;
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
      session.append('tool/result', {
        turn,
        step,
        message: {
          id: randomUUID(),
          role: 'toolResult',
          content: [{ type: 'text', text: String(tc.result ?? '') }],
          isError: Boolean(tc.isError),
          source: tc.source ?? { kind: 'tool-result', callId, toolName: tc.name },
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
  const effThresholdRatio = thresholdRatio ?? benchMeta.thresholdRatio ?? 0.14;
  const effRetainRatio = retainRatio ?? benchMeta.retainRatio ?? 0.03;
  const maxTokens = modelSpec.maxTokens ?? runConfig.maxTokens ?? 16384;
  const apiKey = resolveApiKey(modelSpec.apiKeyEnv);
  const redact = makeRedactor(apiKey);

  const resultsDir = path.join(runConfig.outDir, 'results');
  const safeTask = String(taskId).replace(/[^a-zA-Z0-9._-]+/g, '_');
  const shortTask = safeTask.length > 32 ? safeTask.slice(0, 24) : safeTask;
  const runId = `${benchId}-${shortTask}-${modelSpec.id}-${effArmId}-${randomUUID().slice(0, 8)}`.replace(/[^a-zA-Z0-9._-]+/g, '_');
  const scratchDir = path.join(runConfig.outDir, 'scratch', runId);
  fs.mkdirSync(scratchDir, { recursive: true });

  const wire = createOpenAiWire({
    benchId,
    taskId,
    modelSpec,
    armName: effArmId,
    apiKey,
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
  let mounted = null;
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
  const pluginToolsCalled = { totalCalls: 0, hits: 0, byTool: {} };

  try {
    let llmAdapter = null;
    const session = createBenchSession(host, { benchId, taskId, modelSpec, maxTokens, systemPrompt, customTools });
    const customToolMap = new Map(customTools.map((t) => [t.name, t]));

    const effectiveContextWindow = Math.min(
      modelSpec.contextWindow ?? (runConfig.effectiveWindow ?? 200000),
      runConfig.effectiveWindow ?? 200000,
    );

    const llmCtxObj = {
      async resolveModelInfo() {
        return {
          context: { contextWindow: mounted?.contextWindow ?? effectiveContextWindow },
          defaultMaxTokens: maxTokens,
        };
      },
      async *stream(opts) {
        if (!llmAdapter) throw new Error('LLM adapter accessed before mount completed');
        const res = await callModelWithRetry(
          host,
          llmAdapter,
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
      ...(enableHistoryTools && mounted?.registeredTools?.size > 0
        ? [...mounted.registeredTools.values()].map(({ name, description, parameters }) => ({ name, description, parameters }))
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
      effectiveWindow: runConfig.effectiveWindow ?? 200000,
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

    mounted = await compactionAdapter.mount(adapterCtx);
    const effectiveBaseUrl = mounted?.overrideBaseURL ?? baseURL;
    const extraHeaders = mounted?.extraHeaders ?? {};
    piWrap = host.isStandalone
      ? createStandaloneOpenAiAdapter(effectiveBaseUrl, modelSpec, {
          apiKey,
          extraHeaders,
          ...(wireFetchImpl ? { fetchImpl: wire.asFetch() } : {}),
        })
      : createOpenAiPiAdapter(host, effectiveBaseUrl, modelSpec, { apiKey, redact, extraHeaders }, (m) => diagnostics.push(m));
    llmAdapter = piWrap.adapter;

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

    const triggerCompactionIfNeeded = async (trigger = 'pressure') => {
      if (compactionAdapter.type === 'uncompressed') return null;
      const beforeM = updatePeakMeter();
      const beforeMeasure = beforeM?.totalTokens ?? mounted.meterFn.measure(session).totalTokens;
      const callsBefore = wire.wireCalls.length;
      const tComp = performance.now();
      wire.setPhase('compaction');
      let outcome = { compacted: false, result: null };
      try {
        await compactionAdapter.beforeStep(adapterCtx);
        outcome = await compactionAdapter.compactIfNeeded(adapterCtx, trigger, AbortSignal.timeout(300000));
      } finally {
        await wire.flushWire().catch(() => {});
        wire.setPhase('chat');
      }
      const wallMs = Math.round(performance.now() - tComp);
      const callsAfter = wire.wireCalls.length;
      const compCalls = wire.wireCalls.slice(callsBefore, callsAfter);
      const afterMeasure = mounted.meterFn.measure(session).totalTokens;

      if (outcome?.compacted || outcome?.result || afterMeasure < beforeMeasure) {
        compactionCount += 1;
        if (compCalls.length === 0) {
          stage1OnlyCount += 1;
          stage1WallMs += wallMs;
        } else {
          stage2SummaryCount += 1;
          stage2WallMs += wallMs;
        }
        compactionSnapshots.push({
          compactionNumber: compactionCount,
          trigger,
          beforeMeasure,
          afterMeasure,
          stage2Calls: compCalls.length,
          wallMs,
          stage1Only: compCalls.length === 0,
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
    }) => {
      const tTurn = performance.now();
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
      const loopExtraMsgs = append ? [] : [{
        id: randomUUID(),
        role: 'user',
        content: [{ type: 'text', text: userText }],
        source: userSource,
      }];

      mounted.setTurnMode?.({ phaseName, autoCompactBeforeStep });
      for (let step = 1; step <= maxSteps; step++) {
        if (append) session.append('step/start', { turn: turnNum, step });
        updatePeakMeter();
        if (autoCompactBeforeStep && append) {
          await triggerCompactionIfNeeded('pressure');
        }
        wire.setPhase(phaseName);
        const turnMsgs = [...surfaceMessages(), ...loopExtraMsgs];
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
              maxTokens,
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
          if (append) session.append('step/end', { turn: turnNum, step });
          break;
        }

        for (const call of calls) {
          let parsedArgs = {};
          try { parsedArgs = JSON.parse(call.arguments || '{}'); } catch {}
          let toolOutput = '';
          let isError = false;
          let toolSource = { kind: 'tool-result', callId: call.id, toolName: call.name };

          if (mounted.registeredTools.has(call.name)) {
            const spec = mounted.registeredTools.get(call.name);
            toolOutput = String(await spec.execute(parsedArgs, { session: { id: session.id } }));
            pluginToolsCalled.totalCalls += 1;
            pluginToolsCalled.byTool[call.name] = (pluginToolsCalled.byTool[call.name] ?? 0) + 1;
            if (!/no match|not found|empty|0 result/i.test(toolOutput) && toolOutput.trim().length > 20) {
              pluginToolsCalled.hits += 1;
            }
          } else if (customToolMap.has(call.name)) {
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

          turnToolTraces.push({ step, tool: call.name, args: parsedArgs, resultLen: toolOutput.length, isError });
          const tMsg = {
            id: randomUUID(),
            role: 'toolResult',
            content: [{ type: 'text', text: toolOutput }],
            isError,
            source: toolSource,
          };
          if (append) {
            session.append('tool/result', { turn: turnNum, step, message: tMsg }, { surfaceOp: 'append' });
          } else {
            loopExtraMsgs.push(tMsg);
          }
        }
        if (append) {
          session.append('step/end', { turn: turnNum, step });
          await compactionAdapter.afterStep(adapterCtx);
        }
      }
      if (append) {
        updatePeakMeter();
        session.append('turn/end', { turn: turnNum });
        await compactionAdapter.afterTurn({ ...adapterCtx, turnNum });
      }
      return { text: finalText, toolTraces: turnToolTraces, wallMs: Math.round(performance.now() - tTurn) };
    };

    const evalRes = await episodeFn({
      session,
      runTurn,
      triggerCompactionIfNeeded,
      beforeProbe: () => compactionAdapter.beforeProbe(adapterCtx),
      adapter: compactionAdapter,
      agentObj,
      mounted,
      wire,
      modelSpec,
      scratchDir,
      host,
    });

    await wire.flushWire();
    const calls = wire.wireCalls;
    const endToEndWallMs = Math.round(performance.now() - startedAt);

    const preCalls = calls.filter((c) => c.phase.startsWith('before') || c.phase === 'pre-compact-probe');
    const compCalls = calls.filter((c) => c.phase === 'compaction');
    const postCalls = calls.filter((c) => c.phase.startsWith('after') || c.phase === 'post-compact');

    const totalInputTokens = calls.reduce((s, c) => s + (c.usage?.inputTokens ?? 0), 0);
    const totalCachedInputTokens = calls.reduce((s, c) => s + (c.usage?.cachedInputTokens ?? 0), 0);
    const totalOutputTokens = calls.reduce((s, c) => s + (c.usage?.outputTokens ?? 0), 0);
    const peakWireInputTokens = calls.reduce((mx, c) => Math.max(mx, c.usage?.inputTokens ?? 0), 0);
    const overallCacheHitPct = totalInputTokens > 0 ? Math.round((totalCachedInputTokens / totalInputTokens) * 10000) / 100 : null;
    const usdVals = calls.map((c) => c.usd).filter((v) => typeof v === 'number' && Number.isFinite(v));
    const usd = usdVals.length > 0 ? Math.round(usdVals.reduce((s, v) => s + v, 0) * 1e7) / 1e7 : null;

    updatePeakMeter();

    // Detect wire-level compaction drops for wireInterceptMode plugins/proxies
    const wireDrops = [];
    if (mounted?.wireInterceptMode) {
      let runningPeak = 0;
      for (let i = 0; i < calls.length; i++) {
        const curIn = calls[i]?.usage?.inputTokens ?? 0;
        if (curIn <= 0) continue;
        if (runningPeak > 0 && curIn <= runningPeak * 0.85 && runningPeak - curIn >= 1000) {
          wireDrops.push({ index: i, beforeInput: runningPeak, afterInput: curIn });
          runningPeak = curIn;
        } else if (curIn > runningPeak) {
          runningPeak = curIn;
        }
      }
    }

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

    // Pair compaction numerator and denominator strictly on the same measurement scale.
    let wireBeforeInput = null;
    let wireAfterCompactionInput = null;
    let compressionRatioSource = null;
    const closedLoopAfter = effectivePostPool[postAfterIdx]?.usage?.inputTokens ?? null;
    if (preBaselineInput > 0 && closedLoopAfter > 0) {
      wireBeforeInput = preBaselineInput;
      wireAfterCompactionInput = closedLoopAfter;
      compressionRatioSource = mounted?.wireInterceptMode ? 'wire-drop-paired' : 'wire-paired';
    } else if (mounted?.wireInterceptMode && wireDrops.length > 0 && compactionSnapshots.length === 0) {
      wireBeforeInput = wireDrops[0].beforeInput;
      wireAfterCompactionInput = wireDrops[0].afterInput;
      compressionRatioSource = 'wire-drop';
    } else if (compactionSnapshots.length > 0) {
      const openLoopWireBefore = openLoopPreCalls.at(-1)?.usage?.inputTokens ?? null;
      const openLoopWireAfter =
        openLoopPostCalls.find(
          (c) => !firstSnap.afterMeasure || c.usage.inputTokens >= firstSnap.afterMeasure * 0.55,
        )?.usage?.inputTokens ??
        openLoopPostCalls[0]?.usage?.inputTokens ??
        null;
      const canPairOpenLoopWire = Boolean(
        openLoopWireBefore > 0 &&
        openLoopWireAfter > 0 &&
        firstSnap?.beforeMeasure > 0 &&
        openLoopWireBefore >= firstSnap.beforeMeasure * 0.85 &&
        openLoopWireBefore > openLoopWireAfter,
      );
      if (canPairOpenLoopWire) {
        wireBeforeInput = openLoopWireBefore;
        wireAfterCompactionInput = openLoopWireAfter;
        compressionRatioSource = 'wire-paired';
      } else {
        const s2Snap = compactionSnapshots.find((s) => !s.stage1Only && s.beforeMeasure > 0 && s.afterMeasure > 0);
        const chosenSnap = s2Snap ?? firstSnap;
        if (chosenSnap && chosenSnap.beforeMeasure > 0 && chosenSnap.afterMeasure > 0) {
          wireBeforeInput = chosenSnap.beforeMeasure;
          wireAfterCompactionInput = chosenSnap.afterMeasure;
          compressionRatioSource = chosenSnap.stage1Only ? 'stage1-snapshot' : 'stage2-snapshot';
        }
      }
    }

    const effectiveCompressionPct =
      wireBeforeInput && wireAfterCompactionInput
        ? Math.round(((wireBeforeInput - wireAfterCompactionInput) / wireBeforeInput) * 10000) / 100
        : null;
    const compressionRatio =
      wireBeforeInput && wireAfterCompactionInput && wireAfterCompactionInput > 0
        ? Math.round((wireBeforeInput / wireAfterCompactionInput) * 1000) / 1000
        : null;

    const pctFor = (arr) => {
      const valid = arr.filter((c) => (c.usage?.inputTokens ?? 0) > 0);
      if (!valid.length) return null;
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

    const auditRejectCount = adapterDiag?.auditRejectCount ?? 0;
    const auditRetryCount = Math.max(0, compCalls.length - stage2SummaryCount);
    const routesUsed = [...new Set(calls.map((c) => c.modelRouteUsed).filter(Boolean))];
    const usedFallbackRoute = calls.some((c) => c.usedFallbackRoute);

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
      controlledContextWindow: mounted.contextWindow,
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
      totalInputTokens,
      totalCachedInputTokens,
      overallCacheHitPct,
      totalOutputTokens,
      peakMeterTokens,
      peakWireInputTokens,
      usd,
      totalSteps,
      stepsDeltaPct: null,
      pluginToolsCalled,
      auditRejectCount,
      auditRetryCount,
      protocolErrorCount,
      compactionSnapshots,
      details: noTriggerDiagnostic ? { ...(evalRes.details ?? {}), noTriggerDiagnostic } : (evalRes.details ?? null),
      diagnosticsTail: diagnostics.slice(-20),
      status: 'completed',
      errorCode: null,
      completedAt: new Date().toISOString(),
    };

    appendJsonl(resultsDir, benchId, record);
    return record;
  } catch (err) {
    await wire.flushWire().catch(() => {});
    const calls = wire.wireCalls;
    const { status: errStatus, errorCode: normErrCode } = classifySessionError(err);
    const usdVals = calls.map((c) => c.usd).filter((v) => typeof v === 'number' && Number.isFinite(v));
    const usd = usdVals.length > 0 ? Math.round(usdVals.reduce((s, v) => s + v, 0) * 1e7) / 1e7 : null;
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
      totalInputTokens: calls.reduce((s, c) => s + (c.usage?.inputTokens ?? 0), 0),
      totalCachedInputTokens: calls.reduce((s, c) => s + (c.usage?.cachedInputTokens ?? 0), 0),
      totalOutputTokens: calls.reduce((s, c) => s + (c.usage?.outputTokens ?? 0), 0),
      peakMeterTokens,
      peakWireInputTokens: calls.reduce((mx, c) => Math.max(mx, c.usage?.inputTokens ?? 0), 0),
      usd,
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
    piWrap?.dispose?.();
    wire.close();
  }
}
