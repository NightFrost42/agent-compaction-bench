import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  CompactionAdapter,
  acquirePluginProcessLock,
  assertThresholdAlignment,
  computeAlignedBudget,
  createTokenMeter,
  estimateFullMessageTokens,
  inspectSessionCompactionState,
  releasePluginProcessLock,
} from './base.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BUILTIN_EXAMPLES = {
  'sliding-window': path.join(HERE, 'examples', 'sliding-window.mjs'),
  'builtin:sliding-window': path.join(HERE, 'examples', 'sliding-window.mjs'),
  'naive-summary': path.join(HERE, 'examples', 'naive-summary.mjs'),
  'builtin:naive-summary': path.join(HERE, 'examples', 'naive-summary.mjs'),
};

function resolveGenericEntry(entry) {
  const raw = String(entry ?? '').trim();
  if (!raw) throw new Error('generic-fn adapter requires a non-empty `entry`.');
  if (BUILTIN_EXAMPLES[raw]) return pathToFileURL(BUILTIN_EXAMPLES[raw]).href;
  if (raw.startsWith('file://')) return raw;
  const resolved = path.resolve(raw);
  if (fs.existsSync(resolved)) return pathToFileURL(resolved).href;
  if (raw.startsWith('.') || path.isAbsolute(raw)) {
    throw new Error(`generic-fn entry file not found: ${resolved}`);
  }
  return raw;
}

/**
 * DSH-free generic compaction algorithm adapter (`generic-fn`).
 * Loads any JS module exporting `compact({ messages, thresholdTokens, retainTokens, tools }) => { messages, extraTools? }`.
 */
export class GenericFnAdapter extends CompactionAdapter {
  constructor(armSpec) {
    super(armSpec);
    this._locked = false;
  }

  get requiresDshHost() {
    return false;
  }

  async mount(ctx) {
    const entryHref = resolveGenericEntry(this.armSpec.entry);
    acquirePluginProcessLock({ id: this.id, adapter: this.type, entry: entryHref });
    this._locked = true;

    try {
      const mod = await import(entryHref);
      const exportName = this.armSpec.exportName ?? 'compact';
      const candidate = mod[exportName] ?? mod.default?.[exportName] ?? (typeof mod.default === 'function' ? mod.default : null);
      if (typeof candidate !== 'function') {
        throw new Error(`generic-fn entry "${this.armSpec.entry}" does not export a callable "${exportName}" function.`);
      }
      this.compactFn = candidate;
      this.meterFn = createTokenMeter();
      this.registeredTools = new Map();

      const cfg = this.armSpec.config ?? {};
      const budget = computeAlignedBudget({
        contextWindow: ctx.modelSpec.contextWindow,
        effectiveWindow: ctx.effectiveWindow ?? 200000,
        maxTokens: ctx.maxTokens ?? 16384,
        thresholdRatio: ctx.thresholdRatio,
        retainRatio: ctx.retainRatio,
        retainTokens: cfg.retainTokens ?? null,
        headroomTokens: cfg.headroomTokens ?? null,
      });

      assertThresholdAlignment({
        armId: this.id,
        expectedThresholdTokens: budget.expectedThresholdTokens,
        actualThresholdTokens: budget.expectedThresholdTokens,
        expectedRetainTokens: budget.expectedRetainTokens,
        actualRetainTokens: budget.expectedRetainTokens,
      });

      this.contextWindow = budget.controlledContextWindow;
      this.thresholdTokens = budget.expectedThresholdTokens;
      this.retainTokens = budget.expectedRetainTokens;

      return {
        armName: this.id,
        adapterType: this.type,
        engine: { compactIfNeeded: (agent, trigger, signal) => this.compactIfNeeded({ ...ctx, agentObj: () => agent }, trigger, signal) },
        registeredTools: this.registeredTools,
        meterFn: this.meterFn,
        contextWindow: this.contextWindow,
        thresholdTokens: this.thresholdTokens,
        retainTokens: this.retainTokens,
      };
    } catch (err) {
      await this.dispose().catch(() => {});
      throw err;
    }
  }

