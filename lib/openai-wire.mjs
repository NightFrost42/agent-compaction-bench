import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import http from 'node:http';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import { estimateTextTokens, estimateToolDefsTokens } from '../adapters/base.mjs';
import { recordBillingEvent, reserveAttempt, settleAttempt } from './billing.mjs';
import { computeUsd, resolveHostModules } from './config.mjs';
import { loadDshSessionModule, resolveDshSessionAnchorPkg } from './dsh-session-compat.mjs';
import { atomicWriteFileSync } from './file-lock.mjs';
import { StandaloneSession } from './standalone-session.mjs';

let cachedHost = null;

/**
 * Lazily load DeepSeek Harness host runtime modules (`cordis`, `dsh-session` / `dsh-session-store`, `dsh-llm`, etc.).
 */
export async function loadHostModules(explicitPath = null) {
  if (cachedHost && !explicitPath) return cachedHost;
  const hostMods = resolveHostModules(explicitPath);
  if (cachedHost && cachedHost.hostMods === hostMods) return cachedHost;
  const req = createRequire(resolveDshSessionAnchorPkg(hostMods));
  try {
    const undici = req('undici');
    if (undici?.EnvHttpProxyAgent && undici?.setGlobalDispatcher) {
      undici.setGlobalDispatcher(new undici.EnvHttpProxyAgent({ noProxy: '127.0.0.1,localhost' }));
    }
  } catch {
    // Undici optional when proxy dispatcher isn't needed
  }

  const projEntry = path.join(hostMods, '@deepseek-ai/dsh-session-projection/lib/index.js');
  const piEntry = path.join(hostMods, '@deepseek-ai/dsh-llm-pi-ai/lib/index.js');
  const [{ Context }, sessionCompat, { BlockAssembler }, pi, { BasicCompactionEngine }, { ToolResultPruner }, projMod] =
    await Promise.all([
      import(pathToFileURL(path.join(hostMods, '@deepseek-ai/cordis/lib/index.js'))),
      loadDshSessionModule(hostMods),
      import(pathToFileURL(path.join(hostMods, '@deepseek-ai/dsh-llm/lib/index.js'))),
      fs.existsSync(piEntry) ? import(pathToFileURL(piEntry).href) : Promise.resolve(null),
      import(pathToFileURL(path.join(hostMods, '@deepseek-ai/dsh-compaction-basic/lib/index.js'))),
      import(pathToFileURL(path.join(hostMods, '@deepseek-ai/dsh-compaction-tool-result-pruner/lib/index.js'))),
      fs.existsSync(projEntry) ? import(pathToFileURL(projEntry).href) : Promise.resolve(null),
    ]);

  const { Session, SessionStore, buildSessionHeader, SessionLogOffset, SessionSeq } = sessionCompat;
  const SessionProjectionRegistry = projMod?.SessionProjectionRegistry ?? null;
  cachedHost = {
    hostMods,
    Context,
    Session,
    SessionStore,
    SessionProjectionRegistry,
    buildSessionHeader,
    SessionLogOffset,
    SessionSeq,
    BlockAssembler,
    pi,
    BasicCompactionEngine,
    ToolResultPruner,
    isStandalone: false,
  };
  return cachedHost;
}

/**
 * Pure-Node BlockAssembler implementing the stream assembly contract used by `callModelWithRetry`
 * and `session-runner.mjs` with zero DSH dependencies.
 */
export class StandaloneBlockAssembler {
  constructor() {
    this._text = '';
    this._reasoning = '';
    this._toolCalls = [];
    this.usage = null;
    this.finish = { kind: 'unknown' };
    this.replayState = undefined;
  }

  push(ev) {
    if (!ev || typeof ev !== 'object') return;
    if (ev.type === 'text-delta') {
      this._text += String(ev.text ?? '');
    } else if (ev.type === 'reasoning-delta') {
      this._reasoning += String(ev.text ?? '');
    } else if (ev.type === 'tool-call') {
      this._toolCalls.push({
        type: 'tool-call',
        id: ev.id ?? `call_${randomUUID().slice(0, 8)}`,
        name: ev.name,
        arguments: typeof ev.arguments === 'string' ? ev.arguments : JSON.stringify(ev.arguments ?? {}),
      });
    } else if (ev.type === 'usage') {
      this.usage = ev.usage ?? null;
    } else if (ev.type === 'finish') {
      this.finish = ev.reason ?? { kind: 'stop' };
    }
  }

  blocks() {
    const out = [];
    if (this._reasoning) out.push({ type: 'reasoning', text: this._reasoning });
    if (this._text) out.push({ type: 'text', text: this._text });
    for (const tc of this._toolCalls) out.push(tc);
    return out;
  }

  message({ provider = 'bench', model = '', replayState = undefined } = {}) {
    return {
      id: randomUUID(),
      role: 'assistant',
      content: this.blocks(),
      source: { kind: 'model', provider, model },
      ...(replayState !== undefined ? { replayState } : {}),
    };
  }
}

/**
 * Create a pure-Node standalone host object for `uncompressed` and `generic-fn` arms without DSH.
 */
export function createStandaloneHost() {
  return {
    hostMods: null,
    Session: StandaloneSession,
    BlockAssembler: StandaloneBlockAssembler,
    isStandalone: true,
  };
}

function serializeBlocksToOpenAiText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return String(content ?? '');
  return content
    .filter((b) => b && typeof b === 'object' && b.type === 'text')
    .map((b) => String(b.text ?? ''))
    .join('\n');
}

/**
 * Convert session messages (`system`, `user`, `assistant`, `toolResult`) into standard OpenAI `/chat/completions` messages.
 */
export function toOpenAiMessages(messages = []) {
  const out = [];
  for (const m of messages) {
    if (!m || typeof m !== 'object') continue;
    if (m.role === 'system' || m.role === 'user') {
      out.push({ role: m.role, content: serializeBlocksToOpenAiText(m.content) });
      continue;
    }
    if (m.role === 'assistant') {
      const blocks = Array.isArray(m.content) ? m.content : [];
      const text = blocks.filter((b) => b?.type === 'text').map((b) => String(b.text ?? '')).join('');
      const toolCalls = blocks
        .filter((b) => b?.type === 'tool-call' || b?.type === 'toolCall' || b?.type === 'tool_use')
        .map((tc, idx) => ({
          id: tc.id ?? `call_${idx}`,
          type: 'function',
          function: {
            name: tc.name ?? tc.toolName ?? 'tool',
            arguments: typeof tc.arguments === 'string'
              ? tc.arguments
              : JSON.stringify(tc.arguments ?? tc.args ?? tc.input ?? {}),
          },
        }));
      const msg = { role: 'assistant', content: text || (toolCalls.length > 0 ? null : '') };
      if (toolCalls.length > 0) msg.tool_calls = toolCalls;
      out.push(msg);
      continue;
    }
    if (m.role === 'toolResult' || m.role === 'tool') {
      out.push({
        role: 'tool',
        tool_call_id: m.source?.callId ?? m.toolCallId ?? m.tool_call_id ?? 'call_0',
        content: serializeBlocksToOpenAiText(m.content),
      });
    }
  }
  return out;
}

/**
 * Convert raw OpenAI/Anthropic usage into DSH disjoint 3-bucket stream usage
 * (`inputTokens` = non-cached prompt tokens, `cacheReadTokens`, `cacheWriteTokens`, `outputTokens`, `totalTokens`),
 * matching `@deepseek-ai/dsh-llm-pi-ai` `mapUsage` & `@deepseek-ai/dsh-token-meter` semantics.
 * The stream adapter requires numeric buckets. Preserve absent fields in the wire ledger.
 */
export function toDisjointStreamUsage(rawUsage) {
  const u = normUsage(rawUsage);
  const rawInput = u.inputTokens ?? 0;
  const cacheRead = u.cachedInputTokens ?? 0;
  const cacheWrite = u.cacheWriteTokens ?? 0;
  const output = u.outputTokens ?? 0;
  const disjointInput = rawInput >= cacheRead + cacheWrite
    ? rawInput - cacheRead - cacheWrite
    : rawInput;
  return {
    inputTokens: disjointInput,
    cacheReadTokens: cacheRead,
    cacheWriteTokens: cacheWrite,
    outputTokens: output,
    totalTokens: disjointInput + cacheRead + cacheWrite + output,
  };
}

/**
 * Create a pure-Node OpenAI `/chat/completions` streaming adapter for DSH-free execution.
 */
