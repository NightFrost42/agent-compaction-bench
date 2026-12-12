import { assignBlocks } from './material-blocks.mjs';
import { parseChainTaskId } from './dataset-utils.mjs';
import { baseTask } from './quality-views.mjs';
import { isScoredAttempt } from './metrics.mjs';

// A read-only projection of the existing leaderboards. Hiding an arm in the
// browser must never change the comparison cohort, denominator or ranks.
export function decisionSummary(board, comparison, index, benchmarks, weighting) {
  const { qualityViews: views, paperBoard: paper } = comparison;
  const plan = Object.create(null);
  const paired = [];
  let inferred = false;
  for (const row of index.get('uncompressed')?.values() ?? []) {
    const id = row.benchId;
    if (!views || row.status !== 'completed' || !Number.isFinite(row.accuracyPct) ||
        (weighting.mode === 'custom' && !(weighting.weightsByBench[id] > 0))) continue;
    const material = (plan[id] ??= { materialGroups: Object.assign(Object.create(null),
      benchmarks[id]?.samplingMeta?.materialGroups) }).materialGroups;
    const ids = parseChainTaskId(baseTask(id,row.taskId)).subTaskIds;
    if (ids.length === 1 && row.materialGroup) material[ids[0]] ??= row.materialGroup;
    if (ids.some(t => !material[t])) inferred = true;
    paired.push({benchId:id,taskId:row.taskId});
  }
  assignBlocks(paired,plan);
  const groups = new Set(paired.map(r => JSON.stringify([r.benchId,r.studyBlock])));
  const sources = views?.byBenchmark ?? [];
  const rows = board.map(r => {
    const arm = r.armName, d = r.diagnostics;
    const raw = [...(index.get(arm)?.values() ?? [])];
    const risk = views?.risks.find(x => x.arm === arm);
    const drops = sources.flatMap(b => {
      const score = b.scores.find(x => x.arm === arm);
      return Number.isFinite(score?.deltaPp) ? [{benchId:b.id,deltaPp:score.deltaPp,n:b.tasks}] : [];
    }).sort((a,b) => a.deltaPp-b.deltaPp);
    const ranks = views?.views.flatMap(v => v.scores.filter(s => s.arm === arm).map(s => s.rank)) ?? [];
    const score = paper?.scores.find(s => s.arm === arm);
    const status = r.windowIncompatible ? 'window' : r.isBudgetDrift ? 'drift' :
      r.isPartial || r.incompleteEvidence || r.missingTasks || r.unresolvedTasks ? 'partial' :
      paper && !score ? 'paper' : !risk ? 'unpaired' : 'paired';
    const cost = comparison.costs.find(c => c.arm === arm && c.reference === 'uncompressed');
    const complete = !r.isPartial && raw.length > 0 && raw.length === r.expectedTasks && !r.missingTasks &&
      !r.unresolvedTasks && !r.incompleteEvidence && d.successSpend.length > 0 &&
      d.successSpend.every(x => Number.isFinite(x.totalUsd));
    const total = complete ? d.successSpend.reduce((s,x) => s+x.totalUsd,0) : null;
    const perfect = d.successSpend.reduce((s,x) => s+x.successes,0);
    const phasesKnown = complete && !r.wireInterceptMode &&
      raw.every(t => t.taskLedger?.matched && Number.isFinite(t.taskLedger.compactionUsd));
    const session = d.longSession;
    const requests = d.ledger ?? d;
    const trigger = t => typeof t.compactionTriggered === 'boolean' ? t.compactionTriggered :
      Number.isInteger(t.compactionCount) ? t.compactionCount > 0 : null;
    return {
      arm, status, rank:status === 'paired' ? (score?.rank ?? r.rank) : null,
      retentionPct:paper ? score?.retentionPct ?? null : r.pooledAttemptedRetentionPct,
      lostReferencePct:risk?.lostReferencePct ?? null, severe:risk?.thresholds.find(t => t.pp === 20) ?? null,
      weakerSources:drops.length ? drops.filter(b => b.deltaPp < 0).length : null,
      sourceCount:drops.length,
      weakest:drops[0] ?? null, rankRange:ranks.length ? [Math.min(...ranks),Math.max(...ranks)] : null,
      pairedAccuracy:d.pairedQuality, instant:r.weightedGeoMeanR,
      adjusted:session?.recallAdjustedRatio.p50 ?? null, intervalMean:session?.meanIntervalTurns ?? null,
      intervals:session?.completedIntervals.n ?? null, censored:session?.censored ?? null,
      meanCompMs:r.meanCompMs, foregroundP95Ms:d.timings.foregroundWaitMs.p95, endToEndP50Ms:d.endToEndMs.p50,
      inputSavedPct:session?.pairedInput.savedPct ?? null,
      compactionUsd:phasesKnown ? Number(raw.reduce((s,t) => s+t.taskLedger.compactionUsd,0).toFixed(7)) : null,
      totalUsd:total == null ? null : Number(total.toFixed(7)),
      perfect, usdPerPerfect:complete && perfect ? Number((total/perfect).toFixed(7)) : null,
      savingsUsd:cost?.scored.netSavingsUsd ?? null, pricedPairs:cost?.scored.n ?? null, pairs:cost?.common ?? null,
      completedSavingsUsd:cost?.completed.netSavingsUsd ?? null, pricedCompleted:cost?.completed.n ?? null,
      completedPairs:cost?.completedPairs ?? null,
      recovery:d.cacheRecovery.recoveryTurns, recoveryCensored:d.cacheRecovery.censored,
      payback:cost?.positiveThroughEnd ?? null, followup:cost?.fixed[0]?.n ?? 0, cutShort:cost?.censored ?? null,
      expected:r.expectedTasks, observed:raw.length, failed:raw.filter(t => t.status === 'failed' && isScoredAttempt(t)).length,
      overflow:raw.filter(t => t.windowOverflowCount > 0 || t.hardWindowRejectCount > 0 ||
        t.errorCode === 'CONTEXT_LENGTH_EXCEEDED' || t.details?.terminatedBy === 'budget_wall').length,
      missing:r.missingTasks, unresolved:r.unresolvedTasks, triggered:raw.filter(t => trigger(t) === true).length,
      unknownTrigger:raw.filter(t => trigger(t) == null).length,
      requests:requests.requests || null, cacheReported:requests.requests ? requests.cacheReported : null,
      unpriced:requests.requests ? requests.unpricedRequests ?? requests.unpriced : null,
    };
  });
  if (paper) rows.sort((a,b) => (a.rank ?? Infinity)-(b.rank ?? Infinity));
  const [first,second] = rows.filter(r => r.rank != null && r.retentionPct != null);
  const lead = !paper && second && comparison.quality.pairs.find(p => p.arm === first.arm && p.reference === second.arm);
  return { rows, paper:paper?.status ?? null, partition:paper?.partition ?? null,
    leadingPair:lead || null,
    sources:sources.length, publicSources:sources.filter(b => benchmarks[b.id]?.origin !== 'synthetic').length,
    tasks:views?.tasks ?? null, records:views?.records ?? null, groups:paired.length ? groups.size : null,
    inferred:paired.length ? inferred : null, weighting:weighting.mode,
    changedLeader:views && views.views.length > 1 ? views.views.some(v => v.leaderChanged) : null };
}

