import { qualityViewTables } from './comparison-tables.mjs';
import { regressionStyle, regressionView } from './regression-view.mjs';

const display = v => v == null ? '—' : Array.isArray(v) ? v.map(display).join(' / ') || '—'
  : typeof v === 'object' ? JSON.stringify(v) : String(v);
const escape = v => display(v).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
const cell = v => escape(v).replace(/[\\|*_\x60[\]]/g, '\\$&').replace(/\s+/g, ' ');

function sections(result, zh) {
  const text = (en, cn) => zh ? cn : en;
  const titles = {
    analysis: text('Task quality and ranking stability', '任务质量与排名稳定性'),
    comparison: text('Paired regression review', '同题版本回归'),
    series: text('Repeated runs', '多次运行的一致性'),
    audit: text('Public dataset exposure', '公开题库曝光审计'),
    split: text('Frozen public data split', '公开题库冻结分组'),
    paper: text('Mixed public benchmark paper', '公开题库混编试卷'),
    'source-audit': text('External dataset review', '外部题库接入审计'),
    'trace-replay': text('Offline compaction trace replay','离线压缩轨迹回放'),
  };
  const parts = [];
  let part;
  const section = (title, model = null) => { part = { title, model, lines: [], tables: [] }; parts.push(part); };
  const note = s => part.lines.push(s);
  const table = (title, labels, rows) => {
    if (rows.length) part.tables.push({ title, labels: labels.split('|'), rows });
  };
  section(titles[result.kind]);
  note(text('Offline evidence only. A dash indicates missing or inapplicable evidence.',
    '只分析离线记录。横线表示数据缺失或该项不适用。'));
  if (result.kind === 'trace-replay') {
    note(text('Fixed responses only. No task scores, provider cache measurements or billing. Token counts are local estimates.',
      '仅用固定响应检查压缩过程。没有任务质量分、服务端缓存实测或费用。所有 token 均为本地估算。'));
    note('SHA-256  '+result.inputSha256);
    const p = result.plan;
    note(text('Window / reserve / trigger / retention target','窗口 / 预留 / 触发 / 保留目标')+'  '+
      display([p.window,p.reserve,p.threshold,p.retainedTarget]));
    table(text('Arm summary','方案汇总'),text('Arm|Compactions|Repeated without input|Requests|Duplicate requests|Mount ms|CPU ms|Scratch Δ bytes|Idle RSS bytes|Idle CPU ms|Idle requests',
      '方案|压缩次数|无新增输入再压|请求数|重复请求|挂载 ms|CPU ms|临时目录变化字节|空闲 RSS 字节|空闲 CPU ms|空闲请求'),
      result.runs.map(r => [r.arm,r.generations,r.checks.filter(c => c.repeatedWithoutInput).length,r.requests.length,
        r.requests.filter(q => q.repeat).length,r.resources.mount?.ms,r.resources.episode.cpuMs,r.resources.scratchDeltaBytes,
        r.idle?.rssBytes,r.idle?.cpuMs,r.idle?.requests]));
    for (const r of result.runs) {
      section(r.arm);
      note(text('Selection uses matching prefix and suffix messages. Changed spans may contain messages retained internally. Tool counts are open groups, orphan results and duplicate IDs.',
        '按相同前缀和后缀定位变化范围，范围内仍可能有部分原文保留。工具组依次统计未闭合组、孤立结果与重复编号。'));
      const groups = v => [v.openGroups,v.orphanResults,v.duplicateIds];
      table(text('Pressure checks','压力检查'),text('Event|Trigger|Position|Generation|Before / after|Prefix tokens|Prefix / suffix messages|Changed before / after|Tools before|Tools after|Over budget|Requests|Check ms|Remount ms',
        '序号|触发方式|位置|代次|压前 / 压后|前缀 token|前缀 / 后缀消息|变化前 / 后条数|压前工具组|压后工具组|超窗|请求|检查 ms|重新挂载 ms'),
        r.checks.map(c => { const s = c.selection;
          return [c.event,c.trigger,s.position,c.generation,[c.beforeTokens,c.afterTokens],s.estimatedPrefixTokens,
            [s.prefixMessages,s.suffixMessages],[s.changedBefore,s.changedAfter],groups(s.beforeGroups),groups(s.afterGroups),
            Number(c.overBudget),c.requestCount,c.local.ms,c.remountMs]; }));
      table(text('Fixed-response requests','固定响应请求'),text('Request|Messages|Input estimate|Output limit|Repeated',
        '请求|消息数|输入估算|输出上限|重复'),r.requests.map((q,i) => [i+1,q.messages,q.estimatedTokens,q.maxTokens,Number(q.repeat)]));
    }
  }
  if (result.kind === 'source-audit') {
    const t = result.totals;
    note([result.dataset, result.release, result.license, result.split, 'n=' + t.tasks].filter(Boolean).join(' · '));
    note(text('Pinned dataset revision ', '锁定数据版本 ') + result.revision);
    note(text('Source inspection only. No leaderboard scores, measured triggers or usage.', '仅检查题源，未计入榜单。没有实测压缩触发或模型用量。'));
    if (result.families) {
      note(text('Budget / reply reserve / usable tokens', '窗口 / 回复预留 / 可用 token') + '  ' +
        display([t.budget,t.reserve,t.usable]) + ' · ' + t.tokenEncoding);
      note(text('Operations / tasks over usable input / tasks over total budget', '操作数 / 累计输入超可用量题数 / 超完整窗口题数') +
        '  ' + display([t.operations,t.overUsable,t.overBudget]));
      note(text('Pressure uses cumulative upstream input. Scoring requires the v0.1 host verifier and snapshots.',
        '压力按上游累计输入统计。正式评分需要 v0.1 宿主验证器和逐轮快照。'));
      note(text('Family and seed are grouping hints. Shared operation bodies may be common short instructions.',
        '题型与种子只提供分组线索。跨种子重复的操作正文可能来自共用短指令。'));
      table(text('Streams and overlap','任务流与重叠'), text('Family|Tasks|Over usable|Over budget|Distinct streams|Seeds|Distinct first bodies|Distinct bodies|Bodies shared across seeds',
        '题型|任务|超可用量|超完整窗口|不同任务流|种子|不同首段正文|不同操作正文|跨种子共用正文'),
        result.families.map(f => [f.family,f.tasks,f.overUsable,f.overBudget,f.uniqueStreams,f.seedBlocks,f.uniqueFirstBodies,f.distinctBodies,f.crossSeedBodies]));
      table(text('Pressure by upstream level','按上游档位查看压力'), text('Family|Level|Tasks|Operations|Input token range|Over usable|Over budget',
        '题型|档位|任务|操作|输入 token 最小 / 最大|超可用量|超完整窗口'),result.families.flatMap(f =>
        f.levels.map(l => [f.family,l.level,l.tasks,l.operations,l.streamedTokens,l.overUsable,l.overBudget])));
    } else {
      note(text('Distinct contexts / after whitespace normalization', '原始上下文去重后 / 归一空白后') + '  ' + display([t.contexts,t.normalizedContexts]));
      note(text('Length labels come from the source. UTF-8 bytes do not measure model tokens. Shared excerpts may remain undetected.',
        '长度档沿用题库标签。UTF-8 字节数无法换算实际模型用量。仅部分重叠的文档可能未识别。'));
      table(text('Source domains','上游领域'),text('Domain|Tasks|Contexts|Whitespace normalized|Hard|Short|Medium|Long|Context byte range',
        '领域|题数|原文数|归一后|困难|短|中|长|上下文字节最小 / 最大'),result.domains.map(d =>
        [d.domain,d.tasks,d.contexts,d.normalizedContexts,d.hard,d.lengths.short,d.lengths.medium,d.lengths.long,d.contextBytes]));
    }
    table(text('Verified files','已校验文件'),text('File|Rows|Bytes|SHA-256','文件|行数|字节|SHA-256'),
      result.files.map(f => [f.name,f.rows,f.bytes,f.sha256]));
    note('SHA-256  ' + result.checksum);
  }
  const papers = result.kind === 'paper' ? [result] : result.evidence?.map(e => e.paperIdentity)
    ?? [result.paperIdentity ?? result.integrity?.paperIdentity];
  papers.forEach((p,i) => {
    if (!p) return;
    note([papers.length > 1 ? '#' + (i+1) : '', p.board, p.round && text('Round ', '轮次 ') + p.round, p.partition,
      'seed ' + p.seed, 'SHA-256 ' + p.checksum].filter(Boolean).join(' · '));
  });
  if (result.kind === 'paper') {
    const p = result;
    note(text('Requested / selected / independent groups available', '目标题数 / 入选题数 / 可用独立素材组') + '  ' +
      display([p.size,p.tasks.length,p.capacity]));
    if (p.shortfall) note(text('Blocked. Missing groups ', '素材组不足，禁止执行。缺口 ') + p.shortfall);
    note(text('One task per material group. A visit above one means the rolling series has used the group before.',
      '每组素材只取一道题。轮换次数大于 1 表示该组已在此前轮次入选。') + ' ' +
      text('Reused groups ', '重复素材组数 ') + p.tasks.filter(t => t.visit > 1).length);
    note(text('At split time, seen task / seen material only / no recorded exposure', '冻结分区时已见原题 / 仅见同源素材 / 未记录曝光') + '  ' +
      display(['direct','same-material','not-observed'].map(k => p.tasks.filter(t => t.exposure === k).length)));
    note(text('Length uses within-source byte bands unless noted. Difficulty uses available upstream labels.',
      '默认按各题库的输入字节数划分长短档。难度沿用上游标签，未标注时保留 unknown。'));
    if (p.sources.B15 || p.sources.B16) note(text(
      'B15 uses family/level and cumulative operation tokens (up to 30720, up to 32768, above 32768). B16 uses the original difficulty and length labels.',
      'B15 按题型和级别分层，以 30720、32768 为累计操作 token 分界。B16 沿用原难度和长度标签。'));
    note('split SHA-256  ' + p.splitChecksum);
    if (p.excludedPaper) note(text('Excluded fixed paper', '已排除固定卷同源素材') + '  ' + p.excludedPaper);
    table(text('Capability coverage', '能力覆盖'), text('Capability|Sources|Groups|Selected','能力|题库|可用组|入选'),
      p.coverage.map(c => [c.category,c.suites,c.capacity,c.selected]));
    table(text('Source allocation', '各题库分配'), text('Suite|Origin|Eligible|Unknown source excluded|Fixed overlap excluded|Groups|After deduplication|Selected',
      '题库|来源|候选题|排除来源不明|排除固定卷同源题|原始组|跨库去重后|入选'), Object.entries(p.sources).map(([id,s]) =>
      [id,s.origin,s.eligible,s.unknownSource,s.excludedTasks,s.groups,s.capacity,s.selected]));
    table(text('Selected tasks','入选清单'),text('Suite|Task|Material group|Exposure|Upstream difficulty|Length|Input bytes|Stream tokens|Visit',
      '题库|题号|素材组|历史曝光|上游难度|长度档|输入字节|累计操作 token|轮换次数'),p.tasks.map(t =>
      [t.benchId,t.id,t.group.slice(0,12),t.exposure,t.difficulty,t.lengthBand,t.inputBytes,t.streamedTokens,t.visit]));
  }
  if (result.integrity || result.compatibility) note(text('Task spend excludes judge calls. Only priced pairs contribute to savings.',
    '任务费用不含评委调用。净节省只统计双方都能定价的同题。'));
  const ledgers = (result.evidence ?? [result.integrity]).map(s => s?.ledger);
  if (ledgers.some(Boolean)) table(text('Whole run ledger including other arms and judges', '整场账本，含其他方案及评委'),
    text('Run|Requests|Known USD|Judge USD|Unpriced|Missing usage|Cache reported|Retries|Uncertain USD',
      '来源|请求数|已知美元|评委美元|未定价|缺用量|有缓存实报|重试|不确定金额'),
    ledgers.map((r,i) => [i+1,r?.totalRequests,r?.globalUsd,r?.judgeUsd,r?.unpricedRequests,r?.missingUsage,r?.cacheReported,r?.retries,r?.uncertainUsd]));
  if (result.counts) {
    const h = result.history;
    note(text('Existing sources only. A shared source seen in a plan, result or curated selection stays in development. Other exposure is unknown.',
      '只用现有公开素材。历史计划、结果或既有选题涉及的同源任务归入开发集。无法判断扫描范围之外的曝光。'));
    note(text('Scanned archives / plans / rows / malformed', '已扫描目录 / 计划 / 记录 / 损坏记录') + '  ' +
      display([h.archives, h.plans, h.rows, h.malformed]) + ' · seed ' + result.seed);
    if (!h.historyAvailable || h.malformed) note(text('History incomplete. Holdout blocked.', '历史不完整，禁止使用留出集。'));
    table(text('Tasks and material groups', '题数与素材组'), text('Suite|Tasks|Groups|Seen IDs|Restricted|Unknown source|Dev n / groups|Validation|Holdout',
      '题库|题数|素材组|已见题号|限开发题|来源未知|开发 题 / 组|验证 题 / 组|留出 题 / 组'), result.counts.map(c =>
      [c.benchId,c.tasks,c.groups,c.exposed,c.restricted,c.unknownSource,...[c.development,c.validation,c.holdout].map(d => [d.tasks,d.groups])]));
    table(text('Skipped', '未纳入'), text('Suite|Reason', '题库|原因'), result.skipped.map(r => [r.benchId,r.reason]));
    note('SHA-256  ' + (result.checksum ?? result.splitChecksum));
  }
  if (result.integrity) {
    const i = result.integrity;
    note(i.material.source + ' · ' + text('Source IDs mapped / inferred', '素材来源已映射 / 题号推断') + '  ' +
      display([i.material.mapped, i.material.inferred]));
    note([i.source, i.fingerprint, text('Malformed / excluded', '损坏 / 排除') + '  ' + display([i.malformed,i.excluded]),
      i.depthProbes ? 'depth-probes' : '', i.noRecall ? 'no-recall' : ''].filter(Boolean).join(' · '));
    note(text('Retention uses completed references. Failed attempts score zero. Resampling groups shared material within each benchmark. Single-group strata stay fixed in every draw.',
      '保持率使用未压缩基线完成的同题，确定失败计零。按题库分层，同源素材成组抽样。只有一个素材组的题库在每次抽样中保持不变。'));
    if (result.models.length > 1) table(text('Across models', '跨模型表现'), text('Arm|Models|Mean retention %|Worst %|Range pp',
      '方案|模型数|平均保持率 %|最低 %|极差 pp'),result.crossModel.map(r => [r.arm,r.models,r.meanPct,r.worstPct,r.rangePp]));
  }
  if (result.compatibility) {
    const c = result.compatibility;
    note(result.baseArm + ' → ' + result.candidateArm + ' · ' + c.level + ' · ' + text('Margin', '质量容差') + '  ' + display(result.marginPp) + ' pp');
    if (c.mismatches.length) note(text('Conflicts', '冲突') + '  ' + display(c.mismatches));
    if (c.unknown.length) note(text('Unverified', '未核实') + '  ' + display(c.unknown));
    note(text('Quality deltas are candidate minus base. USD savings are base minus candidate. Only matched controls and a 95% interval inside the declared margin pass the quality gate.',
      '质量差为候选减对照，节省费用为对照减候选。仅当条件匹配且 95% 区间完全落入事先指定的容差，才通过质量门槛。'));
    if (result.crossModel) note(text('Across models, mean / worst change in pp', '跨模型平均 / 最差变化 pp') + '  ' +
      display([result.crossModel.meanPp,result.crossModel.worstPp]));
  }
  if (result.kind === 'series') note(text('Seeds sample tasks. Repeats use separate runs. Judge disagreement requires identical recorded judge inputs.',
    'seed 控制选题。重复运行各自独立保存。评委分歧仅计入完整评判输入指纹一致的记录。'));
  if (result.externalUnverified) note(text('External environment is unverified.', '外部运行环境缺少核验记录。'));
  for (const m of result.models ?? []) {
    section(m.model, m.model);
    if (result.kind === 'comparison') part.regression = regressionView(m,result,zh,escape);
    for (const t of qualityViewTables(m.qualityViews, zh, null, true, m.paperBoard)) {
      part.tables.push({ title: t.title, note: t.note, labels: t.columns, rows: t.values });
    }
    if (m.taskStability?.pairs.length) {
      const t = m.taskStability;
      table(text('Paired task quality after trial averaging','合并试次后的同题质量差'),
        text('Arm|Reference|Tasks / groups|Win / tie / loss|Accuracy pp|Retention pp|95% interval',
          '方案|对照|任务 / 组|胜 / 平 / 负|准确率差 pp|保持率差 pp|95% 区间'),
        t.pairs.map(p => [p.arm,p.reference,[t.tasks,t.blocks],[p.wins,p.ties,p.losses],p.accuracyDeltaPp,p.retentionDeltaPp,p.retentionCi95Pp]));
    }
    if (m.stability) {
      const s = m.stability, x = m.sensitivity;
      note(text('Ranked tasks / groups', '参与排名题次 / 素材组') + '  ' + display([s.tasks, s.blocks]) + ' · ' + s.validDraws + ' / ' + s.requestedDraws +
        ' · seed ' + s.seed + ' · ' + m.weighting.mode + (s.unavailable ? ' · ' + s.unavailable : ''));
      if (m.weighting.mode === 'custom') note(display(m.weighting.weights));
      const fixed = Object.keys(s.strata).filter(b => s.strata[b].blocks === 1);
      if (fixed.length) note(text('Fixed strata', '无法估计库内抽样波动的题库') + '  ' + display(fixed));
      if (m.excluded.length) note(text('Outside ranking', '未参与排名') + '  ' + display(m.excluded));
      if (x) {
        const flips = x.omissions.filter(o => o.changed);
        note(text('Benchmark omissions changing the leader', '移除后榜首变化的题库') + '  ' + display(flips.filter(o => o.kind === 'benchmark').map(o => o.benchId)));
        table(text('Weight and source checks', '权重与题源敏感度'), text('Scope|Leaders|Gap pp','范围|第一名|前两名差 pp'),
          [['selected',x.full],['official',x.official],['equal-benchmark',x.equalBenchmark]].map(([k,v]) => [k,v?.leaders,v?.gapPp]));
      }
      table(text('Quality stability', '质量稳定性'),text('Arm|Retention %|First share %|95% rank','方案|保持率 %|第一名份额 %|95% 名次范围'),
        s.ranks.map(r => [r.arm,r.retentionPct,r.firstSharePct,r.rank95]));
      table(text('Coverage and raw accuracy', '覆盖与原始准确率'),text('Arm|Expected|Scored|Missing|Failures|Overflow|Triggered|No trigger|Unknown|All %|Hit %|Common n|Common %|History n|History %',
        '方案|预计|计分|缺失|失败|溢出|触发|未触发|未知|全部 %|触发 %|共同触发 n|共同 %|依赖历史 n|历史 %'),
        m.coverage.map(r => [r.arm,r.expected,r.scored,r.missing,r.failures,r.overflow,r.triggered,r.untriggered,r.unknownTrigger,r.accuracyPct,r.triggeredPct,r.commonTriggered,r.commonTriggeredPct,r.historySensitive,r.historySensitivePct]));
      table(text('Paired quality by record', '原口径同题质量差（按题次）'),text('Arm|Reference|Win / tie / loss|Accuracy pp|Retention pp|95% interval',
        '方案|对照|胜 / 平 / 负|准确率差 pp|保持率差 pp|95% 区间'),s.pairs.map(p => [p.arm,p.reference,[p.wins,p.ties,p.losses],p.accuracyDeltaPp,p.retentionDeltaPp,p.retentionCi95Pp]));
      if (x) table(text('Omit one benchmark or source', '逐项移除后的排名'), text('Unit|Suite|Example ID|Removed|Leaders|Gap pp|Changed',
        '移除单位|题库|代表题号|移除数|第一名|前两名差 pp|换榜首'),x.omissions.map(o => [o.kind,o.benchId,o.taskId,o.count,o.leaders,o.gapPp,o.changed]));
      table(text('Task discrimination', '逐题区分度'),text('Suite|Task|Flags|Scored|Triggered|Unknown|Failures|Base %|Head drop %|History gap pp|Spread pp|Variance',
        '题库|题号|标记|计分方案|触发|未知|失败|基线 %|丢弃历史 %|历史差 pp|极差 pp|方差'),
        m.tasks.map(t => [t.benchId,t.taskId,t.flags,t.scored,t.triggered,t.unknownTrigger,t.failures,t.baselinePct,t.headDropPct,t.historyGapPp,t.spreadPp,t.variance]));
      table(text('Cost across scored attempts', '计分任务费用'),text('Arm|Priced|Scored|Perfect|USD per perfect task','方案|可定价|计分|满分题|每满分题美元'),
        m.coverage.map(r => [r.arm,r.priced,r.scored,r.perfect,r.usdPerPerfect]));
    }
    if (m.quality) {
      if (m.engineering) note(m.engineering.qualityGate ?
        text('The paired quality interval meets the declared margin.', '配对质量差区间符合预设容差。') :
        text('The quality gate is not met. Engineering results are descriptive.', '尚未通过质量门槛，工程指标仅供参考。'));
      if (m.quality.fixedStrata?.length) note(text('Fixed strata', '无法估计库内抽样波动的题库') + '  ' + display(m.quality.fixedStrata));
      table(text('Paired accuracy by task', '配对准确率（任务等权）'),text('Scope|Records|Tasks|Groups|Delta pp|95% interval','范围|题次|任务|组数|差值 pp|95% 区间'),
        [['all',m.quality],['completed',m.bothCompleted],['triggered',m.bothTriggered]].filter(([,v]) => v).map(([k,v]) => [k,v.records,v.tasks,v.groups,v.deltaPp,v.ci95Pp]));
      table(text('Outcome counts', '结果统计'),text('Status|Base|Candidate','状态|对照|候选'),
        ['failures','overflows','untriggered','unknownTrigger'].map(k => [k,...m[k]]));
      if (m.engineering) {
        const e = m.engineering;
        table(text('Paired measurements by record', '同题观测值（按题次）'),text('Measure|Pairs|Base mean|Candidate mean|Mean change|Base P50 / P95|Candidate P50 / P95',
          '指标|配对数|对照均值|候选均值|平均变化|对照 P50 / P95|候选 P50 / P95'),
          [['firstActionPct',e.firstActionPct],...e.depth.map(d => ['depth ' + d.depth + ' %', d]),
            ...['compressionRatio','inputTokens','foregroundMs','compactionMs','endToEndMs'].map(k => [k,e[k]])].map(([k,v]) =>
            [k,v.delta.n,v.base.mean,v.candidate.mean,v.delta.mean,[v.base.p50,v.base.p95],[v.candidate.p50,v.candidate.p95]]));
        const c = m.cost;
        table(text('Paired provider cache evidence', '配对缓存实报'),text('Measure|Pairs|Base mean|Candidate mean|Mean change',
          '指标|配对数|对照均值|候选均值|平均变化'),Object.entries(c.cache).map(([k,v]) => [k,v.delta.n,v.base.mean,v.candidate.mean,v.delta.mean]));
        table(text('Cost in USD', '费用（美元）'),text('Cohort|Priced pairs|Base|Candidate|Net savings|Read credit delta',
          '范围|可定价配对|对照|候选|净节省|缓存读取优惠差'),[['scored',c.scored],['completed',c.completed],...c.fixed.map(f => [f.turn,f])]
          .map(([k,v]) => [k,v.n,v.referenceUsd,v.armUsd,v.netSavingsUsd,v.readCreditDeltaUsd]));
        table(text('Cost evidence', '费用证据'),text('Pairs|Unpriced|Ledger mismatch|Censored|First positive|Positive through end',
          '配对|缺价|账本不符|观测截断|首次回本|持续回本至结束'),[[c.common,c.unpriced,c.ledgerMismatch,c.censored,c.firstPositive,c.positiveThroughEnd]]);
      }
      if (m.cases.length) {
        const sorted = [...m.cases].sort((a,b) => (a.deltaPp ?? Infinity)-(b.deltaPp ?? Infinity));
        table(text('Case changes', '逐题变化'),text('Suite|Task|Outcome|Before %|After %|Delta pp|Status|Triggered|Overflow',
          '题库|题号|变化|之前 %|之后 %|差值 pp|状态|触发|溢出'),sorted.map(c =>
            [c.benchId,c.taskId,c.change,c.before,c.after,c.deltaPp,c.status,c.triggered,c.overflow]));
        part.tables.unshift({...part.tables.pop(),cases:true});
      }
    }
    if (m.arms) {
      table(text('Across runs', '跨次波动'),text('Arm|Tasks|Mean %|Repeated|Changed|Mean SD pp|Failures|Identical judge groups|Disagreements',
        '方案|题数|均值 %|重复题|变化题|平均标准差 pp|失败|相同评判输入组|分歧组'),
        m.arms.map(a => [a.arm,a.tasks.length,a.meanTaskPct,a.repeated,a.changed,a.meanWithinTaskSdPp,a.failures,a.judgeGroups,a.judgeDisagreements]));
      table(text('Per run', '每次运行'),text('Arm|Run|Seeds|Records|Tasks|By record %|By task %','方案|序号|抽样种子|计分题次|任务|题次等权 %|任务等权 %'),
        m.arms.flatMap(a => a.runs.map(r => [a.arm,r.run,r.seeds,r.scored,r.tasks,r.recordAccuracyPct,r.accuracyPct])));
      table(text('Per task', '逐题波动'),text('Arm|Suite|Task|n|Mean %|SD pp|Range pp','方案|题库|题号|次数|均值 %|标准差 pp|极差 pp'),
        m.arms.flatMap(a => a.tasks.map(t => [a.arm,t.benchId,t.taskId,t.n,t.meanPct,t.sdPp,t.rangePp])));
    }
  }
  return parts;
}

