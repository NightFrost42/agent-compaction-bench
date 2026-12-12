// The comparison engine owns pairing, intervals and compatibility. The plot
// uses its trial-averaged task deltas. Selecting a bar reveals raw records.
export function regressionView(m, result, zh, escape) {
  const t = (en,cn) => zh ? cn : en;
  const q = m.quality;
  if (result.compatibility.level === 'incompatible' || q.interpretation === 'incompatible') {
    const message = t('Incompatible controls. Check the conflicts above before comparing versions.',
      '两次运行的对照条件不兼容。请先核对上方的冲突项，暂不展示版本差值。');
    return {html:'<p class="verdict">'+message+'</p>',note:message};
  }
  if (!Number.isFinite(q.deltaPp)) {
    const message = t('No scored pairs. Check the case list.', '没有可计分的配对，请核对逐题记录。');
    return {html:'<p class="verdict">'+message+'</p>',note:message};
  }
  const signed = n => Number.isFinite(n) ? (n > 0 ? '+' : '') + n.toFixed(2) : '—';
  const labels = {
    'descriptive-only':t('Descriptive only · incomplete evidence','仅作描述 · 核验证据不全'),
    'insufficient-support':t('No interval available','证据不足，无法估计区间'),
    'within-margin':t('Within declared margin','位于预设容差内'),
    improved:t('Improvement supported','有证据支持提升'),
    regressed:t('Regression supported','有证据支持退化'),
    inconclusive:t('Inconclusive','尚无定论'),
  };
  const verdict = labels[q.interpretation] ?? labels['descriptive-only'];
  const points = (m.qualityViews?.byBenchmark ?? []).map(b => ({
    id:b.id,n:b.tasks,delta:b.scores.find(x => x.arm === 'candidate')?.deltaPp,
  })).filter(b => Number.isFinite(b.delta)).sort((a,b) => a.delta-b.delta || a.id.localeCompare(b.id));
  const ci = q.ci95Pp;
  const interval = ci ? '['+ci.map(signed).join(', ')+']' : '—';
  const unit = t(' tasks · ',' 个任务 · ')+q.groups+t(' groups',' 个素材组');
  const label = t('Paired accuracy','同题准确率')+' '+signed(q.deltaPp)+' pp';
  const support = '95% '+t('interval','区间')+' '+interval+' · '+q.tasks+unit;
  const down = m.changes.regressed ?? 0, up = m.changes.improved ?? 0;
  const note = [verdict,label,support,t('Improved / regressed records ','提升 / 退化题次 ')+up+' / '+down].join(' · ');
  const limit = Math.max(5, Math.ceil(Math.max(Math.abs(q.deltaPp),...(ci ?? []).map(Math.abs),
    ...points.map(b => Math.abs(b.delta)),result.marginPp ?? 0)/5)*5);
  const pos = value => 50+value/limit*50;
  const bar = (n,overall=false) => {
    const shade = n < 0 ? 'negative' : n > 0 ? 'positive' : 'neutral';
    const left = Math.min(50,pos(n));
    const band = overall && result.marginPp > 0 ?
      '<i class="tolerance" style="left:'+pos(-result.marginPp)+'%;width:'+100*result.marginPp/limit+'%"></i>' : '';
    const whisker = overall && ci ? '<i class="whisker" style="left:'+pos(ci[0])+'%;width:'+
      (pos(ci[1])-pos(ci[0]))+'%"></i>' : '';
    return '<span class="axis" aria-hidden="true">'+band+
      '<i class="segment '+shade+'" style="left:'+left+'%;width:'+Math.abs(pos(n)-50)+'%"></i>'+whisker+
      '<i class="point '+shade+'" style="left:'+pos(n)+'%"></i></span>';
  };
  const buttons = [['all',t('All records','全部题次'),m.cases.length],['regressed',t('Regressed','退化'),down],
    ['improved',t('Improved','提升'),up],['unresolved',t('Unresolved','未决'),m.unresolved]];
  const html = '<section class="regression"><header><strong>'+label+'</strong><span class="verdict">'+verdict+
    '</span><span>'+support+'</span></header>'+
    '<p>'+t('Each task has equal weight after averaging its paired trials. Select a source to inspect the underlying records.',
      '同题配对试次先求平均，再按任务等权。选择题库可查看该库逐题变化。')+'</p>'+
    '<section class="plot"><p class="plot-row scale"><span>'+t('Source','题库')+'</span><span>'+t('Tasks','任务')+
    '</span><span class="ticks"><span>−'+limit+'</span><span>0</span><span>+'+limit+'</span></span><span>Δ pp</span></p>'+
    '<p class="plot-row combined"><strong>'+t('Overall','全部')+'</strong><span>'+q.tasks+'</span>'+bar(q.deltaPp,true)+
    '<strong>'+signed(q.deltaPp)+'</strong></p>'+
    points.map(p => '<button class="plot-row" type="button" aria-pressed="false" data-suite="'+escape(p.id)+'"><strong>'+
      escape(p.id)+'</strong><span>'+p.n+'</span>'+bar(p.delta)+'<span class="delta">'+signed(p.delta)+'</span></button>').join('')+
    '</section><p>'+t('Left = lower accuracy. Right = higher accuracy. The overall whisker shows the 95% interval when available.',
      '左侧表示准确率下降，右侧表示提升。有区间数据时，整体行的黑线标出 95% 区间。')+
    (result.marginPp > 0 ? t(' Shading marks the declared margin.','整体行的底色标出预设容差。') : '')+'</p>'+
    '<section class="case-controls">'+buttons.filter(b => b[2]).map(([key,name,n]) =>
      '<button type="button" data-outcome="'+key+'" aria-pressed="'+(key==='all')+'">'+name+' '+n+'</button>').join('')+
    '<button type="button" data-reset>'+t('Clear filters','清除筛选')+'</button><output aria-live="polite"></output></section></section>';
  return {note,html};
}