  async compactIfNeeded(ctx, trigger, signal) {
    if (typeof this.compactFn !== 'function') return { compacted: false, result: null };
    const beforeM = this.meterFn.measure(ctx.session);
    const beforeTokens = beforeM.totalTokens;
    const cfg = this.armSpec.config ?? {};

    if (trigger === 'pressure' && beforeTokens < this.thresholdTokens && !cfg.callBelowThreshold) {
      return { compacted: false, result: null };
    }

    const callModel = ctx.llmCtxObj
      ? async ({
          messages: reqMsgs,
          maxTokens: reqMaxTokens = 1024,
          temperature = 0,
          reasoningEffort = undefined,
          signal: reqSignal = signal,
        } = {}) => {
          const info = await ctx.llmCtxObj.resolveModelInfo();
          const requestedMax = reqMaxTokens ?? info?.defaultMaxTokens ?? 1024;
          const modelMaxLimit = Number(ctx.modelSpec?.maxTokens);
          const effectiveMaxTokens =
            Number.isFinite(modelMaxLimit) && modelMaxLimit > 0
              ? Math.min(requestedMax, Math.floor(modelMaxLimit))
              : requestedMax;
          let text = '';
          let usage = null;
          let finishReason = null;
          for await (const ev of ctx.llmCtxObj.stream({
            provider: 'bench',
            model: ctx.modelSpec?.model,
            messages: reqMsgs,
            maxTokens: effectiveMaxTokens,
            temperature,
            ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
            purpose: 'compaction',
            signal: reqSignal,
          })) {
            if (ev.type === 'text-delta' && ev.text) text += ev.text;
            else if (ev.type === 'usage' && ev.usage) usage = ev.usage;
            else if (ev.type === 'finish' && ev.reason) finishReason = ev.reason;
          }
          return { text, usage, finishReason };
        }
      : null;

    const beforeMsgs = ctx.surfaceMessages();
    const out = await this.compactFn({
      messages: beforeMsgs,
      thresholdTokens: this.thresholdTokens,
      retainTokens: this.retainTokens,
      tools: ctx.activeToolDefs?.() ?? [],
      trigger,
      signal,
      estimateTokens: estimateFullMessageTokens,
      callModel,
      modelSpec: ctx.modelSpec ?? null,
      config: cfg,
    });

    if (!out || !Array.isArray(out.messages)) {
      throw new Error(`generic-fn "${this.id}" must return { messages: [...] }.`);
    }

    if (Array.isArray(out.extraTools)) {
      for (const tool of out.extraTools) {
        if (tool && typeof tool.name === 'string' && typeof tool.execute === 'function') {
          this.registeredTools.set(tool.name, tool);
        }
      }
    }

    if (typeof ctx.session.replaceSurfaceMessages !== 'function') {
      throw new Error('generic-fn adapter requires StandaloneSession.replaceSurfaceMessages()');
    }
    ctx.session.replaceSurfaceMessages(out.messages);

    const afterTokens = this.meterFn.measure(ctx.session).totalTokens;
    const compacted = afterTokens < beforeTokens || out.compacted === true || out.messages.length !== beforeMsgs.length;
    return { compacted, result: out };
  }

  async extractDiagnostics(ctx) {
    if (this.thresholdTokens && ctx.peakMeterTokens >= this.thresholdTokens && ctx.compactionCount === 0) {
      try {
        const finalM = this.meterFn.measure(ctx.session);
        const state = inspectSessionCompactionState(ctx.session, finalM, this.retainTokens);
        return {
          noTriggerDiagnostic: {
            peakMeterTokens: ctx.peakMeterTokens,
            peakWireInputTokens: ctx.peakWireInputTokens,
            thresholdTokens: this.thresholdTokens,
            retainTokens: this.retainTokens,
            finalMeasureTokens: finalM.totalTokens,
            surfaceLen: ctx.session.surface.nodes.length,
            ...state,
          },
        };
      } catch (err) {
        return { noTriggerDiagnostic: { error: err?.message ?? String(err) } };
      }
    }
    return {};
  }

  async dispose() {
    this.compactFn = null;
    if (this._locked) {
      releasePluginProcessLock(this.id);
      this._locked = false;
    }
  }
}
