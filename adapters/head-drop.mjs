import {
  CompactionAdapter,
  assertThresholdAlignment,
  computeAlignedBudget,
  createTokenMeter,
  estimateFullMessageTokens,
  inspectSessionCompactionState,
} from './base.mjs';

function hasToolCall(msg) {
  if (!msg || msg.role !== 'assistant' || !Array.isArray(msg.content)) return false;
  return msg.content.some((b) => b && (b.type === 'tool-call' || b.type === 'toolCall' || b.type === 'tool_use'));
}

function isToolResult(msg) {
  return Boolean(msg && (msg.role === 'toolResult' || msg.role === 'tool'));
}

/**
 * Calibration-only extreme amnesia compaction function.
 * Preserves leading `system` messages and trailing balanced message groups fitting within `retainTokens`
 * (keeping `assistant(tool-call)` paired with its trailing `toolResult` messages), replacing all earlier
 * body messages with a minimal placeholder `[Earlier history dropped]`.
 */
export function headDropMessages({
  messages,
  retainTokens,
  estimateTokens = estimateFullMessageTokens,
} = {}) {
  const arr = Array.isArray(messages) ? messages : [];
  if (arr.length <= 2) {
    return { messages: arr, droppedCount: 0, droppedTokens: 0, keptTokens: arr.reduce((s, m) => s + estimateTokens(m), 0) };
  }

  let sysEnd = 0;
  while (sysEnd < arr.length && arr[sysEnd]?.role === 'system') {
    sysEnd += 1;
  }
  const sysMsgs = arr.slice(0, sysEnd);
  const body = arr.slice(sysEnd);
  if (body.length <= 1) {
    return { messages: arr, droppedCount: 0, droppedTokens: 0, keptTokens: arr.reduce((s, m) => s + estimateTokens(m), 0) };
  }

  const groups = [];
  let i = 0;
  while (i < body.length) {
    const start = i;
    if (hasToolCall(body[i])) {
      i += 1;
      while (i < body.length && isToolResult(body[i])) {
        i += 1;
      }
    } else {
      i += 1;
    }
    const slice = body.slice(start, i);
    const tokens = slice.reduce((sum, m) => sum + estimateTokens(m), 0);
    groups.push({ slice, tokens });
  }

  const keptGroups = [];
  let usedTokens = 0;
  for (let g = groups.length - 1; g >= 0; g -= 1) {
    const grp = groups[g];
    if (keptGroups.length > 0 && usedTokens + grp.tokens > retainTokens) {
      break;
    }
    keptGroups.unshift(grp);
    usedTokens += grp.tokens;
  }

  const keptBody = keptGroups.flatMap((g) => g.slice);
  const droppedCount = body.length - keptBody.length;
  if (droppedCount <= 0) {
    return { messages: arr, droppedCount: 0, droppedTokens: 0, keptTokens: arr.reduce((s, m) => s + estimateTokens(m), 0) };
  }

  const droppedTokens = body
    .slice(0, droppedCount)
    .reduce((sum, m) => sum + estimateTokens(m), 0);

  const markerMsg = {
    role: 'user',
    content: [{ type: 'text', text: '[Earlier history dropped]' }],
    source: { kind: 'compaction-marker' },
  };

  return {
    messages: [...sysMsgs, markerMsg, ...keptBody],
    droppedCount,
    droppedTokens,
    keptTokens: usedTokens + estimateTokens(markerMsg),
  };
}

/**
 * Calibration-only extreme amnesia baseline (`head-drop`), never included in default user leaderboards.
 * Aligns threshold and retain budgets with compacting plugins via `computeAlignedBudget` + `assertThresholdAlignment`.
 */
export class HeadDropAdapter extends CompactionAdapter {
  get requiresDshHost() {
    return false;
  }

  async mount(ctx) {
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
      engine: {
        compactIfNeeded: (agent, trigger, signal) =>
          this.compactIfNeeded({ ...ctx, agentObj: () => agent }, trigger, signal),
      },
      registeredTools: this.registeredTools,
      meterFn: this.meterFn,
      contextWindow: this.contextWindow,
      thresholdTokens: this.thresholdTokens,
      retainTokens: this.retainTokens,
    };
  }

  async compactIfNeeded(ctx, trigger) {
    const beforeM = this.meterFn.measure(ctx.session);
    const beforeTokens = beforeM.totalTokens;
    const cfg = this.armSpec.config ?? {};

    if (trigger === 'pressure' && beforeTokens < this.thresholdTokens && !cfg.callBelowThreshold) {
      return { compacted: false, result: null };
    }

    const beforeMsgs = ctx.surfaceMessages();
    const out = headDropMessages({
      messages: beforeMsgs,
      retainTokens: this.retainTokens,
      estimateTokens: estimateFullMessageTokens,
    });

    if (out.droppedCount <= 0) {
      return { compacted: false, result: out };
    }

    if (typeof ctx.session.replaceSurfaceMessages !== 'function') {
      throw new Error('head-drop adapter requires StandaloneSession.replaceSurfaceMessages()');
    }
    ctx.session.replaceSurfaceMessages(out.messages);

    const afterTokens = this.meterFn.measure(ctx.session).totalTokens;
    const compacted = afterTokens < beforeTokens || out.messages.length !== beforeMsgs.length;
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

  async dispose() {}
}