export function createStandaloneOpenAiAdapter(baseURL, modelSpec, { apiKey, fetchImpl = globalThis.fetch, extraHeaders = {} } = {}) {
  const base = String(baseURL).replace(/\/+$/, '');
  const adapter = {
    async *stream(params) {
      const payload = {
        model: params.model ?? modelSpec.model,
        messages: toOpenAiMessages(params.messages ?? []),
        max_tokens: params.maxTokens ?? modelSpec.maxTokens,
        stream: true,
        stream_options: { include_usage: true },
        ...(params.reasoningEffort && params.reasoningEffort !== 'none'
          ? { reasoning_effort: params.reasoningEffort }
          : {}),
        ...(Array.isArray(params.tools) && params.tools.length > 0
          ? {
              tools: params.tools.map((t) => ({
                type: 'function',
                function: {
                  name: t.name,
                  description: t.description ?? '',
                  parameters: t.parameters ?? { type: 'object', properties: {} },
                },
              })),
            }
          : {}),
      };

      const headers = {
        ...(extraHeaders && typeof extraHeaders === 'object' ? extraHeaders : {}),
        'content-type': 'application/json',
        ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
      };
      const resp = await fetchImpl(`${base}/chat/completions`, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal: params.signal,
      });

      const contentType = resp.headers?.get?.('content-type') ?? '';
      if (!resp.ok) {
        const errBody = await resp.text().catch(() => '');
        let errCode = String(resp.status);
        let errMessage = errBody || `HTTP ${resp.status}`;
        try {
          const parsed = JSON.parse(errBody);
          if (parsed?.error?.code) errCode = String(parsed.error.code);
          else if (parsed?.error?.type) errCode = String(parsed.error.type);
          if (parsed?.error?.message) errMessage = String(parsed.error.message);
        } catch {}
        yield { type: 'finish', reason: { kind: 'error', failure: { code: errCode, message: errMessage } } };
        return;
      }

      if (!contentType.includes('text/event-stream')) {
        const rawText = await resp.text();
        const data = JSON.parse(rawText);
        if (data?.error) {
          const errCode = String(data.error.code ?? data.error.type ?? 'UPSTREAM_ERROR');
          const errMsg = String(data.error.message ?? JSON.stringify(data.error));
          yield { type: 'finish', reason: { kind: 'error', failure: { code: errCode, message: errMsg } } };
          return;
        }
        const choice = data?.choices?.[0];
        const msg = choice?.message ?? {};
        const hasMsgText = typeof msg.content === 'string' && msg.content.trim().length > 0;
        const hasMsgTools = Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0;
        if (choice?.finish_reason === 'content_filter' && !hasMsgText && !hasMsgTools) {
          yield { type: 'finish', reason: { kind: 'error', failure: { code: 'content_filter', message: 'Upstream response blocked by content_filter' } } };
          return;
        }
        if (typeof msg.reasoning_content === 'string' && msg.reasoning_content) {
          yield { type: 'reasoning-delta', index: 0, text: msg.reasoning_content };
        }
        if (typeof msg.content === 'string' && msg.content) {
          yield { type: 'text-delta', index: 0, text: msg.content };
        }
        if (Array.isArray(msg.tool_calls)) {
          for (const tc of msg.tool_calls) {
            yield {
              type: 'tool-call',
              id: tc.id ?? `call_${randomUUID().slice(0, 8)}`,
              name: tc.function?.name,
              arguments: tc.function?.arguments ?? '{}',
            };
          }
        }
        if (data?.usage) {
          yield {
            type: 'usage',
            usage: toDisjointStreamUsage(data.usage),
          };
        }
        const fr = choice?.finish_reason;
        const kind = fr === 'tool_calls' ? 'tool-calls' : fr === 'length' ? 'max-tokens' : 'stop';
        yield { type: 'finish', reason: { kind } };
        return;
      }

      const reader = resp.body.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      let finishReason = null;
      let rawUsage = null;
      let hasText = false;
      let hasReasoning = false;
      let streamError = null;
      const tcAcc = new Map();

      const processFrame = async function* (frame) {
        const dataLines = frame
          .replaceAll('\r\n', '\n')
          .split('\n')
          .filter((l) => l.startsWith('data:'))
          .map((l) => l.slice(5).trimStart());
        if (dataLines.length === 0) return;
        const dataStr = dataLines.join('\n').trim();
        if (!dataStr || dataStr === '[DONE]') return;
        let ev;
        try { ev = JSON.parse(dataStr); } catch { return; }
        if (ev.error) {
          streamError = ev.error;
        }
        if (ev.usage && typeof ev.usage === 'object') {
          rawUsage = ev.usage;
        }
        const ch = ev.choices?.[0];
        if (typeof ch?.delta?.reasoning_content === 'string' && ch.delta.reasoning_content) {
          hasReasoning = true;
          yield { type: 'reasoning-delta', index: 0, text: ch.delta.reasoning_content };
        }
        if (typeof ch?.delta?.content === 'string' && ch.delta.content) {
          if (ch.delta.content.trim().length > 0) hasText = true;
          yield { type: 'text-delta', index: 0, text: ch.delta.content };
        }
        if (Array.isArray(ch?.delta?.tool_calls)) {
          for (const d of ch.delta.tool_calls) {
            const idx = d.index ?? 0;
            if (!tcAcc.has(idx)) tcAcc.set(idx, { id: d.id ?? '', name: '', arguments: '' });
            const cur = tcAcc.get(idx);
            if (d.id) cur.id = d.id;
            if (d.function?.name) cur.name += d.function.name;
            if (d.function?.arguments) cur.arguments += d.function.arguments;
          }
        }
        if (ch?.finish_reason) finishReason = ch.finish_reason;
      };

      while (true) {
        const { done, value } = await reader.read();
        if (value) buf += decoder.decode(value, { stream: !done });
        let idx;
        while ((idx = buf.search(/\r?\n\r?\n/)) >= 0) {
          const frame = buf.slice(0, idx);
          const sepLen = buf.slice(idx).startsWith('\r\n\r\n') ? 4 : 2;
          buf = buf.slice(idx + sepLen);
          yield* processFrame(frame);
        }
        if (done) break;
      }
      if (buf.trim()) yield* processFrame(buf);

      if (streamError && !hasText && tcAcc.size === 0) {
        const code = String(streamError.code ?? streamError.type ?? 'UPSTREAM_ERROR');
        const msg = String(streamError.message ?? JSON.stringify(streamError));
        yield { type: 'finish', reason: { kind: 'error', failure: { code, message: msg } } };
        return;
      }
      if (finishReason === 'content_filter' && !hasText && tcAcc.size === 0) {
        yield { type: 'finish', reason: { kind: 'error', failure: { code: 'content_filter', message: 'Upstream stream blocked by content_filter' } } };
        return;
      }
      if (finishReason === null && !hasText && !hasReasoning && tcAcc.size === 0) {
        yield { type: 'finish', reason: { kind: 'error', failure: { code: 'EMPTY_STREAM', message: 'Upstream SSE stream ended before any content or finish_reason' } } };
        return;
      }

      for (const idx of [...tcAcc.keys()].sort((a, b) => a - b)) {
        const tc = tcAcc.get(idx);
        yield {
          type: 'tool-call',
          id: tc.id || `call_${idx}_${randomUUID().slice(0, 6)}`,
          name: tc.name,
          arguments: tc.arguments || '{}',
        };
      }
      if (rawUsage) {
        yield {
          type: 'usage',
          usage: toDisjointStreamUsage(rawUsage),
        };
      }
      const kind =
        finishReason === 'tool_calls' || (tcAcc.size > 0 && finishReason !== 'length')
          ? 'tool-calls'
          : finishReason === 'length'
            ? 'max-tokens'
            : 'stop';
      yield { type: 'finish', reason: { kind } };
    },
  };
  return { adapter, dispose: () => {} };
}

export function makeRedactor(apiKey) {
  if (!apiKey || apiKey.length <= 6) return (s) => String(s ?? '');
  return (s) => String(s ?? '').replaceAll(apiKey, '[REDACTED]');
}

export function resolveApiKey(apiKeyEnv) {
  const key = process.env[apiKeyEnv] ?? '';
  if (!key) {
    throw new Error(`Missing API key in environment variable "${apiKeyEnv}". Export ${apiKeyEnv}=<your-key> before running benchmarks.`);
  }
  return key;
}

/**
 * Parse OpenAI-compatible SSE or non-streaming JSON responses for usage & model text/tool calls.
 */
