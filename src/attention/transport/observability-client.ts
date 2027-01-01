// N5 Observability client (Phase A): static HTML + CSS + a separate script appended after the main UI script.
// It only reads /api/observability and /api/observability/trace (GET), never writes.

export const OBS_CSS = `
.hobs-head{display:grid;gap:10px}
.hobs-title-row{display:flex;flex-wrap:wrap;align-items:flex-start;justify-content:space-between;gap:8px 18px}
.hobs-title{margin:0;font-size:18px;font-weight:600;letter-spacing:-.01em}
.hobs-en{margin-left:8px;font-size:11px;font-weight:500;letter-spacing:.06em;text-transform:uppercase;color:var(--muted)}
.hobs-sub{margin-top:2px}
.hobs-meta{display:flex;flex-wrap:wrap;gap:4px 12px;align-items:center;color:var(--muted);font-size:12px}
.hobs-local{padding:1px 7px;border:1px solid var(--line);border-radius:999px}
.hobs-updated{font-variant-numeric:tabular-nums}
.hobs-controls{display:flex;flex-wrap:wrap;align-items:center;gap:8px;min-width:0}
.hobs-ranges{display:flex;flex-wrap:wrap;gap:4px}
.hobs-ranges .chip{min-height:30px;padding:3px 10px;background:var(--panel);cursor:pointer}
.hobs-ranges .chip.on{background:var(--chip);border-color:var(--accent-line);color:var(--accent)}
.hobs-cadence{font-size:12px;color:var(--muted);margin-left:auto}
.hobs-tabs{width:100%;max-width:100%;margin-top:2px}
.hobs-tabs button{flex:0 1 auto}
.hobs-page{display:grid;gap:12px;min-width:0}
.hobs-page[hidden]{display:none}
.hobs-page .panel>h2:first-child{margin-top:0}
.hobs-nowline{display:flex;flex-wrap:wrap;gap:4px 14px;align-items:baseline;font-size:13px}
.hobs-health.on{color:var(--ok)}
.hobs-health.off{color:var(--warn)}
.hobs-eyebrow{font-size:11px;text-transform:uppercase;letter-spacing:.06em;color:var(--muted);margin-bottom:4px}
.hobs-now-sub{font-size:12px;color:var(--muted);line-height:1.7;overflow-wrap:anywhere}
.hobs-stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(118px,1fr));gap:0;border-top:1px solid var(--line);border-bottom:1px solid var(--line);margin:6px 0 12px}
.hobs-stat{display:grid;gap:1px;min-width:0;padding:9px 13px;border-left:1px solid var(--line)}
.hobs-stat:first-child{border-left:0;padding-left:0}
.hobs-stat-value{font-size:17px;font-weight:600;line-height:1.3;font-variant-numeric:tabular-nums;letter-spacing:-.01em;overflow-wrap:anywhere}
.hobs-stat-label{font-size:11px;color:var(--ink2);line-height:1.4}
.hobs-stat-sub{font-size:11px;color:var(--muted);line-height:1.45;overflow-wrap:anywhere}
.hobs-chips{display:flex;flex-wrap:wrap;gap:5px}
.hobs-chips .chip{cursor:pointer;background:var(--panel);min-height:28px;padding:2px 9px}
.hobs-chips .chip.on{background:var(--chip);border-color:var(--accent-line);color:var(--accent)}
.hobs-chart{margin:8px 0 4px;min-height:54px;display:flex;gap:3px;align-items:flex-end;padding:4px 0 0;border-bottom:1px solid var(--line);overflow-x:auto}
.hobs-barcol{flex:1 1 10px;min-width:6px;max-width:60px;display:flex;flex-direction:column;justify-content:flex-end;align-items:stretch;height:52px}
.hobs-bar{display:block;border-radius:3px 3px 0 0;background:var(--accent);opacity:.72;min-height:0}
.hobs-barcol.unrecorded .hobs-bar{background:repeating-linear-gradient(135deg,var(--line2),var(--line2) 3px,transparent 3px,transparent 6px);opacity:1}
.hobs-axis{display:flex;justify-content:space-between;gap:12px;font-size:11px;color:var(--muted);margin-top:3px}
.hobs-split{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:14px;margin-top:14px;min-width:0}
.hobs-split2{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:14px;min-width:0}
.hobs-box{border:1px solid var(--line);border-radius:9px;padding:10px 12px;min-width:0}
.hobs-box h3{margin:0 0 7px;font-size:13px;font-weight:600}
.hobs-barline{display:grid;gap:3px;margin-bottom:7px;font-size:12px}
.hobs-barline-top{display:flex;justify-content:space-between;gap:8px;color:var(--ink2)}
.hobs-barline-top span:last-child{font-variant-numeric:tabular-nums;color:var(--muted);white-space:nowrap}
.hobs-mini{height:5px;background:var(--panel2);border-radius:99px;overflow:hidden}
.hobs-mini>i{display:block;height:100%;background:var(--accent);opacity:.6;border-radius:99px}
.hobs-recent-row{display:grid;grid-template-columns:64px 86px minmax(0,1fr);gap:8px;align-items:baseline;width:100%;text-align:left;border:0;border-bottom:1px solid var(--line);border-radius:0;background:transparent;padding:7px 0;color:var(--ink);font-size:12px}
.hobs-recent-row:last-child{border-bottom:0}
.hobs-recent-row:hover{background:var(--panel2)}
.hobs-time{font-family:var(--mono);font-size:11px;color:var(--muted);white-space:nowrap}
.hobs-kind{font-family:var(--mono);font-size:11px;color:var(--muted);overflow-wrap:anywhere}
.hobs-recent-text{overflow-wrap:anywhere}
.hobs-recent-row[data-clickable="1"]{cursor:pointer}
.hobs-cover{border:1px solid var(--line);border-radius:9px;background:var(--panel2);padding:9px 12px;font-size:11px;line-height:1.65;color:var(--muted);overflow-wrap:anywhere}
.hobs-cover strong{color:var(--ink2)}
.hobs-cover .warn{color:var(--warn)}
.hobs-cover .err{color:var(--err)}
.hobs-small{font-size:11px;line-height:1.6;color:var(--muted)}
.hobs-chain{display:flex;flex-wrap:wrap;align-items:center;gap:6px;margin:7px 0 9px;min-width:0}
.hobs-node{display:inline-block;border:1px solid var(--line2);border-radius:6px;padding:3px 7px;background:var(--panel2);font-size:12px;line-height:1.5;overflow-wrap:anywhere}
.hobs-arrow{color:var(--muted);font-size:11px}
.hobs-why{border-left:2px solid var(--accent-line);padding:5px 0 5px 10px;margin:7px 0;font-size:12px;line-height:1.65;overflow-wrap:anywhere}
.hobs-why .code{font-family:var(--mono);font-size:11px}
.hobs-decision-row{display:grid;grid-template-columns:64px minmax(0,1.4fr) minmax(0,1fr) 70px;gap:8px;align-items:baseline;padding:7px 0;border-bottom:1px solid var(--line);font-size:12px;min-width:0}
.hobs-decision-row:last-child{border-bottom:0}
.hobs-link{border:0;background:transparent;color:var(--accent);padding:0;min-height:0;font:inherit;text-align:left;text-decoration:underline;text-underline-offset:2px;cursor:pointer;overflow-wrap:anywhere}
.hobs-link:hover{text-decoration-thickness:2px}
.hobs-section-head{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:baseline;gap:6px 14px}
.hobs-section-head h2{margin:0}
.hobs-subpanel{margin-top:12px;padding-top:12px;border-top:1px solid var(--line);min-width:0}
.hobs-subpanel:first-child{margin-top:0;padding-top:0;border-top:0}
.hobs-unmeasured{padding:6px 9px;border:1px dashed var(--line2);border-radius:6px;font-size:12px;color:var(--muted);margin:6px 0 10px}
.hobs-input{width:min(320px,100%);min-height:30px;padding:4px 8px;font-size:12px}
.hobs-reqbar{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin:6px 0 8px;min-width:0}
.hobs-reqbar .chips{display:flex;flex-wrap:wrap;gap:4px}
.hobs-request{border:1px solid var(--line);border-radius:9px;margin-bottom:6px;background:var(--panel);min-width:0}
.hobs-request>summary{display:grid;grid-template-columns:66px minmax(0,1fr) auto;gap:6px 10px;align-items:baseline;padding:8px 10px;cursor:pointer;min-height:0;font-size:12px;line-height:1.5}
.hobs-request>summary:marker{color:var(--muted)}
.hobs-request[open]>summary{border-bottom:1px solid var(--line);background:var(--panel2);border-radius:9px 9px 0 0}
.hobs-request-title{font-weight:600;color:var(--ink);overflow-wrap:anywhere}
.hobs-request-meta{grid-column:2/-1;color:var(--muted);font-size:11px;overflow-wrap:anywhere}
.hobs-request-badge{justify-self:end;white-space:nowrap}
.hobs-request-body{padding:9px 12px 11px;display:grid;gap:8px;font-size:12px;line-height:1.65;min-width:0;overflow-wrap:anywhere}
.hobs-kv{display:grid;grid-template-columns:120px minmax(0,1fr);gap:2px 10px;margin:0}
.hobs-kv dt{color:var(--muted)}
.hobs-kv dd{margin:0;overflow-wrap:anywhere}
.hobs-timings{display:grid;gap:2px;margin:0;padding:0;list-style:none;font-size:12px}
.hobs-timings li{display:flex;justify-content:space-between;gap:10px;border-bottom:1px dashed var(--line);padding:2px 0}
.hobs-timings li:last-child{border-bottom:0}
.hobs-sub-title{font-size:12px;font-weight:600;color:var(--ink2);margin:5px 0 2px}
.hobs-actions{display:flex;flex-wrap:wrap;gap:6px;align-items:center}
.hobs-trace-panel{margin-top:7px;border:1px solid var(--line);border-radius:8px;background:var(--code);padding:8px 10px;font-size:11px;line-height:1.6;overflow-wrap:anywhere}
.hobs-trace-head{font-weight:600;color:var(--ink2);margin-bottom:3px}
.hobs-trace-step{padding:2px 0;border-bottom:1px dashed var(--line);font-family:var(--mono);font-size:11px}
.hobs-trace-step:last-child{border-bottom:0}
.hobs-trace-raw{margin-top:5px}
.hobs-trace-raw pre{white-space:pre-wrap;word-break:break-word;font-family:var(--mono);font-size:11px;margin:4px 0 0;max-height:320px;overflow:auto}
.hobs-trace-out{margin-top:6px;font-size:11px}
.hobs-data-table{margin-top:6px;font-size:12px}
.hobs-data-table summary{min-height:0;padding:3px 0}
.hobs-table{border-collapse:collapse;width:100%;font-size:11px;font-variant-numeric:tabular-nums}
.hobs-table th,.hobs-table td{border-bottom:1px solid var(--line);padding:3px 6px;text-align:right;white-space:nowrap}
.hobs-table th:first-child,.hobs-table td:first-child{text-align:left}
.hobs-mono{font-family:var(--mono);font-size:11px}
.hobs-judge-rows .hobs-span{border-bottom:1px solid var(--line);padding:6px 0}
.hobs-judge-rows .hobs-span:last-child{border-bottom:0}
.hobs-span>summary{padding:2px 0;font-size:12px;line-height:1.55;overflow-wrap:anywhere;min-height:0}
.hobs-span>summary .hobs-span-main{font-family:var(--mono);font-size:11px;color:var(--ink2)}
.hobs-span>summary .hobs-span-sub{display:block;color:var(--muted);font-size:11px}
.hobs-span.err>summary .hobs-span-main{color:var(--err)}
.hobs-span-body{padding:4px 0 7px 10px;border-left:2px solid var(--line);font-size:12px;line-height:1.65;overflow-wrap:anywhere}
.hobs-prep>summary{display:grid;grid-template-columns:66px minmax(0,1fr) auto;gap:4px 8px;align-items:baseline;padding:6px 0;font-size:12px;min-height:0}
.hobs-prep{border-bottom:1px solid var(--line);padding:0}
.hobs-prep:last-child{border-bottom:0}
.hobs-prep-body{padding:3px 0 8px 10px;border-left:2px solid var(--line);display:grid;gap:5px;font-size:12px;line-height:1.65;overflow-wrap:anywhere}
.hobs-prep-content{white-space:pre-wrap;font-family:var(--mono);font-size:11px;line-height:1.6;background:var(--code);border:1px solid var(--line);border-radius:6px;padding:6px 8px;max-height:220px;overflow:auto}
.hobs-empty-inline{padding:12px 4px;color:var(--muted);font-size:12px;line-height:1.7}
.hobs-judge-provenance{display:grid;gap:2px;margin:0 0 8px;padding:7px 10px;border:1px solid var(--line);border-radius:8px;background:var(--panel2);font-size:12px;line-height:1.6}
.hobs-footer-links{display:flex;flex-wrap:wrap;gap:6px;align-items:center}
@media(max-width:900px){.hobs-split{grid-template-columns:1fr}.hobs-split2{grid-template-columns:1fr}.hobs-decision-row{grid-template-columns:56px minmax(0,1fr)}.hobs-decision-row>span:nth-child(n+3){grid-column:2}}
@media(max-width:760px){
  .hobs-request>summary{grid-template-columns:56px minmax(0,1fr);gap:3px 8px}
  .hobs-request-badge{grid-column:2;justify-self:start}
  .hobs-recent-row{grid-template-columns:56px 68px minmax(0,1fr);gap:5px}
  .hobs-kv{grid-template-columns:1fr;gap:0}
  .hobs-kv dt{margin-top:4px}
  .hobs-stats{grid-template-columns:repeat(2,minmax(0,1fr))}
  .hobs-stat{padding:7px 10px}
  .hobs-stat:nth-child(2n+1){padding-left:0;border-left:0}
  .hobs-stat:nth-child(2n){border-left:1px solid var(--line)}
  .hobs-request-body{padding:8px 9px}
  .hobs-span>summary{padding:5px 0}
  .hobs-prep>summary{padding:7px 0}
  .hobs-ranges .chip{min-height:44px}
  .hobs-chips .chip{min-height:44px}
}
`;

