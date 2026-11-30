import { randomUUID } from 'node:crypto';

/**
 * Lightweight, DSH-free in-memory session implementing the surface & append-only log contract
 * required by benchmark workers, `session-runner.mjs`, and `generic-fn` / `uncompressed` arms.
 */
export class StandaloneSession {
  constructor(id) {
    this.id = String(id || `session-${randomUUID().slice(0, 8)}`);
    this._events = [];
    this.surface = {
      nodes: [],
      replaceGeneration: 0,
    };
  }

  static create(id) {
    return new StandaloneSession(id);
  }

  get seq() {
    return this._events.length;
  }

  eventAt(seq) {
    if (!Number.isInteger(seq) || seq < 0 || seq >= this._events.length) return undefined;
    return this._events[seq];
  }

  append(type, data, opts = {}) {
    const seq = this._events.length;
    const ev = { seq, type, data };
    this._events.push(ev);
    const op = opts?.surfaceOp;
    if (op === 'append') {
      this.surface.nodes.push(seq);
    } else if (op && typeof op === 'object' && op.op === 'replace') {
      const startIdx = this.surface.nodes.indexOf(op.startSeq);
      const endIdx = this.surface.nodes.indexOf(op.endSeq);
      if (startIdx >= 0 && endIdx >= startIdx) {
        this.surface.nodes.splice(startIdx, endIdx - startIdx + 1, seq);
      } else {
        this.surface.nodes.push(seq);
      }
      this.surface.replaceGeneration += 1;
    }
    return seq;
  }

  deriveEventMessage(ev) {
    if (!ev || typeof ev !== 'object') return null;
    if (ev.type === 'system/message' || ev.type === 'assistant/message' || ev.type === 'tool/result') {
      return ev.data?.message ?? null;
    }
    if (ev.type === 'user/message') {
      return ev.data?.message ?? ev.data ?? null;
    }
    return null;
  }

  /**
   * Replace the visible surface message list atomically while preserving append-only event history.
   */
  replaceSurfaceMessages(nextMessages) {
    const arr = Array.isArray(nextMessages) ? nextMessages : [];
    const nextNodes = [];
    for (const msg of arr) {
      if (!msg || typeof msg !== 'object') continue;
      const normalized = {
        id: msg.id ?? randomUUID(),
        ...msg,
        content: Array.isArray(msg.content)
          ? msg.content
          : [{ type: 'text', text: String(msg.content ?? '') }],
      };
      let type = 'user/message';
      let data = normalized;
      if (normalized.role === 'system') {
        type = 'system/message';
        data = { message: normalized };
      } else if (normalized.role === 'assistant') {
        type = 'assistant/message';
        data = { message: normalized, stream: [] };
      } else if (normalized.role === 'toolResult' || normalized.role === 'tool') {
        normalized.role = 'toolResult';
        type = 'tool/result';
        data = { message: normalized };
      }
      const seq = this.append(type, data);
      nextNodes.push(seq);
    }
    this.surface.nodes = nextNodes;
    this.surface.replaceGeneration += 1;
    return nextNodes;
  }
}
