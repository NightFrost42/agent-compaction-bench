// Self-contained so offline HTML and Markdown use the same calculations and labels.
export function comparisonTables(analysis, rows, zh, reference = 'uncompressed') {
  if (!analysis) return [];
  const tables = [];
  const add = (title, note, columns, values) => {
    if (values.length) tables.push({ title, note, columns, values });
  };
  const num = (n, digits = 2) => Number.isFinite(n) ? n.toFixed(digits) : '—';
  const range = v => v ? '[' + v.join(', ') + ']' : '—';
  const ms = v => v?.n ? v.p50 + '/' + v.p95 + ' (' + v.n + ')' : '—';
  const usd = value => num(value, 7);
  const armLabel = zh ? '方案' : 'Arm';
  const visible = new Set(rows.map(r => r.armName));
  const { quality: q, costs } = analysis;
  const counts = q.tasks + ' / ' + q.blocks + ' / ' + q.validDraws;
  const qualityBase = reference === 'uncompressed' ? q.contenders.find(a => visible.has(a)) : reference;
  const description = zh
    ? '任务 / 独立组 / 有效重采样为 ' + counts + '。按主榜权重同题抽样。并列第一平分份额。只比较质量，隐藏行不会重算名次。'
    : 'Tasks / blocks / valid draws = ' + counts + '. Paired draws use leaderboard weights. First-place ties split credit. Quality ranks stay fixed when filtering.';
  add(zh ? '质量排名稳定性' : 'Quality rank stability', description,
    [armLabel, zh ? '保持率 %' : 'Retention %', zh ? '第一名份额 %' : 'First-place share %', zh ? '名次 95% 范围' : '95% rank range'],
    q.ranks.filter(r => visible.has(r.arm)).map(r => [r.arm, num(r.retentionPct), num(r.firstSharePct), range(r.rank95)]));
  const differences = [];
  for (const p of q.pairs) {
    if (p.arm !== qualityBase && p.reference !== qualityBase) continue;
    const reversed = p.arm === qualityBase;
    const other = reversed ? p.reference : p.arm;
    if (!visible.has(other) || !visible.has(qualityBase)) continue;
    const ci = p.retentionCi95Pp;
    const sign = reversed ? -1 : 1;
    differences.push([other, qualityBase, num(sign * p.retentionDeltaPp),
      range(reversed && ci ? [-ci[1], -ci[0]] : ci), num(sign * p.accuracyDeltaPp),
      (reversed ? [p.losses, p.ties, p.wins] : [p.wins, p.ties, p.losses]).join('/')]);
  }
  add(zh ? '方案间同题质量差' : 'Direct paired quality differences',
    zh ? '差值为方案减参照。区间只反映本次题集抽样波动。胜平负按任务计数。' :
      'Arm minus reference. Intervals reflect task sampling only. Outcomes count tasks.',
    [armLabel, zh ? '参照' : 'Reference', zh ? '保持率差 pp' : 'Retention Δ pp', zh ? '95% 区间' : '95% CI',
      zh ? '准确率差 pp' : 'Accuracy Δ pp', zh ? '胜/平/负' : 'W/T/L'], differences);
  const timingRows = rows.filter(r => r.diagnostics?.timings);
  add(zh ? '整场用量与等待时间' : 'Whole-task tokens and latency',
    zh ? 'Token 含输入和输出，对照未压缩同题。时间为每任务 P50/P95 毫秒，括号内是样本数。前台含检查与探针前等待。压缩入口外发出的压缩请求可能与其他工作重叠，各列不可相加。' :
      'Input plus output versus uncompressed. Per-task P50/P95 ms (n). Foreground includes checks and pre-probe waits. Compaction requests outside the foreground call may overlap other work. Do not add timings.',
    [armLabel, zh ? 'Token 节省 % (n)' : 'Token savings % (n)', zh ? '前台等待' : 'Foreground wait',
      zh ? '探针前等待' : 'Pre-probe', zh ? '前台外压缩请求' : 'Off-path requests', zh ? '被重试请求' : 'Retried requests',
      zh ? '评委' : 'Judge', zh ? '端到端' : 'End-to-end'],
    timingRows.map(({ armName, diagnostics: d }) => {
      const t = d.timings;
      const s = d.pairedTotalTokens;
      return [armName, num(s.savingsPct) + ' (' + s.tasks + ')', ms(t.foregroundWaitMs), ms(t.probeWaitMs),
        ms(t.outsideCompactionMs), ms(t.retriedRequestMs), ms(t.judgeMs), ms(d.endToEndMs)];
    }));
  const recoveryRows = rows.filter(r => r.diagnostics?.cacheRecovery?.generations);
  add(zh ? '压后缓存读取率恢复' : 'Cache read recovery',
    zh ? '对照上一代最后一个普通轮次的正读取率。缺报或观察结束时仍未恢复的代次单列。恢复到同等读取率不能证明命中同一前缀。' :
      'The reference is the positive read rate of the previous generation’s last ordinary turn. Missing or incomplete follow-up is censored. Equal rates do not identify a prefix.',
    [armLabel, zh ? '压缩代数' : 'Generations', zh ? '有参照' : 'With reference', zh ? '恢复' : 'Recovered',
      zh ? '未观察到恢复' : 'Censored', zh ? '恢复轮次 P50/P95 (n)' : 'Recovery turn P50/P95 (n)'],
    recoveryRows.map(({ armName, diagnostics: { cacheRecovery: c } }) =>
      [armName, c.generations, c.positiveReference, c.recoveryTurns.n, c.censored, ms(c.recoveryTurns)]));
  const selected = costs.filter(p => p.reference === reference && visible.has(p.arm));
  add((zh ? '整场净节省 USD · 参照 ' : 'Whole-task net savings USD · reference ') + reference,
    zh ? '正值代表方案更省。含同题重跑，评委另计。缺少缓存明细时按普通输入价估算。读取折扣差只在双方都有明细时报告。未计价或账本不符的任务对不参与金额比较。' :
      'Positive means cheaper. Includes reruns, excludes judges. Missing cache details use the ordinary input rate. Read credit requires data from both arms. Unpriced or mismatched pairs are omitted.',
    [armLabel, zh ? '计价 / 同题' : 'Priced / scored', zh ? '含失败净节省' : 'Savings incl. failures',
      zh ? '双方完成 n' : 'Completed n', zh ? '完成题费用' : 'Completed USD', zh ? '完成题净节省' : 'Completed savings',
      zh ? '完成题读取折扣差' : 'Completed read credit Δ', zh ? '账本核对对数' : 'Ledger-matched pairs',
      zh ? '账本不符' : 'Ledger mismatch', zh ? '金额不可用对数' : 'Unusable cost pairs'],
    selected.filter(p => p.common).map(p => [p.arm, p.scored.n + '/' + p.common, usd(p.scored.netSavingsUsd), p.completed.n,
      usd(p.completed.armUsd), usd(p.completed.netSavingsUsd), usd(p.completed.readCreditDeltaUsd), p.ledgerPairs, p.ledgerMismatch, p.unpriced]));
  const when = t => t === 'end' ? (zh ? '结束' : 'End') : t ?? '—';
  add((zh ? '压后累计净节省 USD · 参照 ' : 'Cumulative net savings USD · reference ') + reference,
    zh ? '按候选首次压缩后的普通对话轮对齐同一步骤，费用从任务开始累计。每行固定为能到达最远列的同一批任务。持续为正只检查已观测轮次及任务结束。' :
      'Aligned by scripted step after the candidate first compacts. Spend starts at task start. Each row holds its longest observed cohort fixed. Sustained savings cover observed turns and task end only.',
    [armLabel, zh ? '可配对 1/3/5/10' : 'Pairs 1/3/5/10', zh ? '固定 n' : 'Fixed n', '1', '3', '5', '10',
      zh ? '结束' : 'End', zh ? '后续不全 n' : 'Censored n', zh ? '首次为正' : 'First positive', zh ? '持续为正' : 'Sustained from'],
    selected.filter(p => p.fixed.length).map(p => [p.arm, p.coverage.map(c => c.n).join('/'), p.fixed[0].n,
      ...[1, 3, 5, 10, 'end'].map(h => usd(p.fixed.find(v => v.turn === h)?.netSavingsUsd)),
      p.censored, when(p.firstPositive), when(p.positiveThroughEnd)]));
  return tables;
}