export const OBS_VIEW_HTML = [
  '<section id="view-observability" class="view" hidden>',
  ' <section class="panel hobs-head">',
  '  <div class="hobs-title-row">',
  '   <div><h2 class="hobs-title" id="hobsTitle"><span data-bi-zh="观测" data-bi-en="Observability">观测</span> <span class="hobs-en note">Hozo Observability</span></h2><div class="note hobs-sub" data-bi-zh="从请求进来到交付：Hozo 怎么判断、怎么转化、怎么路由。" data-bi-en="From request to delivery: how Hozo judges, prepares and routes.">从请求进来到交付：Hozo 怎么判断、怎么转化、怎么路由。</div></div>',
  '   <div class="hobs-meta"><span class="hobs-local" data-bi-zh="本机 · 只读 · 无遥测" data-bi-en="Local · read-only · no telemetry">本机 · 只读 · 无遥测</span><time id="obsUpdated" class="hobs-updated"></time></div>',
  '  </div>',
  '  <div class="hobs-controls">',
  '   <div class="hobs-ranges" id="hobsRanges" role="group" aria-label="Time range">',
  '    <button type="button" class="chip" data-hobs-range="today" data-bi-zh="今天" data-bi-en="Today">今天</button>',
  '    <button type="button" class="chip" data-hobs-range="24h" data-bi-zh="24 小时" data-bi-en="24h">24 小时</button>',
  '    <button type="button" class="chip" data-hobs-range="7d" data-bi-zh="7 天" data-bi-en="7d">7 天</button>',
  '    <button type="button" class="chip" data-hobs-range="30d" data-bi-zh="30 天" data-bi-en="30d">30 天</button>',
  '    <button type="button" class="chip" data-hobs-range="all" data-bi-zh="全部" data-bi-en="All">全部</button>',
  '   </div>',
  '   <span class="hobs-cadence" data-bi-zh="实时 · 5 秒刷新" data-bi-en="Live · refreshes every 5s">实时 · 5 秒刷新</span>',
  '   <button type="button" id="hobsRefresh" class="secondary" data-bi-zh="刷新" data-bi-en="Refresh">刷新</button>',
  '  </div>',
  '  <div id="hobsError" class="judge-alert" role="alert" hidden></div>',
  ' </section>',
  ' <div id="hobsTabs" class="subtabs hobs-tabs" role="tablist" aria-label="Observability sections">',
  '  <button type="button" data-hobs-tab="overview" role="tab" aria-selected="true" data-bi-zh="概览" data-bi-en="Overview">概览</button>',
  '  <button type="button" data-hobs-tab="routing" role="tab" aria-selected="false" data-bi-zh="路由" data-bi-en="Routing">路由</button>',
  '  <button type="button" data-hobs-tab="stages" role="tab" aria-selected="false" data-bi-zh="判断与转化" data-bi-en="Judge &amp; prepare">判断与转化</button>',
  '  <button type="button" data-hobs-tab="requests" role="tab" aria-selected="false" data-bi-zh="请求" data-bi-en="Requests">请求</button>',
  '  <button type="button" data-hobs-tab="memory" role="tab" aria-selected="false" data-bi-zh="记忆" data-bi-en="Memory">记忆</button>',
  ' </div>',
  ' <section class="hobs-page" data-hobs-page="overview" id="hobsOverview"><div class="panel"><p class="muted" data-bi-zh="正在加载观测…" data-bi-en="Loading observability…">正在加载观测…</p></div></section>',
  ' <section class="hobs-page" data-hobs-page="routing" id="hobsRouting" hidden></section>',
  ' <section class="hobs-page" data-hobs-page="stages" id="hobsStages" hidden></section>',
  ' <section class="hobs-page" data-hobs-page="requests" id="hobsRequests" hidden></section>',
  ' <section class="hobs-page" data-hobs-page="memory" id="hobsMemory" hidden></section>',
  '</section>',
].join('\n');

