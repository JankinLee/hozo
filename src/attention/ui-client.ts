// Hozo web client shell — extracted from ui.ts (M7 delivery-surface boundary).
import { OBS_CSS, OBS_VIEW_HTML, OBS_CLIENT_SCRIPT } from './observability-client.js';
const CSS = `
/* Hozo — compact, neutral, Magpie-inspired shell. One token set, one type scale, one list language. */
:root{
  color-scheme:light;
  --bg:#f5f5f8;--panel:#ffffff;--panel2:#f1f2f7;
  --ink:#1e2030;--ink2:#3d4054;--muted:#62657a;
  --line:#e7e8f0;--line2:#d3d6e2;--control:#8b91a6;
  --button:#3f56d6;--button-hover:#3347bb;--button-ink:#ffffff;
  --accent:#3f56d6;--chip:#edf0fc;--accent-line:#cbd4f6;
  --ok:#17794b;--ok-bg:#e8f6ee;--err:#b42318;--err-bg:#fdecea;
  --warn:#855a00;--warn-bg:#fff5d6;--info:#1d4ed8;--info-bg:#ebf1ff;--idle:#8a8d9e;
  --code:#f8f9fc;--field:#ffffff;
  --sans:"Segoe UI","Segoe UI Variable","PingFang SC","Hiragino Sans GB","Microsoft YaHei","Noto Sans SC",system-ui,sans-serif;
  --mono:"Cascadia Mono",ui-monospace,SFMono-Regular,Consolas,monospace;
  --shadow:0 1px 2px rgba(18,22,40,.05),0 2px 8px rgba(18,22,40,.03);
  --shadow-sm:0 1px 2px rgba(18,22,40,.08);
  --ease:120ms ease;
}
[data-accent=blue]{--accent:#3f56d6;--button:#3f56d6;--button-hover:#3347bb;--chip:#edf0fc;--accent-line:#cbd4f6}
[data-accent=violet]{--accent:#6545d6;--button:#6545d6;--button-hover:#5335bb;--chip:#f0ecfd;--accent-line:#d6cdf6}
[data-accent=teal]{--accent:#0f766e;--button:#0f766e;--button-hover:#0b625c;--chip:#e4f5f1;--accent-line:#bfe3db}
[data-theme=dark]{
  color-scheme:dark;
  --bg:#0f1116;--panel:#171a21;--panel2:#1e222c;
  --ink:#e8eaf1;--ink2:#c9cede;--muted:#a0a6ba;
  --line:#2a2f3b;--line2:#3c4353;--control:#667086;
  --button:#4a5fd8;--button-hover:#5a6ee6;--button-ink:#ffffff;
  --accent:#a4b2ff;--chip:#1f2741;--accent-line:#33406a;
  --ok:#82e0a5;--ok-bg:#12261b;--err:#fca5a5;--err-bg:#32191a;
  --warn:#f4cf6a;--warn-bg:#2d2512;--info:#93c5fd;--info-bg:#16243a;--idle:#7f8599;
  --code:#11141b;--field:#11141a;
  --shadow:0 1px 2px rgba(0,0,0,.35);--shadow-sm:0 1px 2px rgba(0,0,0,.4);
}
[data-theme=dark][data-accent=blue]{--accent:#a4b2ff;--button:#4a5fd8;--button-hover:#5a6ee6;--chip:#1f2741;--accent-line:#33406a}
[data-theme=dark][data-accent=violet]{--accent:#c4b5fd;--button:#6d4ddb;--button-hover:#7b5be8;--chip:#261f42;--accent-line:#463a70}
[data-theme=dark][data-accent=teal]{--accent:#5eead4;--button:#0f766e;--button-hover:#12857c;--chip:#12312e;--accent-line:#225048}
*,*::before,*::after{box-sizing:border-box}
html{-webkit-text-size-adjust:100%}
body{margin:0;background:var(--bg);color:var(--ink);font-family:var(--sans);font-size:13px;line-height:1.5;-webkit-font-smoothing:antialiased}
a{color:var(--accent)}
::selection{background:var(--accent);color:#ffffff}
[data-theme=dark] ::selection{color:#10131a}
/* top bar: brand, small nav tabs, quiet metrics — Magpie-style tab bar */
header{position:sticky;top:0;z-index:20;display:flex;align-items:center;gap:12px;min-height:52px;padding:6px 24px;background:var(--bg);border-bottom:1px solid var(--line)}
.brand-wrap{display:flex;align-items:center;gap:8px;flex:none}
h1.brand{margin:0;font-size:16px;font-weight:600;letter-spacing:-.01em;line-height:1;color:var(--ink)}
.dot{width:7px;height:7px;border-radius:50%;background:var(--line2);flex:none}
.dot.on{background:var(--ok);box-shadow:0 0 0 3px color-mix(in srgb,var(--ok) 16%,transparent)}
#tabs{display:flex;align-items:center;gap:2px;margin-left:12px;min-width:0}
#tabs button{justify-content:center;min-height:32px;padding:5px 12px;border:1px solid transparent;border-radius:8px;background:transparent;color:var(--muted);font-size:13px;font-weight:500;letter-spacing:0;white-space:nowrap;box-shadow:none;transition:background var(--ease),color var(--ease),border-color var(--ease)}
#tabs button:hover{background:var(--panel2);color:var(--ink)}
#tabs button.active{background:var(--panel);border-color:var(--line);color:var(--ink);font-weight:600;box-shadow:var(--shadow-sm)}
#metrics{margin-left:auto;color:var(--muted);font-size:12px;font-variant-numeric:tabular-nums;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;letter-spacing:.005em}
#updated{color:var(--muted);font-size:12px;font-variant-numeric:tabular-nums;white-space:nowrap;letter-spacing:.005em}
body[data-view="settings"] #updated{display:none}
.skip{position:absolute;left:-9999px;top:8px;z-index:30;background:var(--panel);color:var(--ink);padding:8px 12px;border:1px solid var(--accent);border-radius:8px;font-size:13px}
.skip:focus{left:12px}
#notice{position:fixed;top:62px;left:50%;transform:translateX(-50%);z-index:40;width:auto;max-width:min(720px,calc(100vw - 32px));margin:0;padding:8px 12px;border:1px solid var(--accent-line);border-radius:8px;background:var(--panel);color:var(--ink);font-size:13px;line-height:1.5;box-shadow:var(--shadow)}
#notice.notice-ok{border-color:var(--ok);background:var(--ok-bg);color:var(--ok)}
#notice.notice-err{border-color:var(--err);background:var(--err-bg);color:var(--err)}
/* page frame */
#shell{max-width:1180px;margin:0 auto;padding:18px 24px 48px}
main{display:block;min-width:0}
.view{display:grid;gap:12px;min-width:0}
.view[hidden]{display:none}
.panel{min-width:0;background:var(--panel);border:1px solid var(--line);border-radius:12px;padding:16px 18px;box-shadow:var(--shadow)}
.panel h2{font-size:16px;font-weight:600;letter-spacing:-.01em;line-height:1.4;color:var(--ink);margin:0 0 10px}
.panel h2:not(:first-child){margin-top:18px}
.panel>h2+.note{margin-top:-4px}
h3{font-size:13px;font-weight:600;letter-spacing:.01em;color:var(--ink2);margin:16px 0 4px}
.note{font-size:12px;line-height:1.6;color:var(--muted)}
.muted{color:var(--muted)}
/* controls */
button{display:inline-flex;align-items:center;justify-content:center;gap:5px;min-height:32px;padding:5px 12px;border:1px solid var(--button);border-radius:8px;background:var(--button);color:var(--button-ink);font-family:inherit;font-size:13px;font-weight:500;line-height:1.25;letter-spacing:0;text-align:center;cursor:pointer;transition:background var(--ease),border-color var(--ease),color var(--ease),box-shadow var(--ease)}
button:hover{background:var(--button-hover);border-color:var(--button-hover)}
button.secondary{background:var(--panel);border-color:var(--control);color:var(--ink2)}
button.secondary:hover{background:var(--panel2);border-color:var(--control);color:var(--ink)}
button:disabled{opacity:.5;cursor:default}
button:focus-visible,input:focus-visible,select:focus-visible,textarea:focus-visible,summary:focus-visible,[data-view]:focus-visible,a:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
input,select,textarea{min-height:34px;padding:6px 9px;border:1px solid var(--control);border-radius:8px;background:var(--field);color:var(--ink);font-family:inherit;font-size:13px;line-height:1.45;transition:border-color var(--ease),box-shadow var(--ease)}
input::placeholder,textarea::placeholder{color:var(--muted);opacity:.8}
input:hover,select:hover,textarea:hover{border-color:var(--muted)}
input:focus-visible,select:focus-visible,textarea:focus-visible{outline-offset:1px;border-color:var(--accent);box-shadow:0 0 0 3px color-mix(in srgb,var(--accent) 18%,transparent)}
textarea{min-height:56px;flex:1 1 100%;resize:vertical}
label{display:flex;align-items:center;gap:4px;font-size:12px;color:var(--muted)}
input[type=checkbox],input[type=radio]{width:16px;height:16px;min-height:0;padding:0;flex:none;accent-color:var(--accent)}
.form{display:flex;flex-wrap:wrap;gap:8px;margin-top:10px;align-items:flex-start}
.panel>.form:first-child{margin-top:0}
.field{display:grid;gap:4px;flex:1 1 220px;min-width:0;color:var(--muted);font-size:12px;line-height:1.5}
.field-label{font-weight:500;letter-spacing:.01em}
.field input:not([type=checkbox]):not([type=radio]),.field select,.field textarea{width:100%}
#frameForm .field{flex:1 1 100%}
.form-error{display:none;flex:1 1 100%;color:var(--err);font-size:12px;padding:4px 0}
.chips{display:flex;flex-wrap:wrap;gap:6px;align-items:center}
.chip{display:inline-flex;align-items:center;gap:4px;padding:2px 8px;border:1px solid var(--line2);border-radius:6px;background:transparent;color:var(--muted);font-size:12px;font-weight:500;line-height:1.5}
.chip.on{border-color:transparent;background:var(--ok-bg);color:var(--ok)}
.chip.err{border-color:transparent;background:var(--err-bg);color:var(--err)}
button.chip{min-height:28px;padding:3px 9px;border-color:var(--line2);background:transparent;color:var(--ink2);font-size:12px}
button.chip:hover{background:var(--panel2);border-color:var(--line2);color:var(--ink)}
details{margin:2px 0;min-width:0}
summary{cursor:pointer;color:var(--muted);font-size:12px;font-weight:500;line-height:1.5;width:fit-content;max-width:100%}
summary:hover{color:var(--ink)}
details[open]>summary{margin-bottom:4px}
pre{margin:0;padding:9px 10px;border:1px solid var(--line);border-radius:8px;background:var(--code);color:var(--ink2);font-family:var(--mono);font-size:12px;line-height:1.6;white-space:pre-wrap;overflow-wrap:anywhere}
.bridge{padding:9px 11px;border-color:var(--line);background:var(--code);color:var(--ink2);font-size:12px;line-height:1.65}
.qdetail pre{max-height:260px;overflow:auto;margin-top:4px}
/* delivery brief: compact inline metrics instead of a hero */
.brief{display:grid;gap:6px;min-width:0;font-size:12px;line-height:1.55;color:var(--muted)}
.brief-hero{display:grid;gap:5px;padding:0 0 12px;border-bottom:1px solid var(--line);margin-bottom:2px}
.brief-eyebrow{font-size:12px;font-weight:600;color:var(--muted);letter-spacing:0}
.brief-frame{font-size:16px;font-weight:600;line-height:1.5;letter-spacing:-.01em;color:var(--ink);overflow-wrap:anywhere}
.brief-stats{display:flex;flex-wrap:wrap;row-gap:8px;margin-top:3px}
.stat{display:grid;gap:1px;min-width:0;padding:0 18px;border-left:1px solid var(--line)}
.stat:first-child{padding-left:0;border-left:0}
.stat b{font-family:var(--sans);font-size:17px;font-weight:600;line-height:1.25;letter-spacing:-.01em;color:var(--ink);font-variant-numeric:tabular-nums}
.stat span{font-size:12px;line-height:1.4;color:var(--muted)}
.brief-note{font-size:12px;color:var(--muted);line-height:1.6;margin-top:2px}
.budget{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px 24px;margin-top:4px;max-width:none}
.bar{display:grid;gap:4px;min-width:0}
.bar-label{display:flex;justify-content:space-between;gap:10px;font-size:12px;line-height:1.4;color:var(--muted);font-variant-numeric:tabular-nums}
.bar-track{height:4px;border-radius:999px;background:var(--panel2);overflow:hidden}
.bar-fill{height:100%;border-radius:inherit;background:var(--accent);opacity:1}
.brief-metrics{font-family:var(--sans);font-size:12px;color:var(--muted);letter-spacing:0}
.brief>.brief-metrics{margin-top:4px;padding-top:8px;border-top:1px solid var(--line)}
.brief button{justify-self:start}
.setup-intro{font-size:12px;line-height:1.65;color:var(--muted);max-width:640px;margin:0 0 2px}
/* today: two quiet columns, a real list column and a narrow recent column */
#view-today{grid-template-columns:minmax(0,1fr) 320px;gap:14px;align-items:start}
#view-today>.panel:first-child{grid-column:1/-1}
#nowSearch{width:100%}
#nowSearchResults{flex:1 1 100%;min-width:0}
#todayList{display:grid;gap:8px;min-width:0}
.list{min-width:0}
.list-window.expanded{max-height:360px;overflow-y:auto;overscroll-behavior:contain;padding-right:4px}
.list-more{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px;margin-top:8px;padding-top:8px;border-top:1px solid var(--line)}
.list-count{font-size:12px;color:var(--muted);font-variant-numeric:tabular-nums}
.list-more button{min-height:30px;padding:4px 10px;font-size:12px}
.card{min-width:0;background:var(--panel);border:1px solid var(--line);border-radius:10px;overflow:hidden;box-shadow:none}
.card-head{display:grid;gap:4px;padding:12px 14px 9px;border-bottom:1px solid var(--line);min-width:0}
.card-title{font-family:var(--sans);font-size:15px;font-weight:600;line-height:1.45;letter-spacing:-.005em;color:var(--ink);overflow-wrap:anywhere;word-break:break-word}
.meta{font-family:var(--sans);font-size:12px;line-height:1.5;letter-spacing:0;color:var(--muted);font-variant-numeric:tabular-nums;overflow-wrap:anywhere;word-break:break-word}
.card-body{display:grid;gap:8px;padding:10px 14px 12px;min-width:0}
.card .note{font-size:12px}
.actions{display:flex;flex-wrap:wrap;justify-content:flex-end;gap:6px;margin-top:0}
.actions button{min-height:30px;padding:4px 10px;font-size:12px}
/* list rows: thin separators + secondary metadata, the Magpie session-row pattern */
.qrow{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:12px;align-items:start;padding:10px 0;border-top:1px solid var(--line);min-width:0}
.qrow:first-child{border-top:0;padding-top:2px}
.qmain{display:grid;gap:3px;min-width:0}
.qtitle{font-family:var(--sans);font-size:13px;font-weight:500;line-height:1.5;color:var(--ink);overflow-wrap:anywhere}
.qmeta{font-family:var(--sans);font-size:12px;line-height:1.5;color:var(--muted);font-variant-numeric:tabular-nums;overflow-wrap:anywhere}
.qactions{display:flex;flex-wrap:wrap;align-items:center;justify-content:flex-end;gap:6px}
.qactions button{min-height:30px;padding:4px 10px;font-size:12px}
.qdetail{grid-column:1/-1;min-width:0}
.learning-kv{font-size:12px;color:var(--muted);line-height:1.55;overflow-wrap:anywhere}
.learning-row .qtitle{font-size:13px}
.autonomy-row{display:flex;flex-wrap:wrap;align-items:center;gap:5px 10px;padding:7px 0;border-top:1px solid var(--line);font-size:12px;line-height:1.5}
.autonomy-row:first-child{border-top:0}
.badge{display:inline-block;padding:1px 6px;border-radius:4px;background:var(--chip);color:var(--accent);font-size:11px;font-weight:500;line-height:1.6}
.empty{padding:20px 12px;text-align:center;color:var(--muted);font-size:13px;line-height:1.6}
.empty strong{display:block;font-size:13px;font-weight:600;color:var(--ink);margin-bottom:2px}
.debt-item{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:8px 14px;align-items:start;padding:10px 0;border-top:1px solid var(--line);color:var(--ink);min-width:0}
.debt-item:first-child{border-top:0;padding-top:2px}
.debt-title{font-size:13px;font-weight:500;line-height:1.5;overflow-wrap:anywhere}
.debt-meta{font-size:12px;color:var(--muted);line-height:1.55;margin-top:2px;overflow-wrap:anywhere}
.debt-empty{padding:10px 0 2px;color:var(--muted)}
.debt-empty strong{display:block;font-size:13px;font-weight:600;color:var(--ink);margin-bottom:2px}
/* recent log */
#recent{display:grid;gap:0;min-width:0;font-size:12px;color:var(--ink2)}
#recent>div{display:grid;grid-template-columns:auto minmax(0,1fr);align-items:start;gap:8px;padding:8px 0;border-top:1px solid var(--line);min-width:0}
#recent>div:first-child{border-top:0;padding-top:0}
#recent .k{display:inline-block;padding:1px 5px;border-radius:4px;background:var(--chip);color:var(--accent);font-family:var(--mono);font-size:11px;line-height:1.6;white-space:nowrap;margin:0}
#recent>div>span:last-child{font-size:12px;line-height:1.5;overflow-wrap:anywhere;color:var(--ink2);min-width:0}
/* DSH question form (and other inline forms) */
.qform{display:grid;gap:8px;margin-top:2px}
.qfield{margin:0;display:grid;gap:6px;min-width:0;padding:10px 12px 12px;border:1px solid var(--line);border-radius:10px;background:var(--code)}
.qlegend{display:block;width:100%;min-width:0;margin:0;padding:0;font-family:var(--sans);font-size:13px;line-height:1.5;color:var(--ink)}
.qhead{display:block;margin-bottom:2px;font-size:11px;font-weight:600;line-height:1.5;letter-spacing:.02em;color:var(--muted)}
.qtext{display:block;font-weight:500;white-space:pre-wrap;overflow-wrap:anywhere}
.qdetailtext{max-height:220px;overflow:auto;padding-left:10px;border-left:2px solid var(--line2);font-size:12px;line-height:1.6;color:var(--muted);white-space:pre-wrap;overflow-wrap:anywhere}
.qoption{display:flex;align-items:flex-start;gap:8px;min-width:0;padding:5px 6px;border-radius:6px;font-size:13px;line-height:1.45;color:var(--ink);cursor:pointer}
.qoption:hover{background:var(--panel)}
.qoption:has(input:checked){background:var(--chip)}
.qoption input[type=radio],.qoption input[type=checkbox]{width:16px;height:16px;min-height:0;margin:2px 0 0;padding:0;flex:none;accent-color:var(--accent)}
.qopttext{display:grid;gap:1px;min-width:0}
.qoptlabel{font-size:13px;font-weight:500;color:var(--ink);overflow-wrap:anywhere}
.qoptdesc{font-size:12px;line-height:1.45;color:var(--muted);overflow-wrap:anywhere}
.qclabel{font-size:12px;color:var(--muted)}
.qcustom{width:100%;min-height:36px}
.qerror{font-size:12px;line-height:1.5;color:var(--err);background:var(--err-bg);border-radius:6px;padding:6px 8px}
.qform button[type=submit]{justify-self:start}
/* R14: DSH reply form — the only write path for a DSH turn_end card (no local-only ack there). */
.dshreply{display:grid;gap:8px;margin-top:2px;padding:10px 12px 12px;border:1px solid var(--line);border-radius:10px;background:var(--code)}
.dshreply-state{margin:0}
.dshreply-input{width:100%;min-height:60px;resize:vertical}
.dshreply .actions{display:flex;flex-wrap:wrap;gap:8px;align-items:center}
.qrow > .rowreply{grid-column:1/-1;min-width:0}
.rowreply{margin-top:2px;border:1px solid var(--line);border-radius:10px;background:var(--code);padding:4px 10px}
.rowreply>summary{cursor:pointer;font-size:12px;font-weight:600;color:var(--accent);padding:4px 0}
.rowreply-body{padding:2px 0 8px}
.rowreply .dshreply{padding:8px 10px 10px}
.channel-unavailable{margin:0 0 8px;padding:7px 10px;border:1px solid color-mix(in srgb,var(--warn) 32%,var(--line));border-radius:8px;background:var(--warn-bg);color:var(--warn);font-size:12px;line-height:1.5;overflow-wrap:anywhere}
/* settings: subtab pill bar, source rows, judge metrics, autonomy */
.subtabs{display:flex;flex-wrap:wrap;gap:2px;width:fit-content;max-width:100%;padding:3px;background:var(--panel);border:1px solid var(--line);border-radius:10px;box-shadow:var(--shadow)}
.subtabs button{min-height:30px;padding:4px 12px;border:1px solid transparent;border-radius:7px;background:transparent;color:var(--muted);font-size:13px;font-weight:500}
.subtabs button:hover{background:var(--panel2);color:var(--ink);border-color:transparent}
.subtabs button.active{background:var(--chip);border-color:var(--accent-line);color:var(--accent);font-weight:600}
.subtabs button[aria-current="page"]{background:var(--chip);border-color:var(--accent-line);color:var(--accent);font-weight:600}
/* settings: shared page header, grouped rows and consistent form grids */
.settings-page{padding:18px 20px 16px}
.settings-head{display:grid;gap:3px;margin:0 0 14px;min-width:0}
.settings-head h2{margin:0}
.settings-desc{margin:0;max-width:92ch;font-size:12px;line-height:1.65;color:var(--muted);overflow-wrap:anywhere}
.settings-group{min-width:0;margin-top:16px;padding-top:16px;border-top:1px solid var(--line)}
.settings-head+.settings-group{margin-top:0;padding-top:0;border-top:0}
.settings-group-head{display:grid;gap:2px;margin-bottom:6px}
.settings-group-head h3{margin:0;font-size:13px;font-weight:600;line-height:1.5;letter-spacing:0;color:var(--ink)}
.set-row{display:grid;grid-template-columns:minmax(0,1fr) minmax(180px,260px);align-items:center;gap:6px 24px;min-width:0;padding:9px 0}
.set-row+.set-row{border-top:1px solid var(--line)}
.set-copy{display:grid;gap:2px;min-width:0}
.set-label{display:block;font-size:13px;font-weight:500;line-height:1.5;color:var(--ink)}
.set-desc{font-size:12px;line-height:1.55;color:var(--muted);overflow-wrap:anywhere}
.set-control{display:flex;align-items:center;justify-content:flex-end;gap:8px;min-width:0}
.set-control>select,.set-control>input:not([type=checkbox]):not([type=radio]){width:100%;max-width:260px}
.set-control .chips{justify-content:flex-end}
.settings-actions{display:flex;flex-wrap:wrap;align-items:center;gap:8px;min-width:0;margin-top:14px;padding-top:14px;border-top:1px solid var(--line)}
.action-hint{flex:1 1 220px;min-width:0;font-size:12px;line-height:1.6;color:var(--muted)}
.action-buttons{display:flex;flex-wrap:wrap;align-items:center;gap:8px}
.settings-fields{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px 18px;min-width:0;align-items:start}
.settings-fields .field{flex:none;min-width:0}
.settings-fields .field.wide,.settings-fields .form-error,.settings-fields .settings-actions{grid-column:1/-1}
.field-help{font-size:12px;line-height:1.55;font-weight:400;color:var(--muted)}
.check-field{display:flex;align-items:flex-start;gap:8px;min-width:0;font-size:12px;line-height:1.5;color:var(--ink2);cursor:pointer}
.check-field input[type=checkbox]{margin:2px 0 0}
.check-copy{display:grid;gap:1px;min-width:0}
.check-label{font-weight:500;color:var(--ink)}
#sources{display:grid;gap:0;min-width:0}
.src-row{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:12px;align-items:center;padding:10px 0;border-top:1px solid var(--line);min-width:0}
.src-row:first-child{border-top:0;padding-top:2px}
.src-main{display:grid;gap:2px;min-width:0}
.src-title{display:flex;align-items:center;gap:8px;font-size:13px;font-weight:500;color:var(--ink);min-width:0}
.src-dot{width:7px;height:7px;border-radius:50%;background:var(--line2);flex:none}
.src-dot.on{background:var(--ok)}
.src-dot.err{background:var(--err)}
.src-dot.warn{background:var(--warn)}
.src-dot.idle{background:var(--idle)}
.src-meta{font-size:12px;line-height:1.5;color:var(--muted);overflow-wrap:anywhere}
.src-actions{display:flex;align-items:center;gap:6px}
.src-actions button{min-height:30px;padding:4px 9px;font-size:12px}
button.switch{position:relative;width:40px;height:24px;min-height:24px;padding:0;border:0;border-radius:999px;background:var(--control);flex:none;transition:background 120ms ease}
button.switch::after{content:"";position:absolute;left:3px;top:3px;width:18px;height:18px;border-radius:50%;background:#ffffff;transition:transform 120ms ease;box-shadow:0 1px 2px rgba(0,0,0,.22)}
button.switch:hover{background:var(--control);border-color:transparent}
button.switch.on{background:var(--button)}
button.switch.on:hover{background:var(--button)}
button.switch.on::after{transform:translateX(16px)}
.switch-ctl{position:relative;display:inline-flex;align-items:center;justify-content:center;flex:none;min-width:24px;min-height:24px;cursor:pointer}
input.switch-input{position:absolute;width:40px;height:24px;min-height:0;margin:0;padding:0;border:0;opacity:0;pointer-events:none}
.switch-ui{position:relative;display:block;width:40px;height:24px;flex:none;border-radius:999px;background:var(--control);transition:background 120ms ease}
.switch-ui::after{content:"";position:absolute;left:3px;top:3px;width:18px;height:18px;border-radius:50%;background:#ffffff;box-shadow:0 1px 2px rgba(0,0,0,.22);transition:transform 120ms ease}
input.switch-input:checked+.switch-ui{background:var(--button)}
input.switch-input:checked+.switch-ui::after{transform:translateX(16px)}
input.switch-input:focus-visible+.switch-ui{outline:2px solid var(--accent);outline-offset:2px}
input.switch-input:disabled+.switch-ui{opacity:.5}
.judge-summary{display:flex;flex-wrap:wrap;row-gap:8px;padding-bottom:10px;margin-bottom:6px;border-bottom:1px solid var(--line)}
.judge-stat{display:grid;gap:1px;min-width:0;padding:0 16px;border-left:1px solid var(--line)}
.judge-stat:first-child{padding-left:0;border-left:0}
.judge-stat b{font-family:var(--sans);font-size:16px;font-weight:600;line-height:1.25;font-variant-numeric:tabular-nums;letter-spacing:-.01em}
.judge-stat span{font-size:11px;color:var(--muted);line-height:1.4}
.judge-alert{margin:4px 0;padding:7px 9px;border:1px solid color-mix(in srgb,var(--err) 32%,var(--line));border-radius:8px;background:var(--err-bg);color:var(--err);font-size:12px;line-height:1.5}
#judgeobs{display:grid;gap:2px;min-width:0;font-size:12px;color:var(--muted)}
#judgeobs .muted{font-size:12px;line-height:1.6}
.span-row{display:grid;grid-template-columns:minmax(150px,230px) minmax(0,1fr);gap:12px;padding:8px 0;border-bottom:1px solid var(--line);min-width:0}
.span-row:last-child{border-bottom:0}
.span-row .k{font-size:12px;font-weight:500;line-height:1.5;color:var(--ink);overflow-wrap:anywhere}
.span-row .v{font-family:var(--mono);font-size:12px;line-height:1.55;color:var(--muted);overflow-wrap:anywhere}
.spark{display:flex;align-items:flex-end;gap:2px;height:14px;margin-top:4px}
.spark span{display:block;width:4px;background:var(--accent);opacity:.6}
#frameForm{display:grid;gap:0;margin-top:0;min-width:0}
#frameForm>.settings-group:first-child{margin-top:0;padding-top:0;border-top:0}
#frameForm .field{flex:1 1 100%}
#frameForm textarea{width:100%;min-height:40px;line-height:1.55}
.advanced-box{margin-top:16px;border:1px solid var(--line);border-radius:10px;background:var(--code);overflow:hidden}
.advanced-box>summary{display:flex;align-items:center;gap:6px;width:100%;padding:9px 12px;font-size:12px;font-weight:500;line-height:1.5;color:var(--ink2)}
.advanced-box>summary::before{content:"▸";flex:none;font-size:11px;line-height:1;color:var(--muted);transition:transform 120ms ease}
.advanced-box[open]>summary::before{transform:rotate(90deg)}
.advanced-box>summary:hover{background:var(--panel2)}
.advanced-box[open]>summary{margin-bottom:0;border-bottom:1px solid var(--line)}
.advanced-body{display:grid;gap:8px;padding:10px 12px 12px;min-width:0}
#frameForm .advanced-body textarea{width:100%;min-height:170px;font-family:var(--mono);font-size:12px;line-height:1.55;white-space:pre;overflow:auto}
.draft-note{margin-top:2px;padding:8px 10px;border:1px solid var(--accent-line);border-radius:8px;background:var(--chip);color:var(--ink2);line-height:1.6}
.parse-note{margin-top:2px;padding:8px 10px;border:1px solid var(--accent-line);border-radius:8px;background:var(--chip);color:var(--ink2);line-height:1.6;font-size:12px}
#modelCfg{display:block;min-width:0}
.model-stage{min-width:0;padding:16px 0;border-top:1px solid var(--line)}
.model-stage:first-child{padding-top:0;border-top:0}
.model-stage-head{display:grid;gap:2px;margin-bottom:10px}
.model-stage-head h3{margin:0;font-size:14px;font-weight:600;letter-spacing:0;color:var(--ink)}
.model-fields{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px 16px;min-width:0}
.model-fields .field{flex:none}
.model-actions{display:flex;flex-wrap:wrap;gap:8px;margin-top:12px}
.model-footer{display:flex;flex-wrap:wrap;align-items:center;gap:8px 14px;min-width:0;margin-top:16px;padding-top:14px;border-top:1px solid var(--line)}
.model-footer .settings-desc{flex:1 1 320px}
.readiness-strip{display:grid;gap:8px;padding:12px 14px;border:1px solid var(--line);border-radius:10px;background:var(--panel2);margin:0 0 12px;min-width:0}
.readiness-strip.ready{background:var(--ok-bg);border-color:color-mix(in srgb,var(--ok) 26%,var(--line))}
.readiness-head,.model-stage-top{display:flex;flex-wrap:wrap;align-items:center;gap:6px 10px;min-width:0}
.readiness-title,.model-status-title{font-size:13px;font-weight:600;line-height:1.45}
.model-status-title.ok{color:var(--ok)}
.readiness-count{font-size:12px;color:var(--muted);font-variant-numeric:tabular-nums}
.readiness-desc{font-size:12px;line-height:1.6;color:var(--ink2)}
.readiness-chips{display:flex;flex-wrap:wrap;gap:6px}
.readiness-chip,.model-stage-chip{display:inline-flex;align-items:center;gap:4px;padding:2px 8px;border:1px solid var(--line);border-radius:999px;background:var(--panel);font-size:12px;line-height:1.55;white-space:normal}
.readiness-chip.ok,.model-stage-chip.ok{color:var(--ok);border-color:color-mix(in srgb,var(--ok) 30%,var(--line));background:var(--ok-bg)}
.readiness-chip.warn,.model-stage-chip.warn{color:var(--warn);border-color:color-mix(in srgb,var(--warn) 30%,var(--line));background:var(--warn-bg)}
.readiness-actions{display:flex;flex-wrap:wrap;gap:8px}
.model-header{display:grid;gap:8px;margin:0 0 12px;min-width:0}
.model-effective{font-size:12px;line-height:1.55;color:var(--muted);margin-top:10px;overflow-wrap:anywhere}
.model-result{margin-top:10px;padding:8px 10px;border:1px solid var(--line);border-radius:8px;background:var(--panel2);font-size:12px;line-height:1.6;overflow-wrap:anywhere}
.model-result.ok{color:var(--ok);border-color:color-mix(in srgb,var(--ok) 30%,var(--line));background:var(--ok-bg)}
.model-result.warn{color:var(--warn);border-color:color-mix(in srgb,var(--warn) 30%,var(--line));background:var(--warn-bg)}
.model-result.err{color:var(--err);border-color:color-mix(in srgb,var(--err) 30%,var(--line));background:var(--err-bg)}
.model-dirty-note{font-size:12px;line-height:1.55;color:var(--muted);margin-top:8px}
#autonomy{display:grid;gap:0;min-width:0}
#autonomy .form{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,2fr);gap:10px 16px;align-items:end;margin-top:2px}
#autonomy .form>.field{flex:none}
#autonomy .form>button{grid-column:1/-1;justify-self:start}
.autonomy-evidence{border:1px solid var(--line);border-radius:8px;background:var(--panel2);padding:10px 12px;margin:8px 0 4px;display:grid;gap:4px}
.autonomy-evidence h3{margin:0;font-size:13px}
.autonomy-evidence-line{font-variant-numeric:tabular-nums}
.autonomy-evidence .ok{color:var(--ok)}
.autonomy-evidence .bad{color:var(--err)}
#judgeProvenance{display:grid;gap:3px;margin:4px 0 10px;padding:8px 10px;border:1px solid var(--line);border-radius:8px;background:var(--panel2)}
#sources{display:grid;gap:0;min-width:0}
#addSource{display:block;margin-top:0;min-width:0}
#addSource .settings-actions{border-top:0;margin-top:2px;padding-top:2px}
#dsh{display:grid;gap:8px;min-width:0}
#dsh>div:first-child{display:flex;flex-wrap:wrap;align-items:center;gap:8px}
/* bootstrap / first-run frame setup */
body.bootstrap #tabs,body.bootstrap #metrics,body.bootstrap #settingsTabs{display:none}
body.bootstrap #shell{display:block;max-width:760px;padding:20px 24px 40px}
body.bootstrap #view-settings{display:block!important}
body.bootstrap #view-settings>.panel{display:none}
body.bootstrap main>section{display:none}
body.bootstrap #frameSetup{display:block!important}
body.bootstrap #frameSetup .form{max-width:680px}
body.bootstrap #frameSetup h2{font-size:18px}
@media(max-width:1000px){#metrics{display:none}}
@media(max-width:900px){
  #shell{padding:16px 20px 36px}
  #notice{max-width:calc(100vw - 40px)}
  #view-today{grid-template-columns:minmax(0,1fr)}
  #view-today>.panel:first-child{grid-column:auto}
  .panel{padding:15px 16px}
}
@media(max-width:760px){
  header{gap:8px;padding:6px 12px;min-height:56px}
  h1.brand{font-size:15px}
  .brand-wrap{gap:6px}
  #tabs{flex:1 1 auto;justify-content:flex-start;gap:0;margin-left:0;overflow-x:auto;scrollbar-width:none;-ms-overflow-style:none;min-width:0}
  #tabs::-webkit-scrollbar{display:none}
  #tabs button{min-height:44px;padding:5px 8px;font-size:13px}
  #shell{padding:12px 12px 28px}
  #notice{max-width:calc(100vw - 24px);top:60px}
  .view{gap:10px}
  .panel{padding:14px 13px;border-radius:11px}
  .panel h2{font-size:16px;margin-bottom:8px}
  button{min-height:44px;padding:8px 13px;font-size:13px}
  button.chip{min-height:44px}
  input,select,textarea{min-height:44px;font-size:14px}
  textarea{min-height:64px}
  input[type=checkbox],input[type=radio]{min-height:0;width:20px;height:20px}
  .field{min-height:44px;align-content:start}
  .field:has(input[type=checkbox]){gap:5px;padding:2px 0}
  .field input[type=checkbox]{width:22px;height:22px}
  .actions button,.qactions button,.src-actions button{min-height:44px;padding:6px 12px;font-size:13px}
  .list-more button{min-height:44px;padding:6px 12px;font-size:13px}
  .subtabs{width:100%;padding:3px}
  .subtabs button{flex:1 1 auto;min-height:44px;min-width:44px;padding:6px 10px}
  a.skip{min-height:44px;display:inline-flex;align-items:center}
  .qrow{grid-template-columns:1fr;gap:6px}
  .qactions{justify-content:flex-start}
  .qoption{min-height:44px;padding:8px 4px}
  .qoption input[type=radio],.qoption input[type=checkbox]{width:20px;height:20px;margin-top:1px}
  .qcustom{min-height:44px}
  .qform button[type=submit]{min-height:44px;justify-self:start}
  .dshreply-input{min-height:88px}
  .dshreply .actions button{min-height:44px}
  .budget{grid-template-columns:1fr;gap:8px}
  .stat{padding:0 14px}
  .brief-stats{row-gap:8px}
  .card-title{font-size:15px}
  .brief-frame{font-size:16px}
  .debt-item{grid-template-columns:1fr;gap:8px}
  .debt-item .qactions{justify-content:flex-start}
  .span-row{grid-template-columns:1fr;gap:2px}
  .judge-stat{padding:0 12px}
  summary{min-height:44px;min-width:44px;display:list-item;padding:11px 2px}
  button.switch{width:44px;height:44px;min-height:44px;background:transparent;border:0}
  button.switch::before{content:"";position:absolute;left:2px;top:10px;width:40px;height:24px;border-radius:999px;background:var(--control)}
  button.switch.on{background:transparent}
  button.switch.on::before{background:var(--accent)}
  button.switch::after{top:13px;left:5px}
  button.switch.on::after{transform:translateX(16px)}
  button.switch:hover,button.switch.on:hover{background:transparent}
  #nowSearch{min-height:44px}
  .src-row{gap:8px}
  .settings-page{padding:14px 13px 12px}
  .set-row{grid-template-columns:1fr;gap:4px;align-items:start;padding:10px 0}
  .set-control{justify-content:flex-start}
  .set-control>select,.set-control>input:not([type=checkbox]):not([type=radio]){max-width:none}
  .set-control .chips{justify-content:flex-start}
  .settings-fields,.model-fields{grid-template-columns:1fr}
  .action-hint{flex:1 1 100%}
  .action-buttons{width:100%}
  .action-buttons>button,.settings-actions>button,.model-actions>button{flex:1 1 160px}
  .switch-ctl{min-width:44px;min-height:44px}
  input.switch-input{width:40px;height:24px}
  .advanced-box>summary{min-height:44px;padding:10px 12px}
  #frameForm textarea{min-height:44px}
  #frameForm .advanced-body textarea{min-height:170px}
  .check-field{min-height:44px;padding:8px 0}
  #autonomy .form{grid-template-columns:1fr}
  #autonomy .form>button{grid-column:auto;justify-self:start}
}
@media(max-width:520px){
  .src-row{gap:6px}
}
@media(prefers-reduced-motion:reduce){*,*::before,*::after{animation-duration:.01ms!important;animation-iteration-count:1!important;transition-duration:.01ms!important;scroll-behavior:auto!important}}
`;

