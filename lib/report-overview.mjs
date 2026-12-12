// Embedded as source in report.html. All input labels are escaped at the boundary.
export function overviewHtml(data, tables, evidence, zh, esc, styles) {
  const t = (en,cn) => zh ? cn : en;
  if (!data?.rows.length) return '<p class="evidence">'+t('No ranked arms. See benchmark details for raw results.',
    '当前没有参评方案，可在题库明细中查看原始结果。')+'</p>';
  if (!tables[0]?.values.length) return '<p class="evidence">'+t('Select an arm above to show its results.','请在上方选择要查看的方案。')+'</p>';
  const byName = new Map(data.rows.map(r => [r.arm,r]));
  const limit = Math.max(110,...data.rows.map(r => Math.ceil((r.retentionPct ?? 0)/10)*10));
  function bar(r) {
    if (!Number.isFinite(r.retentionPct)) return '';
    const width = Math.min(100,Math.max(0,r.retentionPct*100/limit));
    return '<span class="ruler" aria-hidden="true"><i style="width:'+width+'%"></i><b style="left:'+10000/limit+'%"></b></span>';
  }
  const links = {quality:'quality',efficiency:'session',cost:'cost',coverage:'bench'};
  const table = part => {
    const isQuality = part.key === 'quality';
    if (!part.values.length) return '<section class="review-table"><div class="section-head"><h2>'+esc(part.title)+
      '</h2></div><p class="key-note">'+esc(part.note)+'</p></section>';
    return '<section class="review-table" id="overview-'+part.key+'"><div class="section-head"><h2>'+esc(part.title)+'</h2>'+
      (isQuality ? '<span class="guide">'+t('Mark at 100% · Uncompressed','刻线为未压缩基线 100%')+'</span>' : '')+
      '<button class="drill" data-drill="'+links[part.key]+'">'+t('Details','明细')+' ↗</button></div>'+
      '<div class="review-scroll" tabindex="0" role="region" aria-label="'+esc(part.title)+'"><table><thead><tr>'+
      part.columns.map(c=>'<th scope="col">'+esc(c)+'</th>').join('')+'</tr></thead><tbody>'+
      part.values.map(cells => {
        const r = byName.get(cells[0]);
        const color = styles[r.arm]?.stroke ?? '#466878';
        return '<tr><th scope="row"><span class="dot" style="background:'+esc(color)+'"></span>'+esc(r.arm)+'</th>'+
          cells.slice(1).map((v,i) => {
            if (isQuality && i === 1) return '<td><span class="retention">'+bar(r)+'<strong>'+esc(v)+'</strong></span></td>';
            if (isQuality && i === 0 && r.status !== 'paired') return '<td class="flag">'+esc(v)+'</td>';
            if (isQuality && i === 4 && r.weakest) return '<td><button class="drill source" data-bench="'+esc(r.weakest.benchId)+'">'+esc(v)+'</button></td>';
            const sign = part.key !== 'cost' ? 0 : part.indices[i] === 3 ? Math.sign(r.savingsUsd) :
              part.indices[i] === 4 ? Math.sign(r.completedSavingsUsd) : 0;
            return '<td'+(sign ? ' class="'+(sign > 0 ? 'gain' : 'loss')+'"' : '')+'>'+esc(v)+'</td>';
          }).join('')+'</tr>';
      }).join('')+'</tbody></table></div><p class="key-note">'+esc(part.note)+'</p></section>';
  };
  const flags = [];
  if (data.paper && data.paper !== 'complete') flags.push(t('Incomplete paper. Paper ranks are unavailable.','未覆盖整卷，不列混编名次。'));
  if (data.rows.length !== tables[0].values.length) flags.push(t('Filtering leaves ranks and sample sizes unchanged.','隐藏方案不会改变原始名次和样本。'));
  return '<div class="evidence">'+esc(evidence)+' '+esc(flags.join(' '))+'</div>'+tables.map(table).join('');
}