export const regressionStyle = `
  body {background:#f2f5f7;font-family:"Segoe UI Variable Text","Segoe UI","PingFang SC","Microsoft YaHei UI",sans-serif}
  nav {max-width:none;justify-content:center;gap:10px;background:#132f44;padding:.75rem 4vw}
  nav input {max-width:780px}
  main {padding-top:0;max-width:1080px}
  h1 {font-size:1.7rem;margin:.8em 0 .25em}
  article {margin:0 0 1rem}
  article>p {color:#445e70;font-size:.9rem;margin:.3rem 0}
  article h2 {margin:0;padding-top:.5rem;overflow-wrap:anywhere;font-size:1.15rem}
  .regression {background:white;margin:.8rem 0;border:1px solid #d6e1e5;border-radius:7px;padding:14px 20px;font-variant-numeric:tabular-nums}
  .regression header,.case-controls {display:flex;align-items:center;flex-wrap:wrap;gap:9px 18px}
  .regression header>strong {font-size:1.25rem}
  .regression header>span:last-child {color:#465f71;font-size:.88rem}
  .verdict {color:#834012;background:#fff1d5;padding:3px 9px;border-radius:3px;font-weight:600}
  .regression p {font-size:.87rem;color:#4b6173;margin:.5rem 0}
  .regression button {font:inherit;color:inherit;cursor:pointer;border:1px solid transparent;background:white}
  .regression .plot-row {box-sizing:border-box;width:100%;display:grid;align-items:center;
    grid-template-columns:4.2rem 3.1rem minmax(0,1fr) 5rem;gap:1rem;padding:4px 10px;
    border:0;border-top:1px solid #e0e9ef;text-align:right;font-size:.86rem;margin:0;font-variant-numeric:tabular-nums}
  .plot-row>:first-child {text-align:left;overflow-wrap:anywhere}
  .plot-row .delta,.plot-row strong:last-child {font-family:Consolas,monospace}
  .plot-row .ticks {display:flex;justify-content:space-between}
  .plot-row .axis {height:18px;position:relative;display:block;
    background:linear-gradient(to right, transparent calc(50% - .5px), #637e8a calc(50% - .5px) calc(50% + .5px), transparent calc(50% + .5px))}
  .regression .combined {background:#edf3f5;color:#132f44}
  .axis i {position:absolute}
  .axis .segment {height:7px;top:6px}
  .axis .point {top:5px;width:9px;height:9px;border-radius:50%;transform:translateX(-50%)}
  .axis .tolerance {height:100%;background:#94a7b659}
  .axis .whisker {top:4px;height:11px;box-sizing:border-box;border-inline:2px solid #112f42;
    background:linear-gradient(transparent 44%,#112f42 44% 57%,transparent 57%)}
  .negative {background:#b54532}
  .positive {background:#087870}
  .neutral {background:#768992}
  .regression button:hover,.regression button[aria-pressed=true] {background:#e2f3ef;color:#005f58}
  .case-controls {gap:6px;margin-top:12px}
  .case-controls button {border:1px solid #ccd9e1;font-size:13px;padding:.35rem .7rem;border-radius:4px}
  .case-controls output {margin-left:auto;color:#315564;font-size:13px}
  [data-cases] {scroll-margin-top:84px}
  :focus-visible {outline:3px solid #007eab;outline-offset:1px}
  @media(max-width:640px){
    main {padding-inline:10px}
    nav {gap:6px;padding:9px}
    nav select {max-width:40%}
    .regression {padding:10px}
    .regression .plot-row {grid-template-columns:3rem 2.5rem minmax(0,1fr) 3.6rem;gap:10px;padding:5px 2px;font-size:12px}
    .regression header {gap:4px}
  }
`;
