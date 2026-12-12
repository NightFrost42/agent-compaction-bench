import { estimateFullMessageTokens } from '../base.mjs';

/**
 * Naive ~5x single-turn LLM summarization baseline (DSH-free, generic-fn contract).
 *
 * - Keeps leading `system` messages intact.
 * - Retains trailing complete turn groups within `retainTokens` without splitting
 *   `assistant(tool-call)` / `toolResult` pairs.
 * - Summarizes earlier messages using one neutral prompt with no ToolResultPruner,
 *   no structured archive, and no retrieval tools (`extraTools: []`).
 */

function groupIntoAtomicTurns(messages) {
  const groups = [];
  let i = 0;
  while (i < messages.length) {
    const m = messages[i];
    const hasToolCalls =
      m?.role === 'assistant' && Array.isArray(m.content) && m.content.some((p) => p?.type === 'tool-call');
    if (hasToolCalls) {
      const grp = [m];
      let j = i + 1;
      while (j < messages.length && (messages[j]?.role === 'toolResult' || messages[j]?.role === 'tool')) {
        grp.push(messages[j]);
        j += 1;
      }
      groups.push(grp);
      i = j;
    } else {
      groups.push([m]);
      i += 1;
    }
  }
  return groups;
}

function renderMessageForTranscript(m) {
  const role = String(m?.role ?? 'unknown').toUpperCase();
  const parts = Array.isArray(m?.content)
    ? m.content
    : typeof m?.content === 'string'
      ? [{ type: 'text', text: m.content }]
      : [];
  const pieces = [];
  for (const p of parts) {
    if (!p || typeof p !== 'object') continue;
    if (p.type === 'text' && p.text) {
      pieces.push(p.text);
    } else if (p.type === 'tool-call') {
      const argsStr = typeof p.arguments === 'string' ? p.arguments : JSON.stringify(p.arguments ?? {});
      pieces.push(`[ToolCall ${p.name}(${argsStr.slice(0, 600)})]`);
    }
  }
  const body = pieces.join('\n').trim();
  const toolTag = (m?.role === 'toolResult' || m?.role === 'tool') && m?.source?.toolName ? ` (${m.source.toolName})` : '';
  return `[${role}${toolTag}]: ${body.slice(0, 6000)}`;
}

function buildTranscriptText(droppedMsgs, maxChars = 120000) {
  const lines = droppedMsgs.map(renderMessageForTranscript);
  let joined = lines.join('\n\n');
  if (joined.length > maxChars) {
    const head = joined.slice(0, Math.floor(maxChars * 0.65));
    const tail = joined.slice(joined.length - Math.floor(maxChars * 0.3));
    joined = `${head}\n\n[... middle transcript omitted to fit summarizer window ...]\n\n${tail}`;
  }
  return joined;
}