export function evidenceLine(data, zh) {
  const t = (en,cn) => zh ? cn : en;
  if (!data?.tasks) return t('No common quality cohort. Check baseline and arm coverage.',
    '没有可用于质量对照的共同样本，请检查基线和各方案覆盖。');
  const counts = zh ? [data.tasks+' 个配对任务',data.records+' 题次',data.sources+' 个题库（公开 '+data.publicSources+'）',
    data.groups+' 个素材组'+(data.inferred?'（含推断）':'')] :
    [data.tasks+' paired tasks',data.records+' records',data.sources+' sources ('+data.publicSources+' public)',
      data.groups+' source groups'+(data.inferred?' (includes inferred)':'')];
  if (data.partition) counts.push(t('Split ','分组 ')+data.partition);
  else counts.push(t('Holdout unverified','留出验证未核实'));
  if (data.changedLeader != null && data.rows.filter(r => r.rankRange).length > 1)
    counts.push(data.changedLeader ? t('Leader changes with weights','换权重会改变首位') :
      t('Same leaders across weights','各权重下首位一致'));
  return counts.join(' · ');
}

// Shared by Markdown and the self-contained browser report.
export function decisionTables(data, zh, hidden = new Set()) {
  if (!data) return [];
  const rows = data.rows.filter(r => !hidden.has(r.arm));
  const text = (en,cn) => zh ? cn : en;
  const dash = '—';
  const number = (v,n=2,s='') => Number.isFinite(v) ? v.toFixed(n)+s : dash;
  const pct = v => number(v,2,'%');
  const seconds = v => Number.isFinite(v) ? number(v/1000,2,' s') : dash;
  const money = v => number(v,Math.abs(v)<0.001 && v!==0 ? 7 : 4);
  const delta = v => Number.isFinite(v) ? (v>0?'+':'')+number(v) : dash;
  const pair = (n,d) => d > 0 && Number.isFinite(n) ? n+'/'+d : dash;
  const status = zh ? {window:'窗口不兼容',drift:'预算偏离',partial:'记录不全',paper:'试卷未配齐',unpaired:'无配对'} :
    {window:'Window mismatch',drift:'Budget drift',partial:'Partial',paper:'Incomplete paper',unpaired:'Unpaired'};
  const arm = text('Arm','方案');
  const lead = data.leadingPair;
  const gap = lead && !hidden.has(lead.arm) && !hidden.has(lead.reference)
    ? text(' Top two, retention gap ',' 首两名保持率差 ')+delta(lead.retentionDeltaPp)+' pp'+
      (lead.retentionCi95Pp ? text(' · 95% interval ',' · 95% 区间 ')+'['+lead.retentionCi95Pp.map(v=>number(v)).join(', ')+']'+
        (lead.retentionCi95Pp[0] <= 0 && lead.retentionCi95Pp[1] >= 0 ? text(' includes zero.','，包含零。') : text('.','。'))
        : text(' · 95% interval unavailable.',' · 95% 区间不可用。')) : '';
  const table = (key,title,note,columns,cells) => {
    const values = rows.map(r => cells(r));
    const missing = columns.map((_,i) => key !== 'quality' && values.length && values.every(v => v[i] === dash));
    const absent = columns.filter((_,i) => missing[i]);
    const kept = list => list.filter((_,i) => !missing[i]);
    if (absent.length) note += zh ? ' 当前选择未提供'+absent.join('、')+'。' :
      ' Unavailable for all visible arms — '+absent.join(', ')+'.';
    const indices = kept(columns.map((_,i) => i));
    return {key,title,note,indices,columns:[arm,...kept(columns)],
      values:indices.length ? rows.map((r,i) => [r.arm,...kept(values[i])]) : []};
  };
  return [
    table('quality',text('Task quality','任务质量'),
      text('Loss divides points lost by the uncompressed score total. Gains cannot offset losses. Risk and weakest source use trial-averaged tasks. Ranks span weighting methods.',
        '损失率为逐题损失之和除以未压缩基线总分，其他题的提升不抵消。先合并同题试次，再计算退化与最弱题库。')+gap,
      zh ? ['名次',data.paper ? '混编保持率' : '质量保持率','原有得分损失','下降 ≥20 pp','最弱题库 Δ pp','下降题库','跨权重名次'] :
        ['Rank',data.paper ? 'Paper retention' : 'Retention','Points lost','Drop ≥20 pp','Weakest Δ pp','Sources down','Rank range'],
      r => [r.rank ?? status[r.status] ?? dash,pct(r.retentionPct),pct(r.lostReferencePct),
        r.severe ? pct(r.severe.pct)+' ('+pair(r.severe.n,r.severe.total)+')' : dash,
        r.weakest ? r.weakest.benchId+'  '+delta(r.weakest.deltaPp)+' (n='+r.weakest.n+')' : dash,
        pair(r.weakerSources,r.sourceCount),
        !r.rankRange ? dash : r.rankRange[0] === r.rankRange[1] ? r.rankRange[0] : r.rankRange.join('–')]),
    table('efficiency',text('Compression and latency','压缩效率与速度'),
      text('Instant uses the leaderboard geometric mean. Adjusted is the median after history lookups. Only completed intervals count toward the mean. Latency uses completed tasks.',
        '瞬时倍率沿用主榜几何均值，回查调整倍率取各代中位数。平均续航只含完整间隔，末代单列。等待和耗时取已完成任务。'),
      zh ? ['瞬时倍率','回查调整 P50','平均续航（轮）','完整 / 末代','同题输入节省','平均压缩耗时','前台等待 P95','端到端 P50'] :
        ['Instant','Adjusted P50','Mean turns','Closed / open','Input saved','Mean compaction','Wait P95','End-to-end P50'],
      r => [number(r.instant,2,'×'),number(r.adjusted,2,'×'),number(r.intervalMean,1),
        r.intervals == null ? dash : r.intervals+' / '+r.censored,pct(r.inputSavedPct),seconds(r.meanCompMs),
        seconds(r.foregroundP95Ms),seconds(r.endToEndP50Ms)]),
    table('cost',text('Costs and cache · USD','费用与缓存 · 美元'),
      text('Costs include failed work and retries, excluding judges. Savings use priced pairs vs uncompressed. Recovery shows recovered generations only. Payback requires uninterrupted savings through the end.',
        '费用含失败和重试，评委另计。净省对照未压缩，括号为已计价配对数 / 可比题次。恢复轮数仅统计已恢复代次，持续回本要求此后一直节省至结束。'),
      zh ? ['压缩请求','任务合计','每满分任务','含失败净省','双方完成净省','恢复 P50（轮）','持续回本（轮）'] :
        ['Compaction','Task total','Per perfect task','Incl. failures','Completed savings','Recovery P50','Payback turn'],
      r => [money(r.compactionUsd),money(r.totalUsd),money(r.usdPerPerfect),
        r.pairs ? money(r.savingsUsd)+' ('+pair(r.pricedPairs,r.pairs)+')' : dash,
        r.completedPairs ? money(r.completedSavingsUsd)+' ('+pair(r.pricedCompleted,r.completedPairs)+')' : dash,
        r.recovery.n ? r.recovery.p50+' ('+pair(r.recovery.n,r.recovery.n+r.recoveryCensored)+')' : dash,
        !r.followup ? dash : r.cutShort ? text('Censored','观察截断') :
          r.payback === 'end' ? text('End','结束时') : r.payback ?? text('Not reached','未观察到')]),
    table('coverage',text('Coverage and uncertainty','覆盖与不确定性'),
      text('Counts refer to records. The 95% interval covers the unweighted accuracy change vs uncompressed across all scored pairs, including failures at zero. An em dash means unavailable.',
        '按题次计数。95% 区间对应全部可计分配对的准确率差，题次等权，确定失败计零。横线表示证据不足或不适用。'),
      zh ? ['触发 / 已记录','触发未知','失败 / 溢出','缺失 / 未决','缓存实报 / 请求','未定价请求','准确率 Δ pp [95%]'] :
        ['Triggered / seen','Unknown trigger','Failed / overflow','Missing / pending','Cache / requests','Unpriced','Accuracy Δ pp [95%]'],
      r => [pair(r.triggered,r.observed),r.observed ? r.unknownTrigger : dash,r.observed ? r.failed+' / '+r.overflow : dash,
        r.missing+' / '+r.unresolved,pair(r.cacheReported,r.requests),r.unpriced ?? dash,
        r.pairedAccuracy.tasks ? delta(r.pairedAccuracy.deltaPp)+' ['+(r.pairedAccuracy.ci95Pp?.map(v=>number(v)).join(', ') ?? dash)+'] n='+r.pairedAccuracy.tasks : dash]),
  ];
}
