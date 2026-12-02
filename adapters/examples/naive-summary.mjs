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
      while (j < messages.length && messages[j]?.role === 'toolResult') {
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
  const toolTag = m?.role === 'toolResult' && m?.source?.toolName ? ` (${m.source.toolName})` : '';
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
  const summaryMaxTokens = Math.max(256, Math.round(droppedTokens / targetRatio));

  const transcript = buildTranscriptText(dropped);
  const promptMessages = [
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
      content: [
        {
          type: 'text',
          text:
            'Summarize the following earlier conversation turns faithfully and concisely. ' +
            'Preserve key facts, constraints, decisions, identifiers, and open tasks.\n\n' +
            `<earlier_history>\n${transcript}\n</earlier_history>`,
        },
      ],
    },
  ];

  let summaryText = '';
  if (typeof callModel === 'function') {
    const resp = await callModel({
      messages: promptMessages,
      maxTokens: summaryMaxTokens,
      temperature: 0,
      reasoningEffort: config.reasoningEffort ?? 'low',
      signal,
    });
    summaryText = String(resp?.text ?? '').trim();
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
    summaryMaxTokens,
    droppedCount: dropped.length,
    retainedCount: retained.length,
  };
}
