function hasToolCall(msg) {
  if (!msg || msg.role !== 'assistant' || !Array.isArray(msg.content)) return false;
  return msg.content.some((b) => b && (b.type === 'tool-call' || b.type === 'toolCall' || b.type === 'tool_use'));
}

function isToolResult(msg) {
  return Boolean(msg && (msg.role === 'toolResult' || msg.role === 'tool'));
}

/**
 * Built-in DSH-free sliding-window compaction example for `generic-fn`.
 * Keeps leading `system` messages and the longest balanced suffix fitting within `retainTokens`
 * without splitting `assistant(tool-call)` / `toolResult` groups.
 */
export async function compact({ messages, retainTokens, estimateTokens, config = {} }) {
  const arr = Array.isArray(messages) ? messages : [];
  if (arr.length <= 2) return { messages: arr, extraTools: [] };

  let sysEnd = 0;
  while (sysEnd < arr.length && arr[sysEnd]?.role === 'system') {
    sysEnd += 1;
  }
  const sysMsgs = arr.slice(0, sysEnd);
  const body = arr.slice(sysEnd);
  if (body.length <= 1) return { messages: arr, extraTools: [] };

  // Compute balanced group boundaries in `body` so tool calls and their results stay atomic.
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
    return { messages: arr, extraTools: [] };
  }

  const droppedTokens = body
    .slice(0, droppedCount)
    .reduce((sum, m) => sum + estimateTokens(m), 0);

  const out = [...sysMsgs];
  if (config.insertMarker !== false) {
    out.push({
      role: 'user',
      content: [
        {
          type: 'text',
          text: `[Sliding-Window Compaction] Dropped ${droppedCount} earlier messages (~${droppedTokens} tokens); retained most recent ${keptBody.length} messages (~${usedTokens} tokens).`,
        },
      ],
      source: { kind: 'compaction-marker' },
    });
  }
  out.push(...keptBody);

  return { messages: out, extraTools: [] };
}