export function parseSseOrJson(text, contentType = '') {
  let streamed = '';
  let final = '';
  let rawUsage = null;
  let responseModel = null;
  let error = null;
  let finishReason = null;
  const toolCallNames = [];

  const mergeObj = (prev, next) => {
    const out = structuredClone(prev ?? {});
    for (const [k, v] of Object.entries(next ?? {})) {
      if (v && typeof v === 'object' && !Array.isArray(v)) out[k] = mergeObj(out[k], v);
      else out[k] = v;
    }
    return out;
  };

  const consume = (ev) => {
    if (!ev || typeof ev !== 'object') return;
    const ch = ev.choices?.[0];
    if (typeof ch?.delta?.content === 'string') streamed += ch.delta.content;
    if (Array.isArray(ch?.delta?.tool_calls)) {
      for (const tc of ch.delta.tool_calls) if (tc?.function?.name) toolCallNames.push(tc.function.name);
    }
    if (typeof ch?.message?.content === 'string') final = ch.message.content;
    if (Array.isArray(ch?.message?.tool_calls)) {
      for (const tc of ch.message.tool_calls) if (tc?.function?.name) toolCallNames.push(tc.function.name);
    }
    if (ch?.finish_reason) finishReason = ch.finish_reason;
    const usage = ev.usage ?? ev.message?.usage ?? ev.response?.usage;
    if (usage && typeof usage === 'object') rawUsage = mergeObj(rawUsage, usage);
    const mod = ev.model ?? ev.message?.model ?? ev.response?.model;
    if (typeof mod === 'string') responseModel = mod;
    if (ev.error || ev.type === 'error') error = ev.error ?? ev.message ?? 'error';
  };

  const trimmed = String(text ?? '').trim();
  if (!contentType.includes('text/event-stream') && (trimmed.startsWith('{') || trimmed.startsWith('['))) {
    try { consume(JSON.parse(trimmed)); } catch {}
  } else {
    for (const frame of String(text ?? '').replaceAll('\r\n', '\n').split(/\n\n+/)) {
      const data = frame.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trimStart()).join('\n');
      if (!data || data.trim() === '[DONE]') continue;
      try { consume(JSON.parse(data)); } catch {}
    }
  }
  return { rawUsage, responseModel, error, finishReason, toolCallNames, outputText: streamed || final };
}

export function normUsage(raw, adapterUsage) {
  const num = (o, paths) => {
    for (const p of paths) {
      let cur = o;
      for (const k of p) cur = cur?.[k];
      if (Number.isSafeInteger(cur) && cur >= 0) return cur;
    }
    return null;
  };
  const rawInput = num(raw, [['prompt_tokens'], ['input_tokens']]);
  const ordinary = num(adapterUsage, [['inputTokens']]);
  const output = num(raw, [['completion_tokens'], ['output_tokens']]) ?? num(adapterUsage, [['outputTokens']]);
  const cached =
    num(raw, [
      ['prompt_tokens_details', 'cached_tokens'],
      ['prompt_cache_hit_tokens'],
      ['cached_tokens'],
      ['input_tokens_details', 'cached_tokens'],
      ['cache_read_input_tokens'],
    ]) ??
    num(adapterUsage, [['cacheReadTokens']]);
  const cacheWrite =
    num(raw, [['prompt_tokens_details', 'cache_write_tokens'], ['input_tokens_details', 'cache_write_tokens'], ['cache_creation_input_tokens']]) ??
    num(adapterUsage, [['cacheWriteTokens']]);
  // Responses API totals include cached tokens. Separate top-level read/write
  // buckets accompany ordinary input on disjoint providers, even on a cold cache.
  const separate = raw?.prompt_tokens == null && raw?.input_tokens != null &&
    (raw.cache_read_input_tokens != null || raw.cache_creation_input_tokens != null);
  const extra = (cached ?? 0) + (cacheWrite ?? 0);
  const input = rawInput != null ? rawInput + (separate ? extra : 0) : ordinary != null ? ordinary + extra : null;
  const invalid = input != null && extra > input;
  const reasoning = num(raw, [['completion_tokens_details', 'reasoning_tokens'], ['output_tokens_details', 'reasoning_tokens']]) ?? 0;
  return {
    inputTokens: input,
    cachedInputTokens: invalid ? null : cached,
    cacheWriteTokens: invalid ? null : cacheWrite,
    ...(invalid ? { invalidCacheUsage: true } : {}),
    outputTokens: output,
    reasoningTokens: reasoning,
    cacheHitRate: !invalid && input > 0 && cached != null ? Math.round((cached / input) * 10000) / 10000 : null,
  };
}

export const RETRYABLE_GATEWAY_STATUSES = new Set([408, 500, 502, 503, 504, 520, 521, 522, 523, 524, 530]);

export function isRetryableGatewayStatus(status) {
  return RETRYABLE_GATEWAY_STATUSES.has(Number(status));
}

export const RATE_LIMIT_RE = /RATE_LIMIT|rate[-_ ]?limit|too many requests|\b429\b/i;
export const TRANSIENT_RE = /RATE_LIMIT|QUOTA|TIMEOUT|TIMED OUT|SERVER|TRANSPORT|ECONNRESET|ETIMEDOUT|ECONNREFUSED|EPIPE|EAI_AGAIN|UND_ERR_|FETCH FAILED|NETWORK|SOCKET|BAD GATEWAY|GATEWAY TIMEOUT|SERVICE UNAVAILABLE|OVERLOADED|PREMATURE CLOSE|TERMINATED|EMPTY_STREAM|\b(?:408|429|500|502|503|504|520|521|522|523|524|530)\b|capacity|temporarily|Upstream|upstream_error|ABORTED|ended before|connection lost|stream error|INTERNAL_ERROR|received from peer|could not be completed|please retry|try again(?: later)?|contact support/i;
export const CONTENT_FILTER_RE = /content_filter|content[-_ ]?policy|ResponsibleAIPolicyViolation|jailbreak|safety[-_ ]?filter|filtered by.*content/i;
const BUDGET_ERR_RE = /BUDGET_HARD_STOP/i;
const UNSUPPORTED_REASONING_RE = /reasoning_effort|reasoning.*(?:unsupported|unknown|unrecognized|not allowed|invalid)/i;
const INVALID_ENCRYPTED_CONTENT_RE = /invalid_encrypted_content|encrypted content.*could not be (?:verified|decrypted|parsed)/i;
const CONTEXT_LENGTH_ERR_RE = /context_length_exceeded|maximum context length|too many tokens|prompt is too long|input_too_long/i;
const INVALID_REQUEST_RE = /\b400\b|invalid_request|bad_request/i;

function isEncryptedReasoningEntry(item) {
  if (!item || typeof item !== 'object') return false;
  if ('encrypted_content' in item || 'reasoning_opaque' in item || 'thinkingSignature' in item || 'thought_signature' in item) return true;
  if (item.type === 'reasoning.encrypted' || item.type === 'thinking' || item.type === 'redacted_thinking') return true;
  return item.type === 'reasoning' && (String(item.id ?? '').startsWith('rs_') || 'signature' in item);
}

/**
 * Strip stale encrypted reasoning items (`rs_...`, `encrypted_content`, `reasoning_opaque`, `reasoning_content`, `replayState`)
 * and sticky prompt-cache/response pointers from an OpenAI Responses or Chat Completions payload.
 */
export function stripEncryptedReasoningFromPayload(payload) {
  if (!payload || typeof payload !== 'object') return false;
  let mutated = false;
  for (const topKey of ['previous_response_id', 'prompt_cache_key']) {
    if (topKey in payload) {
      delete payload[topKey];
      mutated = true;
    }
  }
  const stripKeys = [
    'encrypted_content',
    'reasoning_details',
    'reasoning_opaque',
    'replayState',
    'reasoning_content',
    'reasoning',
    'reasoning_text',
    'thinking',
    'signature',
    'thought_signature',
    'thinkingSignature',
  ];
  for (const listKey of ['input', 'messages']) {
    const arr = payload[listKey];
    if (!Array.isArray(arr)) continue;
    const filtered = [];
    for (const item of arr) {
      if (listKey === 'input' && item && typeof item === 'object' && item.type === 'reasoning' && ('encrypted_content' in item || 'reasoning_opaque' in item || String(item.id ?? '').startsWith('rs_'))) {
        mutated = true;
        continue;
      }
      if (item && typeof item === 'object') {
        for (const k of stripKeys) {
          if (k in item) {
            delete item[k];
            mutated = true;
          }
        }
        if (item.source && typeof item.source === 'object' && 'replayState' in item.source) {
          delete item.source.replayState;
          mutated = true;
        }
        if (Array.isArray(item.content)) {
          const nextParts = [];
          for (const part of item.content) {
            if (isEncryptedReasoningEntry(part)) {
              mutated = true;
              continue;
            }
            nextParts.push(part);
          }
          if (nextParts.length !== item.content.length) item.content = nextParts;
        }
      }
      filtered.push(item);
    }
    if (filtered.length !== arr.length) payload[listKey] = filtered;
  }
  return mutated;
}

function stripEncryptedReasoningFromMessages(messages) {
  if (!Array.isArray(messages)) return messages;
  const stripKeys = [
    'replayState',
    'encrypted_content',
    'reasoning_details',
    'reasoning_opaque',
    'reasoning_content',
    'reasoning',
    'reasoning_text',
    'thinking',
    'signature',
    'thought_signature',
    'thinkingSignature',
  ];
  return messages.map((m) => {
    if (!m || typeof m !== 'object') return m;
    const clone = { ...m };
    for (const k of stripKeys) {
      if (k in clone) delete clone[k];
    }
    if (clone.source && typeof clone.source === 'object' && 'replayState' in clone.source) {
      const { replayState: _drop, ...restSource } = clone.source;
      clone.source = restSource;
    }
    if (Array.isArray(clone.content)) {
      clone.content = clone.content.filter((b) => !isEncryptedReasoningEntry(b));
    }
    return clone;
  });
}

