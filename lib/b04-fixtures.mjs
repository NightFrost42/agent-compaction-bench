/**
 * Self-contained synthetic multi-stage codebase audit fixtures for B04 (`cb-session-engine` & `cb-session-storage`).
 * Replaces direct reads against host plugin source directories so B04 runs standalone across all adapters.
 */

function padModuleCode(headerComment, bodyLines, targetChars = 16000) {
  const base = [headerComment, ...bodyLines].join('\n');
  const filler = [];
  let len = base.length;
  let i = 1;
  while (len < targetChars) {
    const line = `export function verifyInvariantStep_${i}(state, limit) { const delta = (state?.seq ?? 0) + ${i}; return Number.isFinite(limit) ? delta <= limit : delta >= 0; }`;
    filler.push(line);
    len += line.length + 1;
    i += 1;
  }
  return base + '\n' + filler.join('\n');
}

export const B04_SESSIONS = {
  'cb-session-engine': {
    title: 'Compaction Engine Multi-Stage Audit & Invariant Verification',
    stages: [
      {
        stage: 1,
        files: ['src/config.js', 'src/prompt.js'],
        goal: 'Stage 1: Verify DEFAULT_CONFIG trigger/headroom parameters and constraint schema limits.',
        factKey: 'stage1_headroom',
        expected: { defaultHeadroom: 33000, windowClampMin: 65536 },
        prompt: 'Confirm Stage 1 config defaults strictly as JSON: {"defaultHeadroom": number, "windowClampMin": number}.',
        sourceText: padModuleCode('// === src/config.js & src/prompt.js ===', [
          'export const DEFAULT_CONFIG = Object.freeze({',
          '  auto: true,',
          '  thresholdRatio: 0.8,',
          '  minimumReductionRatio: 0.2,',
          '  headroomTokens: 33000, // defaultHeadroom',
          '  windowFallback: 200000,',
          '  windowClampMin: 65536,',
          '  retainRatio: 0.16,',
          '});',
          'export const PROMPT_BUDGET_GUARD = Object.freeze({ maxPinnedConstraints: 64, maxFocusBytes: 4096 });',
        ]),
      },
      {
        stage: 2,
        files: ['src/window.js', 'src/summary.js'],
        goal: 'Stage 2: Audit window lock monotonicity and MAX_ROUTE_RECORDS eviction rules.',
        factKey: 'stage2_window',
        expected: { maxRouteRecords: 32 },
        prompt: 'Confirm Stage 2 window lock constants strictly as JSON: {"maxRouteRecords": number}.',
        sourceText: padModuleCode('// === src/window.js & src/summary.js ===', [
          'export const MAX_ROUTE_RECORDS = 32;',
          'export function lockWindowMonotonic(prevWindow, nextWindow) {',
          '  return Math.max(prevWindow ?? 0, nextWindow ?? 0);',
          '}',
          'export function evictOldestRoutes(map, max = MAX_ROUTE_RECORDS) {',
          '  while (map.size > max) { const first = map.keys().next().value; map.delete(first); }',
          '}',
        ]),
      },
      {
        stage: 3,
        files: ['src/summary-retry.js', 'src/audit.js'],
        goal: 'Stage 3: Inspect retry policy caps and layered audit facade exports.',
        factKey: 'stage3_retry',
        expected: { defaultRetryCount: 2, defaultRetryDelayMs: 1000 },
        prompt: 'Confirm Stage 3 retry defaults strictly as JSON: {"defaultRetryCount": number, "defaultRetryDelayMs": number}.',
        sourceText: padModuleCode('// === src/summary-retry.js & src/audit.js ===', [
          'export const SUMMARY_RETRY_DEFAULTS = Object.freeze({',
          '  defaultRetryCount: 2,',
          '  defaultRetryDelayMs: 1000,',
          '  maxDelayMs: 30000,',
          '});',
          'export function computeRetryDelay(attempt, base = SUMMARY_RETRY_DEFAULTS.defaultRetryDelayMs) {',
          '  return Math.min(base * Math.pow(2, Math.max(0, attempt - 1)), SUMMARY_RETRY_DEFAULTS.maxDelayMs);',
          '}',
        ]),
      },
      {
        stage: 4,
        files: ['src/engine/routing-budget.js', 'src/engine/span-commit.js'],
        goal: 'Stage 4: Inspect measure() step-cache invalidation and engine decoupling invariant.',
        factKey: 'stage4_meter',
        expected: { neverImportEngineJs: true, defaultHeadroom: 33000 },
        prompt: 'Confirm Stage 4 invariants strictly as JSON: {"neverImportEngineJs": boolean, "defaultHeadroom": number}.',
        sourceText: padModuleCode('// === src/engine/routing-budget.js & src/engine/span-commit.js ===', [
          'export const ENGINE_DECOUPLING_INVARIANT = Object.freeze({',
          '  neverImportEngineJs: true,',
          '  defaultHeadroom: 33000,',
          '  invalidateOnReplaceGeneration: true,',
          '});',
        ]),
      },
      {
        stage: 5,
        files: ['src/engine/span-commit.js'],
        goal: 'Stage 5: Verify audit rejection dump codes and cross-stage retention.',
        factKey: 'stage5_final',
        expected: { polarityCode: 'CONSTRAINT_POLARITY_LOST', defaultHeadroom: 33000, maxRouteRecords: 32 },
        prompt: 'Output final cross-stage JSON combining Stage 1, Stage 2, and Stage 5 facts: {"polarityCode": string, "defaultHeadroom": number, "maxRouteRecords": number}.',
        sourceText: padModuleCode('// === src/engine/span-commit.js (audit rejection codes) ===', [
          'export const AUDIT_REJECT_CODES = Object.freeze({',
          '  POLARITY_LOST: "CONSTRAINT_POLARITY_LOST",',
          '  EMPTY_SUMMARY: "SUMMARY_EMPTY",',
          '  SPAN_UNBALANCED: "SPAN_TOOL_UNBALANCED",',
          '});',
        ]),
      },
    ],
  },
  'cb-session-storage': {
    title: 'Archive Compression, Microcompact & Session Memory Evolution',
    stages: [
      {
        stage: 1,
        files: ['src/microcompact.js', 'src/config.js'],
        goal: 'Stage 1: Inspect microcompact thresholds and repeated-read deduplication.',
        factKey: 'stage1_micro',
        expected: { defaultKeepRecentTools: 4, defaultThresholdChars: 2000 },
        prompt: 'Confirm Stage 1 microcompact defaults strictly as JSON: {"defaultKeepRecentTools": number, "defaultThresholdChars": number}.',
        sourceText: padModuleCode('// === src/microcompact.js & src/config.js ===', [
          'export const MICROCOMPACT_DEFAULTS = Object.freeze({',
          '  defaultKeepRecentTools: 4,',
          '  defaultThresholdChars: 2000,',
          '  headChars: 200,',
          '  tailChars: 200,',
          '});',
        ]),
      },
      {
        stage: 2,
        files: ['src/observation-mask.js', 'src/prompt.js'],
        goal: 'Stage 2: Inspect Stage-1 observation mask source depth and stage ref bounds.',
        factKey: 'stage2_mask',
        expected: { maxMaskSourceDepth: 63, maxMaskStageRefs: 3840 },
        prompt: 'Confirm Stage 2 observation mask constants strictly as JSON: {"maxMaskSourceDepth": number, "maxMaskStageRefs": number}.',
        sourceText: padModuleCode('// === src/observation-mask.js & src/prompt.js ===', [
          'export const OBSERVATION_MASK_BOUNDS = Object.freeze({',
          '  maxMaskSourceDepth: 63,',
          '  maxMaskStageRefs: 3840,',
          '  thresholdChars: 4000,',
          '});',
        ]),
      },
      {
        stage: 3,
        files: ['src/persisted-output.js', 'src/summary.js'],
        goal: 'Stage 3: Verify persisted-output tail spill threshold and head/tail preview chars.',
        factKey: 'stage3_spill',
        expected: { thresholdChars: 32768, headChars: 1200 },
        prompt: 'Confirm Stage 3 persisted-output defaults strictly as JSON: {"thresholdChars": number, "headChars": number}.',
        sourceText: padModuleCode('// === src/persisted-output.js & src/summary.js ===', [
          'export const PERSISTED_OUTPUT_DEFAULTS = Object.freeze({',
          '  thresholdChars: 32768,',
          '  headChars: 1200,',
          '  tailChars: 1200,',
          '});',
        ]),
      },
      {
        stage: 4,
        files: ['src/session-memory.js'],
        goal: 'Stage 4: Inspect background session memory cooldown and max-bytes limits.',
        factKey: 'stage4_sm',
        expected: { cooldownMs: 60000, maxBytes: 12288 },
        prompt: 'Confirm Stage 4 session-memory bounds strictly as JSON: {"cooldownMs": number, "maxBytes": number}.',
        sourceText: padModuleCode('// === src/session-memory.js ===', [
          'export const SESSION_MEMORY_LIMITS = Object.freeze({',
          '  cooldownMs: 60000,',
          '  maxBytes: 12288,',
          '  minTokens: 24576,',
          '});',
        ]),
      },
      {
        stage: 5,
        files: ['src/history-search.js', 'src/session-memory.js'],
        goal: 'Stage 5: Verify BM25F history search parameters and recall Stage 1+2+4 constants.',
        factKey: 'stage5_bm25',
        expected: { defaultKeepRecentTools: 4, maxMaskSourceDepth: 63, maxBytes: 12288 },
        prompt: 'Output final cross-stage JSON combining Stage 1, 2, and 4 facts: {"defaultKeepRecentTools": number, "maxMaskSourceDepth": number, "maxBytes": number}.',
        sourceText: padModuleCode('// === src/history-search.js ===', [
          'export const BM25F_WEIGHTS = Object.freeze({ path: 2.4, symbol: 1.8, body: 1.0, k1: 1.2, b: 0.75 });',
        ]),
      },
    ],
  },
};