const style = 'body{margin:0;background:#f5f7f9;color:#172f40;font:15px/1.55 system-ui,sans-serif}main,nav{max-width:1250px;margin:auto;padding:1rem 4vw}nav{position:sticky;top:0;background:#133048;display:flex;gap:1rem;z-index:2}input,select{min-width:0;padding:.65rem;border:0;border-radius:.35rem;font:inherit}input{flex:1}h1,h2{letter-spacing:-.02em}h2{padding-top:1rem;color:#08655c}p{overflow-wrap:anywhere}article{margin-bottom:2rem}details{background:white;border:1px solid #dfe5ea;margin:.8rem 0;border-radius:.55rem;overflow:hidden}summary{font-weight:650;cursor:pointer;padding:.8rem}div{overflow:auto;max-height:65vh}table{border-collapse:collapse;width:100%;white-space:nowrap;font-variant-numeric:tabular-nums}th,td{text-align:right;padding:.5rem .9rem;border-bottom:1px solid #e5edf1}th{position:sticky;top:0;background:#e6eff2;cursor:pointer}th:first-child,td:first-child{text-align:left}tr:hover{background:#ecf7f5}small{color:#587082}';
function setupStudy() {
  const q = document.querySelector('input'), m = document.querySelector('select');
  const zh = document.documentElement.lang === 'zh';
  const articles = document.querySelectorAll('article');
  function filter() {
    const query = q.value.toLowerCase().trim();
    for (const a of articles) {
      const {model,suite,outcome} = a.dataset;
      a.hidden = Boolean(model && m.value && model !== m.value);
      if (a.hidden) continue;
      for (const d of a.querySelectorAll('details')) {
        const cases = d.hasAttribute('data-cases');
        let n = 0;
        for (const row of d.querySelectorAll('tbody tr')) {
          row.hidden = !row.textContent.toLowerCase().includes(query) || Boolean(cases &&
            ((suite && row.cells[0].textContent !== suite) ||
            (outcome && outcome !== 'all' && row.cells[2].textContent !== outcome)));
          if (!row.hidden) n++;
        }
        d.hidden = !n;
        d.querySelector('small').textContent = n;
        if (query && n) d.open = true;
        const output = cases && a.querySelector('output');
        if (output) output.textContent = (suite ? suite+' · ' : '')+n+(zh?' 题次':' records');
      }
    }
  }
  m.onchange = q.oninput = filter;
  for (const a of articles) {
    const cases = a.querySelector('[data-cases]');
    if (!cases) continue;
    for (const b of a.querySelectorAll('.regression button')) {
      b.onclick = () => {
        if (b.dataset.suite) a.dataset.suite = a.dataset.suite === b.dataset.suite ? '' : b.dataset.suite;
        if (b.dataset.outcome) a.dataset.outcome = b.dataset.outcome;
        if (b.hasAttribute('data-reset')) {
          a.dataset.suite = '';
          a.dataset.outcome = 'all';
          q.value = '';
        }
        for (const item of a.querySelectorAll('[data-suite],[data-outcome]')) {
          const on = item.dataset.suite ? a.dataset.suite === item.dataset.suite :
            (a.dataset.outcome || 'all') === item.dataset.outcome;
          item.setAttribute('aria-pressed',String(on));
        }
        filter();
        cases.open = true;
        if (!cases.hidden) a.querySelector('.case-controls').scrollIntoView({block:'center'});
      };
    }
  }
  for (const h of document.querySelectorAll('th')) {
    const sort = () => {
      const table = h.closest('table'), b = table.tBodies[0], i = h.cellIndex;
      const k = h.getAttribute('aria-sort') === 'ascending' ? -1 : 1;
      for (const th of table.querySelectorAll('th')) th.removeAttribute('aria-sort');
      h.setAttribute('aria-sort', k === 1 ? 'ascending':'descending');
      Array.from(b.rows).sort((a,c) => {
        const x = a.cells[i].textContent, y = c.cells[i].textContent;
        return k * (Number.isFinite(+x) && Number.isFinite(+y) ? x-y : x.localeCompare(y,undefined,{numeric:true}));
      }).forEach(r => b.append(r));
    };
    h.tabIndex = 0;
    h.onclick = sort;
    h.onkeydown = e => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); sort(); }
    };
  }
  filter();
}