function estimateWireRequestTokens(parsedReq) {
  if (!parsedReq || typeof parsedReq !== 'object') return 0;
  let total = 0;
  if (parsedReq.system !== undefined && parsedReq.system !== null) {
    if (typeof parsedReq.system === 'string') total += estimateTextTokens(parsedReq.system) + 4;
    else if (Array.isArray(parsedReq.system)) {
      for (const b of parsedReq.system) {
        total += estimateTextTokens(b?.type === 'text' ? String(b.text ?? '') : JSON.stringify(b ?? ''));
      }
      total += 4;
    } else {
      total += estimateTextTokens(JSON.stringify(parsedReq.system)) + 4;
    }
  }
  const msgs = Array.isArray(parsedReq.messages)
    ? parsedReq.messages
    : (Array.isArray(parsedReq.input) ? parsedReq.input : []);
  for (const m of msgs) {
    if (!m || typeof m !== 'object') continue;
    total += 4;
    const c = m.content;
    if (typeof c === 'string') {
      total += estimateTextTokens(c) + 4;
    } else if (Array.isArray(c)) {
      for (const b of c) {
        if (!b || typeof b !== 'object') {
          if (typeof b === 'string') total += estimateTextTokens(b) + 4;
          continue;
        }
        if (b.type === 'text' || b.type === 'input_text' || b.type === 'output_text') {
          total += estimateTextTokens(String(b.text ?? '')) + 4;
        } else {
          total += estimateTextTokens(JSON.stringify(b)) + 4;
        }
      }
    } else if (c !== undefined && c !== null) {
      total += estimateTextTokens(JSON.stringify(c)) + 4;
    }
    if (Array.isArray(m.tool_calls)) {
      for (const tc of m.tool_calls) {
        const fn = tc?.function ?? tc;
        total += estimateTextTokens(String(fn?.name ?? '')) + estimateTextTokens(String(fn?.arguments ?? '')) + 4;
      }
    }
  }
  if (Array.isArray(parsedReq.tools) && parsedReq.tools.length > 0) {
    total += estimateToolDefsTokens(parsedReq.tools);
  }
  return total;
}

// Hold the more expensive input tariff (including writes) and the requested
// output ceiling. This is an admission estimate, never a provider invoice.
function requestEstimate(req, bytes, spec) {
  const price = spec.pricing;
  const output = req?.max_completion_tokens ?? req?.max_output_tokens ?? req?.max_tokens ?? spec.maxTokens;
  const count = req?.n ?? 1;
  if (!req || !price || !Number.isSafeInteger(output) || output < 1 ||
      !Number.isSafeInteger(count) || count < 1) return NaN;
  const input = Math.max(estimateWireRequestTokens(req), Math.ceil(bytes / 3));
  return input * Math.max(price.prompt, price.input_cache_write ?? 0, price.input_cache_read ?? 0)
    + count * output * price.completion;
}

const isStrictExemptPhase = (phase) => {
  const p = String(phase ?? '');
  return (
    p === 'compaction' ||
    p === 'judge' ||
    p === 'before-probe' ||
    p.startsWith('before') ||
    p === 'pre-compact-probe'
  );
};

/**
 * Create an isolated loopback wire proxy forwarding to any OpenAI-compatible upstream `modelSpec.baseUrl`.
 * Records exact token/cache curves, optional USD cost, strips unsupported `reasoning_effort`, and signals 429 rate limits.
 */
