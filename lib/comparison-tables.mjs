// Shared by standard reports and the offline review. The browser embeds this
// function directly, so helpers and labels must stay inside it.
export function qualityViewTables(data, zh, visible = null, detailed = false, paper = null) {
  if (!data && !paper) return [];
  const tables = [];
  const text = (en, cn) => zh ? cn : en;
  const arm = text('Arm','方案');
  const shown = r => (!visible || visible.has(r.arm)) && (!data.pairedVersions || r.arm === 'candidate');
  const label = id => !data.pairedVersions ? id : id === 'candidate' ? text('Candidate','候选') : text('Base','对照');
  const fmt = n => Number.isFinite(n) ? n.toFixed(2) : '—';
  const fraction = r => r.total ? r.n + '/' + r.total + ' (' + fmt(r.pct) + '%)' : '—';
  const tail = r => fmt(r.meanDeltaPp) + ' (' + r.n + ')';
  const add = (title, note, columns, values) => {
    if (values.length) tables.push({ title, note, columns, values });
  };
  const modeName = k => ({
    custom: text('Custom','自定义'), record: text('Record','题次等权'), task: text('Task','任务等权'),
    benchmark: text('Benchmark','题库等权'), category: text('Capability','能力等权'),
  })[k];
  if (paper) {
    const title = (paper.board === 'fixed' ? text('Fixed paper','固定卷') : text('Rolling paper','滚动卷') + ' #' + paper.round)
      + ' · ' + paper.partition + ' · ' + paper.checksum.slice(0,12);
    if (paper.status === 'complete') {
      add(title, text('Equal weight per covered capability, then per source within each capability. Compare scores only on the same paper.',
        '已覆盖能力等权，各能力内题库等权，题库内按任务均分。只有同一份卷的成绩可直接对比。'),
        [arm,text('Rank','名次'),text('Paired tasks','配对任务'),text('Accuracy %','准确率 %'),text('Reference %','基线 %'),text('Retention %','保持率 %')],
        paper.scores.filter(shown).map(s => [s.arm,s.rank,paper.matched,fmt(s.accuracyPct),fmt(paper.referencePct),fmt(s.retentionPct)]));
    } else add(title,text('No mixed rank without full paired coverage. Check eligible arms and weights.',
      '配对未覆盖整卷，暂不列混编名次。请核对合格方案与权重。'),[text('Planned','计划题数'),text('Paired','配对题数')],[[paper.planned,paper.matched]]);
  }
  if (!data) return tables;
  const modes = data.views;
  const totals = [data.records, data.tasks, data.repeated].join(' / ');
  const description = text('Records / tasks / repeated tasks = ', '题次 / 任务 / 含重复试次的任务为 ') + totals +
    text('. Average matched trials before weighting tasks, benchmarks or capabilities. Each active capability divides its share equally across its benchmarks.',
      '。先合并同题配对试次，再按任务、题库或能力等权。每项能力的权重由其纳入的题库平分。');
  if (data.pairedVersions) {
    add(text('Accuracy by weighting','不同权重下的准确率'), description,
      [text('Weighting','口径'),text('Base %','对照 %'),text('Candidate %','候选 %'),text('Change pp','差值 pp'),text('Direction','方向')],
      modes.map(v => [modeName(v.mode),fmt(v.referencePct),fmt(v.scores[1].accuracyPct),fmt(v.scores[1].deltaPp),
        v.leaders.length > 1 ? text('Tie','持平') : label(v.leaders[0]) + text(' ahead','领先')]));
  } else {
    add(text('Quality by weighting','不同权重下的任务质量'), description +
      text(' Cells show accuracy % and rank. Only eligible arms qualify. The main leaderboard is unchanged.',
        ' 各格为准确率 % 和名次，仅比较合格方案。主榜保持原口径。'),
      [arm,...modes.map(v => modeName(v.mode))],
      modes[0].scores.filter(shown).map((r) => [r.arm,...modes.map(v => {
        const s = v.scores.find(x => x.arm === r.arm);
        return fmt(s.accuracyPct) + ' (#' + s.rank + ')';
      })]));
    add(text('Rank sensitivity','排名翻转检查'),
      text('Relative to the first column of scores. A tie change is counted separately. Hiding an arm does not recompute ranks.',
        '以首列分数为参照。形成或解除并列单列计数，隐藏方案不重算排名。'),
      [text('Weighting','口径'),text('Leader','第一名'),text('Leader changed','榜首变化'),text('Reversals','次序翻转对数'),text('Tie changes','并列变化对数')],
      modes.map(v => [modeName(v.mode),v.leaders.join(' / '),v.leaderChanged ? text('Yes','是') : text('No','否'),
        v.flips.filter(f => f.kind === 'reversed').length,v.flips.filter(f => f.kind !== 'reversed').length]));
    if (detailed) {
      const relation = d => d > 0 ? '>' : d < 0 ? '<' : '=';
      add(text('Changed pairs','名次变化的方案对'),
        text('Compare accuracy before rounding. Each row is relative to the initial weighting.',
          '按未舍入的准确率判断，每行均对比初始权重。'),
        [arm + ' A',arm + ' B',modeName(modes[0].mode),text('Alternative','对比口径'),text('A vs B','调整后 A 与 B')],
        modes.flatMap(v => v.flips.map(f => [f.a,f.b,relation(f.before),modeName(v.mode),relation(f.after)])));
    }
  }
  const ref = data.pairedVersions ? text('the base version','对照版本') : text('uncompressed','未压缩基线');
  add(text('Severe quality losses','严重退化与尾部表现'),
    text('Compared with ', '对比') + ref + text('. Thresholds count tasks losing at least the stated pp after trial averaging. Perfect-to-zero uses perfect references only. Tail cells show mean change in pp (n).',
      '。按同题试次均分计算下降至少指定百分点的任务比例。满分归零仅以对照满分任务为分母。尾部列为平均变化 pp（题数）。'),
    [arm,'≥20 pp','≥50 pp','≥80 pp',text('Perfect → zero','满分归零'),text('Zero → perfect','零分到满分'),
      text('Worst 5%','最差 5%'),text('Worst 10%','最差 10%')],
    data.risks.filter(shown).map(r => [label(r.arm),...r.thresholds.map(fraction),fraction(r.perfectToZero),
      fraction(r.zeroToPerfect),tail(r.worst5),tail(r.worst10)]));
  if (data.repeated) add(text('Loss in any trial','任一试次出现退化'),
    text('Counts each task once if any matched trial reaches the threshold. Includes single-trial tasks. More trials create more chances to observe a loss.',
      '任一配对试次达到阈值就计入该任务，每题最多一次。分母包含单次任务，试次越多越容易观察到退化。'),
    [arm,'≥20 pp','≥50 pp','≥80 pp'],data.risks.filter(shown).map(r => [label(r.arm),...r.thresholds.map(t => fraction(t.anyTrial))]));
  if (data.pairedVersions) add(text('Losses of at least 20 pp in any trial','至少一次下降 20 个百分点的任务'),
    text('Task means alongside the worst paired trial. A scored candidate failure contributes zero.',
      '同时列出任务均分和最差配对试次。候选的可计分失败按零分计算。'),
    [text('Suite','题库'),text('Trials','试次'),text('Base %','对照 %'),text('Candidate %','候选 %'),
      text('Mean change pp','平均变化 pp'),text('Worst change pp','最差变化 pp'),text('Failed','最差试次失败'),text('Worst record','最差试次题号')],
    data.risks.flatMap(r => (r.losses ?? []).map(c => [c.benchId,c.records,fmt(c.basePct),fmt(c.candidatePct),
      fmt(c.deltaPp),fmt(c.worstDeltaPp),c.failed ? text('Yes','是') : text('No','否'),c.worstRecord])));
  const cap = { memory:'记忆', precision:'精确召回', instruction:'指令遵循', fidelity:'保真度', coding:'编程', policy:'工具与策略' };
  if (paper) add(text('Quality by capability','分能力任务质量'),text('Each source has equal weight within a capability.', '同一能力内各题库等权。'),
    [arm,text('Capability','能力'),text('Suites','题库'),text('Tasks','任务'),text('Reference %','基线 %'),text('Accuracy %','准确率 %')],
    data.byCategory.flatMap(c => c.scores.filter(shown).map(s =>
      [s.arm,zh ? cap[c.id] : c.id,c.benchmarks.join(', '),c.tasks,fmt(c.benchmarkReferencePct),fmt(s.benchmarkAccuracyPct)])));
  add(text('Capability deltas','各能力的准确率变化'),
    text('Accuracy change in pp against ', '相对') + ref + text('. A direction change includes gaining or losing a tie.', '的准确率差（pp）。方向变化包含形成或解除并列。'),
    [arm,text('Capability','能力'),text('Suites','题库'),text('Records / tasks','题次 / 任务'),modeName('record'),modeName('task'),modeName('benchmark'),text('Changed','方向变化')],
    detailed || data.pairedVersions ? data.byCategory.flatMap(c => c.scores.filter(shown).map(s => [
      label(s.arm),zh ? cap[c.id] : c.id,c.benchmarks.join(', '),c.records + ' / ' + c.tasks,fmt(s.recordDeltaPp),
      fmt(s.taskDeltaPp),fmt(s.benchmarkDeltaPp),s.directionChanged ? text('Yes','是') : text('No','否')])) : []);
  if (detailed) add(text('Benchmark evidence','分题库明细'),
    text('Task means after trial averaging. Counts refer to this paired cohort.', '按同题试次均分后计算。题数仅含当前配对样本。'),
    [arm,text('Suite','题库'),text('Records / tasks','题次 / 任务'),text('Reference %','对照 %'),text('Accuracy %','准确率 %'),text('Change pp','变化 pp')],
    data.byBenchmark.flatMap(b => b.scores.filter(shown).map(s => [label(s.arm),b.id,b.records + ' / ' + b.tasks,
      fmt(b.referencePct),fmt(s.accuracyPct),fmt(s.deltaPp)])));
  return tables;
}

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
  tables.push(...qualityViewTables(analysis.qualityViews, zh, visible, Boolean(analysis.paperBoard), analysis.paperBoard));
  add(zh ? '公开题适配与压缩触发覆盖' : 'Adapted public tasks and trigger coverage',
    zh ? '分数仅供本环境对照。B15 使用上游 v0.1 验证器复算宿主快照，原预算为 32768，预留 2048。B16 使用选项判分和窗口估算，native 整篇输入，replay 分段回放。失败计零，未决不计分。仅触发子集的题目可能不同。' :
      'Local comparison only. B15 verifies host snapshots with the upstream v0.1 grader (source window 32768, reserve 2048). B16 uses exact choices and estimated wire tokens for whole documents (native) or chunks (replay). Failures score zero. Unresolved rows are excluded. Triggered subsets may differ.',
    zh ? ['题库','方案','模式','窗口 / 预留','完成 / 失败 / 未决','得分 %','触发 / 未触发 / 未知','触发得分 % (n)','超窗','快照核验题数','选项无效'] :
      ['Suite','Arm','Mode','Window / reserve','Done / failed / unresolved','Score %','Triggered / no / unknown','Triggered % (n)','Overflow','Verified tasks','Invalid choices'],
    (analysis.externalCoverage ?? []).filter(r => r.arm === 'uncompressed' || visible.has(r.arm)).map(r => [r.benchId,r.arm,r.mode ?? '—',
      [r.window ?? '—',r.reserve ?? '—'].join('/'),[r.completed,r.failed,r.unresolved].join('/'),num(r.accuracyPct),
      [r.triggered,r.notTriggered,r.unknown].join('/'),num(r.triggeredAccuracyPct)+' ('+r.triggeredScored+')',
      r.overflow,r.benchId === 'B15' ? r.verified : '—',r.benchId === 'B16' ? r.invalidChoices : '—']));
  const timingRows = rows.filter(r => r.diagnostics?.timings);
  const observed = rows.filter(r => r.diagnostics?.continuity);
  add(zh ? 'B04 同题跨代追踪' : 'B04 repeated first question',
    zh ? '仅在实际压缩后复问第一阶段原题。探针答案不写回会话，单列费用计入总账。各代可能对应不同任务子集。' :
      'The unchanged first question is probed after actual compaction. Detached answers stay out of history. Probe usage enters total cost. Cohorts can differ by depth.',
    [armLabel, zh ? '实际代次' : 'Depth', zh ? '到达 / 任务' : 'Reached / tasks', zh ? '已测' : 'Probed',
      zh ? '答对 / 检查' : 'Correct / checks', zh ? '准确率 %' : 'Accuracy %',
      zh ? '同题较首代差 pp (n)' : 'Paired Δ vs first pp (n)', zh ? '由对转错 / 由错转对' : 'Lost / regained'],
    observed.flatMap(r => r.diagnostics.continuity.repeated.map(p => [r.armName, p.generation, p.reached + '/' + p.tasks,
      p.probed, p.passed + '/' + p.checks, num(p.accuracyPct),
      p.vsFirst.tasks ? num(p.vsFirst.meanDeltaPp) + ' (' + p.vsFirst.tasks + ')' : '—',
      p.vsFirst.tasks ? p.vsFirst.lost + '/' + p.vsFirst.regained : '—'])));
  add(zh ? 'B04 原文证据与回查' : 'B04 source evidence and lookup',
    zh ? '只对正确答案归因。摘要需显式标记。输入量仅合计首步及回查后下一请求均有实报的探针，包含中间消息。' :
      'Only correct answers receive attribution. Summaries require explicit metadata. Input totals pair the initial request with the first request after lookup, including intervening messages.',
    [armLabel, zh ? '原文保留' : 'Retained', zh ? '摘要' : 'Summary', zh ? '其他可见' : 'Other visible',
      zh ? '回查恢复' : 'Retrieved', zh ? '答对未核验' : 'Unverified', zh ? '错误' : 'Incorrect',
      zh ? '首步 / 回查后输入 (n)' : 'Initial / next input (n)'],
    observed.filter(r => r.diagnostics.continuity.evidence.probes).map(r => {
      const { evidence: e, recall: f } = r.diagnostics.continuity;
      return [r.armName, e.retained, e.summary, e.otherVisible, e.retrieved, e.correctUnverified, e.incorrect,
        f.measured ? f.initialInput + '/' + f.afterRecallInput + ' (' + f.measured + ')' : '—'];
    }));
  add(zh ? 'B10 工单首步与重复动作' : 'B10 first actions and repeats',
    zh ? '首个业务调用与上游首个参考动作及参数严格比对。合法顺序可能多样。重复计数只作诊断，不能证明副作用或无效循环。' :
      'Compare the first domain call to the first upstream reference and arguments. Other orders may be valid. Repeats alone cannot prove side effects or a loop.',
    [armLabel, zh ? '工单' : 'Tickets', zh ? '首步匹配 / 有参照' : 'Matched / eligible',
      zh ? '压后匹配 / 有参照' : 'Post-compaction matched / eligible',
      zh ? '超出参考次数' : 'Excess matches', zh ? '连续同参同结果' : 'Unchanged repeats', zh ? '调用报错' : 'Errors'],
    observed.filter(r => r.diagnostics.continuity.actions.tickets).map(r => {
      const a = r.diagnostics.continuity.actions;
      return [r.armName, a.tickets, a.matched + '/' + a.eligible, a.postMatched + '/' + a.postEligible,
        a.excessMatches, a.unchangedRepeats, a.errors];
    }));
  add(zh ? '工具消息完整性' : 'Tool message integrity',
    zh ? '在模型调用前观察框架可见的消息。前三类异常按受影响的步骤计数，同一问题可能延续多步。宿主更早的修复不可见。' :
      'Observed on the projected messages before model calls. The first three issues count affected steps and may persist. Earlier host repairs are invisible.',
    [armLabel, zh ? '步骤' : 'Steps', zh ? '工具组未闭合' : 'Open groups', zh ? '孤立结果' : 'Orphan results',
      zh ? '调用 ID 重复或缺失' : 'Duplicate or missing IDs', zh ? '连续同参同结果' : 'Unchanged repeats', zh ? '调用报错' : 'Tool errors'],
    rows.filter(r => r.diagnostics?.surfaceHealth).map(r => {
      const h = r.diagnostics.surfaceHealth;
      return [r.armName, h.steps, h.openGroups, h.orphanResults, h.duplicateIds, h.unchangedRepeats, h.toolErrors];
    }));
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
