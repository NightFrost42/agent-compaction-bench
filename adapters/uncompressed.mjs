import { CompactionAdapter, createTokenMeter } from './base.mjs';

/**
 * Uncompressed baseline adapter (`uncompressed`). Runs with zero compaction and zero DSH dependency.
 */
export class UncompressedAdapter extends CompactionAdapter {
  get requiresDshHost() {
    return false;
  }

  async mount(ctx) {
    this.meterFn = createTokenMeter();
    this.registeredTools = new Map();
    this.contextWindow = ctx.modelSpec.contextWindow;
    this.thresholdTokens = null;
    this.retainTokens = null;
    return {
      armName: this.id,
      adapterType: this.type,
      engine: null,
      registeredTools: this.registeredTools,
      meterFn: this.meterFn,
      contextWindow: this.contextWindow,
      thresholdTokens: null,
      retainTokens: null,
    };
  }
}