export function createOpenAiWire({
  benchId,
  taskId,
  modelSpec,
  armName,
  apiKey,
  jobAttemptId = randomUUID(),
  runDir = null,
  budget = null,
  redact = makeRedactor(apiKey),
  onRateLimit = null,
  fetchImpl = globalThis.fetch,
  gatewayRetryDelaysMs = [1500, 3500, 7000],
  hardWireCapTokens = null,
  strictWindowLimit = null,
  firstByteTimeoutMs = 180000,
  streamIdleTimeoutMs = 120000,
  totalTimeoutMs = 600000,
}) {
  const effectiveFirstByteTimeoutMs =
    Number.isFinite(Number(firstByteTimeoutMs)) && Number(firstByteTimeoutMs) > 0
      ? Math.round(Number(firstByteTimeoutMs))
      : 180000;
  const effectiveStreamIdleTimeoutMs =
    Number.isFinite(Number(streamIdleTimeoutMs)) && Number(streamIdleTimeoutMs) > 0
      ? Math.round(Number(streamIdleTimeoutMs))
      : 120000;
  const effectiveTotalTimeoutMs =
    Number.isFinite(Number(totalTimeoutMs)) && Number(totalTimeoutMs) > 0
      ? Math.round(Number(totalTimeoutMs))
      : 600000;
  const wireCalls = [];
  const attempts = [];
  const wireStarted = performance.now();
  let requestIndex = 0;
  let generation = 0;
  let turnIndex = null;
  const inflight = new Set();
  const stripReasoningModels = new Set();
  let currentPhase = 'chat';
  let hardCapTokens = Number.isFinite(Number(hardWireCapTokens)) && Number(hardWireCapTokens) > 0
    ? Math.round(Number(hardWireCapTokens))
    : null;
  let measureEpisode = null;
  let strictLimit = Number.isFinite(Number(strictWindowLimit)) && Number(strictWindowLimit) > 0
    ? Math.round(Number(strictWindowLimit))
    : null;

  const setPhase = (phase) => { currentPhase = phase; };
  const setHardWireCapTokens = (cap) => {
    hardCapTokens = Number.isFinite(Number(cap)) && Number(cap) > 0 ? Math.round(Number(cap)) : null;
  };
  const setStrictWindowLimit = (limit) => {
    strictLimit = Number.isFinite(Number(limit)) && Number(limit) > 0 ? Math.round(Number(limit)) : null;
  };
  const flushWire = async () => {
    while (inflight.size) await Promise.allSettled([...inflight]);
  };

  const baseUpstream = String(modelSpec.baseUrl).replace(/\/+$/, '');

  async function dispatch({ method = 'POST', url = '/chat/completions', headers = {}, body = '', streamTo = null } = {}) {
    let targetPath = url || '/chat/completions';
    const prefixMatch = /^\/r\/([^/]+)(\/.*)$/.exec(targetPath);
    if (prefixMatch) targetPath = prefixMatch[2];
    if (targetPath.startsWith('/v1/')) targetPath = targetPath.slice(3);
    if (!targetPath.startsWith('/')) targetPath = '/' + targetPath;

    let doneResolve;
    const donePromise = new Promise((r) => { doneResolve = r; });
    inflight.add(donePromise);

    const reqPhaseHeader = headers['x-acb-wire-phase'] ?? headers['X-Acb-Wire-Phase'];
    const capturedPhase =
      typeof reqPhaseHeader === 'string' && reqPhaseHeader.trim() ? reqPhaseHeader.trim() : currentPhase;
    const started = performance.now();
    const attribution = { jobAttemptId, requestId: randomUUID(), requestIndex: ++requestIndex, generation, turnIndex };
    const outsideForegroundCompaction = capturedPhase === 'compaction' && currentPhase !== 'compaction';
    let ttftMs = null;
    let pendingAttempt = null;

    try {
      let reqBuf = Buffer.isBuffer(body) ? body : Buffer.from(String(body ?? ''), 'utf8');
      let reqText = reqBuf.toString('utf8');
      let parsedReq = null;
      try { parsedReq = JSON.parse(reqText); } catch {}

      const reqModel = parsedReq?.model ?? modelSpec.model;
      const strictSubject = armName !== 'uncompressed' && !isStrictExemptPhase(capturedPhase);
      const strictRejectTokens = strictSubject && strictLimit ? Math.round(strictLimit * 1.08) : null;
      // Observe the final agent request, including wire-level transformations. Never
      // present compactor, background or judge traffic to a task verifier.
      let measured;
      if (measureEpisode && capturedPhase.startsWith('after-')) {
        try {
          measured = await measureEpisode(parsedReq, () => estimateWireRequestTokens(parsedReq));
        } catch {
          const bodyText = JSON.stringify({error:{message:'INVALID_JUDGE_RESULT',code:'INVALID_JUDGE_RESULT'}});
          const headers = {'content-type':'application/json'};
          if (streamTo) { streamTo.writeHead(400,headers); streamTo.end(bodyText); }
          return {status:400,headers,bodyText};
        }
      }
      const activeRejectTokens = measured ? measured.limit : strictRejectTokens && hardCapTokens
        ? Math.min(strictRejectTokens, hardCapTokens)
        : (strictRejectTokens ?? (capturedPhase !== 'compaction' ? hardCapTokens : null));
      if (activeRejectTokens && parsedReq && typeof parsedReq === 'object') {
        const estTokens = measured?.tokens ?? estimateWireRequestTokens(parsedReq);
        if (estTokens > activeRejectTokens) {
          const reportedCap = strictLimit && strictRejectTokens === activeRejectTokens ? strictLimit : activeRejectTokens;
          const errPayload = {
            error: {
              message: `This model's maximum context length is ${reportedCap} tokens. However, your messages resulted in approximately ${estTokens} tokens.`,
              type: 'invalid_request_error',
              param: 'messages',
              code: 'context_length_exceeded',
            },
          };
          const errBody = JSON.stringify(errPayload);
          wireCalls.push({
            benchId,
            taskId,
            modelId: modelSpec.id,
            model: reqModel,
            arm: armName,
            phase: capturedPhase,
            modelRouteUsed: reqModel,
            responseModel: null,
            usedFallbackRoute: false,
            status: 400,
            hardWindowRejected: true,
            strictWindowLimit: strictLimit,
            reqBytes: reqBuf.length,
            msgCount: (parsedReq?.messages ?? parsedReq?.input ?? []).length,
            tools: (parsedReq?.tools ?? []).map((t) => t.function?.name ?? t.name),
            toolCallNames: [],
            estimatedInputTokens: estTokens,
            ...(measured ? { measurement:measured.method } : {}),
            usage: normUsage(null),
            usd: null,
            ttftMs: null,
            ms: Math.round(performance.now() - started),
            error: errPayload.error.message,
          });
          if (streamTo) {
            streamTo.writeHead(400, { 'content-type': 'application/json' });
            streamTo.end(errBody);
          }
          return { status: 400, headers: { 'content-type': 'application/json' }, bodyText: errBody };
        }
      }
      if (
        parsedReq &&
        typeof parsedReq === 'object' &&
        (modelSpec.reasoningEffort === 'none' || stripReasoningModels.has(reqModel))
      ) {
        let mutated = false;
        if ('reasoning_effort' in parsedReq) { delete parsedReq.reasoning_effort; mutated = true; }
        if ('reasoning' in parsedReq) { delete parsedReq.reasoning; mutated = true; }
        if (mutated) {
          reqText = JSON.stringify(parsedReq);
          reqBuf = Buffer.from(reqText, 'utf8');
        }
      }

      const upstreamUrl = `${baseUpstream}${targetPath}`;
      const fwdHeaders = {};
      for (const [k, v] of Object.entries(headers)) {
        const kl = k.toLowerCase();
        if (['host', 'content-length', 'connection', 'transfer-encoding', 'x-acp-session', 'x-acb-wire-phase'].includes(kl)) continue;
        fwdHeaders[k] = v;
      }
      if (apiKey) fwdHeaders['authorization'] = `Bearer ${apiKey}`;

      const respChunks = [];
      let status = null;
      let contentType = '';
      let outHeaders = {};
      let fetchError = null;
      const delays = Array.isArray(gatewayRetryDelaysMs) ? gatewayRetryDelaysMs : [];
      const maxGatewayRetries = delays.length;
      const gatewayRetryErrors = [];
      let gwRetriesUsed = 0;
      let retriedEncryptedStrip = false;
      let attemptStarted;
      let attemptsForRequest = 1;
      let settling = false;
      const settle = (usage, httpStatus, retried) => {
        settling = true;
        const price = modelSpec.pricing;
        const credit = price && usage.cachedInputTokens != null && usage.inputTokens != null
          ? usage.cachedInputTokens * (price.prompt - (price.input_cache_read ?? price.prompt)) : null;
        const event = {
          ...attribution, attempt: attemptsForRequest++, retried,
          startedMs: Math.round(attemptStarted - wireStarted), outsideForegroundCompaction,
          cacheReadCreditUsd: Number.isFinite(credit) ? Math.round(credit * 1e7) / 1e7 : null,
          benchId, taskId, modelId: modelSpec.id, model: reqModel, arm: armName, phase: capturedPhase,
          usedFallbackRoute: Boolean(modelSpec.fallbackModel && reqModel === modelSpec.fallbackModel),
          ...usage, usd: computeUsd(usage, modelSpec.pricing), status: httpStatus,
          ms: Math.round(performance.now() - attemptStarted),
        };
        if (pendingAttempt) {
          event.reservedUsd = pendingAttempt.reservedUsd;
          event.budgetWaitMs = pendingAttempt.budgetWaitMs;
          settleAttempt(runDir, event);
          pendingAttempt = null;
        } else if (runDir) recordBillingEvent(runDir, event);
        attempts.push(event);
        settling = false;
      };

      for (let gwAttempt = 0; gwAttempt <= maxGatewayRetries; gwAttempt++) {
        respChunks.length = 0;
        status = null;
        contentType = '';
        outHeaders = {};
        fetchError = null;

        if (runDir && budget) {
          try {
            const start = performance.now();
            const info = { ...attribution, attempt: attemptsForRequest, benchId, taskId,
              arm: armName, phase: capturedPhase, modelId: modelSpec.id };
            const estimate = requestEstimate(parsedReq, reqBuf.length, modelSpec);
            for (;;) {
              const reservedUsd = reserveAttempt(runDir, budget, info, estimate);
              if (reservedUsd !== null) {
                pendingAttempt = { ...info, reservedUsd, budgetWaitMs: Math.round(performance.now() - start) };
                break;
              }
              if (streamTo?.destroyed || performance.now() - start >= effectiveTotalTimeoutMs) {
                throw new Error('BUDGET_HARD_STOP: capacity wait cancelled or timed out');
              }
              await new Promise(resolve => setTimeout(resolve, 75));
            }
          } catch (budgetErr) {
            const message = budgetErr.code === 'BUDGET_HARD_STOP' ? budgetErr.message :
              'BUDGET_HARD_STOP: unable to acquire budget capacity';
            const errBody = JSON.stringify({ error: { message, code: 'BUDGET_HARD_STOP' } });
            if (streamTo && !streamTo.headersSent) {
              streamTo.writeHead(429, { 'content-type': 'application/json' });
              streamTo.end(errBody);
            }
            return { status: 429, headers: { 'content-type': 'application/json' }, bodyText: errBody };
          }
        }

        const attemptAc = new AbortController();
        attemptStarted = performance.now();
        let stallTimer = null;
        let totalTimer = null;
        let timeoutError = null;
        let activeReader = null;

        const clearAttemptTimers = () => {
          if (stallTimer) {
            clearTimeout(stallTimer);
            stallTimer = null;
          }
          if (totalTimer) {
            clearTimeout(totalTimer);
            totalTimer = null;
          }
        };

        const triggerTimeout = (code, ms) => {
          if (timeoutError) return;
          timeoutError = Object.assign(new Error(`${code}: upstream request exceeded ${ms}ms`), { code });
          try { attemptAc.abort(timeoutError); } catch {}
          try { activeReader?.cancel?.(timeoutError)?.catch?.(() => {}); } catch {}
        };

        const resetStallTimer = (ms) => {
          if (stallTimer) clearTimeout(stallTimer);
          stallTimer = setTimeout(() => triggerTimeout('WIRE_STREAM_IDLE_TIMEOUT', ms), ms);
        };

        const withAttemptAbort = (promise) => {
          if (attemptAc.signal.aborted) {
            return Promise.reject(timeoutError ?? attemptAc.signal.reason ?? new Error('WIRE_ABORTED'));
          }
          let onAbort;
          const abortPromise = new Promise((_, reject) => {
            onAbort = () => reject(timeoutError ?? attemptAc.signal.reason ?? new Error('WIRE_ABORTED'));
            attemptAc.signal.addEventListener('abort', onAbort, { once: true });
          });
          return Promise.race([promise, abortPromise]).finally(() => {
            if (onAbort) attemptAc.signal.removeEventListener('abort', onAbort);
          });
        };

        totalTimer = setTimeout(
          () => triggerTimeout('WIRE_TOTAL_TIMEOUT', effectiveTotalTimeoutMs),
          effectiveTotalTimeoutMs,
        );
        resetStallTimer(effectiveFirstByteTimeoutMs);

        try {
          const upResp = await withAttemptAbort(fetchImpl(upstreamUrl, {
            method,
            headers: fwdHeaders,
            body: reqBuf.length ? reqBuf : undefined,
            signal: attemptAc.signal,
          }));
          status = upResp.status;
          contentType = upResp.headers?.get?.('content-type') ?? upResp.headers?.['content-type'] ?? '';
          if (upResp.headers && typeof upResp.headers.entries === 'function') {
            for (const [k, v] of upResp.headers.entries()) {
              if (['transfer-encoding', 'content-length', 'content-encoding'].includes(k.toLowerCase())) continue;
              outHeaders[k] = v;
            }
          } else if (contentType) {
            outHeaders['content-type'] = contentType;
          }

          if (isRetryableGatewayStatus(status) && gwAttempt < maxGatewayRetries) {
            const errTxt = await withAttemptAbort(upResp.text()).catch(() => '');
            clearAttemptTimers();
            settle(normUsage(parseSseOrJson(errTxt, contentType).rawUsage), status, true);
            gatewayRetryErrors.push(`status=${status} ${redact(errTxt).slice(0, 120)}`);
            gwRetriesUsed += 1;
            const waitMs = Math.max(0, Number(delays[gwAttempt] ?? 1500)) + Math.floor(Math.random() * Math.min(250, Math.max(1, Number(delays[gwAttempt] ?? 1500))));
            console.warn(`[WIRE GATEWAY RETRY] ${benchId}/${taskId}/${armName} attempt=${gwAttempt + 1}/${maxGatewayRetries} status=${status} wait=${waitMs}ms`);
            if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs));
            continue;
          }

          if (status >= 400 || !contentType.includes('text/event-stream')) {
            const txt = await withAttemptAbort(upResp.text());
            clearAttemptTimers();
            if (status === 400 && INVALID_ENCRYPTED_CONTENT_RE.test(txt)) {
              for (const hdr of Object.keys(fwdHeaders)) {
                const hl = hdr.toLowerCase();
                if (hl === 'x-session-id' || hl === 'x-conversation-id' || hl === 'x-prompt-cache-key') {
                  delete fwdHeaders[hdr];
                }
              }
              const stripped = parsedReq && typeof parsedReq === 'object'
                ? stripEncryptedReasoningFromPayload(parsedReq)
                : false;
              if (stripped && !retriedEncryptedStrip) {
                retriedEncryptedStrip = true;
                parsedReq.user = `retry-${randomUUID().slice(0, 8)}`;
                reqText = JSON.stringify(parsedReq);
                reqBuf = Buffer.from(reqText, 'utf8');
                settle(normUsage(parseSseOrJson(txt, contentType).rawUsage), status, true);
                gatewayRetryErrors.push(`encrypted-content-400 ${redact(txt).slice(0, 120)}`);
                gwRetriesUsed += 1;
                console.warn(`[WIRE ENCRYPTED-CONTENT RETRY] ${benchId}/${taskId}/${armName} stripped stale encrypted reasoning items and retrying`);
                gwAttempt -= 1;
                continue;
              }
              if (gwAttempt < maxGatewayRetries) {
                if (parsedReq && typeof parsedReq === 'object') {
                  parsedReq.user = `retry-${randomUUID().slice(0, 8)}`;
                  reqText = JSON.stringify(parsedReq);
                  reqBuf = Buffer.from(reqText, 'utf8');
                }
                settle(normUsage(parseSseOrJson(txt, contentType).rawUsage), status, true);
                gatewayRetryErrors.push(`encrypted-content-400 ${redact(txt).slice(0, 120)}`);
                gwRetriesUsed += 1;
                const waitMs = Math.max(0, Number(delays[gwAttempt] ?? 1500)) + Math.floor(Math.random() * Math.min(250, Math.max(1, Number(delays[gwAttempt] ?? 1500))));
                console.warn(`[WIRE ENCRYPTED-CONTENT RETRY] ${benchId}/${taskId}/${armName} attempt=${gwAttempt + 1}/${maxGatewayRetries} (gateway backoff) wait=${waitMs}ms`);
                if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs));
                continue;
              }
            } else if (
              status === 400 &&
              !retriedEncryptedStrip &&
              !UNSUPPORTED_REASONING_RE.test(txt) &&
              !BUDGET_ERR_RE.test(txt) &&
              !CONTENT_FILTER_RE.test(txt) &&
              !CONTEXT_LENGTH_ERR_RE.test(txt)
            ) {
              for (const hdr of Object.keys(fwdHeaders)) {
                const hl = hdr.toLowerCase();
                if (hl === 'x-session-id' || hl === 'x-conversation-id' || hl === 'x-prompt-cache-key') {
                  delete fwdHeaders[hdr];
                }
              }
              const stripped = parsedReq && typeof parsedReq === 'object'
                ? stripEncryptedReasoningFromPayload(parsedReq)
                : false;
              if (stripped) {
                retriedEncryptedStrip = true;
                reqText = JSON.stringify(parsedReq);
                reqBuf = Buffer.from(reqText, 'utf8');
                settle(normUsage(parseSseOrJson(txt, contentType).rawUsage), status, true);
                gatewayRetryErrors.push(`invalid-request-400 ${redact(txt).slice(0, 120)}`);
                gwRetriesUsed += 1;
                console.warn(`[WIRE INVALID-REQUEST RETRY] ${benchId}/${taskId}/${armName} stripped reasoning/cache state and retrying`);
                gwAttempt -= 1;
                continue;
              }
            }
            let transientJsonError = false;
            if (status >= 200 && status < 300) {
              try {
                const j = JSON.parse(txt);
                if (j?.error && TRANSIENT_RE.test(`${j.error.code ?? ''} ${j.error.type ?? ''} ${j.error.message ?? JSON.stringify(j.error)}`)) {
                  transientJsonError = true;
                }
              } catch {}
            }
            if (transientJsonError && gwAttempt < maxGatewayRetries) {
              settle(normUsage(parseSseOrJson(txt, contentType).rawUsage), status, true);
              gatewayRetryErrors.push(`json-error ${redact(txt).slice(0, 120)}`);
              gwRetriesUsed += 1;
              const waitMs = Math.max(0, Number(delays[gwAttempt] ?? 1500)) + Math.floor(Math.random() * Math.min(250, Math.max(1, Number(delays[gwAttempt] ?? 1500))));
              console.warn(`[WIRE GATEWAY RETRY] ${benchId}/${taskId}/${armName} attempt=${gwAttempt + 1}/${maxGatewayRetries} status=json-error wait=${waitMs}ms`);
              if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs));
              continue;
            }
            ttftMs = Math.round(performance.now() - started);
            const buf = Buffer.from(txt, 'utf8');
            respChunks.push(buf);
            if (streamTo) {
              streamTo.writeHead(status, outHeaders);
              if (buf.length) streamTo.write(buf);
            }
            break;
          }

          if (streamTo) streamTo.writeHead(status, outHeaders);
          const reader = upResp.body?.getReader?.();
          if (reader) {
            activeReader = reader;
            while (true) {
              const { done, value } = await withAttemptAbort(reader.read());
              if (done) break;
              resetStallTimer(effectiveStreamIdleTimeoutMs);
              if (ttftMs === null) ttftMs = Math.round(performance.now() - started);
              respChunks.push(Buffer.from(value));
              if (streamTo) streamTo.write(value);
            }
          } else if (typeof upResp.text === 'function') {
            const txt = await withAttemptAbort(upResp.text());
            ttftMs = Math.round(performance.now() - started);
            const buf = Buffer.from(txt, 'utf8');
            respChunks.push(buf);
            if (streamTo && buf.length) streamTo.write(buf);
          }
          break;
        } catch (err) {
          clearAttemptTimers();
          if (settling) throw err; // Never resend a request because the local ledger failed.
          const effectiveErr = timeoutError ?? err;
          fetchError = effectiveErr;
          const canRetry = !streamTo?.headersSent && !BUDGET_ERR_RE.test(String(effectiveErr?.message ?? '')) && gwAttempt < maxGatewayRetries;
          if (canRetry) {
            settle(normUsage(parseSseOrJson(Buffer.concat(respChunks).toString('utf8'), contentType).rawUsage), status, true);
            gatewayRetryErrors.push(`fetchError ${redact(effectiveErr?.message ?? String(effectiveErr)).slice(0, 120)}`);
            gwRetriesUsed += 1;
            const waitMs = Math.max(0, Number(delays[gwAttempt] ?? 1500)) + Math.floor(Math.random() * Math.min(250, Math.max(1, Number(delays[gwAttempt] ?? 1500))));
            console.warn(`[WIRE GATEWAY RETRY] ${benchId}/${taskId}/${armName} attempt=${gwAttempt + 1}/${maxGatewayRetries} err=${redact(effectiveErr?.message ?? '').slice(0, 80)} wait=${waitMs}ms`);
            if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs));
            continue;
          }
          break;
        } finally {
          clearAttemptTimers();
        }
      }

      const respText = Buffer.concat(respChunks).toString('utf8');
      if (status === 400 && UNSUPPORTED_REASONING_RE.test(respText)) {
        stripReasoningModels.add(reqModel);
      }

      const parsedResp = parseSseOrJson(respText, contentType);
      const rateLimitSignalText = parsedResp.error ? JSON.stringify(parsedResp.error) : '';
      if (status === 429 || (rateLimitSignalText && RATE_LIMIT_RE.test(rateLimitSignalText))) {
        if (runDir) {
          try {
            atomicWriteFileSync(
              path.join(runDir, 'rate-limit-signal.json'),
              JSON.stringify({ at: Date.now(), modelId: modelSpec.id, model: reqModel, benchId, taskId }),
            );
          } catch {}
        }
        try { onRateLimit?.({ modelId: modelSpec.id, model: reqModel, status: status || 429 }); } catch {}
      }
      const usage = normUsage(parsedResp.rawUsage);
      const usd = computeUsd(usage, modelSpec.pricing);
      const usedFallbackRoute = Boolean(modelSpec.fallbackModel && reqModel === modelSpec.fallbackModel);
      const ms = Math.round(performance.now() - started);

      const errMsg = fetchError
        ? redact(fetchError.message).slice(0, 300)
        : parsedResp.error
          ? redact(JSON.stringify(parsedResp.error)).slice(0, 300)
          : status >= 400
            ? redact(respText).slice(0, 300)
            : null;

      const windowOverflow = Boolean(
        strictSubject &&
        strictLimit > 0 &&
        typeof usage?.inputTokens === 'number' &&
        usage.inputTokens > Math.round(strictLimit * 1.12),
      );
      const callRecord = {
        benchId,
        taskId,
        modelId: modelSpec.id,
        model: reqModel,
        arm: armName,
        phase: capturedPhase,
        modelRouteUsed: reqModel,
        responseModel: parsedResp.responseModel,
        usedFallbackRoute,
        status: status ?? (fetchError ? 502 : null),
        ...(windowOverflow ? { windowOverflow: true, strictWindowLimit: strictLimit } : {}),
        reqBytes: reqBuf.length,
        msgCount: (parsedReq?.messages ?? parsedReq?.input ?? []).length,
        tools: (parsedReq?.tools ?? []).map((t) => t.function?.name ?? t.name),
        toolCallNames: parsedResp.toolCallNames,
        usage,
        usd,
        ttftMs,
        ms,
        error: errMsg,
        ...(gwRetriesUsed > 0 ? { gatewayRetries: gwRetriesUsed, gatewayRetryErrors } : {}),
      };
      wireCalls.push(callRecord);

      settle(usage, callRecord.status, false);

      if (fetchError) {
        const errBody = JSON.stringify({
          error: {
            message: redact(fetchError.message),
            ...(fetchError.code ? { code: fetchError.code } : {}),
          },
        });
        if (streamTo && !streamTo.headersSent) {
          streamTo.writeHead(502, { 'content-type': 'application/json' });
          streamTo.end(errBody);
        } else if (streamTo && !streamTo.destroyed) {
          if (contentType.includes('text/event-stream')) {
            streamTo.write(`data: ${errBody}\n\n`);
          }
          streamTo.end();
        }
        return { status: 502, headers: { 'content-type': 'application/json' }, bodyText: errBody };
      }
      if (streamTo && !streamTo.destroyed) {
        streamTo.end();
      }
      return { status: status ?? 200, headers: outHeaders, bodyText: respText };
    } finally {
      try {
        if (pendingAttempt) settleAttempt(runDir, { ...pendingAttempt, usd: null, inputTokens: null, outputTokens: null });
      } finally {
        doneResolve();
        inflight.delete(donePromise);
      }
    }
  }

  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    await dispatch({
      method: req.method,
      url: req.url || '/chat/completions',
      headers: req.headers,
      body: Buffer.concat(chunks),
      streamTo: res,
    });
  });

  return {
    wireCalls,
    attempts,
    setGeneration(n) { generation = n; },
    setTurnIndex(n) { turnIndex = n; },
    stripReasoningModels,
    setPhase,
    setHardWireCapTokens,
    setStrictWindowLimit,
    setEpisodeMeasurement(fn) { measureEpisode = fn; },
    flushWire,
    dispatch,
    asFetch() {
      return async (url, init = {}) => {
        const u = new URL(String(url), 'http://127.0.0.1');
        const hdrs = {};
        if (init.headers) {
          if (typeof init.headers.entries === 'function') {
            for (const [k, v] of init.headers.entries()) hdrs[k] = v;
          } else {
            Object.assign(hdrs, init.headers);
          }
        }
        const resp = await dispatch({
          method: init.method ?? 'POST',
          url: u.pathname + u.search,
          headers: hdrs,
          body: init.body ?? '',
        });
        return new Response(resp.bodyText, { status: resp.status, headers: resp.headers });
      };
    },
    async listen() {
      const port = await new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)));
      return port;
    },
    close() {
      try { server.closeAllConnections?.(); } catch {}
      try { server.close(); } catch {}
    },
  };
}