export const OBS_CLIENT_SCRIPT = '<script>' + String.raw`(function(){
  var RANGE_ORDER=["today","24h","7d","30d","all"];
  var RANGE_ZH={today:"今天","24h":"24 小时","7d":"7 天","30d":"30 天",all:"全部"};
  var RANGE_EN={today:"Today","24h":"24h","7d":"7d","30d":"30d",all:"All"};
  var TAB_ORDER=["overview","routing","stages","requests","memory"];
  var FILTERS=[["all","全部","All"],["delivered","已交付","Delivered"],["deferred","已延后","Deferred"],["acted","已动作","Acted"],["auto","自动处理","Auto-handled"],["errors","有错误","Errors"]];
  var METRICS=[["received","收到","Received"],["judged","判断","Judged"],["prepared","转化","Prepared"],["delivered","交付","Delivered"],["cost","成本","Cost"]];
  var REASON_ZH={"Hozo not ready: judge/prepare not configured":"Hozo 未就绪：Judge/Prepare 未配置","Hozo not ready: first-run frame not defined":"Hozo 未就绪：首装 Frame 尚未定义","below priority floor":"低于优先级门槛","matches outOfScope":"命中排除范围","matches never":"命中永不打扰","outcome absorbed":"结果类本地记录（历史）","outcome unjudged: present for human":"结果类未经模型判断，暂交你判断","Hozo unavailable: judge/prepare not configured":"Hozo 未启用：Judge/Prepare 未配置","quiet hours":"静默时段","default defer":"默认延后","urgent override":"紧急越过窗口","decide with priority>=2":"高优先级决定","signal batched":"信号已批量","reserve boost":"储备增益","judge now":"模型判断现在","interruption cap":"打断上限","scheduled":"已排期","listed":"无需关注","resurfaced by user":"用户重新浮现","user pull now override":"用户拉到现在","deferred to debt":"已延后","accepted and listed":"已接受 · 无需关注","glance window is active":"速览窗口内","waiting for its window":"等待已排期窗口","waiting for its dated window":"等待已排期日期窗口","now-form waiting for an active window":"等待投入窗口","now-form within active window":"处于当前投入窗口","urgent: high-salience delivery may cross normal window":"紧急越过窗口","no frame: legacy pending view":"未立帧（兼容视图）","judge defer":"模型判断延后","judge batch":"模型判断速览","low-risk outcome: local record":"低风险结果：无需关注","escape: status":"自检：状态同步 → 无需关注","matches never (human boundary)":"命中永不打扰（人的硬边界）","matches notManaged (human boundary)":"命中不接管边界（人的硬边界）","A_attn unavailable: judge/prepare not configured":"Hozo 未就绪：Judge/Prepare 未配置","A_attn unavailable: first-run frame not defined":"Hozo 未就绪：首装 Frame 尚未定义","judge batch but glance cap":"模型判断批量，但速览额度已满","judge defer promoted: high value/cost":"高价值/成本：模型判断延后提升为速览","judge batch demoted: low value/cost":"低价值/成本：模型判断速览降为延后","value/cost promotion but glance cap":"高价值/成本提升被速览额度拦下","interruption and glance cap":"打断与速览额度已满","deep cap":"深读额度已满","deep and glance cap":"深读与速览额度已满","glance cap":"速览额度已满","user pull now":"用户拉到现在","now-form waiting for its dated window":"已排期，等待日期窗口","now-form within active deep/medium window":"处于当前投入窗口","batch has no window; listed":"批量无窗口，列入无需关注","window id not in frame; listed":"窗口不在帧内，列入无需关注","escape: task — delegate (no self-exec tool yet)":"自检：任务型 → 委派（尚无自执工具）","deferred from UI":"你在界面上延后","recent user action contradicted autonomous handling":"你最近的动作与此前自主处理相反","observe: would hold (not applied)":"观察：本会暂缓（未生效）","N:1 merge":"N:1 合并","DSH burst coalesce":"DSH 连发聚合","learned window promotion":"学习：窗口提升","learned cutJ resurface (pull-now after absorb)":"学习：本地记录后被拉到现在（历史）","learned cutJ resurface (pull-now after no-attention)":"学习：无需关注后被拉到现在","learned cutJ demotion (glance instead of now)":"学习：改为速览而非现在","superseded by new confirmation for same target+source scope":"被同范围新确认取代","no_applicable_signal":"无可应用信号","covered_by_autonomy_hold":"被自主校准暂缓覆盖","status sync: local record":"状态同步：无需关注","m10: source analysis required":"依据不足：打回来源继续分析"};
  var REASON_EN={"Hozo not ready: judge/prepare not configured":"Hozo not ready: Judge/Prepare not configured","Hozo not ready: first-run frame not defined":"Hozo not ready: first-run Frame not defined","below priority floor":"Below priority floor","matches outOfScope":"Matches outOfScope","matches never":"Matches never","outcome absorbed":"Outcome local record (legacy)","outcome unjudged: present for human":"Outcome not judged by model; needs you","Hozo unavailable: judge/prepare not configured":"Hozo disabled: Judge/Prepare not configured","quiet hours":"Quiet hours","default defer":"Default defer","urgent override":"Urgent override","decide with priority>=2":"High-priority decision","signal batched":"Signal batched","reserve boost":"Reserve boost","judge now":"Judge: now","interruption cap":"Interruption cap","scheduled":"Scheduled","listed":"No attention needed","resurfaced by user":"Resurfaced by user","user pull now override":"User pulled to now","deferred to debt":"Deferred","accepted and listed":"Accepted · No attention needed","glance window is active":"Glance window is active","waiting for its window":"Waiting for the scheduled window","waiting for its dated window":"Waiting for the scheduled date window","now-form waiting for an active window":"Waiting for a focus window","now-form within active window":"In active focus window","urgent: high-salience delivery may cross normal window":"Urgent: may cross normal window","no frame: legacy pending view":"No frame: legacy pending view","judge defer":"Judge: defer","judge batch":"Judge: glance","low-risk outcome: local record":"Low-risk outcome: no attention needed","escape: status":"Self-check: status sync → no attention needed","matches never (human boundary)":"Matches never (human boundary)","matches notManaged (human boundary)":"Matches notManaged (human boundary)","A_attn unavailable: judge/prepare not configured":"Hozo not ready: Judge/Prepare not configured","A_attn unavailable: first-run frame not defined":"Hozo not ready: first-run Frame not defined","judge batch but glance cap":"Model judged batch; glance cap reached","judge defer promoted: high value/cost":"High value/cost: model defer promoted to glance","judge batch demoted: low value/cost":"Low value/cost: model glance demoted to defer","value/cost promotion but glance cap":"Promoted by value/cost but blocked by glance cap","interruption and glance cap":"Interruption and glance caps reached","deep cap":"Deep budget reached","deep and glance cap":"Deep and glance budgets reached","glance cap":"Glance budget reached","user pull now":"Pulled to now by user","now-form waiting for its dated window":"Scheduled; waiting for a dated window","now-form within active deep/medium window":"Within an active deep/medium window","batch has no window; listed":"Batch has no window; listed as no-attention","window id not in frame; listed":"Window not in Frame; listed as no-attention","escape: task — delegate (no self-exec tool yet)":"Self-check: task → delegate (no self-exec tool yet)","deferred from UI":"Deferred from UI","recent user action contradicted autonomous handling":"Recent user action contradicted autonomous handling","observe: would hold (not applied)":"Observe: would hold (not applied)","N:1 merge":"N:1 merge","DSH burst coalesce":"DSH burst coalesce","learned window promotion":"Learned window promotion","learned cutJ resurface (pull-now after absorb)":"Learned: resurface after local record (legacy)","learned cutJ resurface (pull-now after no-attention)":"Learned: resurface after no-attention","learned cutJ demotion (glance instead of now)":"Learned: glance instead of now","superseded by new confirmation for same target+source scope":"Superseded by new confirmation for same target+source scope","no_applicable_signal":"No applicable signal","covered_by_autonomy_hold":"Covered by autonomy hold","status sync: local record":"Status sync: no attention needed","m10: source analysis required":"Insufficient grounds: returned to source for analysis"};
  function valid(v,arr,def){return arr.indexOf(v)>=0?v:def;}
  var hobsRange=valid(localStorage.getItem("hozo-obs-range"),RANGE_ORDER,"today");
  var hobsTab=valid(localStorage.getItem("hozo-obs-tab"),TAB_ORDER,"overview");
  var hobsData=null,hobsError="",hobsUpdatedAt=null,hobsMetric="received",hobsPrepAll=false,hobsSearch="",hobsFilter="all",hobsLoading=false,hobsAbort=null,hobsSeq=0;
  var hobsRenderedLang="";
  function obsT(zh,en){try{return (typeof uiEn==="function"&&uiEn())?en:zh}catch(e){return zh}}
  function hobsRecentText(s){var t=String(s==null?"":s);if(obsT("zh","en")!=="en")return t;return t.replace(/^收到 · /,"Received · ").replace(/成本未知/g,"cost unknown")}
  function p2(n){return n<10?"0"+n:""+n}
  function hobsClock(iso,noSeconds){var d=new Date(String(iso||""));if(!iso||isNaN(d.getTime()))return "—";var t=p2(d.getHours())+":"+p2(d.getMinutes());return noSeconds?t:t+":"+p2(d.getSeconds())}
  function hobsDateTime(iso){var d=new Date(String(iso||""));if(!iso||isNaN(d.getTime()))return "—";return p2(d.getMonth()+1)+"-"+p2(d.getDate())+" "+p2(d.getHours())+":"+p2(d.getMinutes())}
  function hobsDur(ms){if(ms==null||!isFinite(Number(ms)))return "—";var n=Number(ms);if(n<1000)return Math.round(n)+"ms";if(n<60000)return (n/1000).toFixed(1)+"s";return Math.round(n/60000)+"m"}
  function hobsUsd(v){if(v==null||!isFinite(Number(v)))return "—";var n=Number(v);if(Math.abs(n)<0.01)return "$"+n.toFixed(5);return "$"+n.toFixed(4)}
  function hobsCostText(b){if(!b)return "—";var c=Number(b.cost)||0;var u=Number(b.unknownCost)||0;if(u>0)return c>0?obsT(hobsUsd(c)+" + "+u+" 条未计价",hobsUsd(c)+" + "+u+" unpriced"):obsT("—（"+u+" 条未计价）","— ("+u+" unpriced)");return hobsUsd(c)}
  function hobsPct(n,d){return d>0?Math.round(100*n/d)+"%":"—"}
  function hobsNum(n){if(n==null||!isFinite(Number(n)))return "—";return Number(n).toLocaleString("en-US")}
  function clearNode(n){if(!n)return;while(n.firstChild)n.removeChild(n.firstChild)}
  function hobsLink(text,fn){var b=el("button",text,"hobs-link");b.type="button";b.onclick=fn;return b}
  function hobsEmpty(title,hint,extra){var e=el("div",undefined,"empty");e.appendChild(el("strong",title));if(hint)e.appendChild(el("div",hint));if(extra)e.appendChild(extra);return e}
  function hobsStat(parent,value,label,sub,title){var c=el("div",undefined,"hobs-stat");c.appendChild(el("b",String(value),"hobs-stat-value"));c.appendChild(el("span",label,"hobs-stat-label"));if(sub)c.appendChild(el("span",sub,"hobs-stat-sub"));if(title)c.title=title;parent.appendChild(c);return c}
  function hobsReason(s,zh,en){var e=obsT("zh","en")==="en";var given=e?en:zh;if(typeof given==="string"&&given)return given;return (e?REASON_EN:REASON_ZH)[s]||s||"—"}
  function hobsMetricLabel(key){var mm=METRICS.filter(function(x){return x[0]===key})[0];return mm?obsT(mm[1],mm[2]):key}
  function hobsRangeLabel(id){var k=id||hobsRange;return (obsT("zh","en")==="en"?RANGE_EN:RANGE_ZH)[k]||k}
  function hobsAutonomyLevel(){try{var f=window.__hozoStatus&&window.__hozoStatus.frame;var a=f&&f.autonomy;if(a&&typeof a==="object"&&a.level!=null)return Number(a.level)||0;if(typeof a==="number")return a;return 0}catch(e){return 0}}
  function hobsGoSettings(tab){try{if(typeof setView==="function")setView("settings");if(typeof setSettingsTab==="function")setSettingsTab(tab||"frame")}catch(e){}}
  function hobsModelGate(){try{var mr=window.__hozoStatus&&window.__hozoStatus.modelReadiness;if(!mr||!mr.judge||!mr.prepare)return null;var jr=!!mr.judge.ready,pr=!!mr.prepare.ready;return {judge:jr,prepare:pr,count:(jr?1:0)+(pr?1:0),total:2,ready:jr&&pr}}catch(e){return null}}

  function hobsSetTab(name){
    if(TAB_ORDER.indexOf(name)<0)name="overview";
    hobsTab=name;try{localStorage.setItem("hozo-obs-tab",name)}catch(e){}
    Array.prototype.forEach.call(document.querySelectorAll("#hobsTabs [data-hobs-tab]"),function(b){var on=b.getAttribute("data-hobs-tab")===name;b.classList.toggle("active",on);b.setAttribute("aria-selected",on?"true":"false")});
    Array.prototype.forEach.call(document.querySelectorAll("[data-hobs-page]"),function(p){p.hidden=p.getAttribute("data-hobs-page")!==name});
  }
  function hobsUpdateRangeButtons(){
    Array.prototype.forEach.call(document.querySelectorAll("#hobsRanges [data-hobs-range]"),function(b){var on=b.getAttribute("data-hobs-range")===hobsRange;b.classList.toggle("on",on);b.setAttribute("aria-pressed",on?"true":"false")});
  }
  function hobsSetRange(r){if(RANGE_ORDER.indexOf(r)<0)return;if(hobsRange===r)return;hobsRange=r;try{localStorage.setItem("hozo-obs-range",r)}catch(e){}hobsUpdateRangeButtons();hobsLoad();}
  function hobsSetMetric(m){hobsMetric=m;hobsRender();}
  function hobsSetFilter(f){hobsFilter=f;hobsUpdateFilterChips();hobsRenderRequestList();}
  function hobsUpdateFilterChips(){Array.prototype.forEach.call(document.querySelectorAll("#hobsFilters [data-hobs-filter]"),function(b){b.classList.toggle("on",b.getAttribute("data-hobs-filter")===hobsFilter)})}
  function hobsPickRequest(id){hobsTab="requests";hobsSearch=String(id||"");hobsFilter="all";try{localStorage.setItem("hozo-obs-tab","requests")}catch(e){}hobsSetTab("requests");if(hobsData)hobsRender();try{var i=document.getElementById("hobsSearch");if(i){i.focus();if(i.select)i.select()}}catch(e){}}
  function hobsShortError(s){s=String(s||"");return s.length>240?s.slice(0,240)+"…":s}

  function hobsStamp(){
    var n=document.getElementById("obsUpdated");if(!n)return;
    if(!hobsUpdatedAt){n.textContent=obsT("更新于 —","updated —");return}
    n.textContent=obsT("更新于 ","updated ")+hobsClock(hobsUpdatedAt.toISOString())+(hobsError?obsT(" · 数据可能过期"," · data may be stale"):"");
  }
  window.__hobsRestamp=hobsStamp;
  function hobsShowError(){
    var n=document.getElementById("hobsError");if(!n)return;clearNode(n);
    if(!hobsError){n.hidden=true;return}
    n.hidden=false;n.appendChild(el("span",obsT("无法更新：","Update failed: ")+hobsShortError(hobsError)+(hobsUpdatedAt?obsT(" · 上次成功 "," · last success ")+hobsClock(hobsUpdatedAt.toISOString()):"")));
    var b=el("button",obsT("重试","Retry"),"secondary");b.type="button";b.onclick=function(){hobsLoad()};n.appendChild(document.createTextNode(" "));n.appendChild(b);
  }
  function hobsLoad(){
    var seq=++hobsSeq;
    if(hobsAbort){try{hobsAbort.abort()}catch(e){}}
    var controller=null;try{controller=new AbortController()}catch(e){}
    hobsAbort=controller;
    hobsLoading=true;
    var rb=document.getElementById("hobsRefresh");if(rb){rb.disabled=true;rb.setAttribute("aria-busy","true")}
    var token=(document.querySelector("meta[name=hozo-token]")||{}).content||"";
    var opts={headers:{"x-hozo-token":token}};if(controller)opts.signal=controller.signal;
    return fetch("/api/observability?range="+encodeURIComponent(hobsRange),opts)
      .then(function(r){if(!r.ok){return r.text().then(function(t){throw new Error("HTTP "+r.status+(t?": "+t.slice(0,140):""))})}return r.json()})
      .then(function(j){if(seq!==hobsSeq)return;hobsData=j;hobsError="";hobsUpdatedAt=new Date();hobsLoading=false;if(rb){rb.disabled=false;rb.removeAttribute("aria-busy")}hobsRender();hobsStamp();if(typeof updateStamp==="function")updateStamp();})
      .catch(function(e){if(seq!==hobsSeq)return;hobsError=String((e&&e.message)||e);hobsLoading=false;if(rb){rb.disabled=false;rb.removeAttribute("aria-busy")}hobsShowError();hobsStamp();});
  }
  window.loadObservability=hobsLoad;

  function hobsCoverNode(d){
    var c=d.coverage||{};var box=el("div",undefined,"hobs-cover");box.id="hobsCoverage";
    var bad=(c.ledger&&c.ledger.badLines||0)+(c.spans&&c.spans.badLines||0)+(c.usage&&c.usage.badLines||0);
    box.appendChild(el("div",obsT("覆盖","Coverage")+" · ledger "+(c.ledger?c.ledger.parsed+" / "+c.ledger.lines+obsT(" 行"," lines"):"—")+" · judge spans "+(c.spans?c.spans.parsed+" / "+c.spans.lines+obsT(" 条"," entries"):"—")+" · usage "+(c.usage?c.usage.parsed+" / "+c.usage.lines+obsT(" 条"," entries"):"—")+" · traces "+((c.traces&&c.traces.count)||0)+obsT(" 个","")+(bad?obsT(" · 已跳过 "+bad+" 行无法解析的记录（以下为下限）"," · skipped "+bad+" unparseable record lines (lower bound)"):""),""));
    box.appendChild(el("div",obsT("数据范围 ","Data range ")+hobsDateTime(c.firstRecordAt)+" → "+hobsDateTime(c.lastRecordAt)+obsT(" · 所选区间 "," · selected range ")+hobsDateTime(d.range.from)+" → "+hobsDateTime(d.range.to)));
    box.appendChild(el("div",obsT("本机 · 只读 · 无遥测 · ledger 跨域共享，不按 domain 筛选 · 成本按本地价目表估算，不是账单 · 未计价调用未计入成本 · 不合成健康分。","Local · read-only · no telemetry · ledger is shared across domains (not filtered by domain) · cost is estimated from the local price table, not a bill · unpriced calls are excluded from cost · no synthesized health score.")));
    return box;
  }

  function hobsNowBlock(){
    var st=window.__hozoStatus||{};var h=st.health||{};var cnt=st.counts||{};
    var p=el("section",undefined,"panel");p.id="hobsNow";
    p.appendChild(el("div",obsT("此刻 · 快照（不受时间范围影响）","Right now · snapshot (not affected by time range)"),"hobs-eyebrow"));
    var line=el("div",undefined,"hobs-nowline");
    line.appendChild(el("span",(h.healthy?obsT("● daemon 健康","● daemon healthy"):obsT("○ daemon 心跳已停","○ daemon heartbeat stopped"))+(h.lastTickAt?obsT(" · 上次 tick "," · last tick ")+hobsClock(h.lastTickAt,true):""),"hobs-health "+(h.healthy?"on":"off")));
    line.appendChild(el("span",obsT("当前窗 ","Current window ")+(cnt.dueNow==null?"—":cnt.dueNow)+obsT(" · 已排期 "," · Scheduled ")+(cnt.upcoming==null?"—":cnt.upcoming)+obsT(" · 已延后 "," · Deferred ")+((cnt.pausedByHozo==null&&cnt.deferredByUser==null)?"—":((cnt.pausedByHozo||0)+(cnt.deferredByUser||0)))+obsT(" · 已过期 "," · Expired ")+(cnt.missed==null?"—":cnt.missed)+obsT(" · 无需关注 "," · No attention needed ")+(cnt.digest==null?"—":cnt.digest)+obsT(" · 异常记录 "," · Anomaly records ")+((cnt.technical==null&&cnt.needsRepair==null)?"—":((cnt.technical||0)+(cnt.needsRepair||0)))+obsT(" · 已结束 "," · Closed ")+((cnt.handled==null&&cnt.closed==null)?"—":((cnt.handled||0)+(cnt.closed||0))),"hobs-now-sub"));
    p.appendChild(line);
    var mdl=st.model||{},j=mdl.judge||{},pm=mdl.prepare||{};
    var lastAt=st.lastEventAt||null;
    p.appendChild(el("div","judge "+(j.provider?j.provider+"/":"")+(j.id||"—")+" · key "+(j.key?"present":"missing")+" · prepare "+(pm.provider?pm.provider+"/":"")+(pm.id||"—")+" · key "+(pm.key?"present":"missing")+(lastAt?obsT(" · 最新记录 "," · latest record ")+hobsDateTime(lastAt):""),"hobs-now-sub"));
    var mg=hobsModelGate();if(mg){var gline=el("div",mg.ready?obsT("Hozo 已启用（Judge/Prepare "+mg.count+"/2）；配置的自主等级 "+hobsAutonomyLevel()+" 生效。","Hozo enabled (Judge/Prepare "+mg.count+"/2); configured autonomy level "+hobsAutonomyLevel()+" is in effect."):obsT("Hozo 未启用（Judge/Prepare "+mg.count+"/2）；配置的自主等级 "+hobsAutonomyLevel()+" 不生效，等待模型就绪；请求会保守交给你处理。","Hozo disabled (Judge/Prepare "+mg.count+"/2); configured autonomy level "+hobsAutonomyLevel()+" is not in effect until the models are ready; requests are handed to you conservatively."),"hobs-now-sub "+(mg.ready?"on":"off"));gline.id="hobsModelGate";p.appendChild(gline)}
    var sp=st.spend||{},bd=(st.frame&&st.frame.budget)||{};
    p.appendChild(el("div","deep "+(sp.deepUsed||0)+" / "+(bd.deepPerDay==null?"∞":bd.deepPerDay)+" · glance "+(sp.glanceUsed||0)+" / "+(bd.glancePerDay==null?"∞":bd.glancePerDay)+obsT(" · 打断/小时 "," · interrupts/hr ")+(sp.interruptionsLastHour||0),"hobs-now-sub"));
    return p;
  }

  function hobsKpi(d){
    var o=d.overview,j=d.judge.summary,has=d.judge.total>0;
    var box=el("div",undefined,"hobs-stats");box.id="hobsKpi";
    hobsStat(box,hobsNum(o.received),obsT("收到","Received"),obsT("请求 · ","Requests · ")+o.receivedEvents+obsT(" 条事件"," events"));
    hobsStat(box,hobsNum(o.judged),obsT("判断","Judged"),d.judge.ledgerJudgeEvents+obsT(" 条 judge 事件"," judge events"));
    hobsStat(box,hobsNum(o.prepared),obsT("转化","Prepared"),o.preparedEvents+obsT(" 条 prepared 事件"," prepared events"));
    hobsStat(box,hobsNum(o.delivered),obsT("交付","Delivered"),o.deliveryEvents+obsT(" 条 delivery 事件"," delivery events"));
    var costVal=has?(o.judgeUnknownCost===d.judge.total?"—":hobsUsd(o.judgeCost)):"—";
    hobsStat(box,costVal,obsT("判断估算成本","Judge est. cost"),has?(o.judgeUnknownCost?o.judgeUnknownCost+obsT(" 条未计价"," unpriced"):obsT("按价目表估算","Estimated at local price table")):obsT("无 judge 样本","No judge samples"));
    hobsStat(box,has?(Math.round(j.p50Latency)+" / "+Math.round(j.p95Latency)+" ms"):"—",obsT("判断延迟 p50 / p95","Judge latency p50 / p95"),has?"n="+d.judge.total:obsT("无 judge 样本","No judge samples"));
    hobsStat(box,has?(j.errors+" ("+hobsPct(j.errors,d.judge.total)+")"):"—",obsT("判断错误","Judge errors"),has?("fallback "+j.fallback+obsT(" · 稳定率 "," · stability ")+(j.cutGroups?Math.round(j.stabilityRate*100)+"%":"—")):"n=0");
    return box;
  }

  function hobsBars(box,pairs,labelFn,total){
    if(!pairs||!pairs.length){box.appendChild(el("div",obsT("— 无记录","— no records"),"hobs-small"));return}
    var max=0;pairs.forEach(function(p){if(p.count>max)max=p.count});
    pairs.forEach(function(p){
      var line=el("div",undefined,"hobs-barline");var top=el("div",undefined,"hobs-barline-top");
      top.appendChild(el("span",labelFn(p.key)));top.appendChild(el("span",p.count+(total?" · "+hobsPct(p.count,total):"")));
      line.appendChild(top);var mini=el("div",undefined,"hobs-mini");var fill=el("i");fill.style.width=(max?Math.max(2,Math.round(100*p.count/max)):0)+"%";mini.appendChild(fill);line.appendChild(mini);box.appendChild(line);
    });
  }
  function hobsDistBox(title,pairs,labelFn){
    var box=el("div",undefined,"hobs-box");box.appendChild(el("h3",title));
    var total=0;(pairs||[]).forEach(function(p){total+=p.count});
    hobsBars(box,pairs||[],labelFn,total);return box;
  }

  function hobsDrawActivity(panel,d){
    var o=d.overview,sect=el("div",undefined,"hobs-subpanel");sect.id="hobsActivity";
    sect.appendChild(el("h3",obsT("活动","Activity"),"hobs-sub-title"));
    var chips=el("div",undefined,"hobs-chips");chips.id="hobsMetricChips";
    METRICS.forEach(function(m){var b=el("button",obsT(m[1],m[2]),"chip"+(hobsMetric===m[0]?" on":""));b.type="button";b.setAttribute("data-hobs-metric",m[0]);b.onclick=function(){hobsSetMetric(m[0])};chips.appendChild(b)});
    sect.appendChild(chips);
    var buckets=o.buckets||[];var chart=el("div",undefined,"hobs-chart");chart.id="hobsActivityChart";chart.setAttribute("data-metric",hobsMetric);chart.setAttribute("role","img");
    chart.setAttribute("aria-label",obsT("活动图 ","Activity chart ")+hobsMetricLabel(hobsMetric));
    var vals=buckets.map(function(b){return hobsMetric==="cost"?Number(b.cost)||0:Number(b[hobsMetric])||0});
    var max=Math.max.apply(null,vals.concat([0]));
    if(!buckets.length){chart.appendChild(el("div",obsT("无图数据：所选区间没有时间桶。","No chart data: no time buckets in the selected range."),"hobs-small"))}
    else buckets.forEach(function(b,i){
      var val=vals[i];var col=el("div",undefined,"hobs-barcol"+(b.unrecorded?" unrecorded":""));var bar=el("div",undefined,"hobs-bar");
      if(b.unrecorded)bar.style.height="46px";else bar.style.height=(val>0?Math.max(3,Math.round(val/max*46)):0)+"px";
      col.title=hobsDateTime(b.from)+" → "+hobsClock(b.to)+" · "+(hobsMetric==="cost"?hobsCostText(b):val)+" · "+obsT("收到 ","Received ")+b.received+" · "+obsT("判断 ","Judged ")+b.judged+" · "+obsT("转化 ","Prepared ")+b.prepared+" · "+obsT("交付 ","Delivered ")+b.delivered+" · spans "+b.spans+(b.unknownCost&&hobsMetric!=="cost"?" · "+b.unknownCost+obsT(" 条未计价 span"," unpriced spans"):"");
      col.appendChild(bar);chart.appendChild(col);
    });
    sect.appendChild(chart);
    if(buckets.length){var ax=el("div",undefined,"hobs-axis");ax.appendChild(el("span",hobsDateTime(buckets[0].from)));ax.appendChild(el("span",obsT("每"+(d.range.bucket==="hour"?"小时":d.range.bucket==="day"?"天":d.range.bucket==="week"?"周":"月")+" · ","per "+(d.range.bucket==="hour"?"hour":d.range.bucket==="day"?"day":d.range.bucket==="week"?"week":"month")+" · ")));ax.appendChild(el("span",hobsDateTime(buckets[buckets.length-1].to)));sect.appendChild(ax)}
    sect.appendChild(el("div",obsT("柱 = 事件数（未去重）；成本列只算已计价 span，未计价单列（不当作 $0）；斜线柱 = 未记录，不是 0。","Bars = event count (not deduplicated); the cost column counts priced spans only, unpriced ones are shown separately (not $0); striped bars = unrecorded, not 0."),"hobs-small"));
    if(buckets.length){
      var det=el("details",undefined,"hobs-data-table");det.appendChild(el("summary",obsT("数据表","Data table")));
      var tbl=el("table",undefined,"hobs-table");var hd=el("tr");[obsT("时间","Time"),obsT("收到","Received"),obsT("判断","Judged"),obsT("转化","Prepared"),obsT("交付","Delivered"),"spans",obsT("成本","Cost")].forEach(function(t){hd.appendChild(el("th",t))});tbl.appendChild(hd);
      buckets.forEach(function(b){var tr=el("tr");tr.appendChild(el("td",hobsDateTime(b.from)+(b.unrecorded?obsT(" · 未记录"," · unrecorded"):"")));[b.received,b.judged,b.prepared,b.delivered,b.spans,hobsCostText(b)].forEach(function(v){tr.appendChild(el("td",String(v)))});tbl.appendChild(tr)});
      det.appendChild(tbl);sect.appendChild(det);
    }
    panel.appendChild(sect);
  }

  function hobsUsageBlock(d){
    var u=d.overview.usage,p=el("section",undefined,"panel");p.id="hobsUsagePanel";p.appendChild(el("h2",obsT("用量与成本","Usage & cost")));
    var b=el("div");b.id="hobsUsage";
    if(!u.records)b.appendChild(el("div",obsT("没有 usage 记录。","No usage records."),"hobs-empty-inline"));
    else {
      b.appendChild(el("div",obsT("全部 attention 调用 ","All attention calls ")+u.records+obsT(" 条 · 输入 "," records · input ")+hobsNum(u.inputTokens)+obsT(" · 输出 "," · output ")+hobsNum(u.outputTokens)+obsT(" · 缓存读 "," · cache read ")+hobsNum(u.cacheReadTokens)+obsT(" · 缓存写 "," · cache write ")+hobsNum(u.cacheWriteTokens),"hobs-now-sub"));
      b.appendChild(el("div",obsT("按本地价目表估算 ","Estimated at local price table ")+hobsUsd(u.cost)+(u.unpriced?" · "+u.unpriced+obsT(" 条未计价（未计入）"," unpriced (excluded)"):""),"hobs-now-sub"));
    }
    b.appendChild(el("div",obsT("来源：usage.jsonl。当前没有 stage 标记，无法拆 judge / prepare / transform / frame-draft；与上方判断成本重叠，不能相加。","Source: usage.jsonl. No stage markers yet, so it cannot be split into judge / prepare / transform / frame-draft; it overlaps the judge cost above and cannot be added to it."),"hobs-small"));
    p.appendChild(b);return p;
  }

  function hobsRecentBlock(d){
    var p=el("section",undefined,"panel");p.id="hobsRecentPanel";p.appendChild(el("h2",obsT("最近活动","Recent activity")));
    var list=el("div");list.id="hobsRecent";
    var rs=d.overview.recent||[];
    if(!rs.length)list.appendChild(el("div",obsT("没有最近活动。","No recent activity."),"hobs-empty-inline"));
    rs.forEach(function(ev){
      var row=el("button",undefined,"hobs-recent-row");row.type="button";
      row.appendChild(el("span",hobsClock(ev.at),"hobs-time"));row.appendChild(el("span",ev.kind||"","hobs-kind"));row.appendChild(el("span",hobsRecentText(ev.text||""),"hobs-recent-text"));
      if(ev.requestId){row.setAttribute("data-clickable","1");row.title=obsT("打开请求 ","Open request ")+ev.requestId;row.onclick=function(){hobsPickRequest(ev.requestId)}}else{row.disabled=true}
      list.appendChild(row);
    });
    p.appendChild(list);return p;
  }

  function hobsRenderOverview(root,d){
    clearNode(root);root.appendChild(hobsNowBlock());
    if(!d.overview.hasActivity){
      var hist=d.history||{};var hasHist=(hist.ledgerEvents||0)>0||(hist.judgeSpans||0)>0||(hist.usageRecords||0)>0;
      var e=hobsEmpty(hasHist?obsT("这个区间没有活动。","No activity in this range."):obsT("还没有 Hozo 活动","No Hozo activity yet"),
        hasHist?(obsT("历史有 ","History has ")+(hist.ledgerEvents||0)+obsT(" 条 ledger 事件、"," ledger events, ")+Number(hist.judgeSpans||0)+obsT(" 条 judge span；最近一条在 "," judge spans; latest at ")+hobsDateTime(d.coverage&&d.coverage.lastRecordAt)+obsT("。",".")):obsT("接入 source 后，下一条请求会出现在这里。","After a source is connected, the next request will appear here."));
      if(hasHist&&hobsRange!=="all"){var b=el("button",obsT("查看全部","View all"),"secondary");b.type="button";b.onclick=function(){hobsSetRange("all")};e.appendChild(b)}
      else if(!hasHist){var g=el("button",obsT("去设置 → Sources","Go to Settings → Sources"),"secondary");g.type="button";g.onclick=function(){hobsGoSettings("sources")};e.appendChild(g)}
      var ep=el("section",undefined,"panel");ep.id="hobsEmpty";ep.appendChild(e);root.appendChild(ep);root.appendChild(hobsCoverNode(d));return;
    }
    var p=el("section",undefined,"panel");p.id="hobsOverviewPanel";p.appendChild(el("h2",obsT("所选区间 · ","Selected range · ")+hobsRangeLabel(d.range.id)));
    p.appendChild(hobsKpi(d));
    p.appendChild(el("div",obsT("单位：请求 = distinct request id；事件 = ledger 行。成本 = 判断 span 的已计价估算。","Units: requests = distinct request id; events = ledger lines. Cost = priced estimate of judge spans."),"hobs-small"));
    hobsDrawActivity(p,d);
    var totalAlloc=0;(d.overview.dispositions||[]).forEach(function(x){totalAlloc+=x.count});
    var split=el("div",undefined,"hobs-split");
    split.appendChild(hobsDistBox(obsT("去向 · 最新处置","Outcome · latest disposition"),d.overview.dispositions,function(k){return typeof uiDispositionLabel==="function"?uiDispositionLabel(k):k}));
    split.appendChild(hobsDistBox(obsT("形式","Form"),d.overview.forms,function(k){return typeof uiFormLabel==="function"?uiFormLabel(k):k}));
    split.appendChild(hobsDistBox(obsT("桶","Bucket"),d.overview.bucketCounts,function(k){return ({exception:obsT("例外","Exception"),monitor:obsT("监控","Monitor"),investment:obsT("投资","Investment")})[k]||k}));
    p.appendChild(split);root.appendChild(p);
    root.appendChild(hobsUsageBlock(d));root.appendChild(hobsRecentBlock(d));root.appendChild(hobsCoverNode(d));
  }

  function hobsRouteDecision(d){
    var p=el("section",undefined,"panel");p.id="hobsRouteLatest";
    var hd=el("div",undefined,"hobs-section-head");hd.appendChild(el("h2",obsT("最近一次决定","Latest decision")));hd.appendChild(el("span",hobsDateTime(d.at)+" · "+(d.source||"—"),"hobs-small"));p.appendChild(hd);
    var tl=el("div");tl.appendChild(el("strong",(d.summary||d.requestId).slice(0,160)));tl.appendChild(el("span"," · "+d.requestId,"hobs-mono"));tl.appendChild(document.createTextNode(" "));tl.appendChild(hobsLink(obsT("查看请求 →","View request →"),function(){hobsPickRequest(d.requestId)}));p.appendChild(tl);
    var chain=el("div",undefined,"hobs-chain");
    function nd(t){chain.appendChild(el("span",t,"hobs-node"))}
    function ar(){chain.appendChild(el("span","→","hobs-arrow"))}
    nd(obsT("请求 ","Request ")+(d.source||"?")+" · "+(d.judged?d.judged.classification:"?")+" · p"+d.priority);ar();
    nd(obsT("判断 ","Judge ")+(d.judged?d.judged.classification+"/"+d.judged.form:"—")+(d.span?" · "+d.span.engine:""));ar();
    nd(obsT("处置 ","Disposition ")+(typeof uiDispositionLabel==="function"?uiDispositionLabel(d.disposition):d.disposition));ar();
    nd(obsT("形式 ","Form ")+(typeof uiFormLabel==="function"?uiFormLabel(d.form):d.form)+" · "+obsT("桶 ","Bucket ")+(d.bucket||"—"));ar();
    nd(obsT("窗口 ","Window ")+(d.windowId||"—")+(d.windowDate?" · "+d.windowDate:""));ar();
    nd(obsT("交付 ","Delivered ")+(d.deliveredAt?hobsClock(d.deliveredAt):"—"));ar();
    nd(obsT("结果 ","Outcome ")+(d.actedAt?obsT("已动作 ","Acted ")+hobsClock(d.actedAt):(d.surfacedAt?obsT("已浮现 ","Surfaced ")+hobsClock(d.surfacedAt):(d.visibility||"—"))));
    p.appendChild(chain);
    var why=el("div",undefined,"hobs-why");
    why.appendChild(el("div",obsT("为什么（记录值） · reason=","Why (recorded value) · reason=")+d.reason+" · "+hobsReason(d.reason,d.reasonLabel,d.reasonLabelEn)+" · rev "+(d.revision||1)+(d.policyRef?" · policyRef "+d.policyRef:"")+(d.judged?" · judged.form="+d.judged.form:"")+(d.bucket?" · bucket="+d.bucket:"")));
    if(d.judged&&d.judged.rationale)why.appendChild(el("div","judged.rationale: "+d.judged.rationale,"hobs-small"));
    if(d.span)why.appendChild(el("div",obsT("最近 span: ","Latest span: ")+d.span.engine+" · "+d.span.provider+"/"+d.span.modelId+" · "+Math.round(d.span.latencyMs||0)+"ms · "+(d.span.costKnown===false?obsT("成本未知","cost unknown"):hobsUsd(d.span.cost)),"hobs-small"));
    why.appendChild(el("div",obsT("逐门槛过程未记录：这是最终 reason，不是完整路径。","Per-gate trace was not recorded: this is the final reason, not the full path."),"hobs-small"));
    p.appendChild(why);return p;
  }

  function hobsRenderRouting(root,d){
    clearNode(root);var rt=d.routing;
    if(!rt.latest){
      var ep=el("section",undefined,"panel");ep.id="hobsRouteEmpty";var hist=d.history||{};var noHist=(hist.allocationEvents||0)===0;
      var e2=hobsEmpty(noHist?obsT("还没有 allocation 事件。","No allocation events yet."):obsT("这个区间没有路由记录。","No routing records in this range."),noHist?"":obsT("历史有 ","History has ")+Number(hist.allocationEvents||0)+obsT(" 条 allocation，在所选区间之外。"," allocations, outside the selected range."));
      if(!noHist&&hobsRange!=="all"){var b=el("button",obsT("查看全部","View all"),"secondary");b.type="button";b.onclick=function(){hobsSetRange("all")};e2.appendChild(b)}
      ep.appendChild(e2);root.appendChild(ep);root.appendChild(hobsCoverNode(d));return;
    }
    root.appendChild(hobsRouteDecision(rt.latest));
    var cp=el("section",undefined,"panel");cp.appendChild(el("h2",obsT("计数 · 所选区间","Counts · selected range")));var st=el("div",undefined,"hobs-stats");st.id="hobsRouteCounters";
    var has=d.judge.total>0,c=rt.counters;
    hobsStat(st,hobsNum(c.received),obsT("区间收到","Received in range"),"distinct "+obsT("请求","requests"));
    hobsStat(st,c.revisedRequests+" / "+c.allocationEvents,obsT("复判","Re-decisions"),"rev>1 "+obsT("请求","requests")+" / allocation "+obsT("事件","events"));
    hobsStat(st,has?c.judgeFallbacks:"—",obsT("判断回退","Judge fallback"),has?"fallback spans":obsT("无 judge span","No judge span"));
    hobsStat(st,hobsNum(c.deliveryBlocked),obsT("被拦交付","Blocked deliveries"),"delivery_blocked "+obsT("事件","events"));
    hobsStat(st,has?c.judgeErrors:"—",obsT("判断错误","Judge errors"),has?"error spans":obsT("无 judge span","No judge span"));
    cp.appendChild(st);root.appendChild(cp);
    var rp=el("section",undefined,"panel");rp.appendChild(el("h2",obsT("原因分布 · 最新处置","Reason distribution · latest disposition")));var box=el("div");box.id="hobsRouteReasons";
    var rtTotal=0;(rt.reasons||[]).forEach(function(r){rtTotal+=r.count});
    hobsBars(box,(rt.reasons||[]).map(function(r){return {key:r.key,count:r.count}}),function(k){var ls=(rt.reasonLabels||{})[k]||{};var t=hobsReason(k,ls.zh,ls.en);return t===k?k:t+" · "+k},rtTotal);
    rp.appendChild(box);rp.appendChild(el("div",obsT("每个请求取最新 allocation；reason 来自 allocation.reason。","One latest allocation per request; reason comes from allocation.reason."),"hobs-small"));root.appendChild(rp);
    var lp=el("section",undefined,"panel");lp.appendChild(el("h2",obsT("最新路由记录","Latest routing records")));var list=el("div");list.id="hobsRouteList";
    (rt.decisions||[]).forEach(function(x){
      var row=el("div",undefined,"hobs-decision-row");
      row.appendChild(el("span",hobsClock(x.at),"hobs-time"));
      row.appendChild(hobsLink((x.summary||x.requestId).slice(0,110),function(){hobsPickRequest(x.requestId)}));
      row.appendChild(el("span",(typeof uiDispositionLabel==="function"?uiDispositionLabel(x.disposition):x.disposition)+"/"+(typeof uiFormLabel==="function"?uiFormLabel(x.form):x.form)+" · "+hobsReason(x.reason,x.reasonLabel,x.reasonLabelEn)+" · rev "+(x.revision||1),"hobs-small"));
      row.appendChild(el("span","p"+(x.priority==null?"—":x.priority),"hobs-small"));
      list.appendChild(row);
    });
    lp.appendChild(list);if(rt.decisions.length<rt.latestAllocations)lp.appendChild(el("div",obsT("最新 ","Latest ")+rt.decisions.length+obsT(" 条 / 共 "," of ")+rt.latestAllocations+obsT(" 条（全部最新 allocation）"," (all latest allocations)"),"hobs-small"));
    root.appendChild(lp);root.appendChild(hobsCoverNode(d));
  }

  function hobsJudgePanel(d){
    var p=el("section",undefined,"panel");p.id="hobsJudgePanel";
    var hd=el("div",undefined,"hobs-section-head");hd.appendChild(el("h2",obsT("判断 Judge","Judge")));hd.appendChild(el("span",obsT("读请求 → class / priority / v / form；不直接交付","Reads request → class / priority / v / form; does not deliver directly"),"hobs-small"));p.appendChild(hd);
    var st=window.__hozoStatus||{},m=(st.model&&st.model.judge)||{};
    var prov=el("div",undefined,"hobs-judge-provenance");prov.id="hobsJudgeProvenance";
    prov.appendChild(el("div",obsT("当前配置 judge · ","Current judge config · ")+(m.provider||"?")+"/"+(m.id||"?")+" · key "+(m.key?"present":"missing")));
    var spans=d.judge.spans||[],latest=spans[0];
    if(latest)prov.appendChild(el("div",obsT("最近一次调用 · ","Latest call · ")+hobsDateTime(latest.at)+" · "+(latest.engine||"?")+" · "+(latest.provider||"?")+"/"+(latest.modelId||"?")+" · "+(latest.classification||"?")+"/"+(latest.form||"?")+" · "+obsT("区间 n=","range n=")+d.judge.total));
    prov.appendChild(el("div",obsT("来源：judge-spans.jsonl（telemetry，非 ledger）· 下方汇总覆盖所选区间全部 span，不只最近 50 条。","Source: judge-spans.jsonl (telemetry, not ledger) · the summary below covers all spans in the selected range, not just the latest 50."),"hobs-small"));
    if(latest&&m.id&&latest.modelId&&m.id!==latest.modelId)prov.appendChild(el("div",obsT("≠ 当前配置的 model 与最近一次调用不同：历史调用保留当时值。","≠ The configured model differs from the latest call: historical calls keep the model used then."),"hobs-small"));
    if(m.key===false)prov.appendChild(el("div",obsT("当前未配置 judge 模型；历史 span 仍保留。","No judge model configured; historical spans are kept."),"hobs-small"));
    p.appendChild(prov);
    if(!d.judge.total){
      var e=el("div",undefined,"empty");var hist=d.history||{};
      if(d.judge.ledgerJudgeEvents>0){e.appendChild(el("strong",obsT("有 ","There are ")+d.judge.ledgerJudgeEvents+obsT(" 条 judge 决策，但没有 judge span"," judge decisions, but no judge spans")));e.appendChild(el("div",obsT("这是未观测，不是没有判断。","This is unobserved, not an absence of judgment.")))}
      else if(hobsRange!=="all"&&(hist.judgeSpans||0)>0){e.appendChild(el("strong",obsT("这个区间没有 judge span。","No judge spans in this range.")));e.appendChild(el("div",obsT("历史有 ","History has ")+(hist.judgeSpans||0)+obsT(" 条 judge span，在所选区间之外。"," judge spans, outside the selected range.")));var ab=el("button",obsT("查看全部","View all"),"secondary");ab.type="button";ab.onclick=function(){hobsSetRange("all")};e.appendChild(ab)}
      else{e.appendChild(el("strong",obsT("还没有判断样本。","No judge samples yet.")));e.appendChild(el("div",obsT("下一次 judge 调用会显示 latency / tokens / cost / fallback。","The next judge call will show latency / tokens / cost / fallback.")));if(!m.key)e.appendChild(el("div",obsT("当前未配置 judge 模型。","No judge model configured."),"hobs-small"))}
      p.appendChild(e);return p;
    }
    var sum=d.judge.summary;
    if(spans.length&&spans.every(function(s){return s.engine==="rule"}))p.appendChild(el("div",obsT("最近 ","Latest ")+spans.length+obsT(" 条判断都是规则判定（engine=rule）。"," judge decisions are all rule-based (engine=rule)."),"hobs-small"));
    var stats=el("div",undefined,"hobs-stats");stats.id="hobsJudgeSummary";
    hobsStat(stats,d.judge.total,obsT("样本 n","Samples n"),"judge spans");
    hobsStat(stats,Math.round(sum.p50Latency)+" ms","p50","");
    hobsStat(stats,Math.round(sum.p95Latency)+" ms","p95","");
    hobsStat(stats,sum.errors+" ("+hobsPct(sum.errors,d.judge.total)+")",obsT("错误","Errors"),"error spans");
    hobsStat(stats,sum.fallback,obsT("回退","Fallback"),"fallback");
    hobsStat(stats,sum.cutGroups?Math.round(sum.stabilityRate*100)+"%":"—",obsT("cut 稳定率","Cut stability"),sum.cutGroups?sum.cutGroups+obsT(" cut 组 · unstable "," cut groups · unstable ")+sum.unstableGroups:obsT("无 cut 组","No cut groups"));
    hobsStat(stats,(sum.unknownCost===d.judge.total)?"—":hobsUsd(sum.knownCost),obsT("判断估算成本","Judge est. cost"),sum.unknownCost?sum.unknownCost+obsT(" 条未计价（未计入）"," unpriced (excluded)"):obsT("按价目表估算，不是账单","Estimated at price table, not a bill"));
    p.appendChild(stats);
    var alerts=[];
    if(sum.errorRate>=.2)alerts.push(obsT("错误率 ","Error rate ")+Math.round(sum.errorRate*100)+"% — "+obsT("检查 provider/key 或降级规则","check provider/key or fallback rules"));
    if(sum.errorRateDelta>=.2)alerts.push(obsT("错误率上升 ","Error rate up ")+Math.round(sum.errorRateDelta*100)+"pt — "+obsT("看最近 10 条","check the last 10"));
    if(sum.p95Latency>=15000)alerts.push("p95 "+Math.round(sum.p95Latency)+obsT("ms — 检查限流/超时","ms — check rate limits/timeouts"));
    if(alerts.length)p.appendChild(el("div","⚠ "+alerts.join(" · "),"judge-alert"));
    var ek=sum.errorKinds||{},ekeys=Object.keys(ek);
    p.appendChild(el("div","errorKinds · "+(ekeys.length?ekeys.map(function(k){return k+":"+ek[k]}).join(" / "):"—")+" · recent "+Math.round(sum.recentErrorRate*100)+"% · prior "+Math.round(sum.priorErrorRate*100)+"% · Δ "+Math.round(sum.errorRateDelta*100)+"pt","hobs-small"));
    p.appendChild(el("div",obsT("稳定率按 cutHash 粗分组，不是完整上下文；divergence ","Stability groups coarsely by cutHash, not full context; divergence ")+sum.divergenceGroups+obsT(" 组。p50/p95 只测 judge span，不含等待窗口。"," groups. p50/p95 measure judge spans only, excluding waiting windows."),"hobs-small"));
    var chart=el("div",undefined,"hobs-chart");chart.id="hobsJudgeChart";chart.setAttribute("role","img");chart.setAttribute("aria-label",obsT("判断延迟走势","Judge latency trend"));
    var jb=d.judge.buckets||[],maxLat=1;var anyN=false;
    jb.forEach(function(b){if(b.n>0){anyN=true;if(b.p95!=null&&b.p95>maxLat)maxLat=b.p95;if(b.p50!=null&&b.p50>maxLat)maxLat=b.p50}});
    if(!anyN)chart.appendChild(el("div",obsT("这个区间没有 judge span，无图。","No judge spans in this range; nothing to chart."),"hobs-small"));
    else jb.forEach(function(b){var col=el("div",undefined,"hobs-barcol"+(b.unrecorded?" unrecorded":""));var bar=el("div",undefined,"hobs-bar");if(b.unrecorded)bar.style.height="46px";else if(b.n>0&&b.p50!=null)bar.style.height=Math.max(3,Math.round(b.p50/maxLat*46))+"px";col.title=hobsDateTime(b.from)+" · n="+b.n+" · p50 "+(b.p50==null?"—":Math.round(b.p50)+"ms")+" · p95 "+(b.p95==null?"—":Math.round(b.p95)+"ms")+" · "+hobsCostText(b);col.appendChild(bar);chart.appendChild(col)});
    p.appendChild(el("h3",obsT("延迟走势（p50 柱，p95 见 title / 数据表）","Latency trend (p50 bars; see title / data table for p95)"),"hobs-sub-title"));p.appendChild(chart);
    if(anyN){var jd=el("details",undefined,"hobs-data-table");jd.appendChild(el("summary",obsT("数据表","Data table")));var jt=el("table",undefined,"hobs-table");var jh=el("tr");[obsT("时间","Time"),"n","p50","p95","errors",obsT("成本","Cost")].forEach(function(t){jh.appendChild(el("th",t))});jt.appendChild(jh);jb.forEach(function(b){var tr=el("tr");tr.appendChild(el("td",hobsDateTime(b.from)));[b.n,b.p50==null?"—":Math.round(b.p50)+"ms",b.p95==null?"—":Math.round(b.p95)+"ms",b.errors,hobsCostText(b)].forEach(function(v){tr.appendChild(el("td",String(v)))});jt.appendChild(tr)});jd.appendChild(jt);p.appendChild(jd)}
    var lh=el("h3",obsT("最近判断 span（最新在前）","Recent judge spans (newest first)"),"hobs-sub-title");p.appendChild(lh);
    var list=el("div",undefined,"hobs-judge-rows");list.id="hobsJudgeList";
    spans.slice(0,50).forEach(function(s){
      var det=el("details",undefined,"hobs-span"+(s.error?" err":""));det.setAttribute("data-request-id",s.requestId||"");
      var sm=el("summary");sm.appendChild(el("span",hobsClock(s.at)+" · "+s.engine+" · "+s.provider+"/"+s.modelId+" · "+s.classification+"/"+s.form+" · "+Math.round(s.latencyMs||0)+"ms · "+s.inputTokens+"→"+s.outputTokens+" tok · "+(s.costKnown===false?obsT("成本未知","cost unknown"):hobsUsd(s.cost))+" · cut "+(s.cutHash?s.cutHash.slice(0,8):"—"),"hobs-span-main"));
      if(s.error)sm.appendChild(el("span","error · "+(s.errorKind||"unknown")+(s.fallback?" · fallback "+s.fallback:""),"hobs-span-sub"));
      det.appendChild(sm);
      var body=el("div",undefined,"hobs-span-body");
      body.appendChild(el("div","requestId "+s.requestId+" · confidence "+(s.confidence==null?"—":s.confidence)+" · fallback "+(s.fallback||"—")+" · traceId "+(s.traceId||"—")));
      if(s.error)body.appendChild(el("div","error: "+String(s.error).slice(0,300),"hobs-small"));
      var actions=el("div",undefined,"hobs-actions");var box=el("div");
      if(s.traceId){var tb=el("button",obsT("查看调用 trace","View call trace"),"secondary");tb.type="button";tb.setAttribute("aria-expanded","false");tb.onclick=function(){hobsLoadTrace(s.traceId,box,tb)};actions.appendChild(tb)}else actions.appendChild(el("span",obsT("没有 traceId","No traceId"),"hobs-small"));
      body.appendChild(actions);body.appendChild(box);det.appendChild(body);list.appendChild(det);
    });
    p.appendChild(list);
    if(d.judge.total>Math.min(50,d.judge.total))p.appendChild(el("div",obsT("显示最近 50 条 / 区间共 ","Showing latest 50 / ")+d.judge.total+obsT(" 条；汇总仍覆盖全部。"," in range; the summary still covers all."),"hobs-small"));
    return p;
  }

  function hobsEngineCount(arr,key){var n=0;(arr||[]).forEach(function(x){if(x.key===key)n=x.count});return n}
  function hobsPreparePanel(d){
    var p=el("section",undefined,"panel");p.id="hobsPreparePanel";
    var hd=el("div",undefined,"hobs-section-head");hd.appendChild(el("h2",obsT("转化 Prepare","Prepare")));hd.appendChild(el("span",obsT("把请求压成可读的决策草稿；不发送、不执行","Turns requests into a readable decision draft; does not send or act"),"hobs-small"));p.appendChild(hd);
    var pr=d.prepare;var prov=el("div",undefined,"hobs-judge-provenance");
    prov.appendChild(el("div",obsT("来源：ledger prepared 事件（不是独立 span）· prepare 需要 autonomy ≥ 1 的 prepare_context。","Source: ledger prepared events (not standalone spans) · prepare requires autonomy ≥ 1 prepare_context.")));
    prov.appendChild(el("div",obsT("延迟 / tokens / 成本 / 错误：已写入 state/stage-spans.jsonl；此页尚未展示（不显示假 0）。","Latency / tokens / cost / errors: written to state/stage-spans.jsonl; this page does not show them yet (no fake 0s)."),"hobs-small"));
    p.appendChild(prov);
    if(pr.events===0){
      var e=el("div",undefined,"empty");var histp=d.history||{};
      if(hobsRange!=="all"&&(histp.preparedEvents||0)>0){e.appendChild(el("strong",obsT("这个区间没有 prepared 事件。","No prepared events in this range.")));e.appendChild(el("div",obsT("历史有 ","History has ")+Number(histp.prepared||0)+obsT(" 个请求、"," requests, ")+Number(histp.preparedEvents||0)+obsT(" 条 prepared 事件，在所选区间之外。"," prepared events, outside the selected range.")));var abp=el("button",obsT("查看全部","View all"),"secondary");abp.type="button";abp.onclick=function(){hobsSetRange("all")};e.appendChild(abp)}
      else if(hobsModelGate()&&!hobsModelGate().ready){var mgg=hobsModelGate();e.appendChild(el("strong",obsT("Hozo 未启用（Judge/Prepare "+mgg.count+"/2）：Hozo 不写 prepared。","Hozo disabled (Judge/Prepare "+mgg.count+"/2): Hozo does not write prepared.")));e.appendChild(el("div",obsT("配置的自主等级 "+hobsAutonomyLevel()+" 不生效；请求会保守交给你处理。","Configured autonomy level "+hobsAutonomyLevel()+" is not in effect; requests are handed to you conservatively.")));var mgb=el("button",obsT("去设置 → 模型","Go to Settings → Model"),"secondary");mgb.type="button";mgb.onclick=function(){hobsGoSettings("model")};e.appendChild(mgb)}
      else if(hobsAutonomyLevel()===0){e.appendChild(el("strong",obsT("当前自主级别 0：Hozo 不写 prepared。","Autonomy level 0: Hozo does not write prepared.")));e.appendChild(el("div",obsT("升到 1 才会生成转化草稿。","Raise to level 1 to generate prepared drafts.")));var gb=el("button",obsT("去设置 → 自主","Go to Settings → Autonomy"),"secondary");gb.type="button";gb.onclick=function(){hobsGoSettings("autonomy")};e.appendChild(gb)}
      else{e.appendChild(el("strong",obsT("还没有 prepared 事件。","No prepared events yet.")));e.appendChild(el("div",obsT("下一次被处理的请求会写入。","The next handled request will write one.")))}
      p.appendChild(e);return p;
    }
    var stats=el("div",undefined,"hobs-stats");stats.id="hobsPrepareSummary";
    hobsStat(stats,hobsNum(pr.requests),obsT("有 prepared 的请求","Requests with prepared"),obsT("事件 ","Events ")+pr.events);
    hobsStat(stats,pr.requests+" / "+(d.overview.received||0),obsT("有 prepared / 收到","Prepared / received"),obsT("按请求最新","latest per request"));
    hobsStat(stats,hobsEngineCount(pr.latestEngines,"llm")+" / "+pr.requests,"LLM engine",obsT("按请求最新","latest per request"));
    hobsStat(stats,hobsEngineCount(pr.eventEngines,"llm")+" / "+pr.events,"LLM engine",obsT("按事件","by event"));
    p.appendChild(stats);
    p.appendChild(el("div",obsT("延迟 / tokens / 成本 / 错误：已写入 state/stage-spans.jsonl；此页尚未展示，当前只能看完成量、kind、engine。","Latency / tokens / cost / errors: written to state/stage-spans.jsonl; this page does not show them yet; only counts, kind and engine are visible."),"hobs-unmeasured"));
    if(!(pr.latestEngines||[]).some(function(x){return x.key==="llm"}))p.appendChild(el("div",obsT("当前 prepared 都来自模板（engine=template）；没有 LLM 转化样本。","All current prepared items are template-generated (engine=template); no LLM prepare samples."),"hobs-small"));
    var mb=el("div",undefined,"hobs-chips");mb.id="hobsPrepModes";
    var b1=el("button",obsT("按请求最新 · ","Latest per request · ")+pr.requests,"chip"+(hobsPrepAll?"":" on"));b1.type="button";b1.setAttribute("data-hobs-prep","latest");b1.onclick=function(){hobsPrepAll=false;hobsRender()};mb.appendChild(b1);
    var b2=el("button",obsT("全部事件 · ","All events · ")+pr.events,"chip"+(hobsPrepAll?" on":""));b2.type="button";b2.setAttribute("data-hobs-prep","all");b2.onclick=function(){hobsPrepAll=true;hobsRender()};mb.appendChild(b2);
    p.appendChild(mb);
    var eng=el("div",undefined,"hobs-split2");
    eng.appendChild(hobsDistBox(obsT("engine · 按请求最新","engine · latest per request"),(pr.latestEngines||[]).map(function(x){return {key:x.key,count:x.count}}),function(k){return k}));
    eng.appendChild(hobsDistBox(obsT("kind · 按请求最新","kind · latest per request"),(pr.latestKinds||[]).map(function(x){return {key:x.key,count:x.count}}),function(k){return k}));
    p.appendChild(eng);
    var items=hobsPrepAll?pr.all:pr.items;var list=el("div");list.id="hobsPrepareList";
    items.slice(0,120).forEach(function(it){
      var det=el("details",undefined,"hobs-prep");det.setAttribute("data-request-id",it.requestId||"");
      var sm=el("summary");sm.appendChild(el("span",hobsDateTime(it.at),"hobs-time"));sm.appendChild(el("span",(it.summary||it.requestId).slice(0,100)+" · "+it.kind+" · "+it.engine,"hobs-recent-text"));det.appendChild(sm);
      var body=el("div",undefined,"hobs-prep-body");
      body.appendChild(el("div","requestId "+it.requestId+" · policyRef "+(it.policyRef||"—")+" · autonomy "+(it.autonomy?JSON.stringify(it.autonomy):"—"),"hobs-small"));
      if(it.content)body.appendChild(el("div",it.content,"hobs-prep-content"));
      if(it.transform)body.appendChild(el("div","transform · "+JSON.stringify(it.transform),"hobs-small"));
      if(it.pack)body.appendChild(el("div","pack · "+JSON.stringify(it.pack),"hobs-small"));
      body.appendChild(el("div",obsT("traceId 未记录（Phase A 不能给 prepared 提供 trace 链接）","traceId not recorded (Phase A cannot provide a trace link for prepared)"),"hobs-small"));
      det.appendChild(body);list.appendChild(det);
    });
    p.appendChild(list);
    var totalItems=hobsPrepAll?(pr.events||0):(pr.requests||0);var shownCount=Math.min(items.length,120);
    if(shownCount<totalItems||pr.allLimited||pr.itemsLimited)p.appendChild(el("div",obsT("显示前 ","Showing first ")+shownCount+obsT(" 条 / 共 "," of ")+totalItems+obsT(" 条","")+(pr.allLimited||pr.itemsLimited?obsT("（payload 上限 200 条）"," (payload limit 200)"):"")+obsT("",""),"hobs-small"));
    return p;
  }

  function hobsRenderStages(root,d){
    clearNode(root);root.appendChild(hobsJudgePanel(d));root.appendChild(hobsPreparePanel(d));root.appendChild(hobsCoverNode(d));
  }

  function hobsStatusLabel(r){
    if(r.actedAt)return obsT("已动作","Acted");if(r.deliveredAt)return obsT("已交付","Delivered");
    if(r.deferredAt||(r.allocation&&r.allocation.form==="defer"))return obsT("延后","Deferred");
    if(r.allocation&&r.allocation.disposition!=="accept")return obsT("自动处理","Auto-handled");
    if(r.allocation)return obsT("接受","Accepted");return obsT("已收到","Received");
  }
  function hobsTimingRow(label,a,b){
    var li=el("li");li.appendChild(el("span",label));var A=Date.parse(String(a||"")),B=Date.parse(String(b||""));
    var v="—";if(isFinite(A)&&isFinite(B))v=B<A?obsT("负值 / 异常","negative / abnormal"):hobsDur(B-A);
    li.appendChild(el("span",v));return li;
  }
  function hobsRequestRow(r){
    var det=el("details",undefined,"hobs-request");det.setAttribute("data-request-id",r.id);
    var sm=el("summary");
    sm.appendChild(el("span",hobsDateTime(r.at),"hobs-time"));
    sm.appendChild(el("span",r.summary||r.id,"hobs-request-title"));
    sm.appendChild(el("span",hobsStatusLabel(r),"hobs-request-badge chip"));
    var meta=el("span",[obsT("来源 ","Source ")+uiSourceLabel(r.source),obsT("处置 ","Disposition ")+(r.allocation?(uiDispositionLabel(r.allocation.disposition)+"/"+uiFormLabel(r.allocation.form)):obsT("未处置","Unprocessed")),obsT("判断 ","Judge ")+(r.judge?(r.judge.classification+"/"+r.judge.form):"—"),obsT("转化 ","Prepared ")+(r.prepared?(r.prepared.kind+" · "+r.prepared.engine):"—"),obsT("成本 ","Cost ")+(r.span?(r.span.costKnown===false?obsT("未知","unknown"):hobsUsd(r.span.cost)):"—")].join(" · "),"hobs-request-meta");
    sm.appendChild(meta);det.appendChild(sm);
    var body=el("div",undefined,"hobs-request-body");
    var kv=el("dl",undefined,"hobs-kv");
    function kv2(k,v){var dt=el("dt",k);var dd=el("dd",v);kv.appendChild(dt);kv.appendChild(dd)}
    kv2("requestId",r.id+(r.mergedInto?" → merged into "+r.mergedInto:""));
    kv2("source / receivedAt",uiSourceLabel(r.source)+" · "+r.at);
    kv2("class / priority",(r.class||"?")+" · p"+(r.priority==null?"?":r.priority));
    if(r.allocation)kv2(obsT("最新处置","Latest disposition"),uiDispositionLabel(r.allocation.disposition)+" / "+uiFormLabel(r.allocation.form)+" · "+hobsReason(r.allocation.reason,r.allocation.reasonLabel,r.allocation.reasonLabelEn)+" ("+r.allocation.reason+") · rev "+(r.allocation.revision||1)+(r.allocation.windowId?" · window "+r.allocation.windowId:""));
    if(r.archived)kv2(obsT("归档","Archived"),r.archived.at+" · "+(r.archived.scope==="source_session"?obsT("来源会话","source session"):obsT("单条请求","request"))+" · "+r.archived.reason+" · "+r.archived.actor+(r.archived.archiveId?" · "+r.archived.archiveId:""));
    if(r.judge)kv2(obsT("判断","Judged"),r.judge.classification+" / "+r.judge.form+" · p"+r.judge.priority+(r.judge.rationale?" · "+r.judge.rationale:""));
    if(r.span)kv2("judge span",r.span.engine+" · "+r.span.provider+"/"+r.span.modelId+" · "+Math.round(r.span.latencyMs||0)+"ms · "+r.span.inputTokens+"→"+r.span.outputTokens+" tok · "+(r.span.costKnown===false?obsT("成本未知","cost unknown"):hobsUsd(r.span.cost))+(r.span.error?" · error "+r.span.errorKind:""));
    if(r.prepared)kv2(obsT("转化","Prepared"),r.prepared.kind+" · "+r.prepared.engine+" · "+hobsDateTime(r.prepared.at));
    body.appendChild(kv);
    body.appendChild(el("div",obsT("时间花在哪里","Where the time went"),"hobs-sub-title"));
    var ul=el("ul",undefined,"hobs-timings");
    ul.appendChild(hobsTimingRow(obsT("收到 → 裁决","Received → decided"),r.at,r.allocation&&r.allocation.at));
    ul.appendChild(hobsTimingRow(obsT("裁决 → 首次浮现","Decided → first surfaced"),r.allocation&&r.allocation.at,r.surfacedAt));
    ul.appendChild(hobsTimingRow(obsT("浮现 → 首次交付","Surfaced → first delivered"),r.surfacedAt,r.deliveredAt));
    ul.appendChild(hobsTimingRow(obsT("交付 → 动作","Delivered → acted"),r.deliveredAt,r.actedAt));
    body.appendChild(ul);
    var actions=el("div",undefined,"hobs-actions");
    var tb=el("button",obsT("请求轨迹","Request trace"),"secondary");tb.type="button";tb.setAttribute("aria-expanded","false");
    tb.onclick=function(){if(typeof showTrace==="function")showTrace(r.id,body,tb)};actions.appendChild(tb);
    var traceBox=el("div");
    if(r.traceId){var cb=el("button",obsT("查看调用 trace","View call trace"),"secondary");cb.type="button";cb.setAttribute("aria-expanded","false");cb.onclick=function(){hobsLoadTrace(r.traceId,traceBox,cb)};actions.appendChild(cb)}
    else actions.appendChild(el("span",obsT("没有与这条请求关联的模型 trace：可能走 rule 判断或无记录。","No model trace linked to this request: it may have used rule judgment or has no record."),"hobs-small"));
    body.appendChild(actions);body.appendChild(traceBox);
    var raw=el("details");raw.appendChild(el("summary",obsT("原始字段","Raw fields")));raw.appendChild(el("pre",JSON.stringify({id:r.id,at:r.at,source:r.source,class:r.class,priority:r.priority,allocation:r.allocation,judge:r.judge,span:r.span,prepared:r.prepared,surfacedAt:r.surfacedAt,deliveredAt:r.deliveredAt,actedAt:r.actedAt,deferredAt:r.deferredAt},null,2),"sourcejson"));body.appendChild(raw);
    det.appendChild(body);return det;
  }
  function hobsFilterRequests(){
    var items=(hobsData&&hobsData.requests&&hobsData.requests.items)||[];
    var q=String(hobsSearch||"").trim().toLowerCase();
    return items.filter(function(r){
      if(q && String(r.id).toLowerCase().indexOf(q)<0 && String(r.summary||"").toLowerCase().indexOf(q)<0)return false;
      if(hobsFilter==="delivered"&&!r.deliveredAt)return false;
      if(hobsFilter==="deferred"&&!(r.deferredAt||(r.allocation&&r.allocation.form==="defer")))return false;
      if(hobsFilter==="acted"&&!r.actedAt)return false;
      if(hobsFilter==="auto"&&!(r.allocation&&r.allocation.disposition!=="accept"))return false;
      if(hobsFilter==="errors"&&!(r.span&&r.span.error))return false;
      return true;
    });
  }
  function hobsRenderRequestList(){
    if(!hobsData)return;
    var list=document.getElementById("hobsRequestList"),count=document.getElementById("hobsRequestCount");if(!list)return;
    clearNode(list);var all=hobsData.requests.items||[];var rows=hobsFilterRequests();
    if(count)count.textContent=obsT("显示 ","Showing ")+rows.length+obsT(" / 区间共 "," / total ")+hobsData.requests.total+obsT(" 条","")+(hobsData.requests.total>all.length?obsT("（最多显示 "+all.length+" 条）"," (max "+all.length+" shown)"):"");
    if(!rows.length){
      var e=el("div",undefined,"empty");
      if(hobsData.requests.total&&rows.length===0){e.appendChild(el("strong",obsT("没有匹配的请求。","No matching requests.")));var cb=el("button",obsT("清除筛选","Clear filters"),"secondary");cb.type="button";cb.onclick=function(){hobsSearch="";hobsFilter="all";var i=document.getElementById("hobsSearch");if(i)i.value="";hobsUpdateFilterChips();hobsRenderRequestList()};e.appendChild(cb)}
      else{var hist=hobsData.history||{};if((hist.received||0)>0&&hobsData.range.id!=="all"){e.appendChild(el("strong",obsT("这个区间没有收到请求。","No requests received in this range.")));e.appendChild(el("div",obsT("历史有 ","History has ")+hist.received+obsT(" 个请求，在所选区间之外。"," requests, outside the selected range.")));var ab=el("button",obsT("查看全部","View all"),"secondary");ab.type="button";ab.onclick=function(){hobsSetRange("all")};e.appendChild(ab)}else{e.appendChild(el("strong",obsT("还没有收到请求。","No requests received yet.")));e.appendChild(el("div",obsT("接入 source 后，下一条请求会出现在这里。","After a source is connected, the next request will appear here.")))}}
      list.appendChild(e);return;
    }
    rows.forEach(function(r){list.appendChild(hobsRequestRow(r))});
  }

  function hobsRenderRequests(root,d){
    clearNode(root);
    var p=el("section",undefined,"panel");p.id="hobsRequestsPanel";p.appendChild(el("h2",obsT("请求 Requests","Requests")));
    p.appendChild(el("div",obsT("逐请求账本（ledger）+ 判断 span / prepared。只读；点击一行展开。打开详情或 trace 时轮询暂停。","Per-request ledger + judge span / prepared. Read-only; click a row to expand. Polling pauses while details or trace are open."),"hobs-small"));
    var bar=el("div",undefined,"hobs-reqbar");
    var inp=el("input");inp.type="search";inp.id="hobsSearch";inp.className="hobs-input";inp.placeholder=obsT("搜索请求 ID 或标题","Search request ID or title");inp.setAttribute("aria-label",obsT("搜索请求","Search requests"));inp.value=hobsSearch;
    inp.oninput=function(){hobsSearch=inp.value||"";hobsRenderRequestList()};bar.appendChild(inp);
    var chips=el("div",undefined,"hobs-chips");chips.id="hobsFilters";
    FILTERS.forEach(function(f){var b=el("button",obsT(f[1],f[2]),"chip"+(hobsFilter===f[0]?" on":""));b.type="button";b.setAttribute("data-hobs-filter",f[0]);b.onclick=function(){hobsSetFilter(f[0])};chips.appendChild(b)});
    bar.appendChild(chips);p.appendChild(bar);
    var count=el("div",undefined,"hobs-small");count.id="hobsRequestCount";p.appendChild(count);
    var list=el("div");list.id="hobsRequestList";p.appendChild(list);
    root.appendChild(p);root.appendChild(hobsCoverNode(d));
    hobsRenderRequestList();
  }

  function hobsLoadTrace(traceId,host,btn){
    var panel=host.querySelector(".hobs-trace-panel");
    if(panel){panel.remove();btn.textContent=obsT("查看调用 trace","View call trace");btn.setAttribute("aria-expanded","false");return}
    if(!traceId||btn.__hobsBusy)return;
    btn.__hobsBusy=true;btn.disabled=true;
    var token=(document.querySelector("meta[name=hozo-token]")||{}).content||"";
    fetch("/api/observability/trace?traceId="+encodeURIComponent(traceId),{headers:{"x-hozo-token":token}})
      .then(function(r){return r.json().catch(function(){return {}}).then(function(j){if(!r.ok)throw new Error((j&&j.error)||("HTTP "+r.status));return j})})
      .then(function(d){
        var p=el("div",undefined,"hobs-trace-panel");p.setAttribute("data-trace-id",traceId);
        p.appendChild(el("div",obsT("调用 trace · ","Call trace · ")+d.status+" · "+hobsDur(d.durationMs)+" · "+d.stepCount+obsT(" 步 · "," steps · ")+(d.model||"—"),"hobs-trace-head"));
        if(d.error)p.appendChild(el("div","error: "+d.error,"hobs-small"));
        (d.steps||[]).forEach(function(s){var line="step "+(s.step==null?"?":s.step)+" · "+(s.durationMs==null?"—":hobsDur(s.durationMs))+" · "+(s.inputTokens==null?"—":s.inputTokens)+"→"+(s.outputTokens==null?"—":s.outputTokens)+" tok";if(s.tools&&s.tools.length)line+=" · tools "+s.tools.join(", ");if(s.error)line+=" · "+s.error;p.appendChild(el("div",line,"hobs-trace-step"))});
        (d.failures||[]).forEach(function(f){p.appendChild(el("div","attempt failed · step "+(f.step==null?"?":f.step)+" try "+(f.attempt==null?"?":f.attempt)+" · "+f.error,"hobs-trace-step"))});
        if(d.status==="incomplete")p.appendChild(el("div",obsT("trace 没有 trace_finished（incomplete）","trace has no trace_finished (incomplete)"),"hobs-small"));
        var raw=el("details",undefined,"hobs-trace-raw");raw.appendChild(el("summary",obsT("显示原文（本地敏感，可能含请求正文与模型输出）","Show raw (locally sensitive; may contain request text and model output)")));var rawBox=el("div");raw.appendChild(rawBox);p.appendChild(raw);
        var loaded=false;
        raw.addEventListener("toggle",function(){
          if(!raw.open||loaded||btn.__hobsRawBusy)return;btn.__hobsRawBusy=true;
          fetch("/api/observability/trace?traceId="+encodeURIComponent(traceId)+"&raw=1",{headers:{"x-hozo-token":token}})
            .then(function(r){return r.json().then(function(j){if(!r.ok)throw new Error((j&&j.error)||("HTTP "+r.status));return j})})
            .then(function(j){
              clearNode(rawBox);rawBox.className="hobs-raw-content";
              var anyRaw=false;var steps=(j&&j.steps)||[];
              steps.forEach(function(s,si){
                if(!s||!s.raw)return;
                var rw=s.raw;var sn=s.step==null?si:s.step;
                function rawPart(title,text,open){var d=document.createElement("details");if(open)d.open=true;d.appendChild(el("summary","step "+sn+" · "+title));var pre=el("pre");pre.textContent=String(text);d.appendChild(pre);rawBox.appendChild(d)}
                if(rw.system){anyRaw=true;rawPart("system",rw.system,si===0)}
                if(rw.messages){anyRaw=true;rawPart("messages",JSON.stringify(rw.messages,null,2),false)}
                if(rw.outputText){anyRaw=true;rawPart("output",rw.outputText,si===0)}
              });
              if(!anyRaw)rawBox.appendChild(el("div",obsT("trace 没有 raw 内容","trace has no raw content"),"hobs-small"));
              loaded=true;
            })
            .catch(function(e){clearNode(rawBox);rawBox.appendChild(el("div",obsT("读取原文失败：","Failed to read raw: ")+String((e&&e.message)||e),"hobs-small"))})
            .then(function(){btn.__hobsRawBusy=false});
        });
        host.appendChild(p);btn.textContent=obsT("收起调用 trace","Collapse call trace");btn.setAttribute("aria-expanded","true");
      })
      .catch(function(e){notice(obsT("加载 trace 失败：","Failed to load trace: ")+String((e&&e.message)||e),6000,"error")})
      .then(function(){btn.__hobsBusy=false;btn.disabled=false});
  }

  function hobsRenderMemory(root,d){
    clearNode(root);
    var m=d.memory||{},ex=m.exposures||{},ops=m.ops||{},files=m.files||null;
    var byStage=ex.byStage||{},byOp=ops.byOp||{},failCodes=ops.failuresByCode||{};
    var hp=el("section",undefined,"panel");hp.id="hobsMemoryPanel";
    hp.appendChild(el("h2",obsT("记忆 Memory","Memory")));
    hp.appendChild(el("div",obsT("只读：来自 ledger 的 memory_exposure / memory_op，以及 memory 目录扫描（索引整体读取（写入侧上限 25KB；外部超限索引仍整读）；主题仅读有界前缀 ≤2KB/文件解析 frontmatter）；正文不返回、不写入、不参与 lint（正文明细请用 memory lint / 离线校准）。","Read-only: ledger memory_exposure / memory_op plus a memory-directory scan (the index is read whole (save-time cap 25KB; an externally oversized index is still read whole); each topic is read through a bounded ≤2KB prefix for frontmatter). Bodies are not returned, written, or linted here (use memory lint / offline calibration for body checks)."),"hobs-now-sub"));
    var st=el("div",undefined,"hobs-stats");st.id="hobsMemoryStats";
    hobsStat(st,hobsNum(ex.total||0),obsT("暴露事件","Exposure events"),"judge "+(byStage.judge||0)+" · prepare "+(byStage.prepare||0)+" · recall "+(byStage.recall||0));
    hobsStat(st,hobsNum(ex.uniqueMemoryIds||0),obsT("注入记忆 ID","Unique memory ids"),obsT("请求 ","Requests ")+(ex.requests||0));
    hobsStat(st,hobsNum(ops.total||0),obsT("memory 工具调用","Memory tool calls"),obsT("成功 ","ok ")+(ops.ok||0)+" · "+obsT("失败 ","failed ")+(ops.failed||0));
    hobsStat(st,hobsNum(ops.mutating||0),obsT("写入/删除","Save/delete"),obsT("每次调用上限 2","budget 2 per call"));
    hp.appendChild(st);
    var fbox=el("div",undefined,"hobs-subpanel");fbox.id="hobsMemoryFiles";
    fbox.appendChild(el("h3",obsT("文件记忆索引","File memory index")));
    if(!files){fbox.appendChild(el("div",obsT("未能读取 memory 目录。","Memory directory was not readable."),"hobs-now-sub"));}
    else if(!files.exists){fbox.appendChild(el("div",obsT("还没有 MEMORY.md 索引（未创建目录）。","No MEMORY.md index yet (directory not created)."),"hobs-now-sub"));}
    else{
      var lim=files.limits||{};
      fbox.appendChild(el("div",obsT("索引 ","Index ")+(files.indexLines||0)+" / "+(lim.indexLines||"—")+" "+obsT("行","lines")+" · "+(files.indexBytes||0)+" / "+(lim.indexBytes||"—")+" "+obsT("字节","bytes")+" · "+obsT("主题 ","topics ")+(files.topicFiles||0)+" / "+(lim.topicFiles||"—"),"hobs-now-sub"));
      fbox.appendChild(el("div",obsT("320 字符注入可见条目 ","Index entries visible at 320-char injection ")+(files.injectedEntriesAt320||0)+" ("+(files.injectedCharsAt320||0)+" "+obsT("字符","chars")+") · "+obsT("过期提示 ","stale ")+(files.staleTopics||0)+" · "+obsT("lint（元数据）","lint (metadata)")+" "+(files.lintIssues||0)+(Object.keys(files.lintByKind||{}).length?" ("+Object.keys(files.lintByKind).map(function(k){return k+"="+files.lintByKind[k]}).join(", ")+")":""),"hobs-now-sub"));
    }
    hp.appendChild(fbox);
    root.appendChild(hp);
    var opNames=Object.keys(byOp);
    var opPanel=el("section",undefined,"panel");opPanel.id="hobsMemoryOps";opPanel.appendChild(el("h2",obsT("memory 工具操作","Memory tool operations")));
    if(!ops.total){opPanel.appendChild(hobsEmpty(obsT("这个区间没有 memory 工具调用。","No memory tool calls in this range."),obsT("只有 Judge/Prepare 的 runtime 会调用 memory 工具。","Only the Judge/Prepare runtime can call the memory tool.")));}
    else{
      opPanel.appendChild(el("div",obsT("按操作 ","By operation ")+opNames.map(function(k){return k+"="+(byOp[k]||0)}).join(" · ")+" · "+obsT("变更 ","mutations ")+(ops.mutating||0),"hobs-now-sub"));
      var fc=Object.keys(failCodes);
      if(fc.length)opPanel.appendChild(el("div",obsT("失败代码 ","Failure codes ")+fc.map(function(k){return k+"="+failCodes[k]}).join(" · "),"hobs-now-sub"));
      var recent=ops.recent||[];
      if(recent.length){
        var tbl=el("table",undefined,"hobs-table");var head=el("tr");
        [obsT("时间","Time"),obsT("请求","Request"),obsT("阶段","Stage"),obsT("操作","Op"),obsT("结果","Result"),obsT("文件","File")].forEach(function(h){head.appendChild(el("th",h))});tbl.appendChild(head);
        recent.forEach(function(o){
          var tr=el("tr");
          tr.appendChild(el("td",hobsClock(o.at)));
          var tdReq=el("td");tdReq.appendChild(hobsLink(String(o.requestId||"").slice(0,18),function(){hobsPickRequest(o.requestId)}));tr.appendChild(tdReq);
          tr.appendChild(el("td",o.stage||"—"));
          tr.appendChild(el("td",o.op||"—"));
          tr.appendChild(el("td",(o.ok?obsT("成功","ok"):obsT("失败","fail"))+(o.code?" ("+o.code+")":"")));
          tr.appendChild(el("td",o.filename||"—"));
          tbl.appendChild(tr);
        });
        opPanel.appendChild(tbl);
      }
    }
    root.appendChild(opPanel);
    var expPanel=el("section",undefined,"panel");expPanel.id="hobsMemoryExposures";expPanel.appendChild(el("h2",obsT("记忆暴露","Memory exposure")));
    var er=ex.recent||[];
    if(!er.length){expPanel.appendChild(hobsEmpty(obsT("这个区间没有记忆暴露。","No memory exposure in this range."),obsT("Judge/Prepare 注入索引或行为记忆时会记录。","Recorded when Judge/Prepare injects the index or behavior memories.")));}
    else{
      var list=el("div");list.id="hobsMemoryExposureList";
      er.forEach(function(e2){
        var row=el("div",undefined,"hobs-decision-row");
        row.appendChild(el("span",hobsClock(e2.at),"hobs-time"));
        row.appendChild(hobsLink(String(e2.requestId||"").slice(0,18),function(){hobsPickRequest(e2.requestId)}));
        row.appendChild(el("span",(e2.stage||"?")+" · "+(e2.memoryIds||[]).join(", "),"hobs-small"));
        list.appendChild(row);
      });
      expPanel.appendChild(list);
    }
    root.appendChild(expPanel);root.appendChild(hobsCoverNode(d));
  }

  function hobsRender(){
    if(!hobsData)return;
    hobsShowError();
    var ov=document.getElementById("hobsOverview"),rt=document.getElementById("hobsRouting"),stg=document.getElementById("hobsStages"),rq=document.getElementById("hobsRequests"),mem=document.getElementById("hobsMemory");
    var vr=document.getElementById("view-observability");if(vr)vr.setAttribute("data-displayed-range",hobsData.range.id||"");if(ov)ov.setAttribute("data-displayed-range",hobsData.range.id||"");
    if(ov)hobsRenderOverview(ov,hobsData);
    if(rt)hobsRenderRouting(rt,hobsData);
    if(stg)hobsRenderStages(stg,hobsData);
    if(rq)hobsRenderRequests(rq,hobsData);
    if(mem)hobsRenderMemory(mem,hobsData);
    hobsUpdateRangeButtons();hobsSetTab(hobsTab);hobsStamp();hobsRenderedLang=obsT("zh","en");
  }

  window.__hobsRelocalize=function(){try{var l=obsT("zh","en");if(l===hobsRenderedLang)return;hobsRenderedLang=l;if(hobsData){hobsRender()}else{hobsShowError();hobsStamp()}}catch(e){}};
  function hobsInit(){
    try{
      var extra=[["Observability","观测"],["Overview","概览"],["Routing","路由"],["Judge & prepare","判断与转化"],["Requests","请求"],["Memory","记忆"],["Today","今天"],["24h","24 小时"],["7d","7 天"],["30d","30 天"],["All","全部"],["Refresh","刷新"],["Time range","时间范围"],["Observability sections","观测分区"]];
      if(typeof I18N_PAIRS!=="undefined"){extra.forEach(function(p){I18N_PAIRS.push(p)});I18N_ZH_EN=I18N_PAIRS.map(function(p){return [p[1],p[0]]});if(typeof applyLang==="function")applyLang()}
    }catch(e){}
    Array.prototype.forEach.call(document.querySelectorAll("#hobsRanges [data-hobs-range]"),function(b){b.onclick=function(){hobsSetRange(b.getAttribute("data-hobs-range"))}});
    Array.prototype.forEach.call(document.querySelectorAll("#hobsTabs [data-hobs-tab]"),function(b){b.onclick=function(){hobsSetTab(b.getAttribute("data-hobs-tab"))}});
    var rb=document.getElementById("hobsRefresh");if(rb)rb.onclick=function(){hobsLoad()};
    hobsUpdateRangeButtons();hobsSetTab(hobsTab);hobsStamp();
  }
  if(document.readyState==="loading")document.addEventListener("DOMContentLoaded",hobsInit);else hobsInit();
})();` + '</script>';
