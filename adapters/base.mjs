const HOST_CHARS_PER_TOKEN = 4;
const HOST_BLOCK_OVERHEAD = 4;
const HOST_ROLE_OVERHEAD = 4;

const GUARD_SYMBOL = Symbol.for('agent-compaction-bench.pluginProcessGuard');

function getProcessGuard() {
  if (!globalThis[GUARD_SYMBOL]) {
    globalThis[GUARD_SYMBOL] = {
      activeArm: null,
      loadedDshPluginEntries: new Set(),
    };
  }
  return globalThis[GUARD_SYMBOL];
}

/**
 * Enforce single-plugin-per-process isolation: forbids mounting two plugin arms concurrently
 * or loading two different `dsh-plugin` entries inside the same Node.js process.
 */
export function acquirePluginProcessLock({ id, adapter, entry = null }) {
  const guard = getProcessGuard();
  if (guard.activeArm && guard.activeArm.id !== id) {
    throw Object.assign(
      new Error(
        `PLUGIN_COEXISTENCE_FORBIDDEN: cannot mount plugin arm "${id}" (${adapter}) while "${guard.activeArm.id}" (${guard.activeArm.adapter}) is active in the same process. Each plugin arm must run in an isolated subprocess.`,
      ),
      { code: 'PLUGIN_COEXISTENCE_FORBIDDEN', activeArm: guard.activeArm, requestedArm: { id, adapter, entry } },
    );
  }
  if (adapter === 'dsh-plugin' && entry) {
    const normalized = String(entry);
    for (const prev of guard.loadedDshPluginEntries) {
      if (prev !== normalized) {
        throw Object.assign(
          new Error(
            `PLUGIN_COEXISTENCE_FORBIDDEN: cannot load dsh-plugin entry "${normalized}" in a process that already loaded "${prev}". Run each plugin in its own worker subprocess.`,
          ),
          { code: 'PLUGIN_COEXISTENCE_FORBIDDEN', previousEntry: prev, requestedEntry: normalized },
        );
      }
    }
    guard.loadedDshPluginEntries.add(normalized);
  }
  guard.activeArm = { id, adapter, entry: entry ? String(entry) : null };
}

export function releasePluginProcessLock(id) {
  const guard = getProcessGuard();
  if (guard.activeArm && (!id || guard.activeArm.id === id)) {
    guard.activeArm = null;
  }
}

/**
 * CJK-aware text token estimator (prevents 4x Chinese underestimation vs plain chars/4).
 */
export function estimateTextTokens(text) {
  const s = String(text ?? '');
  if (!s) return 0;
  let totalHundredths = 0;
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (
      (code >= 0x4E00 && code <= 0x9FFF) ||
      (code >= 0x3400 && code <= 0x4DBF) ||
      (code >= 0xF900 && code <= 0xFAFF) ||
      (code >= 0x3040 && code <= 0x30FF) ||
      (code >= 0xAC00 && code <= 0xD7AF)
    ) {
      totalHundredths += 120;
    } else if (
      (code >= 0x3000 && code <= 0x303F) ||
      (code >= 0xFF00 && code <= 0xFFEF) ||
      (code >= 0x2010 && code <= 0x203F)
    ) {
      totalHundredths += 85;
    } else {
      totalHundredths += 30;
    }
  }
  return Math.ceil(totalHundredths / 100);
}

/**
 * Full-content-block heuristic token counter aligned across all adapters and engines.
 */