function normalizeMessagesForPiAdapter(messages) {
  if (!Array.isArray(messages)) return messages;
  return messages.map((m) => {
    if (!m || typeof m !== 'object') return m;
    if (m.role !== 'toolResult' && m.role !== 'tool') return m;
    const callId = m.toolCallId ?? m.source?.callId ?? m.tool_call_id ?? 'call_0';
    const nextSource = m.source && typeof m.source === 'object'
      ? { ...m.source, kind: 'tool', callId }
      : { kind: 'tool', callId };
    return {
      ...m,
      role: 'tool',
      toolCallId: callId,
      source: nextSource,
    };
  });
}

export function createOpenAiPiAdapter(host, baseURL, modelSpec, { apiKey, redact, extraHeaders = {} }, loggerWarn = () => {}) {
  const { pi } = host ?? {};
  if (!pi) {
    return createStandaloneOpenAiAdapter(baseURL, modelSpec, { apiKey, extraHeaders });
  }
  let adapter;
  const cleanups = [];
  const reg = { replace() {} };
  const reasoningEfforts = modelSpec.reasoningEffort === 'none'
    ? undefined
    : { low: 'low', medium: 'medium', high: 'high' };

  const models = [modelSpec.model, modelSpec.fallbackModel].filter(Boolean).map((id) => ({
    id,
    name: id,
    contextWindow: modelSpec.contextWindow,
    maxTokens: modelSpec.maxTokens,
    input: ['text', 'image'],
    ...(reasoningEfforts ? { reasoningEfforts } : {}),
  }));

  const providers = {
    bench: {
      displayName: modelSpec.label ?? modelSpec.id,
      api: 'openai-completions',
      baseURL,
      ...(extraHeaders && Object.keys(extraHeaders).length > 0 ? { headers: extraHeaders } : {}),
      apiKeyEnv: 'BENCH_RUNTIME_API_KEY',
      streamIdleTimeoutMs: 240000,
      models,
    },
  };
  pi.apply({
    fiber: { entry: { options: { id: 'open-bench-' + randomUUID().slice(0, 8) } } },
    inject() {}, on() {}, emit() {},
    effect(fn) { const d = fn(); if (typeof d === 'function') cleanups.push(d); },
    get: (n) => (n === 'credentials' ? {
      async resolve(ref) { return String(ref) === 'BENCH_RUNTIME_API_KEY' ? { value: apiKey } : undefined; },
      async readRecord() {}, async listRecords() { return []; },
    } : undefined),
    waterfall(_e, _r, h) { return h; },
    logger: { warn: (...a) => loggerWarn(redact(a.join(' '))), error: (...a) => loggerWarn(redact(a.join(' '))) },
    llm: {
      registerAdapter(_r, a) { adapter = a; return reg; },
      registerConfigurableProviders() { return reg; },
      registerModelDiscovery() { return reg; },
    },
  }, pi.Config({ providers }));
  const wrappedAdapter = adapter
    ? {
        ...adapter,
        stream(opts, ...rest) {
          const normalizedOpts = opts && Array.isArray(opts.messages)
            ? { ...opts, messages: normalizeMessagesForPiAdapter(opts.messages) }
            : opts;
          return adapter.stream(normalizedOpts, ...rest);
        },
      }
    : adapter;
  return { adapter: wrappedAdapter, dispose: () => cleanups.reverse().forEach((d) => { try { d(); } catch {} }) };
}