export function renderStudy(result, zh = false) {
  const parts = sections(result, zh);
  const comparison = result.kind === 'comparison';
  const md = [], html = ['<!doctype html><html lang="' + (zh ? 'zh' : 'en') + '"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">',
    '<title>' + parts[0].title + '</title><style>' + style + (comparison ? regressionStyle : '') +
    '</style><nav><select aria-label="Model"><option value="">' + (zh ? '所有模型' : 'All models') + '</option>',
    ...parts.filter(p => p.model).map(p => '<option>' + escape(p.model) + '</option>'),
    '</select><input type="search" aria-label="Filter" placeholder="' + (zh ? '筛选题库、方案、题号或标记' : 'Filter by suite, arm, task or flag') + '"></nav><main>'];
  for (const p of parts) {
    const header = p.model ? 'h2' : 'h1';
    md.push((p.model ? '## ' : '# ') + cell(p.title), '', ...p.lines.map(cell), '');
    html.push('<article data-model="' + escape(p.model ?? '') + '"><' + header + '>' + escape(p.title) + '</' + header + '>',
      ...p.lines.map(l => '<p>' + escape(l) + '</p>'));
    if (p.regression) {
      md.push('**'+cell(p.regression.note)+'**','');
      html.push(p.regression.html);
    }
    for (const { title, labels, rows, note, cases } of p.tables) {
      md.push('### ' + title, '', ...(note ? [cell(note), ''] : []), '| ' + labels.join(' | ') + ' |', '| ' + labels.map(() => '---').join(' | ') + ' |',
        ...rows.map(r => '| ' + r.map(cell).join(' | ') + ' |'), '');
      html.push('<details' + (cases ? ' data-cases' : '') + (!comparison && rows.length <= 25 ? ' open' : '') + '><summary>' + escape(title) + ' · <small>' + rows.length + '</small></summary>',
        note ? '<p>' + escape(note) + '</p>' : '', '<div><table><thead><tr>',
        ...labels.map(l => '<th>' + escape(l) + '</th>'), '</tr></thead><tbody>',
        ...rows.map(r => '<tr>' + r.map(v => '<td>' + escape(v) + '</td>').join('') + '</tr>'), '</tbody></table></div></details>');
    }
    html.push('</article>');
  }
  html.push('</main><script>(' + setupStudy.toString() + ')();</script></html>');
  return { md: md.join('\n'), html: html.join('') };
}