export function estimateFullMessageTokens(msg) {
  if (!msg || typeof msg !== 'object') return 0;
  const content = msg.content;
  if (msg.role === 'system') {
    const blocks = Array.isArray(content) ? content : [];
    if (blocks.length === 0) {
      const s = typeof content === 'string' ? content : '';
      return s ? estimateTextTokens(s) + HOST_ROLE_OVERHEAD : 0;
    }
    let tok = 0;
    for (const b of blocks) {
      if (!b || typeof b !== 'object') continue;
      tok += estimateTextTokens(b.type === 'text' ? String(b.text ?? '') : JSON.stringify(b));
    }
    return tok + HOST_ROLE_OVERHEAD;
  }
  if (!Array.isArray(content)) {
    const s = typeof content === 'string' ? content : JSON.stringify(content ?? '');
    const body = s.length === 0 ? 0 : estimateTextTokens(s) + HOST_BLOCK_OVERHEAD;
    return body + HOST_ROLE_OVERHEAD;
  }
  let tokens = 0;
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'text') {
      tokens += estimateTextTokens(String(block.text ?? '')) + HOST_BLOCK_OVERHEAD;
    } else if (block.type === 'reasoning' || block.type === 'thinking') {
      const rt = block.text ?? block.thinking ?? block.reasoning ?? '';
      tokens += estimateTextTokens(String(rt)) + HOST_BLOCK_OVERHEAD;
    } else if (block.type === 'tool-call' || block.type === 'toolCall' || block.type === 'tool_use') {
      const name = typeof block.name === 'string'
        ? block.name
        : (typeof block.toolName === 'string' ? block.toolName : '');
      const rawArgs = block.arguments ?? block.args ?? block.input ?? '';
      const argsStr = typeof rawArgs === 'string' ? rawArgs : JSON.stringify(rawArgs);
      tokens +=
        estimateTextTokens(name) +
        estimateTextTokens(argsStr) +
        HOST_BLOCK_OVERHEAD;
    } else {
      tokens += estimateTextTokens(JSON.stringify(block)) + HOST_BLOCK_OVERHEAD;
    }
  }
  return tokens + HOST_ROLE_OVERHEAD;
}

/**
 * Estimate prompt token overhead contributed by tool schema definitions declared in `request/header`.
 */
export function estimateToolDefsTokens(tools) {
  if (!Array.isArray(tools) || tools.length === 0) return 0;
  return estimateTextTokens(JSON.stringify(tools)) + tools.length * HOST_BLOCK_OVERHEAD;
}

export function createTokenMeter({ includeTools = true } = {}) {
  return {
    measure(s) {
      const nodes = s.surface.nodes.map((seq) => {
        const t = estimateFullMessageTokens(s.deriveEventMessage(s.eventAt(seq)));
        return { seq, tokens: t, heuristicTokens: t };
      });
      const surfaceTokens = nodes.reduce((n, x) => n + x.tokens, 0);
      let toolsTokens = 0;
      if (includeTools && typeof s?.eventAt === 'function') {
        const scanCap = Math.min(5, Number(s.seq ?? 5));
        for (let i = 0; i < scanCap; i++) {
          const ev = s.eventAt(i);
          if (ev?.type === 'request/header' && Array.isArray(ev.data?.header?.tools)) {
            toolsTokens = estimateToolDefsTokens(ev.data.header.tools);
            break;
          }
        }
      }
      const totalTokens = surfaceTokens + toolsTokens;
      return { nodes, surfaceTokens, toolsTokens, totalTokens };
    },
    estimateMessage(msg) {
      return estimateFullMessageTokens(msg);
    },
  };
}

/**
 * Compute and validate aligned token budgets across heterogeneous plugins, preventing
 * `window == headroom` / zero-budget collapses before any API call is made.
 */