export async function compact({
  messages = [],
  retainTokens = 4000,
  signal,
  estimateTokens = estimateFullMessageTokens,
  callModel = null,
  modelSpec = null,
  config = {},
} = {}) {
  const leadingSystem = [];
  let bodyStart = 0;
  while (bodyStart < messages.length && messages[bodyStart]?.role === 'system') {
    leadingSystem.push(messages[bodyStart]);
    bodyStart += 1;
  }

  const body = messages.slice(bodyStart);
  const groups = groupIntoAtomicTurns(body);
  if (groups.length <= 1) {
    return { messages, compacted: false, droppedTokens: 0, summaryMaxTokens: 0 };
  }

  // Always retain the most recent atomic turn group, plus older tail groups within retainTokens
  const msgTok = (m) => estimateTokens(m);
  const retainedGroups = [];
  let retainedToks = 0;
  for (let i = groups.length - 1; i >= 0; i--) {
    const g = groups[i];
    const gTok = g.reduce((acc, m) => acc + msgTok(m), 0);
    if (retainedGroups.length > 0 && retainedToks + gTok > retainTokens) {
      break;
    }
    retainedGroups.unshift(g);
    retainedToks += gTok;
  }

  const dropGroupCount = groups.length - retainedGroups.length;
  if (dropGroupCount <= 0) {
    return { messages, compacted: false, droppedTokens: 0, summaryMaxTokens: 0 };
  }

  const dropped = groups.slice(0, dropGroupCount).flat();
  const retained = retainedGroups.flat();
  const droppedTokens = dropped.reduce((acc, m) => acc + msgTok(m), 0);
  const targetRatio = Number(config.targetRatio) > 1 ? Number(config.targetRatio) : 5;
  const targetSummaryTokens = Math.max(256, Math.round(droppedTokens / targetRatio));
  const cfgMax = Number(config.maxTokens);
  const modelMax = Number(modelSpec?.maxTokens);
  const maxCap = Math.max(
    1,
    Math.floor(
      Math.min(
        Number.isFinite(cfgMax) && cfgMax > 0 ? cfgMax : Infinity,
        Number.isFinite(modelMax) && modelMax > 0 ? modelMax : Infinity,
        16384,
      ),
    ),
  );
  const minFloor = Math.min(4096, maxCap);
  const apiMaxTokens = Math.min(maxCap, Math.max(minFloor, targetSummaryTokens * 3));
  const reasoningEffort = config.reasoningEffort ?? 'low';

  const cfgTranscriptChars = Number(config.maxTranscriptChars);
  const maxTranscriptChars =
    Number.isFinite(cfgTranscriptChars) && cfgTranscriptChars > 0
      ? Math.floor(cfgTranscriptChars)
      : Math.min(360000, Math.max(120000, Math.round(droppedTokens * 4.5)));
  const transcript = buildTranscriptText(dropped, maxTranscriptChars);
  const baseUserPrompt =
    'Summarize the following earlier conversation turns faithfully and concisely. ' +
    'Preserve key facts, constraints, decisions, identifiers, and open tasks. ' +
    `Keep your summary concise (~${targetSummaryTokens} tokens, roughly 1/${targetRatio} of the original history).\n\n` +
    `<earlier_history>\n${transcript}\n</earlier_history>`;
  const makePromptMessages = (userText) => ([
    {
      role: 'system',
      content: [
        {
          type: 'text',
          text: 'You are a concise conversation summarizer. Summarize the earlier session history chronologically so work can continue accurately.',
        },
      ],
    },
    {
      role: 'user',
      content: [{ type: 'text', text: userText }],
    },
  ]);

  const isTruncated = (resp) => {
    const r = resp?.finishReason;
    const s = typeof r === 'string' ? r : String(r?.reason ?? r?.kind ?? '');
    return /length|max[-_]?tokens/i.test(s);
  };

  let summaryText = '';
  let usedMaxTokens = apiMaxTokens;
  if (typeof callModel === 'function') {
    let needsRetry = false;
    try {
      const resp = await callModel({
        messages: makePromptMessages(baseUserPrompt),
        maxTokens: apiMaxTokens,
        temperature: 0,
        reasoningEffort,
        signal,
      });
      summaryText = String(resp?.text ?? '').trim();
      needsRetry = !summaryText || isTruncated(resp);
    } catch (err) {
      if (!/INCOMPLETE|max[-_]?tokens|length/i.test(String(err?.message ?? err))) {
        throw err;
      }
      needsRetry = true;
    }

    if (needsRetry) {
      usedMaxTokens = Math.min(maxCap, Math.max(apiMaxTokens * 2, Math.min(8192, maxCap)));
      const retryPrompt =
        `${baseUserPrompt}\n\nKeep internal reasoning minimal and output the concise summary directly (~${targetSummaryTokens} tokens).`;
      const retryResp = await callModel({
        messages: makePromptMessages(retryPrompt),
        maxTokens: usedMaxTokens,
        temperature: 0,
        reasoningEffort,
        signal,
      });
      const retryText = String(retryResp?.text ?? '').trim();
      if (retryText) summaryText = retryText;
    }
  } else if (typeof config.mockSummary === 'string') {
    summaryText = config.mockSummary.trim();
  } else {
    throw new Error('naive-summary requires an active model caller (`callModel`) to generate summaries.');
  }

  if (!summaryText) {
    summaryText = '(Earlier conversation compressed.)';
  }

  const summaryTurn = [
    {
      role: 'user',
      content: [{ type: 'text', text: `[Earlier conversation summary]\n${summaryText}` }],
      source: { kind: 'compaction-summary' },
    },
  ];
  if (retained[0]?.role === 'user') {
    summaryTurn.push({
      role: 'assistant',
      content: [{ type: 'text', text: 'Understood. I will continue based on this summary and the recent context.' }],
    });
  }

  return {
    messages: [...leadingSystem, ...summaryTurn, ...retained],
    compacted: true,
    droppedTokens,
    targetSummaryTokens,
    summaryMaxTokens: usedMaxTokens,
    droppedCount: dropped.length,
    retainedCount: retained.length,
  };
}