export async function callModelWithRetry(
  host,
  adapter,
  params,
  {
    maxAttempts = 6,
    modelSpec,
    sessionOverrides = {},
    stripReasoningModels = null,
    retryBaseDelayMs = 2000,
    maxContentFilterRetries = 3,
    maxEncryptedContentRetries = 6,
    maxRateLimitRetries = 10,
    maxInvalidRequestRetries = 2,
  } = {},
) {
  const { BlockAssembler } = host;
  let lastErr = null;
  let activeModel = sessionOverrides.model ?? params.model ?? modelSpec.model;
  let activeSessionId = sessionOverrides.sessionId ?? params.sessionId;
  let protocolErrors = 0;
  let contentFilterRetries = 0;
  let encryptedContentRetries = 0;
  let rateLimitRetries = 0;
  let invalidRequestRetries = 0;
  let lastFailureWasRateLimit = false;
  let lastFailureWasRouteAlternate = false;
  let effectiveMaxAttempts = maxAttempts;
  const strippedInCall = new Set();
  let stripEncryptedMessages = false;
  let retriedEmptyMaxTokens = false;
  let dynamicMaxTokens = params.maxTokens ?? modelSpec.maxTokens;

  const classifyCallFailure = (errText, targetErr) => {
    lastFailureWasRateLimit = false;
    lastFailureWasRouteAlternate = false;
    if (UNSUPPORTED_REASONING_RE.test(errText) && stripReasoningModels && !strippedInCall.has(activeModel)) {
      stripReasoningModels.add(activeModel);
      strippedInCall.add(activeModel);
      return 'retry-immediate';
    }
    if (INVALID_ENCRYPTED_CONTENT_RE.test(errText)) {
      stripEncryptedMessages = true;
      lastFailureWasRouteAlternate = true;
      if (encryptedContentRetries === 0) {
        encryptedContentRetries = 1;
        activeSessionId = `${params.sessionId ?? 'sess'}-ec1`;
        effectiveMaxAttempts = Math.min(
          maxAttempts + maxRateLimitRetries + maxEncryptedContentRetries + maxInvalidRequestRetries,
          effectiveMaxAttempts + 1,
        );
        return 'retry-immediate';
      }
      if (encryptedContentRetries < maxEncryptedContentRetries) {
        encryptedContentRetries += 1;
        activeSessionId = `${params.sessionId ?? 'sess'}-ec${encryptedContentRetries}`;
        effectiveMaxAttempts = Math.min(
          maxAttempts + maxRateLimitRetries + maxEncryptedContentRetries + maxInvalidRequestRetries,
          effectiveMaxAttempts + 1,
        );
        return 'backoff';
      }
      return 'break';
    }
    if (BUDGET_ERR_RE.test(errText)) return 'throw';
    if (RATE_LIMIT_RE.test(errText)) {
      lastFailureWasRateLimit = true;
      if (rateLimitRetries < maxRateLimitRetries) {
        rateLimitRetries += 1;
        effectiveMaxAttempts = Math.min(
          maxAttempts + maxRateLimitRetries + maxEncryptedContentRetries + maxInvalidRequestRetries,
          effectiveMaxAttempts + 1,
        );
        if (targetErr && (!targetErr.code || targetErr.code === 'INCOMPLETE' || targetErr.code === 'ERROR')) {
          targetErr.code = 'RATE_LIMIT';
        }
        return 'backoff';
      }
      if (targetErr) targetErr.code = 'RATE_LIMIT';
      return 'break';
    }
    const isContentFilter = CONTENT_FILTER_RE.test(errText);
    const isTransient = TRANSIENT_RE.test(errText) && !CONTEXT_LENGTH_ERR_RE.test(errText);
    if (isContentFilter) {
      if (contentFilterRetries < maxContentFilterRetries) {
        contentFilterRetries += 1;
        return 'backoff';
      }
      if (targetErr) targetErr.code = 'UPSTREAM_CONTENT_FILTER';
      return 'break';
    }
    if (isTransient) return 'backoff';
    if (INVALID_REQUEST_RE.test(errText) && !CONTEXT_LENGTH_ERR_RE.test(errText)) {
      if (invalidRequestRetries < maxInvalidRequestRetries) {
        invalidRequestRetries += 1;
        stripEncryptedMessages = true;
        lastFailureWasRouteAlternate = true;
        activeSessionId = `${params.sessionId ?? 'sess'}-ir${invalidRequestRetries}`;
        effectiveMaxAttempts = Math.min(
          maxAttempts + maxRateLimitRetries + maxEncryptedContentRetries + maxInvalidRequestRetries,
          effectiveMaxAttempts + 1,
        );
        return 'backoff';
      }
      protocolErrors += 1;
      return 'break';
    }
    if (/400|invalid_request|reasoning_content|bad_request/i.test(errText)) {
      protocolErrors += 1;
    }
    return 'break';
  };

  for (let attempt = 1; attempt <= effectiveMaxAttempts; attempt++) {
    let errText = '';
    let shouldRetryImmediate = false;
    const attemptTimeoutSignal = AbortSignal.timeout(660000);
    const mergedSignal = params.signal
      ? AbortSignal.any([params.signal, attemptTimeoutSignal])
      : attemptTimeoutSignal;
    const reqParams = {
      ...params,
      ...(stripEncryptedMessages && Array.isArray(params.messages)
        ? { messages: stripEncryptedReasoningFromMessages(params.messages) }
        : {}),
      ...(dynamicMaxTokens !== undefined ? { maxTokens: dynamicMaxTokens } : {}),
      sessionId: activeSessionId,
      model: activeModel,
      signal: mergedSignal,
    };
    if (
      modelSpec.reasoningEffort === 'none' ||
      stripReasoningModels?.has(activeModel) ||
      reqParams.reasoningEffort === 'none'
    ) {
      delete reqParams.reasoningEffort;
    }

    try {
      const asm = new BlockAssembler();
      for await (const ev of adapter.stream(reqParams)) {
        asm.push(ev);
      }
      const hasNonEmptyText = asm.blocks().some((b) => b.type === 'text' && b.text.trim().length > 0);
      const isMaxTokensFinish =
        asm.finish?.kind === 'max-tokens' || /max-tokens/i.test(asm.finish?.failure?.message ?? '');
      const isChatMaxTokens =
        (params.purpose === 'chat' || params.purpose === 'judge') &&
        isMaxTokensFinish &&
        hasNonEmptyText;
      if (asm.finish?.kind === 'stop' || asm.finish?.kind === 'tool-calls' || isChatMaxTokens) {
        return {
          asm,
          modelUsed: activeModel,
          usedFallbackRoute: Boolean(modelSpec.fallbackModel && activeModel === modelSpec.fallbackModel),
          attempts: attempt,
          protocolErrors,
          contentFilterRetries,
          truncatedByMaxTokens: Boolean(isChatMaxTokens),
        };
      }
      if (isMaxTokensFinish && !hasNonEmptyText) {
        const msg = `max-tokens exhausted before visible text (maxTokens=${reqParams.maxTokens ?? 'default'}, reasoningEffort=${reqParams.reasoningEffort ?? 'default'})`;
        lastErr = Object.assign(new Error(msg), { code: 'MAX_TOKENS_EMPTY_CONTENT' });
        if (!retriedEmptyMaxTokens && Number.isFinite(Number(dynamicMaxTokens))) {
          const cap = Math.floor((modelSpec.contextWindow ?? 200000) / 2);
          const expanded = Math.min(Math.max(Number(dynamicMaxTokens) * 2, 32768), 131072, cap);
          if (expanded > Number(dynamicMaxTokens)) {
            retriedEmptyMaxTokens = true;
            dynamicMaxTokens = expanded;
            shouldRetryImmediate = true;
          } else {
            break;
          }
        } else {
          break;
        }
      } else {
        const msg = asm.finish?.failure?.message ?? asm.finish?.kind ?? 'UNKNOWN_FINISH';
        const code = asm.finish?.failure?.code ?? 'INCOMPLETE';
        lastErr = Object.assign(new Error(msg), { code });
        errText = code + ' ' + msg;
        const action = classifyCallFailure(errText, lastErr);
        if (action === 'throw') throw lastErr;
        if (action === 'retry-immediate') shouldRetryImmediate = true;
        else if (action === 'break') break;
      }
    } catch (e) {
      lastErr = e;
      errText = (e.code ?? '') + ' ' + (e.message ?? '');
      const action = classifyCallFailure(errText, lastErr);
      if (action === 'throw') throw e;
      if (action === 'retry-immediate') shouldRetryImmediate = true;
      else if (action === 'break') break;
    }

    if (shouldRetryImmediate) continue;
    if ((lastFailureWasRateLimit || lastFailureWasRouteAlternate) && modelSpec.fallbackModel) {
      activeModel = activeModel === modelSpec.model ? modelSpec.fallbackModel : modelSpec.model;
    } else if (attempt >= 2 && modelSpec.fallbackModel && activeModel !== modelSpec.fallbackModel) {
      activeModel = modelSpec.fallbackModel;
      sessionOverrides.model = activeModel;
    }
    if (attempt < effectiveMaxAttempts) {
      const baseDelay = retryBaseDelayMs <= 0
        ? 0
        : lastFailureWasRateLimit
          ? Math.min(Math.max(retryBaseDelayMs * Math.pow(2, attempt - 1), 8000 * rateLimitRetries), 45000)
          : Math.min(retryBaseDelayMs * Math.pow(2, attempt - 1), 30000);
      const jitter = retryBaseDelayMs <= 0 ? 0 : Math.floor(Math.random() * Math.min(500, retryBaseDelayMs));
      if (baseDelay + jitter > 0) {
        await new Promise((r) => setTimeout(r, baseDelay + jitter));
      }
    }
  }
  if (lastErr) {
    lastErr.protocolErrors = protocolErrors;
    lastErr.contentFilterRetries = contentFilterRetries;
    const combined = `${lastErr.code ?? ''} ${lastErr.message ?? ''}`;
    if (CONTENT_FILTER_RE.test(combined)) {
      lastErr.code = 'UPSTREAM_CONTENT_FILTER';
    } else if (
      TRANSIENT_RE.test(combined) &&
      (!lastErr.code || lastErr.code === 'INCOMPLETE' || lastErr.code === 'ERROR' || lastErr.code === 'UNKNOWN')
    ) {
      lastErr.code = 'UPSTREAM_GATEWAY_ERROR';
    }
  }
  throw lastErr ?? Object.assign(new Error('Model call failed'), { protocolErrors });
}