export function computeAlignedBudget({
  contextWindow,
  effectiveWindow = 200000,
  maxTokens = 16384,
  thresholdRatio = 0.14,
  retainRatio = 0.03,
  retainTokens = null,
  headroomTokens = null,
} = {}) {
  const controlledContextWindow = Math.min(contextWindow ?? effectiveWindow, effectiveWindow);
  const messageBudgetTokens = controlledContextWindow - maxTokens;
  if (!Number.isFinite(messageBudgetTokens) || messageBudgetTokens <= 0) {
    throw Object.assign(
      new Error(`COMPACTION_INVALID_BUDGET: controlledContextWindow=${controlledContextWindow} leaves no budget after maxTokens=${maxTokens}`),
      { code: 'COMPACTION_INVALID_BUDGET', controlledContextWindow, maxTokens },
    );
  }

  const expectedThresholdTokens = Math.floor(controlledContextWindow * thresholdRatio);
  const expectedRetainTokens =
    retainTokens !== null && retainTokens !== undefined
      ? Math.floor(Number(retainTokens))
      : Math.floor(messageBudgetTokens * retainRatio);

  if (expectedThresholdTokens <= 0 || expectedRetainTokens <= 0 || expectedRetainTokens >= expectedThresholdTokens) {
    throw Object.assign(
      new Error(
        `COMPACTION_INVALID_BUDGET: expectedRetainTokens=${expectedRetainTokens} must be > 0 and < expectedThresholdTokens=${expectedThresholdTokens}`,
      ),
      { code: 'COMPACTION_INVALID_BUDGET', expectedThresholdTokens, expectedRetainTokens },
    );
  }

  let effectiveHeadroomTokens;
  if (headroomTokens !== null && headroomTokens !== undefined) {
    effectiveHeadroomTokens = Math.floor(Number(headroomTokens));
    if (!Number.isFinite(effectiveHeadroomTokens) || effectiveHeadroomTokens < 0) {
      throw Object.assign(
        new Error(`COMPACTION_INVALID_BUDGET: invalid headroomTokens=${headroomTokens}`),
        { code: 'COMPACTION_INVALID_BUDGET' },
      );
    }
    const pressureBudget = messageBudgetTokens - effectiveHeadroomTokens;
    if (pressureBudget <= 0 || pressureBudget <= expectedRetainTokens) {
      throw Object.assign(
        new Error(
          `COMPACTION_ZERO_BUDGET: headroomTokens (${effectiveHeadroomTokens}) collapses messageBudgetTokens (${messageBudgetTokens}) to ${pressureBudget} <= retainTokens (${expectedRetainTokens})`,
        ),
        { code: 'COMPACTION_ZERO_BUDGET', controlledContextWindow, messageBudgetTokens, effectiveHeadroomTokens, expectedRetainTokens },
      );
    }
  } else {
    effectiveHeadroomTokens = Math.max(
      0,
      Math.min(33000, Math.floor(messageBudgetTokens * 0.25), messageBudgetTokens - expectedThresholdTokens),
    );
  }

  const pressureBudgetTokens = messageBudgetTokens - effectiveHeadroomTokens;
  if (pressureBudgetTokens <= 0) {
    throw Object.assign(
      new Error(`COMPACTION_ZERO_BUDGET: pressureBudgetTokens=${pressureBudgetTokens} must be > 0`),
      { code: 'COMPACTION_ZERO_BUDGET' },
    );
  }

  return {
    controlledContextWindow,
    messageBudgetTokens,
    effectiveHeadroomTokens,
    pressureBudgetTokens,
    expectedThresholdTokens,
    expectedRetainTokens,
  };
}

/**
 * Verify a mounted plugin's actual threshold & retain token targets match the benchmark baseline
 * within `toleranceRatio` (default 5%) and never collapse to `<= 0`.
 */
export function assertThresholdAlignment({
  armId,
  expectedThresholdTokens,
  actualThresholdTokens,
  expectedRetainTokens,
  actualRetainTokens,
  toleranceRatio = 0.05,
}) {
  if (!Number.isFinite(actualThresholdTokens) || actualThresholdTokens <= 0) {
    throw Object.assign(
      new Error(`THRESHOLD_ALIGNMENT_ERROR [${armId}]: actualThresholdTokens=${actualThresholdTokens} collapsed to <= 0`),
      { code: 'THRESHOLD_ALIGNMENT_ERROR', armId, expectedThresholdTokens, actualThresholdTokens },
    );
  }
  if (!Number.isFinite(actualRetainTokens) || actualRetainTokens <= 0 || actualRetainTokens >= actualThresholdTokens) {
    throw Object.assign(
      new Error(
        `THRESHOLD_ALIGNMENT_ERROR [${armId}]: actualRetainTokens (${actualRetainTokens}) must be > 0 and < actualThresholdTokens (${actualThresholdTokens})`,
      ),
      { code: 'THRESHOLD_ALIGNMENT_ERROR', armId, actualRetainTokens, actualThresholdTokens },
    );
  }
  if (!(expectedRetainTokens > 0) || !Number.isFinite(expectedRetainTokens) ||
      Math.abs(actualRetainTokens - expectedRetainTokens) > expectedRetainTokens * toleranceRatio) {
    throw Object.assign(new Error(`THRESHOLD_ALIGNMENT_ERROR [${armId}]: retain ${actualRetainTokens} differs from track target ${expectedRetainTokens}`),
      { code: 'THRESHOLD_ALIGNMENT_ERROR', armId, expectedRetainTokens, actualRetainTokens });
  }
  const relDiff = Math.abs(actualThresholdTokens - expectedThresholdTokens) / Math.max(1, expectedThresholdTokens);
  if (relDiff > toleranceRatio) {
    throw Object.assign(
      new Error(
        `THRESHOLD_ALIGNMENT_ERROR [${armId}]: actualThresholdTokens=${actualThresholdTokens} diverges from aligned target=${expectedThresholdTokens} by ${(relDiff * 100).toFixed(2)}% (max ${(toleranceRatio * 100).toFixed(1)}%)`,
      ),
      { code: 'THRESHOLD_ALIGNMENT_ERROR', armId, expectedThresholdTokens, actualThresholdTokens, relDiff },
    );
  }
  return {
    aligned: true,
    expectedThresholdTokens,
    actualThresholdTokens,
    expectedRetainTokens,
    actualRetainTokens,
  };
}

