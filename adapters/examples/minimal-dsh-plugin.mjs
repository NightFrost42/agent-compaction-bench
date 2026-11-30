function estimateMsgTokens(msg) {
  return Math.max(1, Math.ceil(JSON.stringify(msg ?? {}).length / 4));
}

function hasToolCall(msg) {
  if (!msg || msg.role !== 'assistant' || !Array.isArray(msg.content)) return false;
  return msg.content.some((b) => b && (b.type === 'tool-call' || b.type === 'toolCall' || b.type === 'tool_use'));
}

function isToolResult(msg) {
  return Boolean(msg && (msg.role === 'toolResult' || msg.role === 'tool'));
}

function deriveMessages(session) {
  if (!session?.surface?.nodes) return [];
  const out = [];
  for (const seq of session.surface.nodes) {
    const ev = typeof session.eventAt === 'function' ? session.eventAt(seq) : null;
    const msg = typeof session.deriveEventMessage === 'function' ? session.deriveEventMessage(ev) : ev?.data?.message ?? ev?.data;
    if (msg) out.push(msg);
  }
  return out;
}

/**
 * Minimal starter DSH compaction plugin demonstrating `apply(ctx, config)` + `ctx.provide('compaction', engine)`.
 * Safe to test directly with `node cli.mjs run --arms uncompressed,dsh-basic,dsh-plugin:./adapters/examples/minimal-dsh-plugin.mjs`.
 */
export function apply(ctx, config = {}) {
  const engine = {
    config: { ...config },

    async compactIfNeeded(agent, trigger = 'pressure', _signal = null) {
      const session = agent?.session;
      if (!session) return null;

      const contextWindow = Number(config.contextWindow ?? config.windowFallback ?? 200000);
      const maxTokens = Number(config.maxTokens ?? 16384);
      const messageBudget = Math.max(1024, contextWindow - maxTokens);
      const thrRatio = Number(config.thresholdRatio ?? 0.14);
      const headroom = Number(config.headroomTokens ?? Math.floor(messageBudget * 0.2));
      const thresholdTokens = Math.max(256, Math.floor(Math.min(contextWindow * thrRatio, messageBudget - headroom)));
      const retainTokens = Number(config.retainTokens ?? Math.floor(messageBudget * Number(config.retainRatio ?? 0.03)));

      const beforeTokens = Number(
        ctx.tokenMeter?.measure?.(session)?.totalTokens ??
          deriveMessages(session).reduce((s, m) => s + estimateMsgTokens(m), 0),
      );
      if (trigger === 'pressure' && beforeTokens < thresholdTokens && !config.forceCompact) {
        return null;
      }

      const msgs = deriveMessages(session);
      if (msgs.length <= 2) return null;

      let sysEnd = 0;
      while (sysEnd < msgs.length && msgs[sysEnd]?.role === 'system') sysEnd += 1;
      const sysMsgs = msgs.slice(0, sysEnd);
      const body = msgs.slice(sysEnd);

      const groups = [];
      for (let i = 0; i < body.length; ) {
        const start = i;
        if (hasToolCall(body[i])) {
          i += 1;
          while (i < body.length && isToolResult(body[i])) i += 1;
        } else {
          i += 1;
        }
        const slice = body.slice(start, i);
        const tokens = slice.reduce((sum, m) => sum + estimateMsgTokens(m), 0);
        groups.push({ slice, tokens });
      }

      const kept = [];
      let used = 0;
      for (let g = groups.length - 1; g >= 0; g -= 1) {
        if (kept.length > 0 && used + groups[g].tokens > retainTokens) break;
        kept.unshift(groups[g]);
        used += groups[g].tokens;
      }

      const keptBody = kept.flatMap((g) => g.slice);
      const droppedMessages = body.length - keptBody.length;
      if (droppedMessages <= 0) return null;

      const nextMessages = [
        ...sysMsgs,
        {
          role: 'user',
          content: [{ type: 'text', text: `[Minimal DSH Plugin] Compacted ${droppedMessages} earlier messages.` }],
          source: { kind: 'compaction-marker' },
        },
        ...keptBody,
      ];

      if (typeof session.replaceSurfaceMessages === 'function') {
        session.replaceSurfaceMessages(nextMessages);
      } else if (typeof session.replaceSurface === 'function') {
        session.replaceSurface(nextMessages);
      } else {
        throw new Error('minimal-dsh-plugin requires session.replaceSurfaceMessages or session.replaceSurface');
      }

      const afterTokens = Number(
        ctx.tokenMeter?.measure?.(session)?.totalTokens ??
          nextMessages.reduce((s, m) => s + estimateMsgTokens(m), 0),
      );
      return { compacted: true, beforeTokens, afterTokens, droppedMessages };
    },

    dispose() {},
  };

  ctx.provide('compaction', engine);
  return () => engine.dispose();
}