export const reportStyle = String.raw`
  :root {--bg:#f2f5f7;--ink:#112f42;--accent:#006960;--muted:#4d6473;--border:#d7e1e6;--soft:#edf3f5}
  body {font-family:"Segoe UI Variable Text","Segoe UI","PingFang SC","Microsoft YaHei UI",sans-serif}
  .wrap {max-width:1400px;padding:0 3vw 48px}
  header {color:white;background:#132f44;box-shadow:0 0 0 100vmax #132f44;clip-path:inset(0 -100vmax);
    border:0;border-radius:0;padding:21px 0 16px;margin:0}
  h1 {font-size:clamp(19px,2.1vw,28px);letter-spacing:-.018em;line-height:1.22;overflow-wrap:anywhere}
  .meta {color:#d7e6ee;gap:3px 20px;overflow-wrap:anywhere;font-size:12px}
  .toolbar {margin:0;border:0;padding:12px 0 6px;border-radius:0;background:transparent}
  .toolbar+.toolbar {padding:4px 0 10px}
  .btn-group {min-width:0}
  .btn-group button,.arm-pill {overflow-wrap:anywhere;max-width:100%}
  button.tab.active,button.scope-btn.active,button.lang-btn.active {background:#0d635f;color:white;border-color:#0d635f}
  label.arm-pill {background:transparent;border:0;padding:3px 6px;font-weight:500;gap:5px}
  label.arm-pill input {accent-color:var(--accent);margin:0}
  label.arm-pill.inactive {opacity:.66;text-decoration:line-through}
  button,select {font:inherit}
  :focus-visible {outline:3px solid #007eab;outline-offset:2px}
  .report-nav {position:sticky;top:0;z-index:6;background:var(--bg);display:flex;gap:22px;overflow-x:auto;
    border-bottom:1px solid #b7cbd4;margin-bottom:14px;padding-top:2px}
  .report-nav button,.drill {background:transparent;cursor:pointer;color:var(--muted);border:0;padding:8px 1px 10px;
    font-size:14px;font-weight:600;white-space:nowrap;border-bottom:3px solid transparent}
  .report-nav button[aria-pressed=true] {color:var(--accent);border-bottom-color:currentColor}
  .report-nav button:hover,.drill:hover {color:#004740;text-decoration:underline}
  .report-nav button:focus-visible,.review-scroll:focus-visible{outline-offset:-3px}
  .review-table,.table-card,.chart-card {background:white;border-radius:6px;border:1px solid var(--border);margin-bottom:16px}
  .review-table {overflow:hidden}
  .section-head {display:flex;align-items:baseline;gap:16px;padding:13px 18px 10px}
  .section-head h2 {margin:0;font-size:17px}
  .guide,.key-note {font-size:12px;color:var(--muted)}
  .drill {margin-left:auto;font-size:13px;color:var(--accent);padding:0;border:0}
  .drill.source {font:inherit;text-decoration:underline;text-decoration-style:dotted;text-underline-offset:4px}
  .key-note {margin:0;padding:9px 18px 11px;line-height:1.6}
  .evidence {font-size:13px;color:#354e5e;margin:4px 0 12px;line-height:1.65}
  .review-scroll {overflow-x:auto}
  .review-table table {font-size:13px;border-collapse:separate;border-spacing:0}
  .review-table :is(td,th) {text-align:right;padding:9px 14px}
  .review-table th {font-size:12px;font-weight:600}
  .review-table th:first-child {position:sticky;left:0;z-index:1;text-align:left;padding-left:18px;max-width:23vw;
    white-space:normal;overflow-wrap:anywhere;width:21%;box-shadow:1px 0 var(--border)}
  .review-table th[scope=row] {background:white;color:var(--ink);font-size:13px}
  .review-table tr:hover :is(td,th[scope=row]) {background:#f1f9f8}
  .review-table .dot {margin-right:8px}
  .review-table td {font-family:Consolas,"SFMono-Regular","Microsoft YaHei UI",monospace}
  .retention {display:flex;justify-content:flex-end;align-items:center;gap:10px}
  .retention strong {min-width:7ch}
  .ruler {width:clamp(72px,10vw,162px);height:8px;position:relative;display:inline-block;
    background:#e4ecee;border-radius:2px}
  .ruler i {display:block;background:#0b7c77;border-radius:2px;height:100%}
  .ruler b {position:absolute;top:-3px;width:2px;height:14px;background:#143147;box-shadow:0 0 0 1px #ffffffaf}
  .review-table .flag,.review-table .loss {color:#a33828}
  .review-table .gain {color:#006960}
  .review-notes summary,.group-title {cursor:pointer;font-weight:600;padding:12px 0}
  .review-notes {margin:0 0 9px}
  .review-notes summary {font-size:13px;padding:0;color:var(--accent)}
  .review-notes .summary-box {margin:10px 0}
  .group-title {font-size:15px;color:var(--ink);border-top:1px solid var(--border)}
  .group-title small {font-weight:400;color:var(--muted);margin-left:10px}
  .group[open]>.group-title {color:var(--accent)}
  .group[open] {padding-bottom:16px}
  #comparisonCard .group h3 {margin-top:9px}
  .group .table-scroll {margin-bottom:16px}
  .group,.panel,.review-table {scroll-margin-top:58px}
  @media(max-width:760px) {
    .wrap {padding:0 12px 32px}
    .toolbar {gap:8px}
    .report-nav {gap:14px}
    .report-nav button {font-size:13px}
    .guide {font-size:11px}
    .section-head {gap:9px;padding:10px 12px}
    .section-head h2 {font-size:15px}
    .review-table :is(th,td) {padding:8px}
    .review-table th:first-child {min-width:108px;max-width:32vw;padding-left:9px}
    .review-table th[scope=row] {font-size:12px}
    .key-note {padding:9px 12px}
    .ruler {width:52px}
  }
  @media(prefers-reduced-motion:reduce) {*{transition:none!important}}
  @media print {
    .toolbar,.report-nav,.section-head .drill,#tooltip {display:none}
    .panel[hidden] {display:block}
    .review-table,.review-scroll {overflow:visible}
    .review-table :is(th,td) {white-space:normal;font-size:9px!important;padding:4px}
    .ruler {display:none}
    tr {break-inside:avoid}
  }
`;