function eventToolDelta(ev) {
  if (!ev || typeof ev !== 'object') return 0;
  if (ev.type === 'assistant/message') {
    const content = ev.data?.message?.content;
    if (!Array.isArray(content)) return 0;
    let count = 0;
    for (const b of content) {
      if (b && (b.type === 'tool-call' || b.type === 'toolCall' || b.type === 'tool_use')) count += 1;
    }
    return count;
  }
  if (ev.type === 'tool/result') return -1;
  return 0;
}

/**
 * Self-contained session compaction boundary inspector (replaces coupling to any external `region.js`).
 */
export function inspectSessionCompactionState(session, measurement = null, retainTokens = 0) {
  const seqTotal = typeof session?.seq === 'number' ? session.seq : 0;
  let openTurn = null;
  let unmatchedCompactionStart = null;
  let latestEndSeedSeq = null;

  for (let cursor = seqTotal - 1; cursor >= 0; cursor -= 1) {
    const ev = typeof session?.eventAt === 'function' ? session.eventAt(cursor) : undefined;
    if (!ev) continue;
    if (latestEndSeedSeq === null && ev.type === 'session/end-seed') latestEndSeedSeq = cursor;
    if (openTurn === null) {
      if (ev.type === 'turn/end') openTurn = false;
      else if (ev.type === 'turn/start') openTurn = true;
    }
    if (unmatchedCompactionStart === null) {
      if (ev.type === 'compaction/summary') unmatchedCompactionStart = false;
      else if (ev.type === 'compaction/start') unmatchedCompactionStart = true;
    }
    if (openTurn !== null && unmatchedCompactionStart !== null && latestEndSeedSeq !== null) break;
  }

  let selectableRange = null;
  const nodes = Array.isArray(session?.surface?.nodes) ? session.surface.nodes : [];
  const measured = measurement?.nodes;
  if (nodes.length > 1 && Array.isArray(measured) && measured.length === nodes.length) {
    const headEv = session.eventAt?.(nodes[0]);
    const startIdx = headEv?.type === 'system/message' ? 1 : 0;
    let suffixTokens = 0;
    let endIdx = nodes.length - 1;
    let balance = 0;
    for (let i = nodes.length - 1; i >= startIdx; i -= 1) {
      const ev = session.eventAt?.(nodes[i]);
      balance += eventToolDelta(ev);
      const tok = typeof measured[i] === 'number' ? measured[i] : Number(measured[i]?.tokens ?? 0);
      suffixTokens += tok;
      if (balance === 0 && suffixTokens >= retainTokens && i > startIdx) {
        endIdx = i - 1;
        break;
      }
    }
    if (endIdx >= startIdx) {
      selectableRange = { start: nodes[startIdx], end: nodes[endIdx] };
    }
  }

  return {
    openTurn: Boolean(openTurn),
    unmatchedCompactionStart: Boolean(unmatchedCompactionStart),
    latestEndSeedSeq,
    selectableRange,
  };
}

/**
 * Standard pluggable adapter interface for evaluating any compaction plugin or algorithm.
 */
export class CompactionAdapter {
  constructor(armSpec) {
    this.armSpec = typeof armSpec === 'string'
      ? { id: armSpec, adapter: armSpec }
      : { ...armSpec };
  }

  get id() {
    return this.armSpec.id;
  }

  get type() {
    return this.armSpec.adapter;
  }

  get requiresDshHost() {
    return false;
  }

  async mount(_ctx) {
    throw new Error(`${this.constructor.name}.mount() must be implemented`);
  }

  async beforeStep(_ctx) {}

  async afterStep(_ctx) {}

  async afterTurn(_ctx) {}

  async beforeProbe(_ctx) {}

  async compactIfNeeded(_ctx, _trigger, _signal) {
    return { compacted: false, result: null };
  }

  async extractDiagnostics(_ctx) {
    return {};
  }

  async dispose() {}
}