export function html(token: string): string {
  return [
    '<!doctype html><html data-accent="blue"><head><meta charset="utf-8">',
    '<meta name="hozo-token" content="' + token + '">',
    '<meta name="viewport" content="width=device-width,initial-scale=1">',
    '<title>Hozo</title>',
    '<style>',
    CSS + OBS_CSS,
    '</style></head><body>',
    '<a class="skip" href="#main">跳到主内容</a>',
    '<header><div class="brand-wrap"><h1 class="brand">Hozo</h1><span id="dot" class="dot"></span></div><nav id="tabs" aria-label="Sections"><button type="button" data-view="today" class="active">Current window</button><button type="button" data-view="hozo">Outside window</button><button type="button" data-view="observability">Observability</button><button type="button" data-view="settings">Settings</button></nav><span id="metrics"></span><time id="updated" aria-live="off"></time></header>',
    '<div id="notice" role="status" aria-live="polite" hidden></div>',
    '<div id="shell">',
    '<main id="main">',
    '<section id="view-today" class="view">',
    '<section class="panel"><h2>Delivery Brief</h2><div id="channelWarnings" role="status"></div><div id="readinessStrip"></div><div id="brief" class="brief"></div></section>',
    "<section class=\"panel\"><div class=\"form\"><input id=\"nowSearch\" type=\"search\" aria-label=\"搜索未处理项\" placeholder=\"搜索任意未处理项，按标题或 ID 拉到现在\" data-bi-ph-zh=\"搜索任意未处理项，按标题或 ID 拉到现在\" data-bi-ph-en=\"Search any unhandled item by title or ID, pull it to now\" data-bi-aria-zh=\"搜索未处理项\" data-bi-aria-en=\"Search unhandled items\"><div id=\"nowSearchResults\" class=\"list\"></div></div><h2 id=\"focusTitle\">Up next</h2><div id=\"todayList\" class=\"list\"><div class=\"muted\">正在加载…</div></div><h2 id=\"glanceTitle\">Glance</h2><div id=\"glanceList\" class=\"list\"></div></section>",
    '<section class="panel"><h2>Recent</h2><div id="recent" class="recent"></div></section>',
    '</section>',
    '<section id="view-hozo" class="view" hidden>',
    "<section class=\"panel\"><h2>Outside window</h2><div class=\"note\">Hozo 对还没到窗口、错过窗口、暂缓或不用你处理的事项的记录与下一步。每一类都来自同一个注意力状态模型。</div></section>",
    "<section class=\"panel\" id=\"waitingPanel\"><h2>还在等你</h2><div class=\"note\">这些还没有结束，只是现在不在当前窗。</div>",
    "<h3 id=\"upcomingTitle\">等窗口</h3><div class=\"note\">已接受，到窗口时会自己出现；现在不需要你处理。</div><div id=\"upcomingList\" class=\"list\"></div>",
    "<h3 id=\"missedTitle\">错过窗口</h3><div class=\"note\">窗口已经过去，你还没处理。Hozo 不会把它当成新请求。</div><div id=\"missedList\" class=\"list\"></div>",
    "<h3 id=\"pausedTitle\">Hozo 暂缓</h3><div class=\"note\">Hozo 已接受，但此刻没有排窗口；不会自动回来。想现在看可以重新浮现。</div><div id=\"pausedList\" class=\"list\"></div>",
    "<h3 id=\"deferredTitle\">你延后的</h3><div class=\"note\">你选择晚点看；Hozo 一直留着，等你重新浮现。</div><div id=\"deferredList\" class=\"list\"></div>",
    "</section>",
    "<section class=\"panel\" id=\"noActionPanel\"><h2>不用你处理</h2><div class=\"note\">Hozo 的判断与已结束记录；没有待办动作。</div>",
    "<h3 id=\"digestTitle\">只读摘要</h3><div class=\"note\">知道就好，不占当前窗；不是已排除。</div><div id=\"digestList\" class=\"list\"></div>",
    "<h3 id=\"handledTitle\">Hozo 已办</h3><div class=\"note\">已按授权或 Frame.never 硬边界处理完，只留记录与回执。</div><div id=\"handledList\" class=\"list\"></div>",
    "<h3 id=\"closedTitle\">已结束</h3><div class=\"note\">已忽略或你已处理的历史，只读。</div><div id=\"closedList\" class=\"list\"></div>",
    "</section>",
    "<section class=\"panel\" id=\"repairPanel\" hidden><h2 id=\"repairTitle\">待检查</h2><div class=\"note\">这些记录不完整；Hozo 不会猜它们属于哪一类，也不会替你动作。</div><div id=\"repairList\" class=\"list\"></div></section>",
    '<section class="panel"><h2>Learning</h2><div class="note">从真实动作推断的候选；可应用的 window pull-now 与 cutJ ignore / pull-now 提案才有 Apply；wrong_form 只作 advisory，应用后需 verify。</div><button id="learningRefresh">Refresh learning</button><div id="learningError" class="qerror" role="alert" hidden></div><h3>学习提案</h3><div id="learningList" class="list"></div><h3>已应用的学习</h3><div id="learningUsage" class="list"></div><details><summary>手动验证（高级）</summary><div class="form"><label for="learningVerifyId">optimization id</label><input id="learningVerifyId" placeholder="optimization id"><button id="learningVerify">Verify optimization</button></div></details></section>',
    '</section>',
    OBS_VIEW_HTML,
    '<section id="view-settings" class="view" hidden>',
    '<div id="settingsTabs" class="subtabs" role="group" aria-label="Settings sections" data-i18n-aria="Settings sections">',
    '<button type="button" data-settings="frame" class="active">Frame</button>',
    '<button type="button" data-settings="sources">Sources</button>',
    '<button type="button" data-settings="connections">Connections</button>',
    '<button type="button" data-settings="autonomy">Autonomy</button>',
    '<button type="button" data-settings="model">Model</button>',
    '<button type="button" data-settings="general">General</button>',
    '</div>',
    '<section id="frameSetup" class="panel settings-page" data-sec="frame" style="display:none">',
    '<div class="settings-head"><h2>Set up your frame</h2><p class="settings-desc" id="frameIntro"></p></div>',
    '<div id="frameForm" class="form"></div>',
    '</section>',
    '<section class="panel settings-page" data-sec="general">',
    '<div class="settings-head"><h2>General</h2><p class="settings-desc">Language, accent color, desktop alerts, self-use and maintenance tools for this machine.</p></div>',
    '<div class="settings-group">',
    '<div class="settings-group-head"><h3>Appearance</h3><p class="settings-desc">Used across the Hozo interface.</p></div>',
    '<div class="set-row"><div class="set-copy"><label class="set-label" for="language">Language</label><div class="set-desc">Interface language.</div></div><div class="set-control"><select id="language"><option value="zh">中文</option><option value="en">English</option></select></div></div>',
    '<div class="set-row"><div class="set-copy"><label class="set-label" for="accent">Accent color</label><div class="set-desc">Buttons, selections and key numbers use this color.</div></div><div class="set-control"><select id="accent"><option value="blue" data-en="Blue" data-zh="蓝">蓝</option><option value="teal" data-en="Teal" data-zh="青">青</option><option value="violet" data-en="Violet" data-zh="紫">紫</option></select></div></div>',
    '</div>',
    '<div class="settings-group">',
    '<div class="settings-group-head"><h3>Urgent notifications</h3><p class="settings-desc">Hozo alerts you when urgent requests pile up while its window is in the background.</p></div>',
    '<div class="set-row"><div class="set-copy"><label class="set-label" for="urgentEnabled">Desktop alerts</label><div class="set-desc">Turn off to stop all urgent desktop notifications.</div></div><div class="set-control"><label class="switch-ctl" for="urgentEnabled"><input type="checkbox" id="urgentEnabled" class="switch-input" role="switch"><span class="switch-ui" aria-hidden="true"></span></label></div></div>',
    '<div class="set-row"><div class="set-copy"><label class="set-label" for="urgentGranularity">Notification content</label><div class="set-desc">Count only shows the number of urgent requests; With summaries adds up to three request titles.</div></div><div class="set-control"><select id="urgentGranularity"><option value="count" data-en="Count only" data-zh="仅数量">Count only</option><option value="detail" data-en="With summaries" data-zh="含摘要">With summaries</option></select></div></div>',
    '</div>',
    '<div class="settings-group">',
    '<div class="settings-group-head"><h3>Self-use</h3><p class="settings-desc">A 7-day check with real requests: at least 20 requests and 3 real actions.</p></div>',
    '<div id="selfuse" class="brief"></div>',
    '</div>',
    '<div class="settings-group">',
    '<div class="settings-group-head"><h3>Maintenance</h3><p class="settings-desc">Refresh status, switch the theme, or download diagnostics and the 7-day report. These do not change attention routing.</p></div>',
    '<div class="chips"><button id="theme" class="secondary" type="button">Dark mode</button><button id="refresh" class="secondary" type="button">Refresh</button><button id="diag" class="secondary" type="button">Download diagnostics</button><button id="report" class="secondary" type="button">Download 7-day report</button></div>',
    '</div>',
    '<div class="settings-group" id="domainGroup" hidden>',
    '<div class="settings-group-head"><h3>Domain</h3><p class="settings-desc">Each domain has its own Frame. Switching reloads the current window with the Frame for that domain.</p></div>',
    '<div id="domains" class="chips"></div>',
    '</div>',
    '</section>',
    '<section class="panel settings-page" data-sec="sources">',
    '<div class="settings-head"><h2>Sources</h2><p class="settings-desc">Sources are where Hozo reads requests from. Enabled sources are polled; built-in sources can be switched off but not removed.</p></div>',
    '<div id="sourceWarnings" role="status"></div>',
    '<div class="settings-group">',
    '<div class="settings-group-head"><h3>Connected sources</h3><p class="settings-desc">Turn a source off to stop reading from it; the toggle is saved immediately.</p></div>',
    '<div id="sources"></div>',
    '</div>',
    '<div class="settings-group">',
    '<div class="settings-group-head"><h3>Add a source</h3><p class="settings-desc">Read a JSON array or JSONL file. Key identifies each entry; summary and status map the fields shown in a card.</p></div>',
    '<div id="addSource" class="form"></div>',
    '</div>',
    '</section>',
    '<section class="panel settings-page" data-sec="connections">',
    '<div class="settings-head"><h2>Connections</h2><p class="settings-desc">Connect DeepSeek Harness so DSH requests and approvals can come to Hozo. Installing writes a local plugin; uninstalling removes it.</p></div>',
    '<div class="settings-group">',
    '<div class="settings-group-head"><h3>DSH plugin</h3><p class="settings-desc">After connecting, if DSH reports it is not registered, run the command below in DSH.</p></div>',
    '<div id="dsh" class="brief"></div>',
    '</div>',
    '</section>',
    '<section class="panel settings-page" data-sec="autonomy">',
    '<div class="settings-head"><h2>Autonomy</h2><p class="settings-desc">Sets how far Hozo may go without asking. Default is level 3 (highest); any level can be chosen in either direction. There is no static sample/regret threshold: automatic evidence is descriptive only, read-only and derived from the ledger. Bounded actions still require explicit per-item action grants.</p></div>',
    '<div id="autonomy" class="brief settings-body"></div>',
    '<div id="autonomyError" class="qerror" role="alert" hidden></div>',
    '</section>',
    '<section class="panel settings-page" data-sec="model">',
    '<div class="settings-head"><h2 id="modelHeading" tabindex="-1">Model</h2><p class="settings-desc">Two model stages do different jobs. Save to apply; Test uses the saved configuration.</p></div><div id="modelHeader"></div>',
    '<div id="modelCfg"></div>',
    '</section>',
    '</section>',
    '</main></div>',
    '<script>',
    'function el(tag,text,cls){var e=document.createElement(tag);if(text!==undefined)e.textContent=text;if(cls)e.className=cls;return e}',
    'function field(labelText,node,help){var l=el("label",undefined,"field");l.appendChild(el("span",labelText,"field-label"));if(help)l.appendChild(el("span",help,"field-help"));l.appendChild(node);return l}',
    'function setGroup(title,desc){var g=el("div",undefined,"settings-group");var h=el("div",undefined,"settings-group-head");h.appendChild(el("h3",title));if(desc)h.appendChild(el("p",desc,"settings-desc"));g.appendChild(h);return g}',
    'function uiEn(){return (localStorage.getItem("hozo-lang")||"zh")==="en"}',
    "function uiT(zh,en){return uiEn()?en:zh}",
    "function uiBiSet(node,zh,en){if(!node)return node;node.setAttribute(\"data-bi-zh\",zh);node.setAttribute(\"data-bi-en\",en);node.textContent=uiEn()?en:zh;return node}",
    "function uiBi(tag,zh,en,cls){return uiBiSet(el(tag,undefined,cls),zh,en)}",
    "var __modelUiState={result:{judge:null,prepare:null}};",
    "function uiReadiness(status){var mr=(status&&status.modelReadiness)||{};var defs=[[\"judge\",\"判断\",\"Judge\"],[\"prepare\",\"预备\",\"Prepare\"]];var stages=[];for(var i=0;i<defs.length;i++){var k=defs[i][0],s0=mr[k]||{};stages.push({key:k,labelZh:defs[i][1],labelEn:defs[i][2],ready:s0.ready===true,reason:s0.reason||\"\",provider:s0.provider||\"\",modelId:s0.modelId||\"\",keyPresent:s0.key===true})}var done=0;for(var j=0;j<stages.length;j++)if(stages[j].ready)done++;var srcs=(status&&status.sources)||[];var hasSource=false;for(var q=0;q<srcs.length;q++){var x=srcs[q];if(x&&x.enabled&&x.detected&&!x.error){hasSource=true;break}}return {ready:done===stages.length,done:done,total:stages.length,stages:stages,hasUsableSource:hasSource}}",
    "function uiReadinessReason(reason,en){if(!reason)return en?\"Ready\":\"已就绪\";var m={\"missing API key\":[\"缺少 API Key\",\"Missing API key\"],\"model name missing\":[\"缺少模型名\",\"Missing model name\"],\"mock provider is not a usable configured LLM\":[\"Mock 演示模型，不能启用 A_attn\",\"Mock is a demo model — it can't enable A_attn\"]};if(m[reason])return en?m[reason][1]:m[reason][0];return en?\"Not ready\":\"未就绪\"}",
    "function uiReadinessChipText(st,en){return (st.ready?\"✓ \":\"✗ \")+(st.ready?(en?\"Ready\":\"已就绪\"):uiReadinessReason(st.reason,en))}",
    "function uiReadinessGateNote(en){return en?\"\\\"Ready\\\" only means both stages have a real model and an API key configured — it does not mean they are reachable. Use the saved-model tests to confirm connectivity.\":\"「已就绪」只表示两个阶段都配置了真实模型和 API Key（配置门），不代表连通；是否连通请用「测试已保存判断 / 预备」确认。\"}",
    "function uiOpenModelSettings(){setView(\"settings\");setSettingsTab(\"model\");setTimeout(function(){var h=document.getElementById(\"modelHeading\");if(h){try{h.focus({preventScroll:true})}catch(e){try{h.focus()}catch(x){}}}},30)}",
    "function renderReadinessStrip(status){var box=document.getElementById(\"readinessStrip\");if(!box)return;box.textContent=\"\";var r=uiReadiness(status);box.className=\"readiness-strip\"+(r.ready?\" ready\":\"\");box.setAttribute(\"role\",\"status\");box.setAttribute(\"aria-live\",\"polite\");if(r.ready){var j=r.stages[0],pp=r.stages[1];box.appendChild(uiBi(\"div\",\"A_attn 已就绪（\"+(j.ready&&pp.ready?\"2 / 2\":\"—\")+\"）· 判断 \"+(j.modelId||\"—\")+\" · 预备 \"+(pp.modelId||\"—\"),\"A_attn is ready (\"+(j.ready&&pp.ready?\"2 / 2\":\"—\")+\") · Judge \"+(j.modelId||\"—\")+\" · Prepare \"+(pp.modelId||\"—\"),\"readiness-title\"));box.appendChild(uiBi(\"div\",uiReadinessGateNote(false),uiReadinessGateNote(true),\"readiness-desc\"));if(!r.hasUsableSource){box.appendChild(uiBi(\"div\",\"下一步：接入一个来源，Hozo 才会收到请求。\",\"Next: connect a source so Hozo receives requests.\",\"readiness-desc\"));var sb=el(\"button\",undefined,\"primary\");sb.type=\"button\";uiBiSet(sb,\"接入来源 →\",\"Connect a source →\");sb.onclick=function(){setView(\"settings\");setSettingsTab(\"sources\")};var sa=el(\"div\",undefined,\"readiness-actions\");sa.appendChild(sb);box.appendChild(sa)}else{var ra=el(\"button\",undefined,\"secondary\");ra.type=\"button\";uiBiSet(ra,\"查看自主等级\",\"Review autonomy\");ra.onclick=function(){setView(\"settings\");setSettingsTab(\"autonomy\")};var rw=el(\"div\",undefined,\"readiness-actions\");rw.appendChild(ra);box.appendChild(rw)}return}var head=el(\"div\",undefined,\"readiness-head\");head.appendChild(uiBi(\"div\",\"自主能力未启用 · 已就绪 \"+r.done+\" / \"+r.total,\"Autonomy is off · \"+r.done+\" / \"+r.total+\" ready\",\"readiness-title\"));box.appendChild(head);box.appendChild(uiBi(\"div\",\"Hozo 需要 Judge（判断）和 Prepare（预备）两个真实模型，才能按你的 Frame 安排请求。现在所有请求都直接交给你。\",\"Hozo needs real models for both Judge and Prepare before it can schedule requests for your Frame. Until then, every request comes straight to you.\",\"readiness-desc\"));box.appendChild(uiBi(\"div\",uiReadinessGateNote(false),uiReadinessGateNote(true),\"readiness-desc\"));var chips=el(\"div\",undefined,\"readiness-chips\");r.stages.forEach(function(st){chips.appendChild(uiBi(\"span\",st.labelZh+\" \"+uiReadinessChipText(st,false),st.labelEn+\" \"+uiReadinessChipText(st,true),\"readiness-chip \"+(st.ready?\"ok\":\"warn\")))});box.appendChild(chips);var cta=el(\"button\",undefined,\"primary\");cta.type=\"button\";cta.id=\"readinessCta\";uiBiSet(cta,\"配置模型 →\",\"Set up models →\");cta.onclick=uiOpenModelSettings;var ca=el(\"div\",undefined,\"readiness-actions\");ca.appendChild(cta);box.appendChild(ca)}",
    "function renderModelHeader(status){var host=document.getElementById(\"modelHeader\");if(!host)return;host.textContent=\"\";var r=uiReadiness(status);var wrap=el(\"div\",undefined,\"model-header\");if(r.ready){wrap.appendChild(uiBi(\"div\",\"✓ A_attn 已就绪 · \"+(r.done+\" / \"+r.total),\"✓ A_attn is ready · \"+(r.done+\" / \"+r.total),\"model-status-title ok\"));wrap.appendChild(uiBi(\"div\",\"判断 与 预备 都可用。Hozo 会按你在 Autonomy 选的等级工作。\",\"Judge and Prepare are both usable. Hozo will work at the level you chose in Autonomy.\",\"readiness-desc\"));wrap.appendChild(uiBi(\"div\",uiReadinessGateNote(false),uiReadinessGateNote(true),\"readiness-desc\"));var acts=el(\"div\",undefined,\"readiness-actions\");var main=el(\"button\",undefined,\"primary\");main.type=\"button\";main.id=\"modelNextAction\";if(r.hasUsableSource){uiBiSet(main,\"回到当前窗 →\",\"Back to Current window →\");main.onclick=function(){setView(\"today\")}}else{uiBiSet(main,\"接入来源 →\",\"Connect a source →\");main.onclick=function(){setView(\"settings\");setSettingsTab(\"sources\")}}acts.appendChild(main);var au=el(\"button\",undefined,\"secondary\");au.type=\"button\";uiBiSet(au,\"查看自主等级\",\"Review autonomy\");au.onclick=function(){setSettingsTab(\"autonomy\")};acts.appendChild(au);wrap.appendChild(acts)}else{wrap.appendChild(uiBi(\"div\",\"A_attn 未就绪 · 已就绪 \"+r.done+\" / \"+r.total,\"A_attn is not ready · \"+r.done+\" / \"+r.total+\" ready\",\"model-status-title\"));var chips=el(\"div\",undefined,\"readiness-chips\");r.stages.forEach(function(st){chips.appendChild(uiBi(\"span\",st.labelZh+\" \"+uiReadinessChipText(st,false),st.labelEn+\" \"+uiReadinessChipText(st,true),\"readiness-chip \"+(st.ready?\"ok\":\"warn\")))});wrap.appendChild(chips);wrap.appendChild(uiBi(\"div\",uiReadinessGateNote(false),uiReadinessGateNote(true),\"readiness-desc\"))}host.appendChild(wrap)}",
    "function uiModelSetResult(stage,res){if(res===undefined)res=null;__modelUiState.result[stage]=res;var node=document.getElementById(\"model-\"+stage+\"-result\");if(!node)return;if(!res){node.hidden=true;node.className=\"model-result\";node.removeAttribute(\"data-bi-zh\");node.removeAttribute(\"data-bi-en\");node.textContent=\"\";node.setAttribute(\"role\",\"status\");return}node.hidden=false;node.className=\"model-result \"+(res.kind===\"err\"?\"err\":res.kind===\"warn\"?\"warn\":\"ok\");node.setAttribute(\"role\",res.kind===\"err\"?\"alert\":\"status\");uiBiSet(node,res.zh,res.en)}",
    "function uiModelSavedResult(stage,rd){var L=stage===\"judge\"?[\"判断\",\"Judge\"]:[\"预备\",\"Prepare\"];var O=stage===\"judge\"?[\"预备\",\"Prepare\"]:[\"判断\",\"Judge\"];var r=rd||{};var s0=r[stage]||{};var o0=r[stage===\"judge\"?\"prepare\":\"judge\"]||{};if(s0.ready){if(r.ready)return {type:\"saved\",kind:\"ok\",zh:\"已保存\"+L[0]+\"；两个阶段都已就绪。\",en:L[1]+\" saved. Both stages are ready.\"};return {type:\"saved\",kind:\"ok\",zh:\"已保存\"+L[0]+\"；还差：\"+O[0]+\" — \"+uiReadinessReason(o0.reason,false)+\"。\",en:L[1]+\" saved. Still needed: \"+O[1]+\" — \"+uiReadinessReason(o0.reason,true)+\".\"}}if(s0.reason===\"mock provider is not a usable configured LLM\")return {type:\"saved\",kind:\"warn\",zh:\"已保存为 Mock 演示模型；它不能启用 A_attn。请选择真实提供方并填写 API Key。\",en:\"Saved as a Mock demo model; it can't enable A_attn. Choose a real provider and enter an API key.\"};return {type:\"saved\",kind:\"warn\",zh:\"已保存\"+L[0]+\"；该阶段仍未就绪：\"+uiReadinessReason(s0.reason,false)+\"。\",en:L[1]+\" saved; this stage is not ready yet: \"+uiReadinessReason(s0.reason,true)+\".\"}}",
    "function uiModelTestResult(stage,j){var m=(j&&j.model)||{};var prov=m.provider||\"\";var id=m.id||\"\";if(j&&j.usable===true)return {type:\"test\",kind:\"ok\",zh:\"连接成功 · \"+prov+\"/\"+id+\" · \"+j.latencyMs+\" ms · 该阶段已就绪\",en:\"Connection OK · \"+prov+\"/\"+id+\" · \"+j.latencyMs+\" ms · this stage is ready\"};var rr=(j&&j.readiness&&j.readiness[stage]&&j.readiness[stage].reason)||\"\";if(rr&&rr!==\"mock provider is not a usable configured LLM\")return {type:\"test\",kind:\"warn\",zh:\"连接成功，但该阶段未就绪：\"+uiReadinessReason(rr,false)+\"。\",en:\"Connection OK — but this stage is not ready: \"+uiReadinessReason(rr,true)+\".\"};return {type:\"test\",kind:\"warn\",zh:\"连接成功，但 Mock 只是演示模型，不能启用 A_attn。请选择真实提供方并填写 API Key。\",en:\"Connection OK — but Mock is a demo model and can't enable A_attn. Choose a real provider and enter an API key.\"}}",
    "function uiModelAfterSave(stage,rd){[\"judge\",\"prepare\"].forEach(function(s){if(s===stage)return;var r=__modelUiState.result[s];if(!r)return;if(r.type===\"saved\")uiModelSetResult(s,uiModelSavedResult(s,rd));else uiModelSetResult(s,null)});uiModelSetResult(stage,uiModelSavedResult(stage,rd))}",
    "function uiModelAfterTest(stage,j){var rd=j&&j.readiness;if(rd){[\"judge\",\"prepare\"].forEach(function(s){if(s===stage)return;var r=__modelUiState.result[s];if(!r)return;if(r.type===\"saved\")uiModelSetResult(s,uiModelSavedResult(s,rd));else uiModelSetResult(s,null)})}uiModelSetResult(stage,uiModelTestResult(stage,j))}",
    "function uiModelErrorText(m){var s=String(m==null?\"\":m).trim();var tab={\"model name required\":[\"模型名必填：请填写 Model 字段。\",\"Model name is required — fill in the Model field.\"],\"unsupported provider\":[\"不支持的提供方。\",\"Unsupported provider.\"],\"stage must be judge or prepare\":[\"阶段必须是 Judge 或 Prepare。\",\"Stage must be Judge or Prepare.\"],\"no model/key configured for judge\":[\"判断（Judge）阶段还没有可用的模型或 API Key。\",\"The Judge stage has no usable model or API key configured yet.\"],\"no model/key configured for prepare\":[\"预备（Prepare）阶段还没有可用的模型或 API Key。\",\"The Prepare stage has no usable model or API key configured yet.\"]};if(tab[s])return uiEn()?tab[s][1]:tab[s][0];return s}",
    "function uiRelLabel(s){if(!s)return s;var m={\"今天\":\"Today\",\"明天\":\"Tomorrow\",\"周日\":\"Sun\",\"周一\":\"Mon\",\"周二\":\"Tue\",\"周三\":\"Wed\",\"周四\":\"Thu\",\"周五\":\"Fri\",\"周六\":\"Sat\"};return String(s).replace(/今天/g,\"Today\").replace(/明天/g,\"Tomorrow\").replace(/周([日一二三四五六])/g,function(x,c){return ({\"日\":\"Sun\",\"一\":\"Mon\",\"二\":\"Tue\",\"三\":\"Wed\",\"四\":\"Thu\",\"五\":\"Fri\",\"六\":\"Sat\"})[c]||x})}",
    "function uiSigNorm(v){if(v===null||typeof v!==\"object\")return v;if(Object.prototype.toString.call(v)===\"[object Array]\")return v.map(uiSigNorm);var o={};Object.keys(v).sort().forEach(function(k){if(k===\"at\"||k===\"asOf\"||k===\"lastTickAt\"||k===\"derivedAt\")return;if(k===\"ageHours\"){var hh=Number(v[k]);o[k]=(v[k]==null||!isFinite(hh))?\"\":(hh<1?Math.max(0,Math.round(hh*60))+\"m\":Math.round(hh)+\"h\");return}o[k]=uiSigNorm(v[k])});return o}",
    "function uiContentSig(a,b,c,d,e){try{return JSON.stringify([uiSigNorm(a),uiSigNorm(b),uiSigNorm(c),uiSigNorm(d),uiSigNorm(e)])}catch(x){return \"\"}}",
    "function uiMetricsText(s){var sc=(s&&s.surface&&s.surface.counts)||{};return uiT(\"Hozo \"+(s.version||\"dev\")+\" · 现在要你处理 \"+(sc.dueNow||0)+\" · 未了结 \"+(sc.open||0)+\" · Hozo 已办 \"+(sc.handled||0),\"Hozo \"+(s.version||\"dev\")+\" · Now needs you \"+(sc.dueNow||0)+\" · Open \"+(sc.open||0)+\" · Handled by Hozo \"+(sc.handled||0))}",
    "function uiDaemonLine(s){var h=s.health||{};return \"daemon \"+(h.healthy?\"running\":\"down\")+\" · last tick \"+(h.lastTickAt||\"—\")+\" · interruptions \"+(((s.spend||{}).interruptionsLastHour)||0)}",
    "function uiSourceLabel(s,en){var e=en===undefined?uiEn():en;var m={claude:\"Claude Code\",codex:\"Codex\",dsh:\"DSH\",agentos:\"AgentOS\",feishu:e?\"Feishu\":\"飞书\",test:e?\"Test\":\"测试\",generic:e?\"Generic\":\"通用\"};return m[s]||s||(e?\"Unknown source\":\"未知来源\")}",
    "function uiClassLabel(c,en){var e=en===undefined?uiEn():en;var m=e?{decide:\"Decision\",deadline:\"Deadline\",signal:\"Signal\",outcome:\"Outcome\"}:{decide:\"决定\",deadline:\"截止\",signal:\"信号\",outcome:\"结果\"};return m[c]||c||(e?\"Unclassified\":\"未分类\")}",
    "function uiDispositionLabel(d,en){var e=en===undefined?uiEn():en;var m=e?{accept:\"Accept\",reject:\"Reject\",return:\"Return\",absorb:\"Absorb\"}:{accept:\"接受\",reject:\"打回\",return:\"退回\",absorb:\"吸收\"};return m[d]||d||(e?\"Unknown\":\"未知\")}",
    "function uiFormLabel(f,en){var e=en===undefined?uiEn():en;var m=e?{now:\"Now\",batch:\"Batch\",defer:\"Defer\"}:{now:\"现在\",batch:\"批量\",defer:\"延后\"};return m[f]||f||(e?\"Unknown\":\"未知\")}",
    "function uiVisibilityLabel(v,en){var e=en===undefined?uiEn():en;var m=e?{surfaced:\"Surfaced\",listed:\"Listed\",absorbed:\"Absorbed\"}:{surfaced:\"已浮现\",listed:\"仅摘要\",absorbed:\"已吸收\"};return m[v]||v||\"\"}",
    "function uiDeliveryKind(k,en){var e=en===undefined?uiEn():en;var m=e?{urgent:\"Urgent\",due:\"Now\",glance:\"Glance\",scheduled:\"Waiting for a window\",missed:\"Window missed\",deferred:\"Deferred\",resurfaced:\"Resurfaced\",unscheduled:\"Glance\",listed:\"Digest\",open:\"Reopened\",delivered:\"Delivered\"}:{urgent:\"紧急\",due:\"现在\",glance:\"速览\",scheduled:\"等窗口\",missed:\"错过窗口\",deferred:\"暂缓\",resurfaced:\"已拉取\",unscheduled:\"速览\",listed:\"摘要\",open:\"重新打开\",delivered:\"已交付\"};return m[k]||k||\"\"}",
    "function uiItemMeta(item,en){var e=en===undefined?uiEn():en;var r=(item&&item.request)||{};var a=(item&&item.allocation)||{};var p=[];if(r.source)p.push((e?\"Source \":\"来源 \")+uiSourceLabel(r.source,e));if(r.class)p.push((e?\"Type \":\"类型 \")+uiClassLabel(r.class,e));if(r.priority!=null)p.push((e?\"Priority \":\"优先级 \")+r.priority);if(a.disposition)p.push(uiDispositionLabel(a.disposition,e));if(a.form)p.push(uiFormLabel(a.form,e));if(a.visibility)p.push(uiVisibilityLabel(a.visibility,e));if(a.windowId)p.push((e?\"Window \":\"窗口 \")+a.windowId);if(item&&item.reasonLabel){if(e){if(item.reason)p.push(item.reason)}else if(item.reasonLabel!==item.reason||/[^\\x00-\\x7f]/.test(item.reasonLabel))p.push(item.reasonLabel)}if(!e&&item&&item.authorityLabel&&item.authorityLabel!==\"未判定\")p.push(item.authorityLabel);return p.join(\" · \")}",
    "function uiRequestTitleText(item,en){var s=item&&item.request&&item.request.summary!=null?String(item.request.summary):String((item&&item.id)||\"\");if(en===undefined)en=uiEn();if(en&&s.indexOf(\"DSH 提问：\")===0){return \"DSH question: \"+s.slice(7).replace(/（共 (\\d+) 题）$/,function(_,n){return \" (\"+n+\" question\"+(Number(n)===1?\"\":\"s\")+\")\"})}return s}",
    "function uiTitleBi(tag,item,cls){return uiBi(tag,uiRequestTitleText(item,false),uiRequestTitleText(item,true),cls)}",
    "function channelWarnNode(reason,handoff,dispatchId){var dr=reason||\"harness-os 没有公开的决策回写接口（无 A2A / HTTP decision API）\";var dh=handoff||\"请在 AgentOS 的原飞书卡片 / 话题中自行处理该中断派发；Hozo 不会写入任何决定。\";var er=dr;if(dr.indexOf(\"当前没有公开的决策回写接口\")>=0)er=\"AgentOS (harness-os) has no public decision writeback API (no A2A / HTTP decision API); Hozo cannot submit a resume or terminate decision for you\";else if(dr.indexOf(\"没有公开的决策回写接口\")>=0)er=\"harness-os has no public decision writeback API (no A2A / HTTP decision API)\";var eh=dh;if(dh.indexOf(\"原飞书卡片\")>=0)eh=\"Handle this interrupted dispatch yourself in the original AgentOS Feishu card / thread (resume or terminate); Hozo only shows it read-only and will not write any decision to AgentOS\";var z=\"AgentOS 决策通道不可用：\"+dr+\"。\"+dh+(dispatchId?\"（dispatchId: \"+dispatchId+\"）\":\"\");var e=\"AgentOS decision channel unavailable: \"+er+\". \"+eh+(dispatchId?\" (dispatchId: \"+dispatchId+\")\":\"\");var d=el(\"div\",undefined,\"channel-unavailable\");uiBiSet(d,z,e);d.setAttribute(\"role\",\"status\");return d}",
    'function unavailableNote(item){var pu=item&&item.pendingUnavailable;if(!pu)return null;return channelWarnNode(pu.reason,pu.handoff,pu.dispatchId)}',
    "function undoPullButton(item){if(!(item&&item.allocation&&item.allocation.pulledNow))return null;var b=el(\"button\",\"撤销拉取\",\"secondary\");b.onclick=function(){runAction({path:\"/api/unpull\",body:{id:item.id},button:b,errorPrefix:uiT(\"撤销拉取失败：\",\"Undo pull failed: \"),success:function(j){return j.idempotent?uiT(\"已经撤销拉取，未重复操作\",\"Already undone; not changed again\"):uiT(\"已撤销拉取\",\"Undo pull restored\")}})};return b}",
    'function addUndoPull(item,acts){var b=undoPullButton(item);if(b){acts.appendChild(b);return true}return false}',
    'function growFrame(){document.querySelectorAll("#frameForm textarea").forEach(function(t){if(t.offsetParent===null||t.closest("details"))return;t.style.height="auto";t.style.height=Math.min(180,t.scrollHeight+2)+"px"})}',
    'var __hozoNoticeTimer=null;',
    'function notice(text,ms,kind){var n=document.getElementById("notice");if(__hozoNoticeTimer){clearTimeout(__hozoNoticeTimer);__hozoNoticeTimer=null}if(!text){n.hidden=true;n.textContent="";n.__i18nSrc="";n.className="";n.setAttribute("role","status");return}n.setAttribute("role",kind==="error"?"alert":"status");n.className=kind==="error"?"notice-err":(kind==="ok"?"notice-ok":"");n.__i18nSrc=text;n.textContent=text;n.hidden=false;applyLang();__hozoNoticeTimer=setTimeout(function(){n.hidden=true;n.textContent="";n.__i18nSrc="";n.className="";n.setAttribute("role","status");__hozoNoticeTimer=null},ms||(kind==="error"?9000:6000))}',
    'function uiErrorText(data,fallback){var msg="";if(data&&typeof data==="object")msg=data.error||data.message||"";else if(typeof data==="string"){try{var j=JSON.parse(data);msg=(j&&(j.error||j.message))||data}catch(e){msg=data}}if(msg&&typeof msg==="object")msg=msg.message||"";msg=String(msg||"").trim();return msg||fallback||"未知错误"}',
    "async function runAction(opts){var btn=(opts&&opts.button)||null;if(btn&&(btn.disabled||btn.getAttribute(\"aria-busy\")===\"true\"))return null;var __bt=null;if(btn){__bt=btn.textContent;btn.disabled=true;btn.setAttribute(\"aria-busy\",\"true\");if(opts.busyText)btn.textContent=opts.busyText}try{var token=document.querySelector(\"meta[name=hozo-token]\").content;var r=await fetch(opts.path,{method:\"POST\",headers:{\"content-type\":\"application/json\",\"x-hozo-token\":token},body:JSON.stringify(opts.body||{})});var text=\"\";try{text=await r.text()}catch(e){}var data=null;try{data=text?JSON.parse(text):null}catch(e){}if(!r.ok){var em=uiErrorText(data!=null?data:text,uiT(\"请求失败（HTTP \"+r.status+\"）\",\"Request failed (HTTP \"+r.status+\")\"));if(typeof opts.inlineError===\"function\")opts.inlineError(em);else notice((opts.errorPrefix||uiT(\"操作失败：\",\"Action failed: \"))+em,9000,\"error\");return null}var out=data&&typeof data===\"object\"?data:{};if(opts.reload!==false){try{await load(true)}catch(e){notice(uiT(\"操作已生效，但刷新界面失败：\",\"The action took effect, but refreshing the UI failed: \")+((e&&e.message)||e),9000,\"error\");return out}}var msg=\"\";if(typeof opts.success===\"function\")msg=opts.success(out)||\"\";else if(typeof opts.success===\"string\")msg=opts.success;if(msg)notice(msg,6000,\"ok\");return out}catch(e){var tm=(opts.errorPrefix||uiT(\"操作失败：\",\"Action failed: \"))+((e&&e.message)||e);if(typeof opts.inlineError===\"function\")opts.inlineError(tm);else notice(tm,9000,\"error\");return null}finally{if(btn){btn.disabled=false;btn.removeAttribute(\"aria-busy\");if(opts.busyText&&__bt!==null)btn.textContent=__bt}}}",
    ' var __hozoListExpanded={},__hozoListScroll={};',
    ' try{var __hozoListSaved=JSON.parse(sessionStorage.getItem("hozo-list-ui")||"{}");if(__hozoListSaved&&typeof __hozoListSaved==="object"){if(__hozoListSaved.expanded&&typeof __hozoListSaved.expanded==="object")__hozoListExpanded=__hozoListSaved.expanded;if(__hozoListSaved.scroll&&typeof __hozoListSaved.scroll==="object")__hozoListScroll=__hozoListSaved.scroll}}catch(e){}',
    ' function saveListUiState(){try{sessionStorage.setItem("hozo-list-ui",JSON.stringify({expanded:__hozoListExpanded,scroll:__hozoListScroll}))}catch(e){}}',
    ' var LIST_SHOW_CAP=5;',
    " function listWindow(key,target,items,renderRow,cap,refresh){if(!items.length)return;var limit=cap||LIST_SHOW_CAP;var expanded=__hozoListExpanded[key]===true;var shown=expanded?items.length:Math.min(items.length,limit);var body=el(\"div\",undefined,\"list-window\"+(expanded?\" expanded\":\"\"));body.id=\"list-body-\"+key;if(expanded){body.setAttribute(\"tabindex\",\"0\");body.setAttribute(\"role\",\"group\");body.setAttribute(\"aria-label\",\"列表\");body.setAttribute(\"data-i18n-aria\",\"List\")}items.slice(0,shown).forEach(function(it){renderRow(it,body)});target.appendChild(body);if(expanded){body.addEventListener(\"scroll\",function(){__hozoListScroll[key]=body.scrollTop;saveListUiState()});var __st=Number(__hozoListScroll[key]||0);if(__st>0)body.scrollTop=__st}if(items.length>limit){var foot=el(\"div\",undefined,\"list-more\");foot.appendChild(uiBi(\"span\",\"已显示 \"+shown+\" / 共 \"+items.length,\"Showing \"+shown+\" / \"+items.length,\"list-count\"));var btn=el(\"button\",undefined,\"secondary\");uiBiSet(btn,expanded?\"收起\":\"展开全部（\"+items.length+\"）\",expanded?\"Collapse\":\"Show all (\"+items.length+\")\");btn.type=\"button\";btn.id=\"listToggle-\"+key;btn.setAttribute(\"aria-expanded\",expanded?\"true\":\"false\");btn.setAttribute(\"data-list-toggle\",key);btn.setAttribute(\"aria-controls\",body.id);btn.onclick=function(){__hozoListExpanded[key]=!expanded;if(!__hozoListExpanded[key])__hozoListScroll[key]=0;saveListUiState();var rp=typeof refresh===\"function\"?refresh():load(true);if(rp&&typeof rp.then===\"function\")rp.then(function(){var nb=document.getElementById(\"listToggle-\"+key);if(nb&&nb.focus)nb.focus({preventScroll:true})}).catch(function(e){notice(uiT(\"刷新列表失败：\",\"Failed to refresh list: \")+((e&&e.message)||e),9000,\"error\")})};foot.appendChild(btn);target.appendChild(foot)}}",
    "function updateStamp(){var u=document.getElementById(\"updated\");if(!u)return;var d=new Date();function p2(n){return (n<10?\"0\":\"\")+n}var t=p2(d.getHours())+\":\"+p2(d.getMinutes())+\":\"+p2(d.getSeconds());u.textContent=(uiEn()?\"updated \":\"更新于 \")+t;u.setAttribute(\"datetime\",d.toISOString())}",
    'function uiUserEditing(){try{var a=document.activeElement;if(a){var t=String(a.tagName||"").toUpperCase();if(t==="INPUT"||t==="TEXTAREA"||t==="SELECT"||a.isContentEditable)return true}if(document.querySelector(".qform input:checked"))return true;var ns=document.getElementById("nowSearch");if(ns&&String(ns.value||"").trim())return true;var q=document.querySelectorAll(".qcustom");for(var i=0;i<q.length;i++)if(String(q[i].value||"").trim())return true;var dq=document.querySelectorAll(".dshreply-input");for(var di=0;di<dq.length;di++)if(String(dq[di].value||"").trim())return true}catch(e){}return false}',
    "var __settingsBaseline=null;",
    "function uiControlKey(e){if(e.id)return \"id:\"+e.id;var host=e.closest?e.closest(\"[id]\"):null;var hid=host?host.id:\"\";var t=(e.getAttribute(\"type\")||\"\");var ph=(e.getAttribute(\"placeholder\")||\"\");var nm=(e.getAttribute(\"name\")||\"\");var same=host?Array.prototype.filter.call(host.querySelectorAll(\"input,textarea,select\"),function(x){return !x.id&&x.tagName===e.tagName&&(x.getAttribute(\"type\")||\"\")===t&&(x.getAttribute(\"placeholder\")||\"\")===ph&&(x.getAttribute(\"name\")||\"\")===nm}):[];return \"n:\"+hid+\":\"+e.tagName+\":\"+t+\":\"+ph+\":\"+nm+\":\"+same.indexOf(e)}",
    "function uiControlVal(e){var t=String(e.type||\"\").toLowerCase();return t===\"checkbox\"||t===\"radio\"?(e.checked?\"1\":\"0\"):e.value}",
    "function uiControlSet(e,v){var t=String(e.type||\"\").toLowerCase();if(t===\"checkbox\"||t===\"radio\")e.checked=(v===\"1\");else e.value=v}",
    "function captureSettingsValues(){var out={};try{Array.prototype.forEach.call(document.querySelectorAll(\"#view-settings input,#view-settings textarea,#view-settings select\"),function(e){out[uiControlKey(e)]=uiControlVal(e)})}catch(x){}return out}",
    "function settleSettingsValues(cur){try{var els=document.querySelectorAll(\"#view-settings input,#view-settings textarea,#view-settings select\");var base=__settingsBaseline;var newServer=captureSettingsValues();if(base){for(var i=0;i<els.length;i++){var e=els[i],k=uiControlKey(e);if(Object.prototype.hasOwnProperty.call(cur,k)&&Object.prototype.hasOwnProperty.call(base,k)&&cur[k]!==base[k])uiControlSet(e,cur[k])}}__settingsBaseline=newServer}catch(x){}}",
    "function captureFocusState(){try{var a=document.activeElement;if(!a||a===document.body)return null;if(a.id)return {id:a.id};var host=a.closest?a.closest(\"[id]\"):null;var txt=String(a.innerText||a.textContent||\"\").trim().slice(0,80);if(!txt)return null;var q=host?host.querySelectorAll(a.tagName):[];var idx=0;for(var i=0;i<q.length;i++){if(String(q[i].innerText||q[i].textContent||\"\").trim().slice(0,80)===txt){if(q[i]===a)break;idx++}}return {hid:host?host.id:\"\",tag:a.tagName,txt:txt,idx:idx}}catch(e){return null}}",
    "function restoreFocusState(f){if(!f)return;try{var t=null;if(f.id)t=document.getElementById(f.id);else{var host=f.hid?document.getElementById(f.hid):document.body;if(!host)return;var q=host.querySelectorAll(f.tag),same=[];for(var i=0;i<q.length;i++)if(String(q[i].innerText||q[i].textContent||\"\").trim().slice(0,80)===f.txt)same.push(q[i]);t=same[f.idx]||same[0]||null}if(t&&t.offsetParent!==null&&typeof t.focus===\"function\")t.focus({preventScroll:true})}catch(e){}}",
    "function uiReadingHold(){try{if(document.querySelector(\"details[open]\"))return true;if(document.querySelector(\".trace-output\"))return true}catch(e){}return false}",
    "function captureQformState(){var out=[];try{Array.prototype.forEach.call(document.querySelectorAll(\"#main .qform\"),function(f){var blocks=[];Array.prototype.forEach.call(f.querySelectorAll(\".qfield\"),function(box){var picked=[];Array.prototype.forEach.call(box.querySelectorAll(\"input:checked\"),function(c){picked.push(String(c.value))});var ta=box.querySelector(\".qcustom\");blocks.push({picked:picked,custom:ta?ta.value:\"\"})});out.push({qid:String(f.getAttribute(\"data-qid\")||\"\"),blocks:blocks})})}catch(e){}return out}",
    "function applyQformState(snap){if(!snap||!snap.length)return;try{var byQid={};snap.forEach(function(s){(byQid[s.qid]=byQid[s.qid]||[]).push(s)});var used={};Array.prototype.forEach.call(document.querySelectorAll(\"#main .qform\"),function(f){var qid=String(f.getAttribute(\"data-qid\")||\"\");var list=byQid[qid];if(!list||!list.length)return;var i=used[qid]||0;used[qid]=i+1;var s=list[i]||list[list.length-1];var boxes=f.querySelectorAll(\".qfield\");s.blocks.forEach(function(b,bi){var box=boxes[bi];if(!box)return;var want={};b.picked.forEach(function(v){want[v]=1});Array.prototype.forEach.call(box.querySelectorAll(\"input\"),function(c){c.checked=!!want[String(c.value)]});var ta=box.querySelector(\".qcustom\");if(ta)ta.value=b.custom})})}catch(e){}}",
    'var I18N_PAIRS=[["Waiting for a window","等窗口"],["Window missed","错过窗口"],["Paused by Hozo","Hozo 暂缓"],["Deferred by you","你延后的"],["Read-only digest","只读摘要"],["Handled by Hozo","Hozo 已办"],["Closed","已结束"],["Needs check","待检查"],["Still waiting on you","还在等你"],["No action needed","不用你处理"],["Now needs you","现在要你处理"],["Open","未了结"],["Accepted, waiting for a window. It will come back when the window opens.","已接受，到窗口时会自己出现；现在不需要你处理。"],["The window has passed and you have not handled it. It is not a new request.","窗口已经过去，你还没处理。Hozo 不会把它当成新请求。"],["Accepted, but Hozo has not scheduled a window yet. It will not come back by itself.","Hozo 已接受，但此刻没有排窗口；不会自动回来。想现在看可以重新浮现。"],["You chose to see it later. Hozo keeps it until you resurface it.","你选择晚点看；Hozo 一直留着，等你重新浮现。"],["These are not finished yet; they are just outside the current window.","这些还没有结束，只是现在不在当前窗。"],["Anything that is known but does not need your attention now.","知道就好，不占当前窗；不是已排除。"],["Done under your authority or a Frame.never boundary; records only.","已按授权或 Frame.never 硬边界处理完，只留记录与回执。"],["Ignored or handled by you in the past; read-only.","已忽略或你已处理的历史，只读。"],["Incomplete records. Hozo will not guess a category or act for you.","这些记录不完整；Hozo 不会猜它们属于哪一类，也不会替你动作。"],["Hozo decisions and closed records; no action for you.","Hozo 的判断与已结束记录；没有待办动作。"],["No action needed.","不用你处理。"],["No upcoming requests.","没有等窗口的请求。"],["No missed windows.","没有错过窗口的请求。"],["Hozo has not paused any request.","Hozo 没有暂缓任何请求。"],["You have not deferred any request.","你没有延后的请求。"],["No read-only digests.","没有只读摘要。"],["Hozo has no handled records yet.","Hozo 还没有处理记录。"],["No closed records.","没有已结束的记录。"],["There is no current window item needing you.","当前窗没有需要你处理的事项"],["Current window","当前窗"],["Window missed","错过窗口"],["Tracked","追踪"],["Window time unknown","窗口待定"],["No upcoming window is available. It will not appear automatically.","暂无可用的下一窗口（不会自动出现）"],["Hozo paused","Hozo 暂缓"],["is ended","已结束"],["was shown to you","曾放到你面前"],["Window","窗口"],["will appear in","会出现 → "],["Next","接下来"],["Read-only digest","只读摘要"],["Result","结果"],["Receipt","回执"],["Not authorized","无授权明细"],["Needs check","待检查"],["Unknown record","记录不完整"],["Paused by Hozo","Hozo 暂缓"],["Details","详情"],["Surface","投放面"],["Current window","当前窗"],["Outside window","窗口外"],["Queue","队列"],["Glance","速览"],["Judge","判断"],["Settings","设置"],["Delivery Brief","交付简报"],["Up next","接下来"],["showing ","已显示 "],[" of "," / 共 "],["Showing ","显示 "],[" focus items: all pending are shown; non-pending is capped at 3"," 条焦点：待决全部显示，非待决最多补足 3 张"],["Recent","最近"],["Frame","帧"],["Set up your frame","先立一个帧"],["Self-use","自用"],["Domain","域"],["Sources","来源"],["Model","模型"],["Connections","连接"],["General","通用"],["Language","语言"],["Refresh","刷新"],["Diagnostics","诊断"],["Report","报告"],["Act","处理"],["Defer","延后"],["Trace","追踪"],["Resurface","重新浮现"],["Pull now","现在处理"],["Undo pull","撤销拉取"],["Remove","移除"],["Save frame","保存帧"],["Add source","添加来源"],["Start self-use","开始自用"],["Uninstall","卸载"],["Test saved judge","测试已保存判断"],["Save judge","保存判断"],["Test saved prepare","测试已保存预备"],["Save prepare","保存预备"],["Protect existing keys","保护现有密钥"],["View details","查看详情"],["Prepared","预备"],["Show summary","展开摘要"],["Show detail","展开细节"],["Current frame","当前帧"],["Received","收到"],["Pending","待处理"],["Delivered","已交付"],["Interrupts/hr","打断/小时"],["Goal","目标"],["Done when","完成判据"],["Never","永不打扰"],["Source id","来源 ID"],["Path","路径"],["Adapter","适配器"],["Key","键名"],["Summary field","摘要字段"],["Status field","状态字段"],["backfill","回填"],["Provider","供应商"],["Base URL","Base URL"],["API key","API 密钥"],["No judge samples yet","还没有判断样本"],["No pending requests","没有待处理的请求"],["enabled","已启用"],["off","关闭"],["detected","已检测"],["missing","缺失"],["hook installed","hook 已安装"],["hook missing","hook 未安装"],["registered","已注册"],["last","上次"],["new","新增"],["error","错误"],["running","运行中"],["down","已停止"],["present","已配置"],["error kinds","错误类型"],["cost","成本"],["errors","错误"],["fallback","回退"],["unstable","不稳定"],["divergence","分歧"],["recent","最近"],["prior ","之前 "],["daemon running","守护进程运行中"],["daemon down","守护进程停止"],["last tick","上次 tick"],["surfaced","已浮现"],["unacted","未处理"],["reentry","再入"],["model judge","模型判断"],["model prepare","模型预备"],["7-day self-use not started","7 天自用验收尚未开始"],["Frame is a human contract; editing it needs your confirmation.","帧是人的契约；改它需要你确认。"],["This is the outward contract: what you care about, what counts as done, what never interrupts. Fill once; only you can recut it later.","对外是契约：你在意什么、什么算完成、什么永不打扰。只填一次；之后只有你能重切。"],["Set up your first Frame","先立你的第一个帧"],["installed","已安装"],["Your first goal (one sentence)","你的第一个目标（一句话）"],["What counts as done (verifiable)","什么算完成（可验证）"],["Never-interrupt categories (one per line, optional)","永不打扰的类别（一行一条，可留空）"],["id (e.g. agentos)","id（如 agentos）"],["key (e.g. dispatchId)","键名（如 dispatchId）"],["summary field","摘要字段"],["status field","状态字段"],["api key (blank = keep)","API 密钥（留空保留）"],["baseURL (optional)","baseURL（可选）"],["model (e.g. deepseek-flash / gpt-5)","模型（如 deepseek-flash / gpt-5）"],["Defer reason","延后原因"],["daemon not running: pnpm attention start (hooks + scheduler + UI in one process)","daemon 没跑：pnpm attention start（hooks + 调度 + UI 一个进程）"],["daemon running; no requests yet, waiting for source hooks","daemon 在跑；还没有请求，等待源 hooks"],["After the next judge, latency/cost/error/fallback will appear here.","下一次判断后，这里会出现延迟、成本、错误和回退。"],["Goal and doneWhen are required","目标和完成判据必填"],["Source id, Path and Key are required","来源 ID、路径和键名必填"],["Skip to main content","跳到主内容"],["review due","复核截止"],["interruptions","打断"],["review overdue","复核逾期"],["cut stability","cut 稳定性"],["Night ink","夜墨"],["Paper","宣纸"],["Settings sections","设置分区"],["Autonomy","自主"],["Appearance","外观"],["Used across the Hozo interface.","在 Hozo 界面中统一使用。"],["Language, accent color, desktop alerts, self-use and maintenance tools for this machine.","界面语言与强调色、桌面提醒、自用验收和维护工具。"],["Interface language.","界面文案使用的语言。"],["Accent color","强调色"],["Buttons, selections and key numbers use this color.","按钮、选中状态和重点数字使用的颜色。"],["Urgent notifications","紧急通知"],["Hozo alerts you when urgent requests pile up while its window is in the background.","当 Hozo 窗口在后台时，紧急请求增多会发桌面通知。"],["Desktop alerts","桌面提醒"],["Turn off to stop all urgent desktop notifications.","关闭后不再发送紧急桌面通知。"],["Notification content","通知内容"],["Count only shows the number of urgent requests; With summaries adds up to three request titles.","「仅数量」只报待处理条数；「含摘要」附带最多 3 条请求标题。"],["A 7-day check with real requests: at least 20 requests and 3 real actions.","用真实请求做 7 天自用验收：至少 20 条请求、3 次真实处理。"],["Maintenance","维护"],["Refresh status, switch the theme, or download diagnostics and the 7-day report. These do not change attention routing.","刷新状态、切换主题，或下载诊断与 7 天报告。这些操作不会改变注意力处理。"],["Dark mode","深色模式"],["Light mode","浅色模式"],["Download diagnostics","下载诊断"],["Download 7-day report","下载 7 天报告"],["Each domain has its own Frame. Switching reloads the current window with the Frame for that domain.","每个域都有自己的帧。切换后会载入该域的帧并重新显示当前窗。"],[" · current"," · 当前"],["Goal & done","目标与完成判据"],["Boundaries","不被打扰的边界"],["What you care about most right now.","你现在最在意什么，用一句话说清。"],["How you will know it is done — make it verifiable.","怎样算完成，尽量写成可验证的结果。"],["Never-interrupt categories, one per line.","永不打扰的类别；一行一条，可留空。"],["Out of scope","排除范围"],["Out-of-scope categories, one per line.","不纳入注意力范围的请求；一行一条，可留空。"],["Advanced contract (JSON)","高级契约（JSON）"],["Windows, budget, priority rules, quiet hours and allocation. Only edit if you know the schema; invalid JSON blocks saving.","窗口、预算、优先级规则、静默时段与分配。仅在了解字段时修改；JSON 无效时无法保存。"],["The draft only fills the form — nothing is saved until you click Save frame.","草案只预填表单，点「保存帧」才会写入。"],["Draft with Hozo","让 Hozo 起草"],["Out-of-scope categories (one per line, optional)","排除范围（一行一条，可留空）"],["Advanced contract JSON is invalid","高级契约 JSON 无效"],["Advanced contract JSON must be an object","高级契约 JSON 必须是对象"],["Questions: ","需要确认："],["Two model stages do different jobs. Save to apply; Test uses the saved configuration.","两个模型阶段各司其职。保存后生效；测试使用已保存的配置。"],["Classifies each incoming request against your Frame: is it worth your attention, how high is its priority, and should it appear now, in a batch, or later?","逐条判断进来的请求：值不值得占用注意力、优先级多高、以「现在 / 批量 / 延后」哪种形式出现，并归入决定 / 截止 / 信号 / 结果四类。"],["Prepare","预备"],["Turns accepted requests into a decision-ready draft before delivery: condensed context, grounds, options and tradeoffs, risks, and a default. It prepares the draft; it does not send or act.","在交付前把请求预备成可决策的草稿：精简上下文、关键依据、选项与取舍、风险和默认走向。只生成草稿，不发送、不执行动作。"],["Keys are kept as protected secrets in hozo.config.json. Use this once if older plaintext keys remain.","密钥以受保护的形式保存在 hozo.config.json；旧版遗留的明文密钥可在这里一次性迁移。"],["Sources are where Hozo reads requests from. Enabled sources are polled; built-in sources can be switched off but not removed.","来源是 Hozo 读取请求的入口。启用的来源会被轮询；内置来源可以关闭，但不能移除。"],["Connected sources","已接入的来源"],["Turn a source off to stop reading from it; the toggle is saved immediately.","关闭后不再读取该来源，开关会立即保存。"],["Add a source","添加来源"],["Read a JSON array or JSONL file. Key identifies each entry; summary and status map the fields shown in a card.","读取 JSON 数组或 JSONL 文件。键名用于标识每条记录，摘要和状态字段显示在卡片上。"],["json_array reads an array; jsonl reads one object per line.","json_array 读取数组；jsonl 每行一个对象。"],["Field that identifies each entry (e.g. dispatchId).","每条记录的唯一标识字段，如 dispatchId。"],["Field shown as the request summary.","作为请求标题显示的字段。"],["Field shown as status in the row.","在行内显示的状态字段。"],["Backfill existing","回填已有条目"],["Read existing entries once, then only new ones.","首次读取已有条目，之后只读新增。"],["Sets how far Hozo may go without asking. Default is level 3 (highest); any level can be chosen in either direction. There is no static sample/regret threshold: automatic evidence is descriptive only, read-only and derived from the ledger. Bounded actions still require explicit per-item action grants.","决定 Hozo 可以替你做到哪一步。默认级别 3（最高）；可向任一方向直接调整等级；没有静态样本/后悔率门槛：自动证据只作描述性只读参考。有界代行仍需明确的逐项动作授权。"],["Connect DeepSeek Harness so DSH requests and approvals can come to Hozo. Installing writes a local plugin; uninstalling removes it.","把 DeepSeek Harness 接入 Hozo，让 DSH 的请求和确认可以进入这里。安装会把插件写到本机，卸载会移除它。"],["DSH plugin","DSH 插件"],["After connecting, if DSH reports it is not registered, run the command below in DSH.","连接后若显示未注册，请在 DSH 中运行下面的注册命令。"],["Connect DSH","连接 DSH"],["DSH operation failed","DSH 操作失败"],["not installed","未安装"],["registered: ","已注册："],["register: ","注册："],["day ","第 "],[" · requests "," · 请求 "],["/20 · acts ","/20 · 处理 "],["started ","开始于 "],[" · COMPLETE"," · 已完成"],[" · in progress"," · 进行中"],["Advanced contract JSON","高级契约 JSON"],["Unique lowercase name: start with a letter or digit; _ and - allowed.","唯一名称：以小写字母或数字开头，可含 _ 和 -。"],["Path to the JSON / JSONL file.","JSON / JSONL 文件的路径。"],["Advanced contract","高级契约"],["Advanced contract (JSON or plain text / Markdown)","高级契约（JSON 或纯文本 / md）"],["Windows, budget, priority rules, quiet hours and allocation. JSON is validated directly; plain text or Markdown is parsed into JSON by the configured judge/prepare model, then you confirm before saving.","窗口、预算、优先级规则、静默时段与分配。JSON 会直接校验；纯文本或 md 由已配置的 judge/prepare 模型解析为 JSON，确认后再保存。"],["Parsing the advanced contract with the configured model...","正在用已配置的模型解析高级契约…"],["Parsed into JSON by the configured model. Review it, then click Save frame again to save.","已由已配置的模型解析为 JSON。请检查后再次点击「保存帧」保存。"],["Advanced contract parsing failed: ","高级契约解析失败："],["Advanced contract parsing failed","高级契约解析失败"],["Draft failed: ","起草失败："],["Draft failed","起草失败"],["Advanced contract JSON is invalid, and no judge/prepare model is configured to parse plain text or Markdown. Fix the JSON, or configure a judge or prepare model in Settings → Model.","高级契约 JSON 无效，且未配置 judge/prepare 模型，无法解析纯文本或 md。请修正 JSON，或在“设置 → 模型”中配置 judge 或 prepare 模型。"],["The configured model did not return a usable Frame draft (expected JSON with goal and doneWhen). Nothing was changed. Please try again.","已配置的模型没有返回可用的帧草案（需要包含 goal 和 doneWhen 的 JSON）；未改动任何内容，请重试。"],["Drafting with the configured model failed. Nothing was changed: ","调用已配置的模型起草失败；未改动任何内容："],["The configured model did not return a valid advanced contract JSON. Nothing was changed. Please try again.","已配置的模型没有返回有效的契约 JSON；未改动任何内容，请重试。"],["The configured model returned an invalid advanced contract. Nothing was changed: ","已配置的模型返回了无效的高级契约；未改动任何内容："],["The configured model returned no recognizable advanced contract fields. Nothing was changed. Please rephrase the text or use JSON.","已配置的模型没有识别出任何高级契约字段；未改动任何内容。请换个说法，或改用 JSON。"],["Parsing the advanced contract with the configured model failed. Nothing was changed: ","调用已配置的模型解析高级契约失败；未改动任何内容："],["Save failed: ","保存失败："],["Diagnostics downloaded","诊断已下载"],["7-day report downloaded","7 天报告已下载"],["Download diagnostics failed: ","下载诊断失败："],["Download report failed: ","下载报告失败："],["Collapse","收起"],["Show all","展开全部"],["Hide trace","收起追踪"],["Trace loaded: ","已加载追踪："],["Trace hidden","已收起追踪"],["Failed to load trace: ","加载追踪失败："],["Pulled to now","已拉到现在"],["Pull now failed: ","拉到现在失败："],["Undo pull failed: ","撤销拉取失败："],["Deferred","已延后"],["Defer failed: ","延后失败："],["Ignored","已忽略"],["Ignore failed: ","忽略失败："],["Resurface failed: ","重新浮现失败："],["Resurfaced","已重新浮现"],["Frame saved","帧已保存"],["Frame created and saved","已创建并保存帧"],["Language saved","语言已保存"],["Accent saved","强调色已保存"],["Urgent notification settings saved","已保存紧急通知设置"],["Started 7-day self-use check","已开始 7 天自用验收"],["Source enabled: ","已启用来源 "],["Source disabled: ","已停用来源 "],["Source added: ","已添加来源 "],["Source removed: ","已移除来源 "],["Saved judge model","已保存 judge 模型"],["Saved prepare model","已保存 prepare 模型"],["Model test passed: ","测试通过："],["Submitted result","已提交处理结果"],["Failed to submit result: ","提交处理结果失败："],["Answer submitted","已提交回答"],["Failed to enable source: ","启用来源失败："],["Failed to disable source: ","停用来源失败："],["Failed to remove source: ","移除来源失败："],["Add source failed: ","添加来源失败："],["DSH connection failed: ","DSH 连接操作失败："],["Failed to switch domain: ","切换域失败："],["Failed to start self-use check: ","开始自用验收失败："],["Expand failed: ","展开失败："],["Failed to refresh list: ","刷新列表失败："],["List","列表"],["Acknowledge (local only)","收下（仅本地）"],["Acknowledged locally — not sent to source","已收下（仅本地记录，未发送给来源）"],["Ignore","忽略"],["Edit prepared content","编辑预备内容"],["Editable prepared content","可编辑预备内容"],["Prepared conclusion","预备结论"],["Source summary","来源原文"],["Source & routing basis","来源原文/路由依据"],["Raw fields JSON","原始字段 JSON"],["Only recorded locally; nothing is sent to the source","只在本地记账，不会发送给来源"],["Grant note (optional, not evidence)","授权说明（可选，不是证据）"]];',
    'var I18N_ZH_EN=I18N_PAIRS.map(function(p){return [p[1],p[0]]});',
    "var UI_ZH_EN={\"Hozo 对还没到窗口、错过窗口、暂缓或不用你处理的事项的记录与下一步。每一类都来自同一个注意力状态模型。\":\"Records and next steps for what is not in the window yet, missed, paused, or does not need you. Every category comes from the same attention state model.\",\"这些还没有结束，只是现在不在当前窗。\":\"These are not finished yet; they are just outside the current window.\",\"已接受，到窗口时会自己出现；现在不需要你处理。\":\"Accepted, waiting for a window. It will come back when the window opens.\",\"窗口已经过去，你还没处理。Hozo 不会把它当成新请求。\":\"The window has passed and you have not handled it. It is not a new request.\",\"Hozo 已接受，但此刻没有排窗口；不会自动回来。想现在看可以重新浮现。\":\"Accepted, but Hozo has not scheduled a window yet. It will not come back by itself.\",\"你选择晚点看；Hozo 一直留着，等你重新浮现。\":\"You chose to see it later. Hozo keeps it until you resurface it.\",\"Hozo 的判断与已结束记录；没有待办动作。\":\"Hozo decisions and closed records; no action for you.\",\"知道就好，不占当前窗；不是已排除。\":\"Anything that is known but does not need your attention now.\",\"已按授权或 Frame.never 硬边界处理完，只留记录与回执。\":\"Done under your authority or a Frame.never boundary; records only.\",\"已忽略或你已处理的历史，只读。\":\"Ignored or handled by you in the past; read-only.\",\"这些记录不完整；Hozo 不会猜它们属于哪一类，也不会替你动作。\":\"Incomplete records. Hozo will not guess a category or act for you.\",\"从真实动作推断的候选；可应用的 window pull-now 与 cutJ ignore / pull-now 提案才有 Apply；wrong_form 只作 advisory，应用后需 verify。\":\"Candidates inferred from real actions. Only applicable window pull-now and cutJ ignore / pull-now proposals have Apply; wrong_form is advisory only and needs verify after applying.\",\"学习提案\":\"Learning proposals\",\"已应用的学习\":\"Applied learning\",\"手动验证（高级）\":\"Manual verification (advanced)\",\"暂无学习提案\":\"No learning proposals yet\",\"暂无已应用的学习优化\":\"No applied learning optimizations yet\",\"正在加载学习数据…\":\"Loading learning data…\",\"刷新 learning\":\"Refresh learning\",\"本机 · 只读 · 无遥测\":\"Local · read-only · no telemetry\",\"实时 · 5 秒刷新\":\"Live · refreshes every 5s\",\"当前自主等级\":\"Current autonomy level\",\"逐项动作授权（A_attn 未启用，不生效）\":\"Per-item action grants (A_attn disabled, inactive)\",\"配置的自主等级（A_attn 未启用）\":\"Configured autonomy level (A_attn disabled)\",\"模型未就绪：该等级暂不生效；不提供任何自主能力（不自动吸收/自愈/打回/代决/代行）。\":\"Models not ready: this level does not take effect; no autonomy capabilities (no auto-absorb/self-heal/return/decide/act).\",\"级别 0 · 仅呈现\":\"Level 0 · Present only\",\"级别 1 · 准备上下文\":\"Level 1 · Prepare context\",\"级别 2 · 低风险自决\":\"Level 2 · Low-risk auto-decide\",\"级别 3 · 有界代行\":\"Level 3 · Bounded action\",\"Hozo 只判断和呈现；不代你准备、决定或行动。\":\"Hozo only judges and presents; it does not prepare, decide or act for you.\",\"可为已接受的请求准备上下文。\":\"Can prepare context for accepted requests.\",\"可自愈放行、打回伪注意力、低风险吸收，并准备上下文。\":\"Can self-heal, return pseudo-attention, absorb low-risk outcomes, and prepare context.\",\"在明确逐项授权下执行有界动作；没有匹配授权时仍不代行。\":\"Executes bounded actions under explicit per-item grants; without a matching grant it still does not act.\",\"尚未设置：默认级别 3（最高；有界代行仍需显式逐项授权）。\":\"Not set yet: default level 3 (highest; bounded actions still require explicit per-item grants).\",\"自动证据\":\"Automatic evidence\",\"来自 ledger · 只读（服务端自动派生，不能手填）：样本 = 不同 request_received 请求数；后悔率 = 有推断后悔的请求 / 样本（推断值，非确认后悔）\":\"From ledger · read-only (server-derived, not editable): samples = distinct request_received requests; regret rate = requests with inferred regret / samples (inferred, not confirmed regret)\",\"当前没有校准暂缓\":\"No calibration holds right now\",\"没有静态证据门槛：默认级别 3（最高），可向任一方向直接调整等级；自动证据仅作描述。\":\"No static evidence gate: default level 3 (highest); any level can be chosen in either direction; automatic evidence is descriptive only.\",\"能力状态\":\"Capability status\",\"调整自主等级\":\"Adjust autonomy level\",\"目标等级\":\"Target level\",\"授权说明\":\"Grant note\",\"保存自主等级\":\"Save autonomy level\",\"准备上下文\":\"Prepare context\",\"自愈放行\":\"Self-heal release\",\"打回伪注意力\":\"Reject pseudo-attention\",\"低风险自决\":\"Low-risk auto-decide\",\"有界代行\":\"Bounded action\",\"未授权\":\"Not granted\",\"已授权\":\"Granted\",\"已实现\":\"Implemented\",\"未实现\":\"Not implemented\",\"撤销全部授权（降为 0 级）\":\"Revoke all grants (level 0)\",\"撤销逐项授权\":\"Revoke per-item grants\",\"逐项动作授权\":\"Per-item action grants\",\"正在加载自主等级…\":\"Loading autonomy…\",\"当前校准暂缓（由你的真实动作触发，带 TTL）\":\"Active calibration hold (triggered by your real actions, with TTL)\",\"校准候选（observe 观察，未生效；由你的真实动作触发，带 TTL）\":\"Calibration candidate (observe mode, not applied; triggered by your real actions, with TTL)\",\"校准只收紧自主分支，不升级；可 ack/retire。\":\"Calibration only tightens autonomous branches, never raises them; it can be acked or retired.\",\"observe 只记录 would-hold，不改变路由；可用 ack/retire。\":\"observe only records would-hold and does not change routing; can be acked or retired.\",\"当前窗没有需要你处理的事项\":\"There is no current window item needing you.\"};",
    "function uiStaticBi(){try{var w=document.createTreeWalker(document.body,NodeFilter.SHOW_TEXT,null,false);var ns=[];while(w.nextNode())ns.push(w.currentNode);ns.forEach(function(n){var t=String(n.nodeValue||\"\").trim();if(!t||!Object.prototype.hasOwnProperty.call(UI_ZH_EN,t))return;var p=n.parentElement;if(!p||p.children.length||p.closest(\"script,style,textarea\"))return;if(p.hasAttribute(\"data-bi-zh\"))return;p.setAttribute(\"data-bi-zh\",t);p.setAttribute(\"data-bi-en\",UI_ZH_EN[t]);p.textContent=uiEn()?UI_ZH_EN[t]:t})}catch(e){}}",
    "function uiLang(){try{return (localStorage.getItem(\"hozo-lang\")||\"zh\")===\"en\"?\"en\":\"zh\"}catch(e){return \"zh\"}}",
    "function uiTr(s){var lang=uiLang();var pairs=(lang===\"zh\"?I18N_PAIRS:I18N_ZH_EN).slice().sort(function(a,b){return b[0].length-a[0].length});var t=String(s==null?\"\":s);for(var i=0;i<pairs.length;i++){if(t.indexOf(pairs[i][0])>=0)t=t.split(pairs[i][0]).join(pairs[i][1])}return t}",
    "function applyLang(){uiStaticBi();var lang=uiLang();document.documentElement.lang=lang===\"en\"?\"en\":\"zh-CN\";var sel=document.getElementById(\"language\");if(sel)sel.value=lang;function skip(n){var e=n.parentElement;while(e){if([\"SCRIPT\",\"STYLE\",\"TEXTAREA\",\"INPUT\",\"SELECT\",\"OPTION\",\"PRE\",\"CODE\"].indexOf(e.tagName)>=0)return true;if(e.hasAttribute&&e.hasAttribute(\"data-bi-zh\"))return true;if(e.classList.contains(\"card-title\")||e.classList.contains(\"qtitle\")||e.classList.contains(\"qtext\")||e.classList.contains(\"qhead\")||e.classList.contains(\"qoptlabel\")||e.classList.contains(\"qoptdesc\")||e.classList.contains(\"qdetailtext\")||e.classList.contains(\"debt-title\")||e.id===\"recent\"||e.classList.contains(\"meta\")||e.classList.contains(\"qmeta\")||e.classList.contains(\"note\"))return true;e=e.parentElement}return false}var w=document.createTreeWalker(document.body,NodeFilter.SHOW_TEXT,null,false);var nodes=[];while(w.nextNode())nodes.push(w.currentNode);nodes.forEach(function(n){if(skip(n))return;if(n.__i18nSrc===undefined)n.__i18nSrc=n.nodeValue||\"\";var v=uiTr(n.__i18nSrc);if(v!==n.nodeValue)n.nodeValue=v});document.querySelectorAll(\"option[data-en]\").forEach(function(o){o.textContent=lang===\"en\"?o.getAttribute(\"data-en\"):o.getAttribute(\"data-zh\")});document.querySelectorAll(\"[data-bi-zh]\").forEach(function(x){var v=x.getAttribute(lang===\"en\"?\"data-bi-en\":\"data-bi-zh\");if(v!==null&&x.textContent!==v)x.textContent=v});document.querySelectorAll(\"[data-i18n-aria]\").forEach(function(x){var v=uiTr(x.getAttribute(\"data-i18n-aria\")||\"\");if(x.getAttribute(\"aria-label\")!==v)x.setAttribute(\"aria-label\",v)});document.querySelectorAll(\"input[placeholder],textarea[placeholder]\").forEach(function(i){if(i.__i18nPh===undefined)i.__i18nPh=i.placeholder||\"\";var v=uiTr(i.__i18nPh);if(v!==i.placeholder)i.placeholder=v});document.querySelectorAll(\"[data-bi-ph-zh]\").forEach(function(x){var v=x.getAttribute(lang===\"en\"?\"data-bi-ph-en\":\"data-bi-ph-zh\");if(v!==null&&x.placeholder!==v)x.placeholder=v});document.querySelectorAll(\"[data-bi-aria-zh]\").forEach(function(x){var v=x.getAttribute(lang===\"en\"?\"data-bi-aria-en\":\"data-bi-aria-zh\");if(v!==null&&x.getAttribute(\"aria-label\")!==v)x.setAttribute(\"aria-label\",v)});document.querySelectorAll(\"[data-i18n-title]\").forEach(function(x){var v=uiTr(x.getAttribute(\"data-i18n-title\")||\"\");if(x.title!==v)x.title=v});updateStamp();if(typeof window.__hobsRestamp===\"function\"){try{window.__hobsRestamp()}catch(e){}}if(typeof window.__hobsRelocalize===\"function\"){try{window.__hobsRelocalize()}catch(e){}}}",
    "var languageSel=document.getElementById(\"language\");if(languageSel)languageSel.onchange=function(){localStorage.setItem(\"hozo-lang\",this.value);applyLang();runAction({path:\"/api/language\",body:{language:this.value},reload:false,errorPrefix:uiT(\"保存语言失败：\",\"Failed to save language: \"),success:uiT(\"语言已保存\",\"Language saved\")})};",
    'applyLang();',
    "window.addEventListener(\"unhandledrejection\",function(e){var r=e.reason;notice(uiT(\"加载失败：\",\"Load failed: \")+((r&&r.message)||r||\"unknown\"))});",
    'var savedTheme=localStorage.getItem("hozo-theme")||"light";document.documentElement.setAttribute("data-theme",savedTheme);document.documentElement.setAttribute("data-accent",localStorage.getItem("hozo-accent")||document.documentElement.getAttribute("data-accent")||"blue");',
    'var themeBtn=document.getElementById("theme");themeBtn.textContent=savedTheme==="light"?"Dark mode":"Light mode";themeBtn.onclick=function(){var next=document.documentElement.getAttribute("data-theme")==="light"?"dark":"light";document.documentElement.setAttribute("data-theme",next);localStorage.setItem("hozo-theme",next);themeBtn.textContent=next==="light"?"Dark mode":"Light mode";themeBtn.__i18nSrc=themeBtn.textContent;applyLang()};',

    'var viewNames=["today","hozo","observability","settings"];',
    'var currentView="today",hozoBooted=false;',
    'function setView(name){if(viewNames.indexOf(name)<0)name="today";var changed=currentView!==name;currentView=name;viewNames.forEach(function(v){var el=document.getElementById("view-"+v);if(el)el.hidden=v!==name});document.querySelectorAll("#tabs button").forEach(function(b){b.classList.toggle("active",b.getAttribute("data-view")===name);b.setAttribute("aria-current",b.getAttribute("data-view")===name?"page":"false")});localStorage.setItem("hozo-view",name);notice("");document.body.setAttribute("data-view",name);if(name==="settings")setTimeout(growFrame,0);if(hozoBooted&&changed&&name!=="settings"){load(true).catch(function(){})}}',
    'document.querySelectorAll("#tabs button").forEach(function(b){b.onclick=function(){setView(b.getAttribute("data-view"))}});',
    'var __savedView=localStorage.getItem("hozo-view")||"today";if(__savedView==="judge")__savedView="observability";setView(__savedView);',
    'function setSettingsTab(name){var tabs=document.querySelectorAll("#settingsTabs button");tabs.forEach(function(b){var on=b.getAttribute("data-settings")===name;b.classList.toggle("active",on);if(on)b.setAttribute("aria-current","page");else b.removeAttribute("aria-current")});document.querySelectorAll("#view-settings [data-sec]").forEach(function(p){p.hidden=p.getAttribute("data-sec")!==name});localStorage.setItem("hozo-settings-tab",name);notice("");if(name==="frame")setTimeout(growFrame,0)}',
    'document.querySelectorAll("#settingsTabs button").forEach(function(b){b.onclick=function(){setSettingsTab(b.getAttribute("data-settings"))}});',
    'setSettingsTab(localStorage.getItem("hozo-settings-tab")||"frame");',
    'window.addEventListener("resize",growFrame);',

    "async function saveUrgentPrefs(patch){try{var token=document.querySelector(\"meta[name=hozo-token]\").content;var r=await fetch(\"/api/urgent-prefs\",{method:\"POST\",headers:{\"content-type\":\"application/json\",\"x-hozo-token\":token},body:JSON.stringify(patch)});var text=\"\";try{text=await r.text()}catch(e){}var j=null;try{j=JSON.parse(text)}catch(e){}if(!r.ok){await load(true);notice(uiT(\"保存紧急通知设置失败：\",\"Failed to save urgent notification settings: \")+uiErrorText(j!=null?j:text,\"HTTP \"+r.status),9000,\"error\");return}await load(true);notice(uiT(\"已保存紧急通知设置\",\"Urgent notification settings saved\"),6000,\"ok\")}catch(e){notice(uiT(\"保存紧急通知设置失败：\",\"Failed to save urgent notification settings: \")+((e&&e.message)||e),9000,\"error\")}}",
    "async function actItem(id,btn,editedText){var token=document.querySelector(\"meta[name=hozo-token]\").content;var h={\"content-type\":\"application/json\",\"x-hozo-token\":token};if(btn&&(btn.disabled||btn.getAttribute(\"aria-busy\")===\"true\"))return;if(btn){btn.disabled=true;btn.setAttribute(\"aria-busy\",\"true\")}try{var payload={id:id};if(typeof editedText===\"string\")payload.editedText=editedText;var r=await fetch(\"/api/act\",{method:\"POST\",headers:h,body:JSON.stringify(payload)});if(r.status===409){var bj={};try{bj=await r.json()}catch(e){}if(!confirm(uiT(\"预算已满：\"+(bj.error||\"\")+\"；仍要投放？\",\"Budget exhausted: \"+(bj.error||\"\")+\"; deliver anyway?\"))){return}r=await fetch(\"/api/act\",{method:\"POST\",headers:h,body:JSON.stringify(Object.assign({},payload,{override:true}))})}var at=\"\";try{at=await r.text()}catch(e){}var aj=null;try{aj=JSON.parse(at)}catch(e){}if(!r.ok){notice(uiT(\"处理失败：\",\"Action failed: \")+uiErrorText(aj!=null?aj:at,\"HTTP \"+r.status),9000,\"error\");return}await load(true);notice(uiT(\"已收下（仅本地记录，未发送给来源）\",\"Acknowledged locally — not sent to source\"),6000,\"ok\")}catch(e){notice(uiT(\"处理失败：\",\"Action failed: \")+((e&&e.message)||e),9000,\"error\")}finally{if(btn){btn.disabled=false;btn.removeAttribute(\"aria-busy\")}}}",
    "async function resolveItem(id,verb,btn){if(btn&&(btn.disabled||btn.getAttribute(\"aria-busy\")===\"true\"))return;if(btn){btn.disabled=true;btn.setAttribute(\"aria-busy\",\"true\")}try{var token=document.querySelector(\"meta[name=hozo-token]\").content;var r=await fetch(\"/api/resolution\",{method:\"POST\",headers:{\"content-type\":\"application/json\",\"x-hozo-token\":token},body:JSON.stringify({requestId:id,verb:verb})});var text=\"\";try{text=await r.text()}catch(e){}var j=null;try{j=JSON.parse(text)}catch(e){}if(!r.ok){notice(uiT(\"提交处理结果失败：\",\"Failed to submit result: \")+uiErrorText(j!=null?j:text,\"HTTP \"+r.status),9000,\"error\");return}await load(true);notice(uiT(\"已提交处理结果\",\"Result submitted\")+(j&&j.verb?(uiEn()?\" (\"+j.verb+\")\":\"（\"+j.verb+\"）\"):\"\"),6000,\"ok\")}catch(e){notice(uiT(\"提交处理结果失败：\",\"Failed to submit result: \")+((e&&e.message)||e),9000,\"error\")}finally{if(btn){btn.disabled=false;btn.removeAttribute(\"aria-busy\")}}}",
    "async function showTrace(id,card,btn){var existing=card.querySelector(\".trace-output\");if(existing){existing.remove();if(btn){btn.textContent=\"Trace\";btn.setAttribute(\"aria-expanded\",\"false\");applyLang()}notice(uiT(\"已收起追踪\",\"Trace hidden\"),4000,\"ok\");return}if(card.__traceBusy)return;card.__traceBusy=true;if(btn){btn.disabled=true;btn.setAttribute(\"aria-busy\",\"true\")}try{var token=document.querySelector(\"meta[name=hozo-token]\").content;var r=await fetch(\"/api/trace?id=\"+encodeURIComponent(id),{headers:{\"x-hozo-token\":token}});var text=\"\";try{text=await r.text()}catch(e){}var j=null;try{j=JSON.parse(text)}catch(e){}if(!r.ok){notice(uiT(\"加载追踪失败：\",\"Failed to load trace: \")+uiErrorText(j!=null?j:text,\"HTTP \"+r.status),9000,\"error\");return}card.querySelectorAll(\".trace-output\").forEach(function(n){n.remove()});card.appendChild(el(\"pre\",j&&j.text!=null?j.text:text,\"trace-output\"));if(btn){btn.textContent=\"收起追踪\";btn.setAttribute(\"aria-expanded\",\"true\");applyLang()}notice(uiT(\"已加载追踪：\",\"Trace loaded: \")+id,5000,\"ok\")}catch(e){notice(uiT(\"加载追踪失败：\",\"Failed to load trace: \")+((e&&e.message)||e),9000,\"error\")}finally{card.__traceBusy=false;if(btn){btn.disabled=false;btn.removeAttribute(\"aria-busy\")}}}",
    "async function loadInner(silent,allowSkip){",
    " if(!silent)notice(\"\");",
    " var token=document.querySelector(\"meta[name=hozo-token]\").content;",
    " var inbox=await fetch(\"/api/inbox\").then(function(r){return r.json()});",
    " var status=await fetch(\"/api/status\").then(function(r){return r.json()});",
    " try{if(status.language&&!localStorage.getItem(\"hozo-lang\"))localStorage.setItem(\"hozo-lang\",status.language)}catch(e){}",
    " if(languageSel)languageSel.value=(function(){try{return localStorage.getItem(\"hozo-lang\")}catch(e){return null}})()||status.language||\"zh\";",
    " window.__hozoStatus=status;",
    " var mc=await fetch(\"/api/model\",{headers:{\"x-hozo-token\":token}}).then(function(r){return r.json()});",
    " var doms=await fetch(\"/api/domains\").then(function(r){return r.json()});",
    " var __autonomyData=null,__autonomyErr=\"\";",
    " try{var __ar=await fetch(\"/api/autonomy\",{headers:{\"x-hozo-token\":token}});if(!__ar.ok)throw new Error(\"HTTP \"+__ar.status);__autonomyData=await __ar.json()}catch(e){__autonomyErr=(e&&e.message)||String(e)}",
    " var __sig=uiContentSig(inbox,status,mc,doms,__autonomyData);",
    " if(allowSkip===true&&__sig&&__sig===__hozoContentSig){var __lt=(status.health&&status.health.lastTickAt)||\"\";var __dl=document.getElementById(\"briefDaemon\");if(__dl&&__lt!==__hozoLastTick){__dl.textContent=uiTr(uiDaemonLine(status))}__hozoLastTick=__lt;updateStamp();return}",
    " __hozoContentSig=__sig;__hozoLastTick=(status.health&&status.health.lastTickAt)||\"\";",
    " var __settingsCur=captureSettingsValues();var __focusCur=captureFocusState();",
    " var accentSel=document.getElementById(\"accent\");if(accentSel&&status.accentColor){accentSel.value=status.accentColor;document.documentElement.setAttribute(\"data-accent\",status.accentColor)}if(accentSel)accentSel.onchange=function(){var av=accentSel.value;document.documentElement.setAttribute(\"data-accent\",av);localStorage.setItem(\"hozo-accent\",av);runAction({path:\"/api/accent\",body:{accent:av},reload:false,errorPrefix:uiT(\"保存强调色失败：\",\"Failed to save accent color: \"),success:uiT(\"强调色已保存\",\"Accent color saved\")})};",
    ' var up=status.urgentNotifications||{};var ue=document.getElementById("urgentEnabled"),ug=document.getElementById("urgentGranularity");',
    ' if(ue){ue.checked=up.enabled!==false;ue.onchange=function(){saveUrgentPrefs({enabled:ue.checked})}}',
    ' if(ug){ug.value=up.granularity==="detail"?"detail":"count";ug.onchange=function(){saveUrgentPrefs({granularity:ug.value})}}',
    ' var chos=status.channels&&status.channels.agentos;var chw=document.getElementById("channelWarnings"),chws=document.getElementById("sourceWarnings");if(chw){chw.textContent="";if(chos&&chos.enabled&&!chos.available)chw.appendChild(channelWarnNode(chos.reason,chos.handoff))}if(chws){chws.textContent="";if(chos&&chos.enabled&&!chos.available)chws.appendChild(channelWarnNode(chos.reason,chos.handoff))}',
    " var m=status.metrics||{};var sc=(status.surface&&status.surface.counts)||(inbox.surface&&inbox.surface.counts)||{};",
    " document.getElementById(\"metrics\").textContent=uiMetricsText(status);",
    " var brief=document.getElementById(\"brief\");brief.textContent=\"\";renderReadinessStrip(status);",
    ' var f=status.funnel||{};var fr=status.frame;',
    ' var hero=el("div",undefined,"brief-hero");hero.appendChild(el("div","当前帧","brief-eyebrow"));',
    " var nwx=fr&&fr.nextWindow;",
    " var nwz=nwx?((nwx.active?\"当前投入窗口：\":\"下一投入窗口：\")+nwx.label+\" (\"+nwx.id+(nwx.depth?\" · \"+nwx.depth:\"\")+\")\"):\"没有投入窗口\";",
    " var nwe=nwx?((nwx.active?\"Current focus window: \":\"Next focus window: \")+uiRelLabel(nwx.label)+\" (\"+nwx.id+(nwx.depth?\" · \"+nwx.depth:\"\")+\")\"):\"No focus window\";",
    " var frz=fr?((fr.domain||\"?\")+\" · \"+fr.status+\" · \"+nwz+(fr.reviewDue?(\" · \"+(fr.overdue?\"复核已过期\":\"复核截止 \"+fr.reviewDue)):\"\")):\"frame unavailable\";",
    " var fre=fr?((fr.domain||\"?\")+\" · \"+fr.status+\" · \"+nwe+(fr.reviewDue?(\" · \"+(fr.overdue?\"review overdue\":\"review due \"+fr.reviewDue)):\"\")):\"frame unavailable\";",
    " hero.appendChild(uiBi(\"div\",frz,fre,\"brief-frame\"));",
    ' var stats=el("div",undefined,"brief-stats");function stat(n,label){var s=el("div",undefined,"stat");s.appendChild(el("b",String(n||0)));s.appendChild(el("span",label));stats.appendChild(s)}',
    " stat(f.received,\"收到\");stat(sc.dueNow||0,\"现在要你处理\");stat(sc.open||0,\"未了结\");stat(sc.handled||0,\"Hozo 已办\");stat((status.spend||{}).interruptionsLastHour,\"打断/小时\");hero.appendChild(stats);brief.appendChild(hero);",
    ' var sgroups={};((status.surface&&status.surface.groups)||[]).forEach(function(g){sgroups[g.id]=(g.items||[]).length});',
    " var pbd=el(\"div\",\"窗口外：等窗口 \"+(sc.upcoming||0)+\" · 错过窗口 \"+(sc.missed||0)+\" · Hozo 暂缓 \"+(sc.pausedByHozo||0)+\" · 你延后的 \"+(sc.deferredByUser||0)+\" · 只读摘要 \"+(sc.digest||0)+\" · Hozo 已办 \"+(sc.handled||0)+\" · 已结束 \"+(sc.closed||0)+\" · 待检查 \"+(sc.needsRepair||0),\"brief-metrics\");pbd.id=\"pendingBreakdown\";brief.appendChild(pbd);",
    '',
    ' var bd=(fr&&fr.budget)||{},sp=status.spend||{},bg=el("div",undefined,"budget");',
    ' function bar(label,used,cap){var row=el("div",undefined,"bar");var top=el("div",undefined,"bar-label");top.appendChild(el("span",label));top.appendChild(el("span",used+" / "+(cap==null?"∞":cap)));row.appendChild(top);var track=el("div",undefined,"bar-track");var fill=el("div",undefined,"bar-fill");fill.style.width=(typeof cap==="number"&&cap>0?Math.min(100,Math.round(used/cap*100)):0)+"%";track.appendChild(fill);row.appendChild(track);bg.appendChild(row)}',
    ' bar("deep",sp.deepUsed||0,bd.deepPerDay);bar("glance",sp.glanceUsed||0,bd.glancePerDay);brief.appendChild(bg);',
    ' var __dl=el("div","daemon "+((status.health&&status.health.healthy)?"running":"down")+" · last tick "+((status.health&&status.health.lastTickAt)||"—")+" · interruptions "+(sp.interruptionsLastHour||0),"brief-metrics");__dl.id="briefDaemon";brief.appendChild(__dl);',
    ' brief.appendChild(el("div","surfaced "+(m.surfaced||0)+" · unacted "+(m.unacted||0)+" · reentry "+((m.medianReentryMinutes==null)?"n/a":m.medianReentryMinutes.toFixed(1)+"m")));',
    ' var su=status.selfuse,subox=document.getElementById("selfuse");subox.textContent="";',
    " if(!su){subox.appendChild(el(\"div\",\"7 天自用验收尚未开始\",\"muted\"));var sb=el(\"button\",\"Start self-use\",\"secondary\");sb.onclick=function(){runAction({path:\"/api/selfuse/start\",body:{},button:sb,errorPrefix:uiT(\"开始自用验收失败：\",\"Failed to start self-use check: \"),success:uiT(\"已开始 7 天自用验收\",\"Started 7-day self-use check\")})};subox.appendChild(sb)}",
    ' else{subox.appendChild(el("div","day "+su.elapsedDays+"/"+su.targetDays+" · requests "+su.requests+"/20 · acts "+su.acts+"/3"));subox.appendChild(el("div","started "+su.startedAt+(su.complete?" · COMPLETE":" · in progress"),"muted"))}',
    ' var fs=document.getElementById("frameSetup"),ff=document.getElementById("frameForm");',
    ' var wasBootstrap=document.body.className==="bootstrap";document.body.className=fr&&fr.bootstrap?"bootstrap":"";',
    ' if(fr&&fr.bootstrap){setView("settings");setSettingsTab("frame")}else if(wasBootstrap)setView("today");',
    ' if(fr){fs.style.display="";var fh=fs.querySelector("h2");if(fh)fh.textContent=fr.bootstrap?"Set up your frame":"Frame";var fi=document.getElementById("frameIntro");if(fi){fi.textContent=fr.bootstrap?"This is the outward contract: what you care about, what counts as done, what never interrupts. Fill once; only you can recut it later.":"Frame is a human contract; editing it needs your confirmation.";fi.__i18nSrc=fi.textContent}ff.textContent="";',
    '  var fg=el("textarea");fg.id="frameGoal";fg.rows=2;fg.placeholder="Your first goal (one sentence)";fg.value=fr.bootstrap?"":(fr.goalText||"");',
    '  var fd=el("textarea");fd.id="frameDoneWhen";fd.rows=2;fd.placeholder="What counts as done (verifiable)";fd.value=fr.bootstrap?"":(fr.doneWhen||"");',
    '  var fn=el("textarea");fn.id="frameNever";fn.rows=2;fn.placeholder="Never-interrupt categories (one per line, optional)";fn.value=fr.bootstrap?"":(fr.never||[]).join(String.fromCharCode(10));',
    '  var fo=el("textarea");fo.id="frameOutOfScope";fo.rows=2;fo.placeholder="Out-of-scope categories (one per line, optional)";fo.value=fr.bootstrap?"":(fr.outOfScope||[]).join(String.fromCharCode(10));',
    '  var fa=el("textarea");fa.id="frameAdvancedJson";fa.rows=8;fa.spellcheck=false;fa.placeholder="{}";fa.value=fr.bootstrap?"":JSON.stringify({windows:fr.windows||[],budget:fr.budget||{},priorityRules:fr.priorityRules||[],quiet:fr.quiet||[],allocation:fr.allocation||{},autonomy:fr.autonomy||null},null,2);',
    '  var ferr=el("div",undefined,"form-error");ferr.setAttribute("role","alert");',
    '  var frameBusy=false;',
    '  var fparse=el("div",undefined,"parse-note");fparse.id="frameAdvancedNote";fparse.setAttribute("role","status");fparse.hidden=true;',
    '  var fadv=el("details",undefined,"advanced-box");fadv.id="frameAdvanced";fadv.appendChild(el("summary","Advanced contract"));var fab=el("div",undefined,"advanced-body");var fah=el("p","Windows, budget, priority rules, quiet hours and allocation. JSON is validated directly; plain text or Markdown is parsed into JSON by the configured judge/prepare model, then you confirm before saving.","settings-desc");fah.id="frameAdvancedHelp";fab.appendChild(fah);fa.setAttribute("aria-label","Advanced contract (JSON or plain text / Markdown)");fa.setAttribute("data-i18n-aria","Advanced contract (JSON or plain text / Markdown)");fa.setAttribute("aria-describedby","frameAdvancedHelp");fab.appendChild(fa);fab.appendChild(fparse);fadv.appendChild(fab);',
    "  var fb=el(\"button\",\"Save frame\");fb.type=\"button\";fb.onclick=async function(){    if(frameBusy||fb.disabled)return;    fnotes.hidden=true;fnotes.textContent=\"\";fparse.hidden=true;fparse.textContent=\"\";    if(!fg.value.trim()||!fd.value.trim()){ferr.textContent=\"Goal and doneWhen are required\";ferr.__i18nSrc=ferr.textContent;ferr.style.display=\"block\";applyLang();return}    var raw=fa.value,adv={},isJson=true;    if(raw.trim()){try{adv=JSON.parse(raw)}catch(e){isJson=false}}    if(isJson&&(!adv||typeof adv!==\"object\"||Array.isArray(adv))){ferr.textContent=\"Advanced contract JSON must be an object\";ferr.__i18nSrc=ferr.textContent;ferr.style.display=\"block\";fadv.open=true;fa.setAttribute(\"aria-invalid\",\"true\");applyLang();return}    ferr.style.display=\"none\";    if(!isJson){     frameBusy=true;fb.disabled=true;draftBtn.disabled=true;fb.setAttribute(\"aria-busy\",\"true\");     fparse.hidden=false;fparse.textContent=\"Parsing the advanced contract with the configured model...\";fparse.__i18nSrc=fparse.textContent;applyLang();     try{      var tr=await fetch(\"/api/frame/parse-contract\",{method:\"POST\",headers:{\"content-type\":\"application/json\",\"x-hozo-token\":token},body:JSON.stringify({text:raw})});      var tj={};try{tj=await tr.json()}catch(e){}      if(!tr.ok||!tj.contract){var em=tj.error||\"Advanced contract parsing failed\";ferr.textContent=em;ferr.__i18nSrc=em;ferr.style.display=\"block\";fadv.open=true;fa.setAttribute(\"aria-invalid\",\"true\");fparse.hidden=true;fparse.textContent=\"\";applyLang();return}      fa.value=JSON.stringify(tj.contract,null,2);fa.removeAttribute(\"aria-invalid\");ferr.style.display=\"none\";fadv.open=true;fparse.hidden=false;      fparse.textContent=\"Parsed into JSON by the configured model. Review it, then click Save frame again to save.\";fparse.__i18nSrc=fparse.textContent;applyLang();return;     }catch(e){var pe=\"Advanced contract parsing failed: \"+((e&&e.message)||e);ferr.textContent=pe;ferr.__i18nSrc=pe;ferr.style.display=\"block\";fadv.open=true;fa.setAttribute(\"aria-invalid\",\"true\");fparse.hidden=true;fparse.textContent=\"\";applyLang();return}     finally{frameBusy=false;fb.disabled=false;draftBtn.disabled=false;fb.removeAttribute(\"aria-busy\")}    }    var path=fr.bootstrap?\"/api/frame/init\":\"/api/frame/update\";    var payload={goal:fg.value,doneWhen:fd.value,never:fn.value.split(String.fromCharCode(10)).map(function(x){return x.trim()}).filter(Boolean),outOfScope:fo.value.split(String.fromCharCode(10)).map(function(x){return x.trim()}).filter(Boolean),confirm:true,version:fr.version};    if(adv.windows!==undefined)payload.windows=adv.windows;if(adv.budget!==undefined)payload.budget=adv.budget;if(adv.priorityRules!==undefined)payload.priorityRules=adv.priorityRules;if(adv.quiet!==undefined)payload.quiet=adv.quiet;if(adv.allocation!==undefined)payload.allocation=adv.allocation;if(adv.autonomy!==undefined)payload.autonomy=adv.autonomy;    frameBusy=true;fb.disabled=true;draftBtn.disabled=true;fb.setAttribute(\"aria-busy\",\"true\");    try{var sr=await fetch(path,{method:\"POST\",headers:{\"content-type\":\"application/json\",\"x-hozo-token\":token},body:JSON.stringify(payload)});var stext=\"\";try{stext=await sr.text()}catch(e){}var sj=null;try{sj=JSON.parse(stext)}catch(e){}if(!sr.ok)throw new Error(uiErrorText(sj!=null?sj:stext,\"HTTP \"+sr.status));await load(true);notice((fr.bootstrap?uiT(\"已创建并保存帧\",\"Frame created and saved\"):uiT(\"帧已保存\",\"Frame saved\"))+(sj&&sj.version?(uiEn()?\" (v\"+sj.version+\")\":\"（v\"+sj.version+\"）\"):\"\"),6000,\"ok\")}catch(e){var se=\"Save failed: \"+((e&&e.message)||e);ferr.textContent=se;ferr.__i18nSrc=se;ferr.style.display=\"block\";applyLang()}finally{frameBusy=false;fb.disabled=false;draftBtn.disabled=false;fb.removeAttribute(\"aria-busy\")}   };",
    '  [fg,fd,fn,fo,fa].forEach(function(t){t.oninput=function(){if(t!==fa&&t.closest("details")===null){t.style.height="auto";t.style.height=Math.min(180,t.scrollHeight+2)+"px"}ferr.style.display="none";t.removeAttribute("aria-invalid");fnotes.hidden=true;fnotes.textContent="";fparse.hidden=true;fparse.textContent=""}});',
    '  var fnotes=el("div",undefined,"note draft-note");fnotes.hidden=true;',
    '  var draftBtn=el("button","Draft with Hozo","secondary");draftBtn.type="button";draftBtn.onclick=async function(){    if(frameBusy||draftBtn.disabled)return;    frameBusy=true;draftBtn.disabled=true;fb.disabled=true;draftBtn.setAttribute("aria-busy","true");ferr.style.display="none";fnotes.hidden=true;fnotes.textContent="";fparse.hidden=true;fparse.textContent="";    try{     var advRaw=fa.value,advWasJson=true;try{JSON.parse(advRaw||"{}")}catch(e){advWasJson=false}     var lines=String.fromCharCode(10);     var body={goal:fg.value,doneWhen:fd.value,never:fn.value.split(lines).map(function(x){return x.trim()}).filter(Boolean),outOfScope:fo.value.split(lines).map(function(x){return x.trim()}).filter(Boolean),advanced:advRaw};     var r=await fetch("/api/frame/draft",{method:"POST",headers:{"content-type":"application/json","x-hozo-token":token},body:JSON.stringify(body)});     var j={};try{j=await r.json()}catch(e){}     if(!r.ok){var em=j.error||"Draft failed";ferr.textContent=em;ferr.__i18nSrc=em;ferr.style.display="block";applyLang();return}     if(j.goal)fg.value=j.goal;if(j.doneWhen)fd.value=j.doneWhen;if(j.never)fn.value=j.never.join(lines);if(j.outOfScope)fo.value=j.outOfScope.join(lines);     if(!(j.source==="rule"&&advRaw.trim()&&!advWasJson)){fa.value=JSON.stringify({windows:j.windows||[],budget:j.budget||{},priorityRules:j.priorityRules||[],quiet:j.quiet||[],allocation:j.allocation||{},autonomy:j.autonomy||null},null,2);fa.removeAttribute("aria-invalid")}     fparse.hidden=true;fparse.textContent="";fnotes.hidden=false;     fnotes.textContent=(j.rationale||[]).join(" · ").replace(/A_attn/g,"Hozo")+(j.questions&&j.questions.length?(uiEn()?" · Questions: ":" · 需要确认：")+j.questions.join(" / "):"");     fnotes.__i18nSrc=fnotes.textContent;setTimeout(growFrame,0);applyLang();    }catch(e){     var de="Draft failed: "+((e&&e.message)||e);ferr.textContent=de;ferr.__i18nSrc=de;ferr.style.display="block";applyLang();    }finally{frameBusy=false;draftBtn.disabled=false;fb.disabled=false;draftBtn.removeAttribute("aria-busy")}   };',
    '  var fg1=setGroup("Goal & done");var fgc=el("div",undefined,"settings-fields");fgc.appendChild(field("Goal",fg,"What you care about most right now."));fgc.appendChild(field("Done when",fd,"How you will know it is done — make it verifiable."));fg1.appendChild(fgc);',
    '  var fg2=setGroup("Boundaries");var fbc=el("div",undefined,"settings-fields");fbc.appendChild(field("Never",fn,"Never-interrupt categories, one per line."));fbc.appendChild(field("Out of scope",fo,"Out-of-scope categories, one per line."));fg2.appendChild(fbc);',
    '  var fhint=el("span","The draft only fills the form — nothing is saved until you click Save frame.","action-hint");var fbtns=el("div",undefined,"action-buttons");fbtns.appendChild(draftBtn);fbtns.appendChild(fb);var faction=el("div",undefined,"settings-actions");faction.appendChild(fhint);faction.appendChild(fbtns);',
    '  [fg1,fg2,fadv,ferr,fnotes,faction].forEach(function(x){ff.appendChild(x)});',
    '  setTimeout(growFrame,0);',
    ' }else{fs.style.display="none"}',
    ' var dot=document.getElementById("dot");',
    ' var healthy=status.health&&status.health.healthy;',
    ' if(healthy)dot.className="dot on";',
    ' var sources=document.getElementById("sources");sources.textContent="";',
    ' function sourceName(id){return uiSourceLabel(id)}',
    " (status.sources||[]).forEach(function(s){var dsh=status.integrations&&status.integrations.dsh;var row=el(\"div\",undefined,\"src-row\");var main=el(\"div\",undefined,\"src-main\");var title=el(\"div\",undefined,\"src-title\");var goodDot=s.enabled&&(s.id===\"dsh\"?(dsh&&dsh.installed):s.detected);var dot=el(\"span\",undefined,\"src-dot\"+(s.error?\" err\":!s.enabled?\" idle\":(goodDot?\" on\":\" warn\")));title.appendChild(dot);title.appendChild(el(\"span\",sourceName(s.id)));main.appendChild(title);var meta=[];if(s.id===\"dsh\"){meta.push(dsh&&dsh.installed?\"hook installed\":\"hook missing\");if(dsh&&dsh.registered)meta.push(\"registered\")}else{meta.push(s.detected?\"detected\":\"missing\");if(s.path)meta.push(s.path)}if(s.enabled)meta.push(\"enabled\");else meta.push(\"off\");if(s.at)meta.push(\"last \"+s.at);if(typeof s.count===\"number\")meta.push(\"new \"+s.count);if(s.error)meta.push(s.error);main.appendChild(el(\"div\",meta.join(\" · \"),\"src-meta\"));row.appendChild(main);var sw=el(\"button\",undefined,\"switch\"+(s.enabled?\" on\":\"\"));sw.setAttribute(\"aria-label\",(s.enabled?\"Disable \":\"Enable \")+sourceName(s.id));sw.setAttribute(\"aria-pressed\",s.enabled?\"true\":\"false\");sw.onclick=function(){runAction({path:\"/api/sources\",body:{id:s.id,enabled:!s.enabled},button:sw,errorPrefix:(s.enabled?uiT(\"停用来源失败：\",\"Failed to disable source: \"):uiT(\"启用来源失败：\",\"Failed to enable source: \")),success:(s.enabled?uiT(\"已停用来源 \",\"Source disabled: \"):uiT(\"已启用来源 \",\"Source enabled: \"))+sourceName(s.id)})};var actions=el(\"div\",undefined,\"src-actions\");actions.appendChild(sw);if(s.id!==\"codex\"&&s.id!==\"claude\"&&s.id!==\"dsh\"){var rm=el(\"button\",\"Remove\",\"secondary\");rm.onclick=function(){if(confirm(\"Remove source \"+s.id+\"?\"))runAction({path:\"/api/sources/remove\",body:{id:s.id,confirm:true},button:rm,errorPrefix:uiT(\"移除来源失败：\",\"Failed to remove source: \"),success:uiT(\"已移除来源 \",\"Source removed: \")+sourceName(s.id)})};actions.appendChild(rm)}row.appendChild(actions);sources.appendChild(row)});",
    ' var addBox=document.getElementById("addSource");addBox.textContent="";',
    ' function fld(ph){var i=el("input");i.placeholder=ph;return i}',
    ' var fId=fld("id (e.g. agentos)"),fPath=fld("C:/path/to/inbox.json"),fKey=fld("key (e.g. dispatchId)"),fSum=fld("summary field"),fStat=fld("status field");',
    ' var fAdapter=el("select");["json_array","jsonl"].forEach(function(v){var o=el("option",v);o.value=v;fAdapter.appendChild(o)});',
    ' var fBackfill=el("input");fBackfill.type="checkbox";fBackfill.id="addSourceBackfill";',
    ' var serr=el("div",undefined,"form-error");serr.setAttribute("role","alert");',
    " var addBtn=el(\"button\",\"Add source\",\"secondary\");addBtn.type=\"button\";addBtn.onclick=function(){if(!fId.value||!fPath.value||!fKey.value){serr.textContent=\"Source id, Path and Key are required\";serr.__i18nSrc=serr.textContent;serr.style.display=\"block\";applyLang();return}serr.style.display=\"none\";runAction({path:\"/api/sources/add\",body:{id:fId.value,path:fPath.value,adapter:fAdapter.value,key:fKey.value,summary:fSum.value,status:fStat.value,backfill:fBackfill.checked},button:addBtn,success:uiT(\"已添加来源 \",\"Source added: \")+fId.value,inlineError:function(m){serr.textContent=uiT(\"添加来源失败：\",\"Add source failed: \")+m;serr.__i18nSrc=serr.textContent;serr.style.display=\"block\";applyLang()}})};",
    ' var addGrid=el("div",undefined,"settings-fields");',
    ' addGrid.appendChild(field("Source id",fId,"Unique lowercase name: start with a letter or digit; _ and - allowed."));',
    ' addGrid.appendChild(field("Path",fPath,"Path to the JSON / JSONL file."));',
    ' addGrid.appendChild(field("Adapter",fAdapter,"json_array reads an array; jsonl reads one object per line."));',
    ' addGrid.appendChild(field("Key",fKey,"Field that identifies each entry (e.g. dispatchId)."));',
    ' addGrid.appendChild(field("Summary field",fSum,"Field shown as the request summary."));',
    ' addGrid.appendChild(field("Status field",fStat,"Field shown as status in the row."));',
    ' var fbl=el("label",undefined,"check-field");fbl.setAttribute("for","addSourceBackfill");fbl.appendChild(fBackfill);var fbcopy=el("span",undefined,"check-copy");fbcopy.appendChild(el("span","Backfill existing","check-label"));fbcopy.appendChild(el("span","Read existing entries once, then only new ones.","field-help"));fbl.appendChild(fbcopy);',
    ' addGrid.appendChild(fbl);addGrid.appendChild(serr);',
    ' var addActs=el("div",undefined,"settings-actions");addActs.appendChild(addBtn);addGrid.appendChild(addActs);',
    ' addBox.appendChild(addGrid);',
    ' var dsh=status.integrations&&status.integrations.dsh,dshBox=document.getElementById("dsh");dshBox.textContent="";',
    ' if(dsh){var drow=el("div");drow.appendChild(el("span","DSH hook · "+(dsh.installed?"installed":"not installed")+(dsh.registered?" · registered":""),"chip"+(dsh.installed?" on":"")));',
    "  var db=el(\"button\",dsh.installed?\"Uninstall\":\"Connect DSH\",\"secondary\");db.onclick=function(){var action=dsh.installed?\"uninstall\":\"install\";runAction({path:\"/api/integrations/dsh\",body:{action:action,confirm:true},button:db,errorPrefix:uiT(\"DSH 连接操作失败：\",\"DSH connection failed: \"),success:function(j){if(j.command){try{var cp=navigator.clipboard&&navigator.clipboard.writeText(j.command);if(cp&&cp.catch)cp.catch(function(){})}catch(e){}}return (j.installed?uiT(\"DSH 插件已安装\",\"DSH plugin installed\"):uiT(\"DSH 插件已卸载\",\"DSH plugin uninstalled\"))+(j.command?uiT(\" · 在 DSH 中运行（已尝试复制）:\",\" · run in DSH (copy attempted):\")+j.command:\"\")}})};",
    '  drow.appendChild(db);dshBox.appendChild(drow);',
    '  if(dsh.installed&&dsh.registered)dshBox.appendChild(el("div","registered: "+(dsh.registeredProfiles||[]).join(", "),"muted"));',
    '  else if(dsh.installed&&dsh.command)dshBox.appendChild(el("div","register: "+dsh.command,"muted"));',
    ' }',
    " var mbox=document.getElementById(\"modelCfg\");mbox.textContent=\"\";window.__hozoModelSyncs=[];var __mrd=uiReadiness(status);renderModelHeader(status);",
    " var mstages={judge:{title:\"Judge\",desc:\"Classifies each incoming request against your Frame: is it worth your attention, how high is its priority, and should it appear now, in a batch, or later?\"},prepare:{title:\"Prepare\",desc:\"Turns accepted requests into a decision-ready draft before delivery: condensed context, grounds, options and tradeoffs, risks, and a default. It prepares the draft; it does not send or act.\"}};",
    " function modelForm(stage,cfg,st){var meta=mstages[stage]||{title:stage,desc:\"\"};var L=stage===\"judge\"?[\"判断\",\"Judge\"]:[\"预备\",\"Prepare\"];var lzh=L[0],len=L[1];var sec=el(\"section\",undefined,\"model-stage\");sec.setAttribute(\"data-stage\",stage);var hd=el(\"div\",undefined,\"model-stage-head\");var top=el(\"div\",undefined,\"model-stage-top\");top.appendChild(el(\"h3\",meta.title));var chip=el(\"span\",undefined,\"model-stage-chip \"+(st.ready?\"ok\":\"warn\"));uiBiSet(chip,lzh+\" \"+uiReadinessChipText(st,false),len+\" \"+uiReadinessChipText(st,true));chip.id=\"model-\"+stage+\"-chip\";top.appendChild(chip);hd.appendChild(top);hd.appendChild(el(\"p\",meta.desc,\"settings-desc\"));sec.appendChild(hd);",
    "  var grid=el(\"div\",undefined,\"settings-fields model-fields\");",
    "  var sel=el(\"select\");sel.id=\"model-\"+stage+\"-provider\";[\"deepseek\",\"openai\",\"custom\",\"mock\"].forEach(function(v){var o=el(\"option\",v);o.value=v;sel.appendChild(o)});var prov0=cfg.provider||st.provider||\"deepseek\";var found=false;Array.prototype.forEach.call(sel.options,function(o){if(o.value===prov0)found=true});if(!found){var po=el(\"option\",prov0);po.value=prov0;sel.appendChild(po)}sel.value=prov0;",
    "  var nm0=cfg.name||st.modelId||\"\";var bu0=cfg.baseURL||\"\";",
    "  function inp(ph,val,id){var i=el(\"input\");i.id=id;i.placeholder=ph;i.value=val||\"\";return i}",
    "  var nm=inp(\"model (e.g. deepseek-flash / gpt-5)\",nm0,\"model-\"+stage+\"-name\"),bu=inp(\"baseURL (optional)\",bu0,\"model-\"+stage+\"-baseURL\"),ky=inp(\"api key (blank = keep)\",\"\",\"model-\"+stage+\"-key\");ky.type=\"password\";",
    "  var kzh=cfg.key?\"API Key 已保存（留空保持不变）\":(st.keyPresent?\"已由全局配置 / 环境变量提供（留空保持不变）\":\"粘贴 API Key\");var ken=cfg.key?\"API key saved (leave blank to keep)\":(st.keyPresent?\"Provided by global config / environment (leave blank to keep)\":\"Paste API key\");ky.placeholder=uiEn()?ken:kzh;ky.setAttribute(\"data-bi-ph-zh\",kzh);ky.setAttribute(\"data-bi-ph-en\",ken);",
    "  grid.appendChild(field(\"Provider\",sel));grid.appendChild(field(\"Model\",nm));grid.appendChild(field(\"Base URL\",bu));grid.appendChild(field(\"API key\",ky));sec.appendChild(grid);",
    "  var eff=el(\"div\",undefined,\"model-effective\");var inh=!cfg.provider&&!cfg.name&&!cfg.baseURL&&!cfg.key;uiBiSet(eff,\"实际生效：\"+(st.provider||\"—\")+\" / \"+(st.modelId||\"—\")+(inh?\"（继承全局配置 / 环境变量）\":\"\"),\"Effective: \"+(st.provider||\"—\")+\" / \"+(st.modelId||\"—\")+(inh?\" (inherited from global config / environment)\":\"\"));sec.appendChild(eff);",
    "  var acts=el(\"div\",undefined,\"model-actions\");",
    "  var res=el(\"div\",undefined,\"model-result\");res.id=\"model-\"+stage+\"-result\";res.hidden=true;res.setAttribute(\"role\",\"status\");res.setAttribute(\"aria-live\",\"polite\");",
    "  var dirtyNote=el(\"div\",undefined,\"model-dirty-note\");dirtyNote.id=\"model-\"+stage+\"-dirty\";dirtyNote.hidden=true;dirtyNote.setAttribute(\"role\",\"status\");dirtyNote.setAttribute(\"aria-live\",\"polite\");",
    "  var sv=el(\"button\",undefined);uiBiSet(sv,\"保存\"+lzh,\"Save \"+len.toLowerCase());sv.type=\"button\";",
    "  var tb=el(\"button\",undefined,\"secondary\");uiBiSet(tb,\"测试已保存\"+lzh,\"Test saved \"+len.toLowerCase());tb.type=\"button\";tb.setAttribute(\"aria-describedby\",\"model-\"+stage+\"-dirty\");",
    "  var canTest=st.ready||st.reason===\"mock provider is not a usable configured LLM\";",
    "  function valsDirty(){return sel.value!==prov0||nm.value.trim()!==String(nm0).trim()||bu.value.trim()!==String(bu0).trim()||ky.value!==\"\"}",
    "  function syncStage(){try{if(!tb.isConnected)return;var d=valsDirty();tb.disabled=d||!canTest;if(d){dirtyNote.hidden=false;uiBiSet(dirtyNote,\"有未保存的修改 — 先保存，再测试。\",\"Unsaved changes — save first to test.\")}else if(!canTest){dirtyNote.hidden=false;uiBiSet(dirtyNote,\"先保存一个带 API Key 的配置。\",\"Save a configuration with an API key first.\")}else{dirtyNote.hidden=true;dirtyNote.textContent=\"\";dirtyNote.removeAttribute(\"data-bi-zh\");dirtyNote.removeAttribute(\"data-bi-en\")}}catch(e){}}",
    "  window.__hozoModelSyncs.push(syncStage);",
    "  sv.onclick=function(){if(sv.disabled)return;var p=runAction({path:\"/api/model\",body:{stage:stage,provider:sel.value,name:nm.value,baseURL:bu.value,apiKey:ky.value},button:sv,busyText:uiT(\"保存中…\",\"Saving…\"),inlineError:function(m){uiModelSetResult(stage,{kind:\"err\",zh:\"保存失败：\"+uiModelErrorText(m),en:\"Save failed: \"+uiModelErrorText(m)});notice(uiT(\"保存\"+(stage===\"judge\"?\"判断\":\"预备\")+\"模型失败：\",\"Failed to save \"+stage+\" model: \")+uiModelErrorText(m),9000,\"error\")},success:function(j){uiModelAfterSave(stage,j&&j.readiness);try{var __kf=document.getElementById(\"model-\"+stage+\"-key\");if(__kf)__kf.value=\"\";if(window.__hozoModelSyncs)window.__hozoModelSyncs.forEach(function(f){try{f()}catch(e){}})}catch(e){}return uiT(\"已保存\"+(stage===\"judge\"?\"判断\":\"预备\")+\"模型\",\"Saved \"+stage+\" model\")+(j.provider&&j.name?(uiEn()?\": \":\"：\")+j.provider+\"/\"+j.name:\"\")}});if(p&&p.then)p.then(function(){setTimeout(syncStage,0)})};",
    "  tb.onclick=function(){if(tb.disabled)return;var p=runAction({path:\"/api/model/test\",body:{stage:stage},button:tb,reload:false,busyText:uiT(\"测试中…\",\"Testing…\"),inlineError:function(m){uiModelSetResult(stage,{kind:\"err\",zh:\"连接失败：\"+uiModelErrorText(m)+\"。请检查 API Key、模型名、Base URL 和网络后重试。\",en:\"Connection failed: \"+uiModelErrorText(m)+\". Check the API key, model name, Base URL and network, then retry.\"})},success:function(j){uiModelAfterTest(stage,j);return \"\"}});if(p&&p.then)p.then(function(){setTimeout(syncStage,0)})};",
    "  acts.appendChild(sv);acts.appendChild(tb);sec.appendChild(acts);sec.appendChild(dirtyNote);sec.appendChild(res);mbox.appendChild(sec);",
    "  [sel,nm,bu,ky].forEach(function(x){x.addEventListener(x===sel?\"change\":\"input\",function(){uiModelSetResult(stage,null);syncStage()})});",
    "  uiModelSetResult(stage,__modelUiState.result[stage]||null);syncStage();",
    " }",
    " window.__hozoModelSyncs.length=0;modelForm(\"judge\",mc.judge||{},__mrd.stages[0]);modelForm(\"prepare\",mc.prepare||{},__mrd.stages[1]);",
    " var mfoot=el(\"div\",undefined,\"model-footer\");mfoot.appendChild(el(\"p\",\"Keys are kept as protected secrets in hozo.config.json. Use this once if older plaintext keys remain.\",\"settings-desc\"));",
    " var mig=el(\"button\",\"Protect existing keys\",\"secondary\");mig.id=\"modelProtectKeys\";mig.type=\"button\";mig.onclick=function(){runAction({path:\"/api/model/migrate\",body:{},button:mig,errorPrefix:uiT(\"保护现有密钥失败：\",\"Failed to protect existing keys: \"),success:function(j){return uiT(\"已保护 \",\"Protected \")+(j.migrated||0)+uiT(\" 个密钥\",\" key(s)\")}})};mfoot.appendChild(mig);mbox.appendChild(mfoot);",
    ' var dbox=document.getElementById("domains"),dgroup=document.getElementById("domainGroup");dbox.textContent="";',
    ' var dlist=doms.domains||[];if(dgroup)dgroup.hidden=!dlist.length;',
    " dlist.forEach(function(d){var active=d===doms.active;var c=el(active?\"span\":\"button\",d+(active?\" · current\":\"\"),\"chip\"+(active?\" on\":\"\"));if(active)c.setAttribute(\"aria-current\",\"true\");if(!active){c.type=\"button\";c.setAttribute(\"aria-label\",\"Switch to domain \"+d);c.onclick=function(){runAction({path:\"/api/domain\",body:{domain:d},button:c,errorPrefix:uiT(\"切换域失败：\",\"Failed to switch domain: \"),success:uiT(\"已切换到域 \",\"Switched to domain \")+d})}}dbox.appendChild(c)});",
    "function uiReason(s){if(s==null)return \"\";var m={\"below priority floor\":\"低于优先级门槛\",\"matches outOfScope\":\"命中排除范围\",\"matches never\":\"命中永不打扰\",\"outcome absorbed\":\"结果类已吸收\",\"outcome unjudged: present for human\":\"结果类未经模型判断，暂交你判断\",\"A_attn unavailable: judge/prepare not configured\":\"A_attn 未启用：Judge/Prepare 未配置\",\"quiet hours\":\"静默时段\",\"default defer\":\"默认延后\",\"urgent override\":\"紧急越过窗口\",\"decide with priority>=2\":\"高优先级决定\",\"signal batched\":\"信号已批量\",\"reserve boost\":\"储备增益\",\"judge now\":\"模型判断现在\",\"interruption cap\":\"打断上限\",\"scheduled\":\"等窗口\",\"listed\":\"只读摘要\",\"resurfaced by user\":\"用户重新浮现\",\"user pull now override\":\"用户拉到现在\",\"deferred to debt\":\"已暂缓\",\"accepted and listed\":\"已接受为只读摘要\",\"glance window is active\":\"速览窗口内\",\"waiting for its window\":\"等待窗口\",\"waiting for its dated window\":\"等待日期窗口\",\"now-form waiting for an active window\":\"等待投入窗口\",\"now-form within active window\":\"处于当前投入窗口\",\"urgent: high-salience delivery may cross normal window\":\"紧急越过窗口\",\"no frame: legacy pending view\":\"未立帧（兼容视图）\",\"matches never (human boundary)\":\"命中永不打扰（人的硬边界）\",\"judge defer\":\"模型判断延后\",\"judge batch\":\"模型判断批量\",\"judge batch but glance cap\":\"模型判断批量，但速览额度已满\",\"deep cap\":\"深读额度已满\",\"deep and glance cap\":\"深读与速览额度已满\",\"interruption and glance cap\":\"打断与速览额度已满\",\"glance cap\":\"速览额度已满\",\"now-form waiting for its dated window\":\"等待日期窗口\",\"now-form within active deep/medium window\":\"处于当前投入窗口\",\"batch has no window; listed\":\"批量无窗口，仅列摘要\",\"window id not in frame; listed\":\"窗口不在帧内，仅列摘要\",\"escape: status\":\"自检：状态同步 → 吸收为摘要\",\"escape: task — delegate (no self-exec tool yet)\":\"自检：任务型 → 委派（尚无自执工具）\",\"deferred from UI\":\"你在界面上延后\",\"recent user action contradicted autonomous handling\":\"你最近的动作与此前自主处理相反\",\"observe: would hold (not applied)\":\"观察：本会暂缓（未生效）\",\"N:1 merge\":\"N:1 合并\",\"learned window promotion\":\"学习：窗口提升\",\"learned cutJ resurface (pull-now after absorb)\":\"学习：吸收后才拉到现在\",\"learned cutJ demotion (glance instead of now)\":\"学习：改为速览而非现在\"};var cm={prepare_context:\"准备上下文\",self_heal:\"自愈放行\",reject_pseudo:\"打回伪注意力\",low_risk_decide:\"低风险自决\",bounded_act:\"有界代行\"};var em={task:\"任务型：先走执行阶梯\",decision:\"低优先级决策：先查依据\",verification:\"要求人验证但未声明 oracle\",analysis:\"长文本无依据\",status:\"状态同步：可吸收为摘要\",attribution:\"错误无根因\",boundary:\"不可逆但未声明作用域\"};function part(x){x=String(x||\"\").trim();if(m[x])return m[x];var mm;mm=/^policy (P-ATTN-\\d+) not confirmed: present for human$/.exec(x);if(mm)return \"策略 \"+mm[1]+\" 未在帧中确认，交你判断\";mm=/^autonomy below ([a-z_]+): present for human$/.exec(x);if(mm)return \"自主等级不足，未获授权「\"+(cm[mm[1]]||mm[1])+\"」，交你判断\";mm=/^calibration hold \\((.+?)\\): present for human$/.exec(x);if(mm)return \"校准暂缓（\"+mm[1]+\"），交你判断\";mm=/^calibration hold \\((.+?)\\)(?:: (.+))?$/.exec(x);if(mm)return \"校准暂缓（\"+mm[1]+\"）\"+(mm[2]?\"：\"+part(mm[2]):\"\");mm=/^(?:now-form )?missed its window on (.+)$/.exec(x);if(mm)return \"已错过窗口（\"+mm[1]+\"）\";mm=/^escape: (.+)$/.exec(x);if(mm)return \"自检：\"+mm[1].split(\",\").map(function(t){t=t.trim();return em[t]||t}).join(\"；\");mm=/^escape guard: (.+)$/.exec(x);if(mm)return \"自检守卫：\"+(mm[1]===\"irreversible\"?\"不可逆，转人处理\":mm[1]);return x}var raw=String(s).trim();if(!raw)return \"\";return raw.split(\" | \").map(part).join(\" · \")}",
    ' var recent=document.getElementById("recent");recent.textContent="";',
    ' (status.recent||[]).forEach(function(r){var row=el("div");row.appendChild(el("span",r.kind,"k"));if(r.kind==="request_received"){var zz=uiRequestTitleText({request:{summary:r.summary}},false);var ee=uiRequestTitleText({request:{summary:r.summary}},true);row.appendChild(uiBi("span",zz,ee))}else{row.appendChild(el("span",r.summary||""))}recent.appendChild(row)});',
    " function emptyList(target){var e=el(\"div\",undefined,\"empty\");var st=el(\"strong\");uiBiSet(st,\"当前窗没有需要你处理的事项\",\"There is no current window item needing you.\");e.appendChild(st);var hz=\"\",he=\"\";if(!healthy){hz=\"daemon 没跑：pnpm attention start（hooks + 调度 + UI 一个进程）\";he=\"daemon not running: pnpm attention start (hooks + scheduler + UI in one process)\"}else if((f.received||0)===0){hz=\"daemon 在跑；还没有请求，等待源 hooks\";he=\"daemon running; no requests yet, waiting for source hooks\"}else{hz=\"daemon 在跑；窗口外：等窗口 \"+((gUp||[]).length)+\" · 错过窗口 \"+((gMs||[]).length)+\" · Hozo 暂缓 \"+((gPz||[]).length);he=\"daemon running; outside window: Waiting for a window \"+((gUp||[]).length)+\" · Window missed \"+((gMs||[]).length)+\" · Paused by Hozo \"+((gPz||[]).length)}var hd=el(\"div\");uiBiSet(hd,hz,he);e.appendChild(hd);if(((gUp||[]).length+(gMs||[]).length+(gPz||[]).length+(gDf||[]).length+(gDg||[]).length+(gHnd||[]).length+(gCl||[]).length)>0){var go=el(\"button\",undefined,\"secondary\");uiBiSet(go,\"查看窗口外 →\",\"View outside window →\");go.id=\"emptyGoOutside\";go.onclick=function(){setView(\"hozo\")};e.appendChild(go)}if(fr&&fr.nextWindow){var nw=el(\"div\");uiBiSet(nw,(fr.nextWindow.active?\"当前投入窗口：\":\"下一投入窗口：\")+fr.nextWindow.label+\" · \"+fr.nextWindow.id,(fr.nextWindow.active?\"Current focus window: \":\"Next focus window: \")+uiRelLabel(fr.nextWindow.label)+\" · \"+fr.nextWindow.id);e.appendChild(nw)}target.appendChild(e)}",
    "function sourceDetails(item){var q=item.request||{id:item.id};var det=el(\"details\",undefined,\"qdetail\");var sm=el(\"summary\");uiBiSet(sm,\"来源原文/路由依据\",\"Source & routing basis\");det.appendChild(sm);var sz=q.summary!=null?String(q.summary):\"\";if(sz){var sl=el(\"div\",undefined,\"source-note\");uiBiSet(sl,\"来源原文\",\"Source summary\");det.appendChild(sl);det.appendChild(el(\"pre\",sz,\"source-raw\"))}if(item.bridge){var bl=el(\"div\",undefined,\"source-note\");uiBiSet(bl,\"路由依据\",\"Routing basis\");det.appendChild(bl);det.appendChild(el(\"pre\",item.bridge,\"bridge\"))}var payload={source:q.source,sourceId:q.id,receivedAt:q.receivedAt,class:q.class,priority:q.priority,kind:q.kind,deadline:q.deadline,irreversible:q.irreversible,provenance:q.provenance,evidenceRefs:q.evidenceRefs,rootCause:q.rootCause,scope:q.scope,oracle:q.oracle,grounds:q.grounds,lastResolution:item.lastResolution};var rd=el(\"details\",undefined,\"raw-json\");var rs=el(\"summary\");uiBiSet(rs,\"原始字段 JSON\",\"Raw fields JSON\");rd.appendChild(rs);rd.appendChild(el(\"pre\",JSON.stringify(payload,null,2),\"sourcejson\"));det.appendChild(rd);return det}",
    ' function isQuestionPending(item){var pa=item&&item.pendingAction;return !!(pa&&pa.capability==="dsh.question"&&Array.isArray(pa.questions));}',
    " function pendingButtons(item,target){if(isQuestionPending(item)){var __qn=el(\"span\",undefined,\"note\");uiBiSet(__qn,\"DSH 提问 — 请在「接下来」回答\",\"DSH question — answer it under Up next\");target.appendChild(__qn);return true}var opts=(item.pendingAction&&item.pendingAction.options)||[];if(!opts.length)return false;opts.forEach(function(o){var b=el(\"button\",o.label,\"primary\");b.onclick=function(){resolveItem(item.id,o.verb,b)};target.appendChild(b)});return true}",
    ' function renderQuestionForm(item,body){',
    '  var pa=item.pendingAction;var form=el("form",undefined,"qform");form.setAttribute("aria-label","DSH question");form.setAttribute("data-qid",String(item.id));',
    '  var fields=[];',
    '  pa.questions.forEach(function(q,qi){',
    '   var box=el("fieldset",undefined,"qfield");var legend=el("legend",undefined,"qlegend");',
    '   if(q.header){legend.appendChild(el("span",q.header,"qhead"))}',
    '   legend.appendChild(el("span",q.question,"qtext"));box.appendChild(legend);',
    '   if(q.detail){box.appendChild(el("div",q.detail,"qdetailtext"))}',
    '   var opts=Array.isArray(q.options)?q.options:[];var multi=q.multiSelect===true;var qscope=String(item.id).replace(/[^a-zA-Z0-9_-]/g,"_");var name="hozo-q-"+qscope+"-"+qi;',
    '   var group=[];',
    '   opts.forEach(function(o,oi){',
    '    var lab=el("label",undefined,"qoption");var inp=el("input");inp.type=multi?"checkbox":"radio";inp.name=name;inp.value=o.label;inp.id=name+"-"+oi;lab.setAttribute("for",inp.id);',
    '    lab.appendChild(inp);var tx=el("span",undefined,"qopttext");tx.appendChild(el("span",o.label,"qoptlabel"));if(o.description){tx.appendChild(el("span",o.description,"qoptdesc"))}lab.appendChild(tx);box.appendChild(lab);group.push(inp);',
    '   });',
    "   box.appendChild(uiBi(\"div\",opts.length?\"其他 / 自定义回答（可选）\":\"回答\",opts.length?\"Other / custom answer (optional)\":\"Answer\",\"qclabel\"));",
    "   var custom=el(\"textarea\");custom.className=\"qcustom\";custom.rows=1;var phZh=opts.length?\"选择其他内容或输入自定义回答\":\"输入回答\";var phEn=opts.length?\"Choose another option or type a custom answer\":\"Type your answer\";var arZh=(q.header?q.header+\" — \":\"\")+q.question+(opts.length?\" — 其他 / 自定义回答\":\" — 回答\");var arEn=(q.header?q.header+\" — \":\"\")+q.question+(opts.length?\" — Other / custom answer\":\" — Answer\");custom.placeholder=uiEn()?phEn:phZh;custom.setAttribute(\"aria-label\",uiEn()?arEn:arZh);custom.setAttribute(\"data-bi-ph-zh\",phZh);custom.setAttribute(\"data-bi-ph-en\",phEn);custom.setAttribute(\"data-bi-aria-zh\",arZh);custom.setAttribute(\"data-bi-aria-en\",arEn);",
    '   if(!multi&&opts.length){custom.oninput=function(){if(custom.value.trim()){group.forEach(function(r){r.checked=false})}};group.forEach(function(r){r.addEventListener("change",function(){if(r.checked)custom.value=""})})}',
    '   box.appendChild(custom);form.appendChild(box);fields.push({q:q,custom:custom,group:group});',
    '  });',
    '  var err=el("div",undefined,"qerror");err.setAttribute("role","alert");err.hidden=true;form.appendChild(err);',
    "  var submit=el(\"button\",undefined);uiBiSet(submit,\"提交回答\",\"Submit answer\");submit.type=\"submit\";form.appendChild(submit);",
    '  form.onsubmit=function(ev){',
    '   ev.preventDefault();',
    '   var answers=[];',
    '   for(var i=0;i<fields.length;i++){',
    '    var f=fields[i];var picked=[];f.group.forEach(function(c){if(c.checked)picked.push(c.value)});var customText=f.custom.value.trim();',
    '    if(!f.q.multiSelect&&customText)picked=[];',
    "    if(!picked.length&&!customText){err.hidden=false;err.textContent=uiT(\"请回答每个问题：\",\"Please answer every question: \")+(f.q.header||f.q.question);f.custom.setAttribute(\"aria-invalid\",\"true\");f.custom.focus();return}",
    '    f.custom.removeAttribute("aria-invalid");var a={id:f.q.id,selected:picked};if(customText)a.custom=customText;answers.push(a);',
    '   }',
    '   submit.disabled=true;err.hidden=true;',
    '   var token=document.querySelector("meta[name=hozo-token]").content;',
    "   fetch(\"/api/resolution\",{method:\"POST\",headers:{\"content-type\":\"application/json\",\"x-hozo-token\":token},body:JSON.stringify({requestId:item.id,answers:answers})}).then(function(r){return r.json().catch(function(){return {}}).then(function(j){if(!r.ok)throw new Error(uiErrorText(j,\"HTTP \"+r.status));return j})}).then(function(j){return load(true).then(function(){notice(uiT(\"已提交回答\",\"Answer submitted\")+(j&&j.requestId?(uiEn()?\" : \":\"：\")+j.requestId:\"\"),6000,\"ok\")})}).catch(function(e){submit.disabled=false;err.hidden=false;err.textContent=uiT(\"提交回答失败：\",\"Failed to submit answer: \")+String((e&&e.message)||e)});",
    '  };',
    '  body.appendChild(form);',
    ' }',
    "function preparedLead(s){var a=String(s||\"\").split(/\\r?\\n/);for(var i=0;i<a.length;i++){if(a[i].trim())return a[i].trim()}return \"\"}",
    "function preparedRest(s){var a=String(s||\"\").split(/\\r?\\n/),out=[],gone=false;for(var i=0;i<a.length;i++){if(!gone){if(a[i].trim())gone=true;continue}out.push(a[i])}return out.join(\"\\n\").trim()}",
    "function uiResultLabel(item,en){var x=(item&&item.resultLabel)||\"\";if(!en)return x||\"已办\";var m={\"已办\":\"Handled\",\"已代行\":\"Acted for you\",\"已代决\":\"Auto-decided\",\"已打回\":\"Returned\",\"已拒绝\":\"Rejected\",\"已吸收\":\"Absorbed\"};return m[x]||x||\"Handled\"}",
    "function uiAgeAgo(h,en){var a=uiAgeText(h);if(!a)return \"\";return en?(a+\" ago\"):(a+\" 前\")}",
    "function isDshTurnEnd(item){var r=(item&&item.request)||{};var sr=r.sourceRef||{};if(r.source!==\"dsh\"||!sr||typeof sr.sessionId!==\"string\"||!sr.sessionId)return false;return (typeof sr.turn===\"number\"&&isFinite(sr.turn))||String((item&&item.id)||\"\").indexOf(\":turn_end:\")>=0}",
    "var __dshReplyDrafts={};",
    "function dshReplyStatusText(dr){var st=dr&&dr.state;if(st===\"submitted\")return uiT(\"已提交 — 等待 DSH 插件领取\",\"Submitted — waiting for the DSH plugin\");if(st===\"accepted\")return uiT(\"DSH 已接受 — 等待它处理完成\",\"DSH accepted — waiting for the turn result\");if(st===\"completed\")return uiT(\"DSH 已回复（已完成）\",\"DSH replied (completed)\");if(st===\"failed\")return uiT(\"DSH 回复失败\",\"DSH reply failed\")+(dr.errorCode?\" · \"+dr.errorCode:\"\")+(dr.error?\" · \"+dr.error:\"\");if(st===\"timeout\"){if(dr.errorCode===\"completion_timeout\")return uiT(\"未确认 — DSH 已接受，但没收到本轮完成回执；请到 DSH 查看，不要用同一 requestId 重试\",\"Unconfirmed — DSH accepted but no completed-turn receipt; check DSH, do not retry the same requestId\");return uiT(\"未确认 — DSH 未确认收到；可用同一 requestId 重试\",\"Unconfirmed — DSH did not acknowledge; retrying with the same requestId is safe\")}return \"\"}",
    "function dshReplyPost(item,text,btn,err,replyId){var tv=String(text||\"\").trim();if(!tv){if(err){err.hidden=false;err.textContent=uiT(\"请先写下要发送给 DSH 的内容\",\"Write the message to send to DSH first\")}return}if(Array.from(tv).length>4000){if(err){err.hidden=false;err.textContent=uiT(\"内容过长（最多 4000 字符）\",\"Too long (max 4000 characters)\")}return}if(btn){if(btn.disabled||btn.getAttribute(\"aria-busy\")===\"true\")return;btn.disabled=true;btn.setAttribute(\"aria-busy\",\"true\")}if(err)err.hidden=true;var body={requestId:item.id,text:tv,sessionId:((item.request&&item.request.sourceRef)||{}).sessionId};if(replyId)body.replyId=replyId;var token=document.querySelector(\"meta[name=hozo-token]\").content;fetch(\"/api/dsh/reply\",{method:\"POST\",headers:{\"content-type\":\"application/json\",\"x-hozo-token\":token},body:JSON.stringify(body)}).then(function(r){return r.json().catch(function(){return {}}).then(function(j){if(!r.ok)throw new Error(uiErrorText(j,\"HTTP \"+r.status));return j})}).then(function(j){delete __dshReplyDrafts[item.id];notice(uiT(\"已提交 — 等待 DSH 接受\",\"Submitted — waiting for DSH to accept\"),5000,\"ok\");return load(true)}).catch(function(e){if(btn){btn.disabled=false;btn.removeAttribute(\"aria-busy\")}var msg=uiT(\"回复 DSH 失败：\",\"Reply to DSH failed: \")+String((e&&e.message)||e);if(err){err.hidden=false;err.textContent=msg}else notice(msg,9000,\"error\")})}",
    "function renderDshReply(item,body){var dr=item&&item.dshReply;var box=el(\"div\",undefined,\"dshreply\");box.setAttribute(\"data-dsh-reply-for\",String(item.id));if(dr){var stn=el(\"div\",undefined,\"note dshreply-state\");stn.setAttribute(\"role\",\"status\");stn.setAttribute(\"data-dsh-reply-state\",String(dr.state||\"\"));stn.textContent=dshReplyStatusText(dr);box.appendChild(stn);if(dr.state===\"completed\"||dr.state===\"submitted\"||dr.state===\"accepted\"){body.appendChild(box);return}var canRetry=(dr.state===\"timeout\"&&dr.errorCode===\"ack_timeout\")||(dr.state===\"failed\"&&String(dr.errorCode||\"\").indexOf(\"turn_\")!==0);if(!canRetry){body.appendChild(box);return}var rb=el(\"button\",undefined,\"primary\");uiBiSet(rb,\"用同一 requestId 重试\",\"Retry with the same requestId\");rb.type=\"button\";rb.setAttribute(\"data-dsh-reply-retry\",String(dr.replyId||\"\"));rb.onclick=function(){dshReplyPost(item,dr.text,rb,null,dr.replyId)};box.appendChild(rb);body.appendChild(box);return}var ta=el(\"textarea\",undefined,\"dshreply-input\");ta.rows=2;ta.placeholder=uiT(\"给这个 DSH 会话回一条指令…\",\"Reply to this DSH session…\");ta.setAttribute(\"aria-label\",uiT(\"回复 DSH 的内容\",\"Reply text for DSH\"));ta.setAttribute(\"data-dsh-reply-input\",String(item.id));ta.value=Object.prototype.hasOwnProperty.call(__dshReplyDrafts,item.id)?String(__dshReplyDrafts[item.id]||\"\"):\"\";ta.oninput=function(){__dshReplyDrafts[item.id]=ta.value};box.appendChild(ta);var err=el(\"div\",undefined,\"qerror\");err.hidden=true;err.setAttribute(\"role\",\"alert\");box.appendChild(err);var row=el(\"div\",undefined,\"actions\");var btn=el(\"button\",undefined,\"primary\");btn.type=\"button\";uiBiSet(btn,\"处理 / 回复 DSH\",\"Handle / Reply to DSH\");btn.setAttribute(\"data-dsh-reply-submit\",String(item.id));btn.onclick=function(){dshReplyPost(item,ta.value,btn,err,null)};row.appendChild(btn);box.appendChild(row);body.appendChild(box)}",
    "function isClaudeStop(item){var r=(item&&item.request)||{};var sr=r.sourceRef||{};if(r.source!==\"claude\"||!sr||typeof sr.sessionId!==\"string\"||!sr.cwd)return false;if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(sr.sessionId))return false;if(sr.hookEventName)return sr.hookEventName===\"Stop\";return sr.origin===\"transcript-end-turn\"}",
    "function claudeReplyRunnerAvailable(){var s=window.__hozoStatus||{};return s.claudeReplyAvailable===true}",
    "var __claudeReplyDrafts={};",
    "function claudeReplyStatusText(dr){var st=dr&&dr.state;if(st===\"submitting\")return uiT(\"已提交 — 正在检查 Claude 会话并启动 CLI\",\"Submitted — checking the Claude session and starting the CLI\");if(st===\"running\")return uiT(\"Claude 处理中 — 等待本轮完成\",\"Claude is working — waiting for this turn\");if(st===\"succeeded\")return uiT(\"Claude 已回复（已完成）\",\"Claude replied (succeeded)\");if(st===\"failed\")return uiT(\"Claude 回复失败\",\"Claude reply failed\")+(dr.errorCode?\" · \"+dr.errorCode:\"\")+(dr.error?\" · \"+dr.error:\"\");if(st===\"unconfirmed\")return uiT(\"未确认 — 可能已发送，不要重复发送\",\"Unconfirmed — may have been sent; do not resend\")+(dr.errorCode?\" · \"+dr.errorCode:\"\")+(dr.error?\" · \"+dr.error:\"\");return \"\"}",
    "function claudeReplyPost(item,text,btn,err,replyId){var tv=String(text||\"\").trim();if(!tv){if(err){err.hidden=false;err.textContent=uiT(\"请先写下要发送给 Claude 的内容\",\"Write the message to send to Claude first\")}return}if(btn){if(btn.disabled||btn.getAttribute(\"aria-busy\")===\"true\")return;btn.disabled=true;btn.setAttribute(\"aria-busy\",\"true\")}if(err)err.hidden=true;var body={requestId:item.id,text:tv,sessionId:((item.request&&item.request.sourceRef)||{}).sessionId};if(replyId)body.replyId=replyId;var token=document.querySelector(\"meta[name=hozo-token]\").content;fetch(\"/api/claude/reply\",{method:\"POST\",headers:{\"content-type\":\"application/json\",\"x-hozo-token\":token},body:JSON.stringify(body)}).then(function(r){return r.json().catch(function(){return {}}).then(function(j){if(!r.ok)throw new Error(uiErrorText(j,\"HTTP \"+r.status));return j})}).then(function(j){delete __claudeReplyDrafts[item.id];notice(uiT(\"已提交 — 等待 Claude 处理\",\"Submitted — waiting for Claude\"),5000,\"ok\");return load(true)}).catch(function(e){if(btn){btn.disabled=false;btn.removeAttribute(\"aria-busy\")}var msg=uiT(\"回复 Claude 失败：\",\"Reply to Claude failed: \")+String((e&&e.message)||e);if(err){err.hidden=false;err.textContent=msg}else notice(msg,9000,\"error\")})}",
    "function renderClaudeReply(item,body){\n  var dr=item&&item.claudeReply;\n  var available=claudeReplyRunnerAvailable();\n  var box=el(\"div\",undefined,\"claudereply dshreply\");\n  box.setAttribute(\"data-claude-reply-for\",String(item.id));\n  if(item&&item.claudeReplyStaleForSession===true){\n    var staleWarn=el(\"div\",undefined,\"note claude-reply-stale\");\n    staleWarn.setAttribute(\"data-claude-reply-stale\",\"true\");\n    uiBiSet(staleWarn,\"注意：这是该会话较早的 Stop。发送会续到该 Claude 会话的当前状态（不是当时的快照）。\",\"Note: this is an older Stop for this session. Sending resumes the session's current state, not a snapshot from then.\");\n    box.appendChild(staleWarn);\n  }\n  if(dr){\n    var stn=el(\"div\",undefined,\"note dshreply-state claudereply-state\");\n    stn.setAttribute(\"role\",\"status\");\n    stn.setAttribute(\"data-claude-reply-state\",String(dr.state||\"\"));\n    stn.textContent=claudeReplyStatusText(dr);\n    box.appendChild(stn);\n    if(dr.retryable===true&&available){\n      var rb=el(\"button\",undefined,\"primary\");\n      uiBiSet(rb,\"重试（上次未发送）\",\"Retry (not sent last time)\");\n      rb.type=\"button\";\n      rb.setAttribute(\"data-claude-reply-retry\",String(dr.replyId||\"\"));\n      rb.onclick=function(){claudeReplyPost(item,dr.text,rb,null,dr.replyId)};\n      box.appendChild(rb);\n    }\n    body.appendChild(box);\n    return;\n  }\n  if(!available){\n    var na=el(\"div\",undefined,\"note claude-reply-unavailable\");\n    na.setAttribute(\"data-claude-reply-unavailable\",\"true\");\n    uiBiSet(na,\"Claude CLI 回复当前不可用：需要由 pnpm attention start 或已安装的 Hozo 应用启动（独立 attention ui 不运行 runner）。\",\"Claude CLI reply is unavailable here: it needs pnpm attention start or the installed Hozo app (standalone attention ui has no runner).\");\n    box.appendChild(na);\n    body.appendChild(box);\n    return;\n  }\n  var note=el(\"div\",undefined,\"note\");\n  uiBiSet(note,\"会通过 Claude CLI 把回复发到同一会话；若该会话还在终端/后台运行，Hozo 会拒绝并提示先退出。\",\"This resumes the same Claude session through the Claude CLI; if it is still open in a terminal or background, Hozo refuses and asks you to exit it first.\");\n  box.appendChild(note);\n  var ta=el(\"textarea\",undefined,\"dshreply-input claudereply-input\");\n  ta.rows=2;\n  ta.placeholder=uiT(\"给这个 Claude 会话回一条指令…\",\"Reply to this Claude session…\");\n  ta.setAttribute(\"aria-label\",uiT(\"回复 Claude 的内容\",\"Reply text for Claude\"));\n  ta.setAttribute(\"data-claude-reply-input\",String(item.id));\n  ta.value=Object.prototype.hasOwnProperty.call(__claudeReplyDrafts,item.id)?String(__claudeReplyDrafts[item.id]||\"\"):\"\";\n  ta.oninput=function(){__claudeReplyDrafts[item.id]=ta.value};\n  box.appendChild(ta);\n  var err=el(\"div\",undefined,\"qerror\");err.hidden=true;err.setAttribute(\"role\",\"alert\");box.appendChild(err);\n  var row=el(\"div\",undefined,\"actions\");\n  var btn=el(\"button\",undefined,\"primary\");btn.type=\"button\";\n  uiBiSet(btn,\"处理 / 回复 Claude\",\"Handle / Reply to Claude\");\n  btn.setAttribute(\"data-claude-reply-submit\",String(item.id));\n  btn.onclick=function(){claudeReplyPost(item,ta.value,btn,err,null)};\n  row.appendChild(btn);box.appendChild(row);body.appendChild(box);\n}",
    "function renderCard(item,target){",
    "  var card=el(\"div\",undefined,\"card\");",
    "  var head=el(\"div\",undefined,\"card-head\");",
    "  var pv=(item.prepared&&item.prepared.content)?String(item.prepared.content):\"\";",
    "  var lead=pv?preparedLead(pv):\"\";",
    "  head.appendChild(uiBi(\"div\",lead||uiRequestTitleText(item,false),lead||uiRequestTitleText(item,true),\"card-title\"));",
    "  if(item.request){var metaNode=el(\"div\",undefined,\"meta\");uiBiSet(metaNode,uiItemMeta(item,false),uiItemMeta(item,true));head.appendChild(metaNode)}",
    "  card.appendChild(head);",
    "  var body=el(\"div\",undefined,\"card-body\");",
    "  var dshTurnEnd=isDshTurnEnd(item);var claudeStop=isClaudeStop(item);if(dshTurnEnd)renderDshReply(item,body);if(claudeStop)renderClaudeReply(item,body);",
    "  var qpend=isQuestionPending(item);",
    "  var popts=(item.pendingAction&&item.pendingAction.options)||[];",
    "  if(qpend){renderQuestionForm(item,body)}",
    "  else if(popts.length){var prow=el(\"div\",undefined,\"actions\");popts.forEach(function(o){var b=el(\"button\",o.label,\"primary\");b.onclick=function(){resolveItem(item.id,o.verb,b)};prow.appendChild(b)});body.appendChild(prow)}",
    "  var editBox=null;",
    "  if(pv){",
    "    var pb=el(\"div\",undefined,\"prepared-block\");",
    "    pb.appendChild(el(\"div\",uiT(\"预备结论\",\"Prepared conclusion\"),\"prepared-eyebrow\"));",
    "    var rest=preparedRest(pv);",
    "    if(rest)pb.appendChild(el(\"pre\",rest,\"prepared-content\"));",
    "    body.appendChild(pb);",
    "    var pe=el(\"details\",undefined,\"prepared-edit-box\");",
    "    pe.appendChild(el(\"summary\",uiT(\"编辑预备内容\",\"Edit prepared content\")));",
    "    editBox=el(\"textarea\",undefined,\"prepared-edit\");editBox.rows=6;editBox.value=pv;editBox.setAttribute(\"aria-label\",uiT(\"可编辑预备内容\",\"Editable prepared content\"));editBox.setAttribute(\"data-i18n-aria\",\"Editable prepared content\");",
    "    pe.appendChild(editBox);body.appendChild(pe);",
    "  }",
    "  var sec=el(\"div\",undefined,\"card-secondary\");",
    "  var jr=item.distinction&&item.distinction.judge&&item.distinction.judge.rationale?String(item.distinction.judge.rationale).trim():\"\";",
    "  if(jr){var jl=el(\"div\",undefined,\"note judge-rationale\");uiBiSet(jl,\"判断理由：\"+jr,\"Judge rationale: \"+jr);sec.appendChild(jl)}",
    "  if(item.cutNote)sec.appendChild(el(\"div\",item.cutNote,\"note\"));",
    "  if(item.lastResolution){var lr=item.lastResolution;var lrz=\"上次处理：\"+lr.status+(lr.receipt&&lr.receipt.outcome?\" · \"+lr.receipt.outcome:\"\")+(lr.error?\" · \"+lr.error:\"\");var lre=\"Last outcome: \"+lr.status+(lr.receipt&&lr.receipt.outcome?\" · \"+lr.receipt.outcome:\"\")+(lr.error?\" · \"+lr.error:\"\");var lrnode=el(\"div\",undefined,\"note\");uiBiSet(lrnode,lrz,lre);sec.appendChild(lrnode)}",
    "  if(item.prepared&&item.prepared.pack){var pk=item.prepared.pack;var pkz=\"【Pack】\"+pk.goalId+\" · \"+pk.state+\" · changed \"+pk.changed+\" · open \"+pk.open;var pke=\"Pack · \"+pk.goalId+\" · \"+pk.state+\" · changed \"+pk.changed+\" · open \"+pk.open;var pkn=el(\"div\",undefined,\"note\");uiBiSet(pkn,pkz,pke);sec.appendChild(pkn)}",
    "  if(item.prepared&&item.prepared.transform){var tf=item.prepared.transform;var tw=(tf.withheld||[]).length?\" · withheld=\"+(tf.withheld||[]).join(\" · \"):\"\";var tz=\"【transform】\"+tf.kind+tw;var te=\"Transform: \"+tf.kind+tw;var tn=el(\"div\",undefined,\"note\");uiBiSet(tn,tz,te);sec.appendChild(tn)}",
    "  if(sec.childNodes.length)body.appendChild(sec);",
    "  var un=unavailableNote(item);if(un)body.appendChild(un);",
    "  var row=el(\"div\",undefined,\"actions\");",
    "  var undo=undoPullButton(item);if(undo)row.appendChild(undo);",
    "  var nx=item.prepared&&item.prepared.transform&&item.prepared.transform.disclosure&&item.prepared.transform.disclosure.next;",
    "  if(nx){var ex=el(\"button\",nx===\"detail\"?\"展开细节\":\"展开摘要\",\"secondary\");ex.onclick=function(){runAction({path:\"/api/disclose\",body:{id:item.id,level:nx},button:ex,errorPrefix:uiT(\"展开失败：\",\"Expand failed: \"),success:function(j){return j.idempotent?uiT(\"已展开，未重复操作\",\"Already expanded; not changed again\"):(nx===\"detail\"?uiT(\"已展开细节\",\"Detail expanded\"):uiT(\"已展开摘要\",\"Summary expanded\"))}})};row.appendChild(ex)}",
    "  if(!qpend&&!popts.length){",
    "   var defer=el(\"button\",\"Defer\",\"secondary\");defer.onclick=function(){var reason=prompt(uiT(\"延后原因\",\"Defer reason\"),\"\");if(reason===null)return;runAction({path:\"/api/defer\",body:{id:item.id,reason:reason,until:(status.frame&&status.frame.nextWindow?status.frame.nextWindow.start:undefined)},button:defer,errorPrefix:uiT(\"延后失败：\",\"Defer failed: \"),success:function(j){return j.idempotent?uiT(\"该请求已延后，未重复记录\",\"Already deferred; not recorded again\"):uiT(\"已延后\",\"Deferred\")}})};",
    "   var ign=el(\"button\",\"忽略\",\"secondary\");ign.onclick=function(){runAction({path:\"/api/ignore\",body:{id:item.id},button:ign,errorPrefix:uiT(\"忽略失败：\",\"Ignore failed: \"),success:function(j){return j.idempotent?uiT(\"该请求已忽略，未重复记录\",\"Already ignored; not recorded again\"):uiT(\"已忽略\",\"Ignored\")}})};",
    "   var trace=el(\"button\",\"Trace\",\"secondary\");trace.type=\"button\";trace.setAttribute(\"aria-expanded\",\"false\");trace.onclick=function(){showTrace(item.id,body,trace)};",
    "   var actBtn=el(\"button\",undefined,\"primary\");uiBiSet(actBtn,\"收下（仅本地）\",\"Acknowledge (local only)\");actBtn.title=uiT(\"只在本地记账，不会发送给来源\",\"Only recorded locally; nothing is sent to the source\");actBtn.setAttribute(\"data-i18n-title\",\"Only recorded locally; nothing is sent to the source\");actBtn.type=\"button\";actBtn.onclick=function(){actItem(item.id,actBtn,editBox?editBox.value:undefined)};",
    "   row.appendChild(trace);row.appendChild(defer);row.appendChild(ign);if(!dshTurnEnd&&!claudeStop)row.appendChild(actBtn);",
    "  }",
    "  if(row.childNodes.length)body.appendChild(row);",
    "  body.appendChild(sourceDetails(item));",
    "  card.appendChild(body);target.appendChild(card);",
    "}",
    "function appendReplySlot(item,row){\n  var d=isDshTurnEnd(item),c=isClaudeStop(item);\n  if(!d&&!c)return false;\n  if(c&&!item.claudeReply&&!claudeReplyRunnerAvailable())return false;\n  var det=el(\"details\",undefined,\"rowreply\");\n  det.setAttribute(\"data-reply-source\",d?\"dsh\":\"claude\");\n  var sum=el(\"summary\");\n  if(d){\n    var st=item.dshReply?String(item.dshReply.state||\"\"):\"\";\n    uiBiSet(sum,\"处理 / 回复 DSH\"+(st?\" · \"+st:\"\"),\"Handle / Reply to DSH\"+(st?\" · \"+st:\"\"));\n  }else{\n    var st2=item.claudeReply?String(item.claudeReply.state||\"\"):\"\";\n    var stale=item.claudeReplyStaleForSession===true;\n    uiBiSet(sum,\"处理 / 回复 Claude\"+(st2?\" · \"+st2:\"\")+(stale?\" · 旧卡（续到当前会话）\":\"\"),\"Handle / Reply to Claude\"+(st2?\" · \"+st2:\"\")+(stale?\" · older card (resumes current session)\":\"\"));\n  }\n  det.appendChild(sum);\n  var box=el(\"div\",undefined,\"rowreply-body\");\n  if(d)renderDshReply(item,box);else renderClaudeReply(item,box);\n  det.appendChild(box);row.appendChild(det);return true;\n}",
    " function renderGlanceRow(item,target){var row=el(\"div\",undefined,\"qrow\");var main=el(\"div\",undefined,\"qmain\");main.appendChild(uiTitleBi(\"div\",item,\"qtitle\"));main.appendChild(uiBi(\"div\",\"速览 · \"+uiItemMeta(item,false),\"Glance · \"+uiItemMeta(item,true),\"qmeta\"));var un=unavailableNote(item);if(un)main.appendChild(un);row.appendChild(main);var acts=el(\"div\",undefined,\"qactions\");pendingButtons(item,acts);addUndoPull(item,acts);row.appendChild(acts);row.appendChild(sourceDetails(item));appendReplySlot(item,row);target.appendChild(row)}",
    "function pullNowButton(item){var b=el(\"button\",\"Pull now\",\"secondary\");b.type=\"button\";b.onclick=function(){runAction({path:\"/api/pull-now\",body:{id:item.id},button:b,errorPrefix:uiT(\"拉到现在失败：\",\"Pull now failed: \"),success:function(j){return j.idempotent?uiT(\"已拉到现在，未重复操作\",\"Already pulled to now; not changed again\"):uiT(\"已拉到现在\",\"Pulled to now\")}})};return b}",
    "function resurfaceButton(item){var b=el(\"button\",\"Resurface\",\"secondary\");b.type=\"button\";b.onclick=function(){runAction({path:\"/api/resurface\",body:{id:item.id},button:b,errorPrefix:uiT(\"重新浮现失败：\",\"Resurface failed: \"),success:function(j){return j.idempotent?uiT(\"已重新浮现，未重复操作\",\"Already resurfaced; not changed again\"):uiT(\"已重新浮现\",\"Resurfaced\")}})};return b}",
    "function emptyGroup(target,text){var x=el(\"div\",undefined,\"empty\");x.textContent=text;target.appendChild(x)}",
    "function uiAgeText(hours){if(hours==null||!isFinite(hours))return \"\";var h=Number(hours);return h<1?Math.max(0,Math.round(h*60))+\"m\":Math.round(h)+\"h\"}",
    "function renderUpcomingRow(item,target){var row=el(\"div\",undefined,\"qrow\");var main=el(\"div\",undefined,\"qmain\");main.appendChild(uiTitleBi(\"div\",item,\"qtitle\"));var a=item.allocation||{};var when=item.whenLabel||\"\";var dest=a.form===\"batch\"?\"速览\":\"接下来\";var destE=a.form===\"batch\"?\"Glance\":\"Up next\";var meta=when?(\"约 \"+when+\" 出现 → \"+dest):\"暂无可用的下一窗口（不会自动出现）\";var metaE=when?(\"around \"+uiRelLabel(when)+\" → \"+destE):\"No upcoming window is available. It will not appear automatically.\";main.appendChild(uiBi(\"div\",meta,metaE,\"qmeta\"));var un=unavailableNote(item);if(un)main.appendChild(un);row.appendChild(main);var acts=el(\"div\",undefined,\"qactions\");var hadPending=pendingButtons(item,acts);var hadUndo=addUndoPull(item,acts);if(!hadPending&&!hadUndo)acts.appendChild(pullNowButton(item));row.appendChild(acts);row.appendChild(sourceDetails(item));appendReplySlot(item,row);target.appendChild(row)}",
    "function renderMissedRow(item,target){var row=el(\"div\",undefined,\"qrow\");var main=el(\"div\",undefined,\"qmain\");main.appendChild(uiTitleBi(\"div\",item,\"qtitle\"));var bz=[\"错过窗口\"],be=[\"Window missed\"];if(item.missedWindowLabel){bz.push(item.missedWindowLabel+\" 已结束\");be.push(uiRelLabel(item.missedWindowLabel)+\" ended\")}if(item.wasShown){bz.push(\"曾放到你面前\");be.push(\"was shown to you\")}main.appendChild(uiBi(\"div\",bz.join(\" · \"),be.join(\" · \"),\"qmeta\"));var un=unavailableNote(item);if(un)main.appendChild(un);row.appendChild(main);var acts=el(\"div\",undefined,\"qactions\");var hadPending=pendingButtons(item,acts);var hadUndo=addUndoPull(item,acts);if(!hadPending&&!hadUndo)acts.appendChild(pullNowButton(item));row.appendChild(acts);row.appendChild(sourceDetails(item));appendReplySlot(item,row);target.appendChild(row)}",
    "function renderPausedRow(item,target){var row=el(\"div\",undefined,\"qrow\");var main=el(\"div\",undefined,\"qmain\");main.appendChild(uiTitleBi(\"div\",item,\"qtitle\"));var bz=[\"Hozo 暂缓\"],be=[\"Paused by Hozo\"];if(item.reason){bz.push(uiReason(item.reason));be.push(item.reason)}bz.push(\"未排窗口\");be.push(\"no window\");if(item.ageHours!=null){bz.push(uiAgeText(item.ageHours)+\" 前\");be.push(uiAgeText(item.ageHours)+\" ago\")}main.appendChild(uiBi(\"div\",bz.join(\" · \"),be.join(\" · \"),\"qmeta\"));var un=unavailableNote(item);if(un)main.appendChild(un);row.appendChild(main);var acts=el(\"div\",undefined,\"qactions\");var hadPending=pendingButtons(item,acts);if(!hadPending)acts.appendChild(resurfaceButton(item));row.appendChild(acts);row.appendChild(sourceDetails(item));appendReplySlot(item,row);target.appendChild(row)}",
    "function renderDeferredRow(item,target){var row=el(\"div\",undefined,\"qrow\");var main=el(\"div\",undefined,\"qmain\");main.appendChild(uiTitleBi(\"div\",item,\"qtitle\"));var bz=[\"你延后的\"],be=[\"Deferred by you\"];var rr=item.deferReason||item.reason;if(rr){bz.push(uiReason(rr));be.push(rr)}if(item.ageHours!=null){bz.push(uiAgeText(item.ageHours)+\" 前\");be.push(uiAgeText(item.ageHours)+\" ago\")}main.appendChild(uiBi(\"div\",bz.join(\" · \"),be.join(\" · \"),\"qmeta\"));var un=unavailableNote(item);if(un)main.appendChild(un);row.appendChild(main);var acts=el(\"div\",undefined,\"qactions\");var hadPending=pendingButtons(item,acts);if(!hadPending)acts.appendChild(resurfaceButton(item));row.appendChild(acts);row.appendChild(sourceDetails(item));appendReplySlot(item,row);target.appendChild(row)}",
    "function renderDigestRow(item,target){var row=el(\"div\",undefined,\"qrow\");var main=el(\"div\",undefined,\"qmain\");main.appendChild(uiTitleBi(\"div\",item,\"qtitle\"));var a=item.allocation||{};var bz=[\"只读摘要\"],be=[\"Read-only digest\"];if(a.reason){bz.push(uiReason(a.reason));be.push(a.reason)}if(a.reason===\"matches outOfScope\"){bz.push(\"按 Frame.outOfScope\");be.push(\"by Frame.outOfScope\")}main.appendChild(uiBi(\"div\",bz.join(\" · \"),be.join(\" · \"),\"qmeta\"));var un=unavailableNote(item);if(un)main.appendChild(un);row.appendChild(main);var acts=el(\"div\",undefined,\"qactions\");var hadPending=pendingButtons(item,acts);var hadUndo=addUndoPull(item,acts);if(!hadPending&&!hadUndo)acts.appendChild(pullNowButton(item));row.appendChild(acts);row.appendChild(sourceDetails(item));appendReplySlot(item,row);target.appendChild(row)}",
    "function renderHandledRow(item,target){var hr=el(\"div\",undefined,\"qrow\");var hm=el(\"div\",undefined,\"qmain\");hm.appendChild(uiTitleBi(\"div\",item,\"qtitle\"));var hz=uiResultLabel(item,false),he=uiResultLabel(item,true);if(item.reason){hz+=\" · \"+uiReason(item.reason);he+=\" · \"+item.reason}var lr=item.lastResolution;if(lr&&lr.receipt&&lr.receipt.outcome){hz+=\" · 回执 \"+lr.receipt.outcome;he+=\" · receipt \"+lr.receipt.outcome}hm.appendChild(uiBi(\"div\",hz,he,\"qmeta\"));hr.appendChild(hm);var hacts=el(\"div\",undefined,\"qactions\");if(pendingButtons(item,hacts)){hr.appendChild(hacts)}hr.appendChild(sourceDetails(item));appendReplySlot(item,hr);target.appendChild(hr)}",
    "function renderClosedRow(item,target){var hr=el(\"div\",undefined,\"qrow\");var hm=el(\"div\",undefined,\"qmain\");hm.appendChild(uiTitleBi(\"div\",item,\"qtitle\"));var z=\"已结束\",e=\"Closed\";if(item.closedKind===\"ignored\"){z=\"已忽略\";e=\"Ignored\"}else if(item.closedKind===\"resolved\"){var lr=item.lastResolution||{};z=\"你已处理\"+(lr.verb?\" · \"+lr.verb:\"\")+(lr.receipt&&lr.receipt.outcome?\" · \"+lr.receipt.outcome:\"\");e=\"Handled by you\"+(lr.verb?\" · \"+lr.verb:\"\")+(lr.receipt&&lr.receipt.outcome?\" · \"+lr.receipt.outcome:\"\")}else if(item.closedKind===\"acted\"){z=\"已处理（旧记录）\";e=\"Handled (legacy)\"}else if(item.closedKind===\"legacy-delivered\"){z=\"已交付（旧记录）\";e=\"Delivered (legacy)\"}else if(item.closedKind===\"legacy-absorbed\"){z=\"已吸收（旧记录 · 无授权明细）\";e=\"Absorbed (legacy · no authorization detail)\"}if(item.reason){z+=\" · \"+uiReason(item.reason);e+=\" · \"+item.reason}hm.appendChild(uiBi(\"div\",z,e,\"qmeta\"));hr.appendChild(hm);hr.appendChild(sourceDetails(item));appendReplySlot(item,hr);target.appendChild(hr)}",
    "function renderRepairRow(item,target){var row=el(\"div\",undefined,\"qrow\");var main=el(\"div\",undefined,\"qmain\");main.appendChild(uiTitleBi(\"div\",item,\"qtitle\"));var R={\"missing-allocation\":\"收到请求但尚未归类\",\"missing-request\":\"找不到对应请求\",\"invalid-allocation\":\"处置字段无效\",\"invalid-window-date\":\"窗口日期无效\",\"invalid-cut\":\"缺少或过期的判定记录 (cut)\",\"unknown-delivery-state\":\"交付状态无法判定\",\"non-accept-surfaced\":\"非接受的请求却被标为已浮现\"};var RE={\"missing-allocation\":\"received but not yet classified\",\"missing-request\":\"request record not found\",\"invalid-allocation\":\"invalid disposition fields\",\"invalid-window-date\":\"invalid window date\",\"invalid-cut\":\"missing or stale decision cut\",\"unknown-delivery-state\":\"delivery state unknown\",\"non-accept-surfaced\":\"non-accepted request marked surfaced\"};var rr=item.repairReason||\"\";main.appendChild(uiBi(\"div\",\"待检查 · \"+(R[rr]||rr||\"记录不完整\"),\"Needs check · \"+(RE[rr]||rr||\"incomplete record\"),\"qmeta\"));row.appendChild(main);row.appendChild(sourceDetails(item));appendReplySlot(item,row);target.appendChild(row)}",
    "var __qformCur=captureQformState();",
    "var todayList=document.getElementById(\"todayList\"),glanceList=document.getElementById(\"glanceList\"),upcomingList=document.getElementById(\"upcomingList\"),missedList=document.getElementById(\"missedList\"),pausedList=document.getElementById(\"pausedList\"),deferredList=document.getElementById(\"deferredList\"),digestList=document.getElementById(\"digestList\"),handledList=document.getElementById(\"handledList\"),closedList=document.getElementById(\"closedList\"),repairList=document.getElementById(\"repairList\");[todayList,glanceList,upcomingList,missedList,pausedList,deferredList,digestList,handledList,closedList,repairList].forEach(function(x){if(x)x.textContent=\"\"});",
    "var sg={};(inbox.surface&&inbox.surface.groups||[]).forEach(function(g){sg[g.id]=g.items||[]});",
    "var iqx=inbox.items||[],iqg=sg.glance||inbox.glance||[],gUp=sg.upcoming||[],gMs=sg.missed||[],gPz=sg.pausedByHozo||[],gDf=sg.deferredByUser||[],gDg=sg.digest||[],gHnd=sg.handled||[],gCl=sg.closed||[],gRp=sg.needsRepair||[];",
    "var iqd=sg.focus||inbox.deep||iqx;var ipd=iqd.filter(function(x){return !!x.pendingAction});var ipo=iqd.filter(function(x){return !x.pendingAction}).slice(0,Math.max(0,3-ipd.length));var iqshow=ipd.concat(ipo);if(!iqshow.length){emptyList(todayList)}else{iqshow.forEach(function(item){renderCard(item,todayList)})}",
    "if(glanceList){if(iqg.length){listWindow(\"glance\",glanceList,iqg,renderGlanceRow)}else{var ge=el(\"div\",undefined,\"empty\");ge.textContent=\"—\";glanceList.appendChild(ge)}}",
    "if(upcomingList){if(gUp.length){listWindow(\"upcoming\",upcomingList,gUp,renderUpcomingRow)}else emptyGroup(upcomingList,\"没有等窗口的请求。\")}",
    "if(missedList){if(gMs.length){listWindow(\"missed\",missedList,gMs,renderMissedRow)}else emptyGroup(missedList,\"没有错过窗口的请求。\")}",
    "if(pausedList){if(gPz.length){listWindow(\"paused\",pausedList,gPz,renderPausedRow)}else emptyGroup(pausedList,\"Hozo 没有暂缓任何请求。\")}",
    "if(deferredList){if(gDf.length){listWindow(\"deferred\",deferredList,gDf,renderDeferredRow)}else emptyGroup(deferredList,\"你没有延后的请求。\")}",
    "if(digestList){if(gDg.length){listWindow(\"digest\",digestList,gDg,renderDigestRow)}else emptyGroup(digestList,\"没有只读摘要。\")}",
    "if(handledList){if(gHnd.length){listWindow(\"handled\",handledList,gHnd,renderHandledRow)}else emptyGroup(handledList,\"Hozo 还没有处理记录。\")}",
    "if(closedList){if(gCl.length){listWindow(\"closed\",closedList,gCl,renderClosedRow)}else emptyGroup(closedList,\"没有已结束的记录。\")}",
    "var repairPanel=document.getElementById(\"repairPanel\");if(repairPanel)repairPanel.hidden=!gRp.length;if(gRp.length&&repairList){listWindow(\"repair\",repairList,gRp,renderRepairRow)}",
    "function gc(id,label,n){var h=document.getElementById(id);if(h)h.textContent=label+(n?\" · \"+n:\"\")}var ftn=iqshow.length===iqd.length?iqshow.length:(\"已显示 \"+iqshow.length+\" / 共 \"+iqd.length);gc(\"focusTitle\",\"Up next\",ftn);var ftx=document.getElementById(\"focusTitle\");if(ftx){var ftt=iqshow.length<iqd.length?(\"显示 \"+iqshow.length+\" / 共 \"+iqd.length+\" 条焦点：待决全部显示，非待决最多补足 3 张\"):\"\";ftx.title=ftt;ftx.setAttribute(\"data-i18n-title\",ftt)}gc(\"glanceTitle\",\"Glance\",iqg.length);gc(\"upcomingTitle\",\"Waiting for a window\",gUp.length);gc(\"missedTitle\",\"Window missed\",gMs.length);gc(\"pausedTitle\",\"Paused by Hozo\",gPz.length);gc(\"deferredTitle\",\"Deferred by you\",gDf.length);gc(\"digestTitle\",\"Read-only digest\",gDg.length);gc(\"handledTitle\",\"Handled by Hozo\",gHnd.length);gc(\"closedTitle\",\"Closed\",gCl.length);gc(\"repairTitle\",\"Needs check\",gRp.length);",
    "var nsi=document.getElementById(\"nowSearch\"),nsr=document.getElementById(\"nowSearchResults\");if(nsr)nsr.textContent=\"\";if(nsi)nsi.oninput=function(){var q=String(nsi.value||\"\").trim().toLowerCase();if(nsr)nsr.textContent=\"\";if(!q||!nsr)return;var cand=(inbox.items||[]).concat(gUp).concat(gMs).concat(gDg);cand.filter(function(it){return String(it.id).toLowerCase().indexOf(q)>=0||(String((it.request&&it.request.summary)||\"\")+\" \"+uiRequestTitleText(it,true)).toLowerCase().indexOf(q)>=0}).slice(0,20).forEach(function(it){var r=el(\"div\",undefined,\"qrow\");var m=el(\"div\",undefined,\"qmain\");m.appendChild(uiTitleBi(\"div\",it,\"qtitle\"));m.appendChild(el(\"div\",uiT(\"窗口外\",\"Outside window\")+\" · \"+uiDeliveryKind((it.deliveryState&&it.deliveryState.kind)||\"pending\"),\"qmeta\"));r.appendChild(m);var b=el(\"button\",\"Pull now\",\"secondary\");b.onclick=function(){runAction({path:\"/api/pull-now\",body:{id:it.id},button:b,errorPrefix:uiT(\"拉到现在失败：\",\"Pull now failed: \"),success:function(j){return j.idempotent?uiT(\"已拉到现在，未重复操作\",\"Already pulled to now; not changed again\"):uiT(\"已拉到现在\",\"Pulled to now\")}})};r.appendChild(b);r.appendChild(sourceDetails(it));nsr.appendChild(r)})};",
    " renderAutonomyResult(__autonomyData,__autonomyErr);",
    ' if(currentView==="observability"&&typeof window.loadObservability==="function"){await window.loadObservability();}',
    " settleSettingsValues(__settingsCur);if(window.__hozoModelSyncs)window.__hozoModelSyncs.forEach(function(f){try{f()}catch(e){}});",
    ' applyQformState(__qformCur);',
    ' updateStamp();',
    ' applyLang();',
    ' restoreFocusState(__focusCur);',
    '}',
    "var __hozoLoadBusy=false,__hozoReloadQueued=false,__hozoReloadQueuedSkip=false,__hozoContentSig=null,__hozoLastTick=null;",
    "async function load(silent,allowSkip){if(__hozoLoadBusy){if(!__hozoReloadQueued){__hozoReloadQueued=true;__hozoReloadQueuedSkip=allowSkip===true}else if(allowSkip!==true)__hozoReloadQueuedSkip=false;return}__hozoLoadBusy=true;try{await loadInner(silent===true,allowSkip===true)}finally{__hozoLoadBusy=false;if(__hozoReloadQueued){__hozoReloadQueued=false;var __sk=__hozoReloadQueuedSkip;__hozoReloadQueuedSkip=false;setTimeout(function(){load(true,__sk).catch(function(){})},0)}}}",
    'async function refreshHeader(){try{var r=await fetch("/api/status");if(!r.ok)return;var s=await r.json();var sc2=(s.surface&&s.surface.counts)||{};var me=document.getElementById("metrics");if(me)me.textContent=uiMetricsText(s);var dot=document.getElementById("dot");if(dot)dot.className=(s.health&&s.health.healthy)?"dot on":"dot"}catch(e){}}',    ' document.getElementById("refresh").onclick=function(){load()};',
    " document.getElementById(\"diag\").onclick=async function(){var token=document.querySelector(\"meta[name=hozo-token]\").content;var r=await fetch(\"/api/diagnostics\",{headers:{\"x-hozo-token\":token}});if(!r.ok){var dt=\"\";try{dt=await r.text()}catch(e){}notice(uiT(\"下载诊断失败：\",\"Download diagnostics failed: \")+uiErrorText(dt,\"HTTP \"+r.status),9000,\"error\");return}var t=await r.text();var a=document.createElement(\"a\");a.href=URL.createObjectURL(new Blob([t],{type:\"text/plain\"}));a.download=\"hozo-diagnostics.txt\";a.click();URL.revokeObjectURL(a.href);notice(uiT(\"诊断已下载\",\"Diagnostics downloaded\"),5000,\"ok\")};",
    " document.getElementById(\"report\").onclick=async function(){var token=document.querySelector(\"meta[name=hozo-token]\").content;var r=await fetch(\"/api/report?days=7\",{headers:{\"x-hozo-token\":token}});if(!r.ok){var rt=\"\";try{rt=await r.text()}catch(e){}notice(uiT(\"下载报告失败：\",\"Download report failed: \")+uiErrorText(rt,\"HTTP \"+r.status),9000,\"error\");return}var t=await r.text();var a=document.createElement(\"a\");a.href=URL.createObjectURL(new Blob([t],{type:\"text/plain\"}));a.download=\"hozo-report-7d.txt\";a.click();URL.revokeObjectURL(a.href);notice(uiT(\"7 天报告已下载\",\"7-day report downloaded\"),5000,\"ok\")};",
    ' loadLearning();',
    "function setLearningError(text){var e=document.getElementById(\"learningError\");if(!e)return;if(!text){e.hidden=true;e.textContent=\"\";return}e.hidden=false;e.textContent=text}",
    "function setAutonomyError(text){var e=document.getElementById(\"autonomyError\");if(!e)return;if(!text){e.hidden=true;e.textContent=\"\";return}e.hidden=false;e.textContent=text}",
    "function uiLearningTarget(t,en){if(en)return t===\"window\"?\"Window\":t===\"cutJ\"?\"Display threshold\":(t||\"Not recorded\");return t===\"window\"?\"窗口\":t===\"cutJ\"?\"显示门槛\":(t||\"未记录\")}",
    "function uiLearningType(t,en){var m=en?{should_show:\"Should show\",should_not_show:\"Should not show\",wrong_form:\"Wrong form\",wrong_time:\"Wrong timing\",wrong_merge:\"Wrong merge\",other:\"Other\"}:{should_show:\"应该显示\",should_not_show:\"不应显示\",wrong_form:\"形式不合适\",wrong_time:\"时机不合适\",wrong_merge:\"合并不合适\",other:\"其他\"};return m[t]||t||(en?\"Not recorded\":\"未记录\")}",
    "function uiLearningAppliedTarget(p,en){var t=p&&p.target;if(t===\"window\"||t===\"cutJ\")return uiLearningTarget(t,en);var pid=String((p&&p.proposalId)||\"\");if(pid.indexOf(\"proposal:window:\")===0)return uiLearningTarget(\"window\",en);if(pid.indexOf(\"proposal:cutJ:\")===0)return uiLearningTarget(\"cutJ\",en);return en?\"Not recorded\":\"未记录\"}",
    "function uiLearningAppliedType(p,en){if(p&&p.cutType)return uiLearningType(p.cutType,en);var mm=String((p&&p.proposalId)||\"\").match(/^proposal:(?:window|cutJ):([^:]+):/);if(mm&&mm[1])return uiLearningType(mm[1],en);if(p&&p.type)return uiLearningType(p.type,en);if(p&&p.target===\"window\")return en?\"Window rule\":\"窗口规则\";if(p&&p.target===\"cutJ\")return uiLearningTarget(\"cutJ\",en);return en?\"Not recorded\":\"未记录\"}",
    "function uiLearningStatus(p,en){if(p&&p.revokedAt)return (en?\"Revoked \":\"已撤销 \")+p.revokedAt;var et=Date.parse((p&&p.expiresAt)||\"\");if(!Number.isFinite(et))return en?\"No expiry\":\"未设到期\";if(et<=Date.now())return en?\"Expired\":\"已过期\";return en?\"Active\":\"生效中\"}",
    "function uiOutcomeKind(k,en){var m=en?{delivered:\"Delivered\",acted:\"Acted\",ignore:\"Ignored\",unpull:\"Undo pull\",defer:\"Deferred\",resurface:\"Resurfaced\",pull_now:\"Pulled to now\"}:{delivered:\"已交付\",acted:\"已处理\",ignore:\"忽略\",unpull:\"撤销拉取\",defer:\"延后\",resurface:\"重新浮现\",pull_now:\"拉到现在\"};return m[k]||k||\"?\"}",
    "function uiCounterEvidence(c,en){var s=String(c||\"\").replace(/^counterEvidence:/,\"\");var m=en?{window_promotion_followed_by_unpull:\"Window promotion then undo pull\",window_promotion_followed_by_defer:\"Window promotion then defer\",window_promotion_followed_by_ignore:\"Window promotion then ignore\",should_show_promotion_followed_by_ignore:\"Should-show promotion then ignore\",should_not_show_demotion_followed_by_pull_now:\"Should-not-show demotion then pull-now\"}:{window_promotion_followed_by_unpull:\"窗口提升后又被撤销拉取\",window_promotion_followed_by_defer:\"窗口提升后又被延后\",window_promotion_followed_by_ignore:\"窗口提升后又被忽略\",should_show_promotion_followed_by_ignore:\"应显示提升后又被忽略\",should_not_show_demotion_followed_by_pull_now:\"不应显示降级后又被拉到现在\"};return m[s]||s}",
    "function uiOutcomeSummary(list,en){var counts={};(list||[]).forEach(function(o){var k=o.kind||\"?\";counts[k]=(counts[k]||0)+1});var ks=Object.keys(counts);if(!ks.length)return en?\"No outcomes yet\":\"尚无结果\";return ks.map(function(k){return uiOutcomeKind(k,en)+\" ×\"+counts[k]}).join(\" · \")}",
    "function uiCounterSummary(list,en){if(!(list||[]).length)return en?\"No counter-evidence\":\"无反证\";return list.map(function(c){return (c.at?c.at+\" · \":\"\")+uiCounterEvidence(c.classification||c.outcome,en)}).join(\"；\")}",
    "async function postLearning(path,body){var token=document.querySelector(\"meta[name=hozo-token]\").content;return fetch(path,{method:\"POST\",headers:{\"content-type\":\"application/json\",\"x-hozo-token\":token},body:JSON.stringify(body)})}",
    "function learningUsageRow(p){",
    " var row=el(\"div\",undefined,\"qrow learning-row\");var main=el(\"div\",undefined,\"qmain\");",
    " main.appendChild(el(\"div\",p.optimizationId,\"qtitle\"));",
    " main.appendChild(uiBi(\"div\",\"目标：\"+uiLearningAppliedTarget(p)+\" · 类型：\"+uiLearningAppliedType(p)+\" · 来源：\"+uiSourceLabel(p.source||\"?\")+\" · 使用 \"+p.uses+\" 次\",\"Target: \"+uiLearningAppliedTarget(p,true)+\" · Type: \"+uiLearningAppliedType(p,true)+\" · Source: \"+uiSourceLabel(p.source||\"?\",true)+\" · Used \"+p.uses+\" times\",\"qmeta\"));",
    " main.appendChild(uiBi(\"div\",\"到期：\"+(p.expiresAt||\"—\")+\" · \"+uiLearningStatus(p),\"Expires: \"+(p.expiresAt||\"—\")+\" · \"+uiLearningStatus(p,true),\"learning-kv\"));",
    " main.appendChild(uiBi(\"div\",\"结果：\"+uiOutcomeSummary(p.outcomes),\"Outcomes: \"+uiOutcomeSummary(p.outcomes,true),\"learning-kv\"));",
    " main.appendChild(uiBi(\"div\",\"反证：\"+uiCounterSummary(p.counterEvidence),\"Counter-evidence: \"+uiCounterSummary(p.counterEvidence,true),\"learning-kv\"));",
    " row.appendChild(main);",
    " var acts=el(\"div\",undefined,\"qactions\");",
    " if(!p.revokedAt){",
    "  var vb=el(\"button\",\"Verify\",\"secondary\");",
    "  vb.onclick=async function(){",
    "   if(vb.disabled)return;",
    "   if(!confirm(uiT(\"验证学习优化 \"+p.optimizationId+\" 的效果？\",\"Verify the effect of learning optimization \"+p.optimizationId+\"?\")))return;",
    "   vb.disabled=true;vb.setAttribute(\"aria-busy\",\"true\");",
    "   try{",
    "    var rr=await postLearning(\"/api/learning/verify\",{id:p.optimizationId,confirm:true});",
    "    var jj={};try{jj=await rr.json()}catch(e){}",
    "    if(!rr.ok){setLearningError(jj.error||uiT(\"验证失败 HTTP \"+rr.status,\"Verify failed: HTTP \"+rr.status));return}",
    "    setLearningError(\"\");notice(uiT(\"已验证 \",\"Verified \")+jj.id,6000,\"ok\");await loadLearning();",
    "   }catch(e){setLearningError(uiT(\"验证失败：\",\"Verify failed: \")+((e&&e.message)||e))}",
    "   finally{vb.disabled=false;vb.removeAttribute(\"aria-busy\")}",
    "  };",
    "  acts.appendChild(vb);",
    "  var rb=el(\"button\",undefined,\"secondary\");uiBiSet(rb,\"撤销授权\",\"Revoke authorization\");",
    "  rb.onclick=async function(){",
    "   if(rb.disabled)return;",
    "   if(!confirm(uiT(\"撤销学习优化 \"+p.optimizationId+\"？之后的分配将不再应用它。\",\"Revoke learning optimization \"+p.optimizationId+\"? Future allocations will no longer apply it.\")))return;",
    "   rb.disabled=true;rb.setAttribute(\"aria-busy\",\"true\");",
    "   try{",
    "    var rr=await postLearning(\"/api/learning/revoke\",{id:p.optimizationId,confirm:true});",
    "    var jj={};try{jj=await rr.json()}catch(e){}",
    "    if(!rr.ok){setLearningError(jj.error||uiT(\"撤销失败 HTTP \"+rr.status,\"Revoke failed: HTTP \"+rr.status));return}",
    "    setLearningError(\"\");notice(uiT(\"已撤销 \",\"Revoked \")+p.optimizationId,6000,\"ok\");await loadLearning();await load(true);",
    "   }catch(e){setLearningError(uiT(\"撤销失败：\",\"Revoke failed: \")+((e&&e.message)||e))}",
    "   finally{rb.disabled=false;rb.removeAttribute(\"aria-busy\")}",
    "  };",
    "  acts.appendChild(rb);",
    " }else{acts.appendChild(uiBi(\"span\",\"已撤销\",\"Revoked\",\"muted\"))}",
    " row.appendChild(acts);return row;",
    "}",
    "async function loadLearning(){",
    " var box=document.getElementById(\"learningList\");if(!box)return;var ubox=document.getElementById(\"learningUsage\");",
    " setLearningError(\"\");box.textContent=\"\";if(ubox)ubox.textContent=\"\";",
    " box.appendChild(el(\"div\",\"正在加载学习数据…\",\"muted\"));",
    ' if(ubox)ubox.appendChild(el("div","正在加载学习数据…","muted"));',
    " try{",
    "  var r=await fetch(\"/api/learning\");",
    "  if(!r.ok){var t=\"\";try{t=await r.text()}catch(e){};throw new Error(t||(\"HTTP \"+r.status))}",
    "  var j=await r.json();box.textContent=\"\";if(ubox)ubox.textContent=\"\";",
    "  var ps=j.proposals||[];",
    "  if(!ps.length)box.appendChild(el(\"div\",\"暂无学习提案\",\"muted\"));",
    "  listWindow(\"learning-proposals\",box,ps,function(p,target){",
    "   var row=el(\"div\",undefined,\"qrow\");var main=el(\"div\",undefined,\"qmain\");",
    "   main.appendChild(uiBi(\"div\",p.id+\" · \"+uiLearningTarget(p.target)+\" · 出现 \"+p.count+\" 次\",p.id+\" · \"+uiLearningTarget(p.target,true)+\" · seen \"+p.count+\" times\",\"qtitle\"));",
    "   main.appendChild(uiBi(\"div\",\"类型：\"+uiLearningType(p.type)+\" · 来源：\"+((p.sources||[]).map(uiSourceLabel).join(\" / \")||\"—\")+\" · 信号：\"+((p.signals||[]).join(\", \")||\"—\")+\" · origin=\"+(p.origin||\"legacy\")+(p.scope?(\" · scope=\"+(p.scope.class||\"*\")+\"/\"+(p.scope.kind||\"*\")):\"\"),\"Type: \"+uiLearningType(p.type,true)+\" · Source: \"+((p.sources||[]).map(function(x){return uiSourceLabel(x,true)}).join(\" / \")||\"—\")+\" · Signals: \"+((p.signals||[]).join(\", \")||\"—\")+\" · origin=\"+(p.origin||\"legacy\")+(p.scope?(\" · scope=\"+(p.scope.class||\"*\")+\"/\"+(p.scope.kind||\"*\")):\"\"),\"qmeta\"));",
    "   main.appendChild(el(\"div\",p.suggestedChange,\"learning-kv\"));row.appendChild(main);",
    "   var acts=el(\"div\",undefined,\"qactions\");",
    "   var oneSrc=(p.sources||[]).length===1&&!!p.sources[0];",
    "   var badSig=(p.signals||[]).some(function(s){return s===\"defer\"||s===\"unpull\"});",
    "   var can=oneSrc&&!badSig&&(p.target===\"window\"||(p.target===\"cutJ\"&&(p.type===\"should_show\"&&(p.signals||[]).indexOf(\"pull_now\")>=0||p.type===\"should_not_show\"&&(p.signals||[]).indexOf(\"ignore\")>=0)));",
    "   if(can){",
    "    var b=el(\"button\",\"Apply\");",
    "    b.onclick=async function(){",
    "     if(b.disabled)return;",
    "     if(!confirm(uiT(\"应用学习提案 \"+p.id+\"？这会创建可验证、会到期的优化基线。\",\"Apply learning proposal \"+p.id+\"? This creates a verifiable, expiring optimization baseline.\")))return;",
    "     b.disabled=true;b.setAttribute(\"aria-busy\",\"true\");",
    "     try{",
    "      var rr=await postLearning(\"/api/learning/optimize\",{proposalId:p.id,confirm:true});",
    "      var jj={};try{jj=await rr.json()}catch(e){}",
    "      if(!rr.ok){setLearningError(jj.error||uiT(\"应用失败 HTTP \"+rr.status,\"Apply failed: HTTP \"+rr.status));return}",
    "      var vid=document.getElementById(\"learningVerifyId\");if(vid)vid.value=jj.id;",
    "      notice(uiT(\"已创建优化基线 \"+jj.id+\"；可在「已应用的学习」中验证或撤销\",\"Created optimization baseline \"+jj.id+\"; verify or revoke it under Applied learning\"),6000,\"ok\");await loadLearning();",
    "     }catch(e){setLearningError(uiT(\"应用失败：\",\"Apply failed: \")+((e&&e.message)||e))}",
    "     finally{b.disabled=false;b.removeAttribute(\"aria-busy\")}",
    "    };",
    "    acts.appendChild(b);",
    "   }else{acts.appendChild(uiBi(\"span\",\"不满足应用条件（单一来源、无 defer/unpull，且信号匹配）\",\"Apply conditions not met (single source, no defer/unpull, matching signal)\",\"note\"))}",
    "   row.appendChild(acts);target.appendChild(row);",
    "  },0,function(){return loadLearning()});",
    "  var us=j.useSummary||[];",
    "  if(ubox){if(!us.length)ubox.appendChild(el(\"div\",\"暂无已应用的学习优化\",\"muted\"));else listWindow(\"learning-usage\",ubox,us,function(p,target){target.appendChild(learningUsageRow(p))},0,function(){return loadLearning()})}",
    " }catch(e){box.textContent=\"\";if(ubox)ubox.textContent=\"\";setLearningError(uiT(\"加载学习失败：\",\"Failed to load learning: \")+((e&&e.message)||e))}",
    "try{applyLang()}catch(e){}",
    "}",
    "var AUTONOMY_LEVELS=[{name:\"级别 0 · 仅呈现\",desc:\"Hozo 只判断和呈现；不代你准备、决定或行动。\"},{name:\"级别 1 · 准备上下文\",desc:\"可为已接受的请求准备上下文。\"},{name:\"级别 2 · 低风险自决\",desc:\"可自愈放行、打回伪注意力、低风险吸收，并准备上下文。\"},{name:\"级别 3 · 有界代行\",desc:\"在明确逐项授权下执行有界动作；没有匹配授权时仍不代行。\"}];",
    "function autonomyInfo(level){return AUTONOMY_LEVELS[level]||AUTONOMY_LEVELS[0]}",
    "var AUTONOMY_LEVELS_EN=[\"Level 0 · Present only\",\"Level 1 · Prepare context\",\"Level 2 · Low-risk decisions\",\"Level 3 · Bounded action\"];",
    "function uiRate(v){var n=Number(v);return isFinite(n)?n.toFixed(2):\"?\"}",
    "function uiRegretSignalLabel(s){var m={pull_now:\"拉到现在\",unpull:\"撤销拉取\",defer:\"延后\",edited:\"编辑\",ignore:\"忽略\"};return m[s]?m[s]+\"（\"+s+\"）\":s}",
    "function uiRegretSignals(ev){var sig=(ev&&ev.regretSignals)||{};var ks=Object.keys(sig);if(!ks.length)return \"无\";return ks.map(function(k){return uiRegretSignalLabel(k)+\"×\"+sig[k]}).join(\" · \")}",
    "function uiAutonomyError(j,status,level){",
    " j=j||{};var code=j.code||\"\";",
    "",
    " if(code===\"autonomy-level-invalid\")return uiT(\"无法更新自主等级：等级无效（需 0–3）\",\"Cannot update autonomy level: invalid level (must be 0–3)\");",
    " if(code===\"autonomy-evidence-invalid\")return uiT(\"无法更新自主等级：自动证据无效\",\"Cannot update autonomy level: automatic evidence is invalid\");",
    " return uiT(\"无法更新自主等级（HTTP \"+status+\"）\",\"Cannot update autonomy level (HTTP \"+status+\")\");",
    "}",
    "async function postAutonomyChange(body,btn){",
    " if(btn&&btn.disabled)return false;",
    " if(btn){btn.disabled=true;btn.setAttribute(\"aria-busy\",\"true\")}",
    " try{",
    "  var token=document.querySelector(\"meta[name=hozo-token]\").content;",
    "  var r=await fetch(\"/api/autonomy\",{method:\"POST\",headers:{\"content-type\":\"application/json\",\"x-hozo-token\":token},body:JSON.stringify(body)});",
    "  var j={};try{j=await r.json()}catch(e){}",
    "  if(!r.ok){notice(\"\");setAutonomyError(uiAutonomyError(j,r.status,body.level));return false}",
    "  setAutonomyError(\"\");",
    "  await load(true);",
    "  var __cl=(j.configuredLevel!==undefined?j.configuredLevel:j.level);notice(j.attnReady===false?uiT(\"已保存配置等级 \"+__cl+\"，但 A_attn 未启用（生效等级 0）\",\"Saved configured level \"+__cl+\", but A_attn is disabled (effective level 0)\"):uiT(\"自主等级已更新为 \",\"Autonomy level updated to \")+__cl,6000,\"ok\");",
    "  return true;",
    " }catch(e){try{console.error(e)}catch(_){}notice(\"\");setAutonomyError(uiT(\"无法更新自主等级：请求失败，请重试。\",\"Cannot update autonomy level: request failed; please retry.\"));return false}",
    " finally{if(btn){btn.disabled=false;btn.removeAttribute(\"aria-busy\")}}",
    "}",
    "function renderAutonomy(a){",
    " var box=document.getElementById(\"autonomy\");if(!box)return;box.textContent=\"\";",
    " var __ready=a.attnReady!==false;var __cfg=(a.configuredLevel!==undefined?a.configuredLevel:a.level);",
    " var info=autonomyInfo(__cfg);var hero=el(\"div\",undefined,\"brief-hero\");",
    " hero.appendChild(el(\"div\",__ready?\"当前自主等级\":\"配置的自主等级（A_attn 未启用）\",\"brief-eyebrow\"));",
    " hero.appendChild(el(\"div\",info.name,\"brief-frame\"));",
    " hero.appendChild(el(\"div\",__ready?info.desc:\"模型未就绪：该等级暂不生效；不提供任何自主能力（不自动吸收/自愈/打回/代决/代行）。\",\"brief-note\"));",
    " if(!__ready){var __ar=uiReadiness(window.__hozoStatus||{modelReadiness:a.modelReadiness});var dis=el(\"div\",undefined,\"autonomy-evidence-line bad\");dis.id=\"autonomyDisabled\";dis.setAttribute(\"role\",\"status\");var __dt=el(\"div\");uiBiSet(__dt,\"A_attn 未启用 · 已就绪 \"+__ar.done+\" / \"+__ar.total,\"A_attn disabled · \"+__ar.done+\" / \"+__ar.total+\" ready\");dis.appendChild(__dt);var __dc=el(\"div\",undefined,\"readiness-chips\");__ar.stages.forEach(function(st){var __nm=st.key===\"judge\"?\"Judge\":\"Prepare\";__dc.appendChild(uiBi(\"span\",__nm+\" \"+uiReadinessChipText(st,false),__nm+\" \"+uiReadinessChipText(st,true),\"readiness-chip \"+(st.ready?\"ok\":\"warn\")))});dis.appendChild(__dc);dis.appendChild(uiBi(\"div\",\"Hozo 需要两个可用的真实模型；模型未就绪时该等级不生效，所有请求直接交给你。\",\"Hozo needs two usable real models; while a model stage is not ready this level has no effect and every request comes straight to you.\"));var __db=el(\"button\",undefined,\"primary\");__db.type=\"button\";uiBiSet(__db,\"配置模型 →\",\"Set up models →\");__db.id=\"autonomyConfigureModels\";__db.onclick=uiOpenModelSettings;dis.appendChild(__db);hero.appendChild(dis);}",
    " if(a.legacyDefault)hero.appendChild(el(\"div\",\"尚未设置：默认级别 3（最高；有界代行仍需显式逐项授权）。\",\"note\"));",
    " if(a.grant&&a.grant.grantedAt){var gt=el(\"div\",undefined,\"muted\");uiBiSet(gt,\"授予时间：\"+a.grant.grantedAt,\"Granted at: \"+a.grant.grantedAt);hero.appendChild(gt);}",
    " var gn=a.grant&&a.grant.evidence?String(a.grant.evidence.note||\"\").trim():\"\";",
    " if(gn){var gnd=el(\"div\",undefined,\"muted\");uiBiSet(gnd,\"授权说明：\"+gn,\"Grant note: \"+gn);hero.appendChild(gnd)}",
    " if(a.grant&&a.grant.evidence&&a.grant.evidence.samples!==undefined){var gauto=el(\"div\",undefined,\"muted\");uiBiSet(gauto,\"授予时自动证据：样本 \"+a.grant.evidence.samples+\" · 后悔率 \"+uiRate(a.grant.evidence.regretRate)+\"（只读快照）\",\"Auto evidence at grant: samples \"+a.grant.evidence.samples+\" · regret rate \"+uiRate(a.grant.evidence.regretRate)+\" (read-only snapshot)\");hero.appendChild(gauto);}",
    " box.appendChild(hero);",
    " var ev=a.autoEvidence||{samples:0,regretRequests:0,regretRate:0,regretSignals:{}};",
    " var ebox=el(\"div\");ebox.id=\"autonomyEvidence\";ebox.className=\"autonomy-evidence\";",
    " ebox.appendChild(el(\"h3\",\"自动证据\"));",
    " ebox.appendChild(el(\"div\",\"来自 ledger · 只读（服务端自动派生，不能手填）：样本 = 不同 request_received 请求数；后悔率 = 有推断后悔的请求 / 样本（推断值，非确认后悔）\",\"note\"));",
    " var sline=el(\"div\",undefined,\"autonomy-evidence-line\");uiBiSet(sline,\"样本 \"+ev.samples+\" · 后悔率 \"+uiRate(ev.regretRate)+\"（\"+(ev.regretRequests||0)+\"/\"+ev.samples+\" 个请求有推断后悔）\",\"Samples \"+ev.samples+\" · regret rate \"+uiRate(ev.regretRate)+\" (\"+(ev.regretRequests||0)+\"/\"+ev.samples+\" requests with inferred regret)\");ebox.appendChild(sline);",
    " var rsig=el(\"div\",undefined,\"autonomy-evidence-line\");var sigRaw=(ev.regretSignals||{});uiBiSet(rsig,\"后悔信号：\"+uiRegretSignals(ev),\"Regret signals: \"+(Object.keys(sigRaw).length?Object.keys(sigRaw).map(function(k){return k+\"×\"+sigRaw[k]}).join(\" · \"):\"none\"));ebox.appendChild(rsig);",
    " var calib=a.calibration||{holds:[],brief:[]};",
    " if((calib.holds||[]).length){",
    "  ebox.appendChild(el(\"div\",calib.mode===\"hold\"?\"当前校准暂缓（由你的真实动作触发，带 TTL）\":\"校准候选（observe 观察，未生效；由你的真实动作触发，带 TTL）\",\"autonomy-evidence-line\"));",
    "  (calib.brief||[]).forEach(function(b){ebox.appendChild(el(\"div\",b,\"autonomy-evidence-line bad\"))});",
    "  ebox.appendChild(el(\"div\",calib.mode===\"hold\"?\"校准只收紧自主分支，不升级；可 ack/retire。\":\"observe 只记录 would-hold，不改变路由；可用 ack/retire。\",\"note\"));",
    " }else{",
    "  ebox.appendChild(el(\"div\",\"当前没有校准暂缓\",\"autonomy-evidence-line\"));",
    " }",
    " ebox.appendChild(el(\"div\",\"没有静态证据门槛：默认级别 3（最高），可向任一方向直接调整等级；自动证据仅作描述。\",\"note\"));",
    " box.appendChild(ebox);",
    " if(__cfg>0){",
    "  var revoke=el(\"button\",\"撤销全部授权（降为 0 级）\",\"secondary\");revoke.id=\"autonomyRevoke\";",
    "  revoke.onclick=async function(){if(revoke.disabled)return;if(!confirm(uiT(\"撤销所有自主授权并降到级别 0？此变更会写入帧和账本。\",\"Revoke all autonomy grants and drop to level 0? This change writes to the frame and ledger.\")))return;await postAutonomyChange({level:0},revoke)};",
    "  box.appendChild(revoke);",
    " }",
    " box.appendChild(el(\"h3\",\"能力状态\"));",
    " var capBox=el(\"div\");capBox.id=\"autonomyCapabilities\";",
    " (a.capabilityStatus||[]).forEach(function(c){",
    "  var row=el(\"div\",undefined,\"autonomy-row\");row.setAttribute(\"data-capability\",c.id);",
    "  row.appendChild(el(\"span\",c.label,\"badge\"));row.appendChild(el(\"span\",c.granted?\"已授权\":\"未授权\"));row.appendChild(el(\"span\",c.implemented?\"已实现\":\"未实现\"));var ue=el(\"span\");uiBiSet(ue,\"已用 \"+c.uses+\" 次\"+(c.lastUsedAt?\" · 最近 \"+c.lastUsedAt:\"\"),\"Used \"+c.uses+\" times\"+(c.lastUsedAt?\" · last \"+c.lastUsedAt:\"\"));row.appendChild(ue);",
    "  capBox.appendChild(row);",
    " });",
    " box.appendChild(capBox);",
    " if(a.grant&&Array.isArray(a.grant.actionGrants)&&a.grant.actionGrants.length){",
    "  box.appendChild(el(\"h3\",__ready?\"逐项动作授权\":\"逐项动作授权（A_attn 未启用，不生效）\"));",
    "  a.grant.actionGrants.forEach(function(g){var gr=el(\"div\",\"动作 \"+g.capability+\" / \"+g.verb+(g.toolNames&&g.toolNames.length?\" · 工具 \"+g.toolNames.join(\", \"):\"\"),\"autonomy-row\"+(__ready?\"\":\" inactive\"));if(!__ready){var gi=el(\"span\",undefined,\"badge\");uiBiSet(gi,\"未生效\",\"Inactive\");gr.appendChild(gi);}box.appendChild(gr)});",
    "  var rg=el(\"button\",\"撤销逐项授权\",\"secondary\");",
    "  rg.onclick=async function(){if(rg.disabled)return;if(!confirm(uiT(\"撤销全部逐项动作授权？\",\"Revoke all per-item action grants?\")))return;await postAutonomyChange({level:__cfg,actionGrants:[]},rg)};",
    "  box.appendChild(rg);",
    " }",
    " var form=el(\"div\",undefined,\"form\");",
    " var sel=el(\"select\");sel.id=\"autonomyLevel\";sel.setAttribute(\"aria-label\",uiT(\"目标自主等级\",\"Target autonomy level\"));sel.setAttribute(\"data-bi-aria-zh\",\"目标自主等级\");sel.setAttribute(\"data-bi-aria-en\",\"Target autonomy level\");",
    " [0,1,2,3].forEach(function(v){var o=el(\"option\",autonomyInfo(v).name);o.value=String(v);sel.appendChild(o)});",
    " sel.value=String(__cfg);",
    " var note=el(\"input\");note.id=\"autonomyNote\";note.placeholder=uiT(\"授权说明（可选，不是证据）\",\"Grant note (optional, not evidence)\");if(a.grant&&a.grant.evidence&&a.grant.evidence.note)note.value=a.grant.evidence.note;",
    " var save=el(\"button\",\"保存自主等级\");save.id=\"autonomySave\";",
    " save.onclick=async function(){",
    "  if(save.disabled)return;",
    "  var level=Number(sel.value);var noteText=note.value.trim();",
    "  var prevNote=String((a.grant&&a.grant.evidence&&a.grant.evidence.note)||\"\");",
    "  if(level===__cfg&&noteText===prevNote){setAutonomyError(uiT(\"请选择新的自主等级或填写说明。\",\"Choose a new autonomy level or add a note.\"));return}",
    "  if(!confirm(uiEn()?(\"Change autonomy level from \\\"\"+AUTONOMY_LEVELS_EN[__cfg]+\"\\\" to \\\"\"+AUTONOMY_LEVELS_EN[level]+\"\\\"? This change writes to the frame and ledger.\"):(\"将自主等级从「\"+autonomyInfo(__cfg).name+\"」改为「\"+autonomyInfo(level).name+\"」？此变更会写入帧和账本。\")))return;",
    "  var body={level:level};if(noteText)body.note=noteText;",
    "  await postAutonomyChange(body,save);",
    " };",
    " form.appendChild(field(\"目标等级\",sel));form.appendChild(field(\"授权说明\",note));form.appendChild(save);",
    " box.appendChild(el(\"h3\",\"调整自主等级\"));box.appendChild(form);",
    "}",
    "async function loadAutonomy(){",
    " var box=document.getElementById(\"autonomy\");if(!box)return;",
    " box.textContent=\"\";box.appendChild(el(\"div\",\"正在加载自主等级…\",\"muted\"));",
    " try{var token=document.querySelector(\"meta[name=hozo-token]\").content;var r=await fetch(\"/api/autonomy\",{headers:{\"x-hozo-token\":token}});if(!r.ok)throw new Error(\"HTTP \"+r.status);var a=await r.json();renderAutonomy(a);setAutonomyError(\"\")}",
    " catch(e){box.textContent=\"\";box.appendChild(el(\"div\",uiT(\"加载自主等级失败：\",\"Failed to load autonomy: \")+((e&&e.message)||e),\"qerror\"))}",
    "}",
    "function renderAutonomyResult(a,err){var box=document.getElementById(\"autonomy\");if(!box)return;box.textContent=\"\";if(err){box.appendChild(el(\"div\",uiT(\"加载自主等级失败：\",\"Failed to load autonomy: \")+err,\"qerror\"));return}renderAutonomy(a);setAutonomyError(\"\")}",
    "document.getElementById(\"learningRefresh\").onclick=loadLearning;",
    "document.getElementById(\"learningVerify\").onclick=async function(){var input=document.getElementById(\"learningVerifyId\");var id=input?input.value.trim():\"\";if(!id)return;var btn=this;if(btn.disabled)return;if(!confirm(uiT(\"验证学习优化 \"+id+\" 的效果？\",\"Verify the effect of learning optimization \"+id+\"?\")))return;btn.disabled=true;btn.setAttribute(\"aria-busy\",\"true\");try{var rr=await postLearning(\"/api/learning/verify\",{id:id,confirm:true});var jj={};try{jj=await rr.json()}catch(e){}if(!rr.ok){setLearningError(jj.error||uiT(\"验证失败 HTTP \"+rr.status,\"Verify failed: HTTP \"+rr.status));return}setLearningError(\"\");notice(uiT(\"已验证 \",\"Verified \")+jj.id,6000,\"ok\");await loadLearning()}catch(e){setLearningError(uiT(\"验证失败：\",\"Verify failed: \")+((e&&e.message)||e))}finally{btn.disabled=false;btn.removeAttribute(\"aria-busy\")}};",
    "load().then(function(){hozoBooted=true}).catch(function(e){notice(uiT(\"加载失败：\",\"Load failed: \")+((e&&e.message)||e||\"unknown\"))});",
    'setInterval(function(){if(!hozoBooted||document.hidden)return;if(currentView==="settings"){refreshHeader();return}if(uiUserEditing()||uiReadingHold())return;load(true,true).catch(function(){})},5000);',
    'document.addEventListener("visibilitychange",function(){if(!document.hidden&&hozoBooted&&currentView!=="settings"&&!uiUserEditing()&&!uiReadingHold())load(true,true).catch(function(){})});',    '</script></body></html>',
  ].join('').replace('</body></html>', OBS_CLIENT_SCRIPT + '</body></html>');
}
