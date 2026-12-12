import assert from 'node:assert/strict';
import { createCompatSessionDataService, createCompatSessionProjections } from '../lib/dsh-session-compat.mjs';
import {
  CompactionAdapter,
  assertThresholdAlignment,
  computeAlignedBudget,
  createTokenMeter,
  inspectSessionCompactionState,
} from './base.mjs';

/**
 * DSH native `BasicCompactionEngine + ToolResultPruner` adapter (`dsh-basic`).
 */
export class DshBasicAdapter extends CompactionAdapter {
  get requiresDshHost() {
    return true;
  }

  async mount(ctx) {
    const { BasicCompactionEngine, Context, ToolResultPruner, SessionProjectionRegistry } = ctx.host;
    assert.ok(BasicCompactionEngine && Context && ToolResultPruner, 'DSH host modules are required for dsh-basic adapter');

    this.meterFn = createTokenMeter();
    this.registeredTools = new Map();
    const cfg = this.armSpec.config ?? {};
    const requestedHeadroom = cfg.headroomTokens !== undefined && cfg.headroomTokens !== null
      ? Number(cfg.headroomTokens)
      : null;

    const budget = computeAlignedBudget({
      contextWindow: ctx.modelSpec.contextWindow,
      effectiveWindow: ctx.effectiveWindow ?? 200000,
      maxTokens: ctx.maxTokens ?? 16384,
      thresholdRatio: ctx.thresholdRatio,
      retainRatio: ctx.retainRatio,
      retainTokens: cfg.retainTokens ?? null,
      headroomTokens: requestedHeadroom,
    });

    const summaryMaxTokens = Math.max(1, Math.floor(Number(cfg.maxTokens ?? ctx.maxTokens ?? 16384)));

    this.cordisRoot = new Context();
    const meterFn = this.meterFn;
    let projFork = null;
    let prunerFork = null;
    let basicFork = null;
    const mounting = this.cordisRoot.plugin({
      name: 'acb-dsh-basic',
      async apply(c) {
        c.provide('llm', ctx.llmCtxObj);
        c.provide('sessions', { async flush() {} });
        c.provide('tokenMeter', meterFn);
        if (Array.isArray(BasicCompactionEngine.inject) && BasicCompactionEngine.inject.includes('sessionProjections')) {
          if (SessionProjectionRegistry) {
            if (Array.isArray(SessionProjectionRegistry.inject) && SessionProjectionRegistry.inject.includes('sessionData')) {
              c.provide('sessionData', createCompatSessionDataService());
            }
            projFork = c.plugin(SessionProjectionRegistry);
          } else {
            c.provide('sessionProjections', createCompatSessionProjections());
          }
        }
        prunerFork = c.plugin(ToolResultPruner, {
          thresholdChars: cfg.prunerThresholdChars ?? 8192,
          headChars: cfg.prunerHeadChars ?? 4096,
          tailChars: cfg.prunerTailChars ?? 1024,
        });
        basicFork = c.plugin(BasicCompactionEngine, {
          auto: false,
          thresholdRatio: ctx.thresholdRatio,
          headroomTokens: budget.effectiveHeadroomTokens,
          maxTokens: summaryMaxTokens,
          ...(cfg.retainTokens != null ? { retainTokens: cfg.retainTokens } : { retainRatio: ctx.retainRatio }),
          compactionRetries: cfg.compactionRetries ?? 2,
          maxOverflowRetries: cfg.maxOverflowRetries ?? 1,
        });
      },
    });
    await mounting.await();
    await Promise.all([projFork?.await?.(), prunerFork?.await?.(), basicFork?.await?.()]);
    this.engine = this.cordisRoot.get('compaction');
    assert.ok(this.engine, 'BasicCompactionEngine failed to mount');

    const actualThresholdTokens = Math.floor(
      Math.min(budget.controlledContextWindow * ctx.thresholdRatio, budget.pressureBudgetTokens),
    );
    const actualRetainTokens = budget.expectedRetainTokens;
    assertThresholdAlignment({
      armId: this.id,
      expectedThresholdTokens: budget.expectedThresholdTokens,
      actualThresholdTokens,
      expectedRetainTokens: budget.expectedRetainTokens,
      actualRetainTokens,
    });

    this.contextWindow = budget.controlledContextWindow;
    this.thresholdTokens = actualThresholdTokens;
    this.retainTokens = actualRetainTokens;

    return {
      armName: this.id,
      adapterType: this.type,
      engine: this.engine,
      cordisRoot: this.cordisRoot,
      registeredTools: this.registeredTools,
      meterFn: this.meterFn,
      contextWindow: this.contextWindow,
      thresholdTokens: this.thresholdTokens,
      retainTokens: this.retainTokens,
    };
  }

  async compactIfNeeded(ctx, trigger, signal) {
    if (!this.engine) return { compacted: false, result: null };
    const result = await this.engine.compactIfNeeded(ctx.agentObj(), trigger, signal);
    return { compacted: result?.compacted ?? Boolean(result), result };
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
    await this.cordisRoot?.stop?.().catch(() => {});
    this.cordisRoot = null;
    this.engine = null;
  }
}
