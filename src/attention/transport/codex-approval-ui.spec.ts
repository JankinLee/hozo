import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { parseDocument } from 'yaml';
import { Ledger } from '../infrastructure/ledger.js';
import { startUiServer } from './ui.js';
import { DshApprovalBroker } from '../adapters/approval-bridge.js';
import { writeFrame } from '../application/bootstrap.js';
import { attachDistinction } from '../core/distinction.js';
import { loadFrame } from '../application/frame.js';
import { saveSources, type SourceConfig } from '../infrastructure/sources.js';
import { CODEX_APPROVAL_OUTCOMES } from '../core/codex-approval-outcomes.js';
import type { Allocation, AttentionRequest, Frame } from '../core/types.js';

function findChromeExecutable(): string | undefined {
  const candidates = [
    process.env.HOZO_CHROME_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ];
  return candidates.find((p) => !!p && existsSync(p!));
}

async function withRealDom<T>(url: string, run: (ev: (expr: string) => Promise<any>) => Promise<T>): Promise<T> {
  const exe = findChromeExecutable();
  if (!exe) throw new Error('no Chrome or Edge executable available');
  const WebSocketCtor = (globalThis as any).WebSocket;
  if (typeof WebSocketCtor !== 'function') throw new Error('Node WebSocket unavailable');
  const profile = mkdtempSync(join(tmpdir(), 'hozo-codex-ui-dom-'));
  const child = spawn(exe, ['--headless=new', '--disable-gpu', '--no-sandbox', '--disable-dev-shm-usage', '--remote-debugging-port=0', '--user-data-dir=' + profile, '--no-first-run', '--no-default-browser-check', '--window-size=1280,900', 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'], detached: process.platform !== 'win32' });
  let stderr = '';
  let ws: any;
  let seq = 0;
  const pending = new Map<number, { resolve: (v: any) => void; reject: (e: any) => void }>();
  try {
    const wsUrl = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Chrome DevTools startup timeout: ' + stderr.slice(0, 300))), 15000);
      child.stderr.on('data', (d: Buffer) => {
        stderr += d.toString();
        const m = stderr.match(/DevTools listening on (ws:\/\/\S+)/);
        if (m) { clearTimeout(timer); resolve(m[1]); }
      });
      child.once('exit', (code) => { clearTimeout(timer); reject(new Error('Chrome exited ' + code + ': ' + stderr.slice(0, 300))); });
    });
    ws = new WebSocketCtor(wsUrl);
    await new Promise<void>((resolve, reject) => { ws.addEventListener('open', () => resolve(), { once: true }); ws.addEventListener('error', () => reject(new Error('CDP websocket error')), { once: true }); });
    ws.addEventListener('message', (event: any) => {
      let msg: any; try { msg = JSON.parse(String(event.data)); } catch { return; }
      if (msg.id && pending.has(msg.id)) { const p = pending.get(msg.id)!; pending.delete(msg.id); if (msg.error) p.reject(new Error(JSON.stringify(msg.error))); else p.resolve(msg.result); }
    });
    const send = (method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<any> => new Promise((resolve, reject) => {
      const id = ++seq; pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
    const target = await send('Target.createTarget', { url: 'about:blank' });
    const attached = await send('Target.attachToTarget', { targetId: target.targetId, flatten: true });
    const sessionId: string = attached.sessionId;
    await send('Runtime.enable', {}, sessionId);
    await send('Page.enable', {}, sessionId);
    await send('Page.navigate', { url }, sessionId);
    const ev = async (expression: string): Promise<any> => {
      const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, sessionId);
      if (r.exceptionDetails) throw new Error('DOM eval failed: ' + JSON.stringify(r.exceptionDetails).slice(0, 500));
      return r.result?.value;
    };
    return await run(ev);
  } finally {
    try { ws && ws.close(); } catch {}
    try {
      if (process.platform === 'win32' && child.pid) spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', timeout: 5000 });
      else if (child.pid) {
        try { process.kill(-child.pid, 'SIGKILL'); } catch {}
        try { child.kill('SIGKILL'); } catch {}
      }
    } catch {}
    try { child.kill(); } catch {}
    try { child.stderr.destroy(); } catch {}
    try { rmSync(profile, { recursive: true, force: true }); } catch {}
  }
}

async function domWait(ev: (expr: string) => Promise<any>, expr: string, what: string, timeoutMs = 15000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await ev(expr)) return;
    if (Date.now() > deadline) throw new Error('timeout waiting for DOM: ' + what);
    await new Promise((r) => setTimeout(r, 100));
  }
}

function writeFullWindowFrame(path: string): void {
  writeFrame(path, { goal: 'codex approval', doneWhen: 'done', never: [] });
  const raw = readFileSync(path, 'utf8');
  const m = raw.match(/```yaml\n([\s\S]*?)\n```/);
  assert.ok(m);
  const doc = parseDocument(m![1]);
  doc.set('windows', [{ id: 'always', start: '00:00', end: '23:59', depth: 'deep', days: ['all'] }]);
  doc.set('quiet', []);
  writeFileSync(path, raw.replace(m![0], '```yaml\n' + doc.toString() + '\n```'));
}

const domChrome = findChromeExecutable();
test('Codex approval card real DOM: allow/reject only, no quick-grant, source note, bilingual, another-client resolved clears the card', { skip: domChrome ? false : 'Chrome/Edge not installed' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-codex-ui-dom-'));
  let ui: Awaited<ReturnType<typeof startUiServer>> | undefined;
  try {
    const framePath = join(dir, 'frame.md');
    writeFullWindowFrame(framePath);
    const sourcesPath = join(dir, 'sources.yaml');
    const src = (enabled: boolean, paths: string[]): SourceConfig => ({ enabled, consentAt: null, mode: 'read_only', paths });
    saveSources({
      version: 1,
      sources: {
        claude: src(false, []),
        codex: src(true, []),
        dsh: src(false, []),
      },
    }, sourcesPath);
    const ledger = new Ledger(join(dir, 'l.jsonl'));
    const frame = loadFrame(framePath);
    const request: AttentionRequest = {
      id: 'codex:approval:0123456789abcdef0123456789abcdef',
      source: 'codex',
      summary: 'Codex 请求批准执行命令：echo dom',
      class: 'decide', priority: 2, kind: 'decision', noMerge: true, provenance: 'agent_request',
      sourceRef: {
        approvalRequestId: 'codex:business-id',
        codexApprovalMethod: 'item/commandExecution/requestApproval',
        threadId: 'thread-1', turnId: 'turn-1', itemId: 'item-1', approvalId: 'appr-1',
        safeDecisions: ['accept', 'decline', 'cancel'],
      },
    };
    ledger.append({ kind: 'request_received', at: '2027-01-01T00:00:00Z', request });
    const allocation: Allocation = {
      requestIds: [request.id], disposition: 'accept', release: 'wait', execution: 'n/a', form: 'now',
      priority: 2, visibility: 'surfaced', mergedFrom: [], priorRefs: [], reason: 'decide', decidedAt: new Date().toISOString(),
    };
    const distinction = attachDistinction(request, frame as Frame, allocation);
    ledger.append({ kind: 'allocation', at: allocation.decidedAt, allocation });
    ledger.append({ kind: 'distinction', at: allocation.decidedAt, distinction });
    const broker = new DshApprovalBroker();
    assert.ok(broker.open(request.id, 'codex.approval'));
    ui = await startUiServer({
      port: 0, ledgerPath: ledger.filePath, framePath, sourcesPath, workspace: join(dir, 'ws'), token: 'codex-dom-token',
      dshApprovalBroker: broker,
      codexIntegrationStatus: () => ({ socketPresent: true, attached: true, lastError: null, subscribedThreads: 1, experimentalApiDeclared: true }),
      sourceCapabilityOptions: { claudeSettingsPath: join(dir, 'absent-settings.json'), dshHome: join(dir, 'dsh'), codexControlSocketPresent: true },
    });
    await withRealDom(ui.url, async (ev) => {
      await domWait(ev, 'typeof setView === "function" && typeof setSettingsTab === "function" && typeof appendSourceCapabilities === "function" && typeof load === "function"', 'ui loaded');
      await ev('localStorage.setItem("hozo-lang", "zh"); applyLang(); load(true); true');
      await domWait(ev, 'window.__hozoLoadBusy === false && !!document.querySelector("#todayList .card")', 'codex approval card rendered');
      const zh = await ev('(function(){var card=document.querySelector("#todayList .card");var pa=card&&card.__item&&card.__item.pendingAction;var buttons=Array.from(card.querySelectorAll(".actions button")).map(function(b){return b.textContent});return {title:card.querySelector(".card-title").textContent,text:card.textContent,buttons:buttons,quick:card.querySelectorAll("[data-quick-grant]").length,note:card.querySelectorAll(".codex-approval-source").length,noteText:card.querySelector(".codex-approval-source")?card.querySelector(".codex-approval-source").textContent:"",allButtons:card.querySelectorAll("button").length}})()');
      assert.equal(zh.buttons.includes('允许一次'), true, 'existing allow-once label is reused');
      assert.equal(zh.buttons.includes('拒绝'), true, 'existing reject label is reused');
      assert.equal(zh.buttons.length, 2, 'only the existing allow-once/reject buttons are shown');
      assert.equal(zh.quick, 0, 'no quick-grant control for codex.approval');
      assert.equal(zh.allButtons, 2, 'no additional action buttons are added to the Codex approval card');
      assert.equal(zh.note, 1);
      assert.match(zh.noteText, /Codex 原生界面可能同时显示同一请求；先回答者生效/);
      assert.match(zh.title, /Codex 请求批准执行命令：echo dom/);
      // Settings Sources row shows the real attachment state and the capability summary is honest.
      await ev('setView("settings"); setSettingsTab("sources"); applyLang(); true');
      await domWait(ev, 'document.querySelectorAll("#sources .src-row").length === 3 && document.querySelectorAll("#sources .src-caps").length === 3', 'source rows rendered');
      const settingsZh = await ev('(function(){var row=null;document.querySelectorAll("#sources .src-row").forEach(function(r){var t=r.querySelector(".src-title span:last-child");if(t&&t.textContent==="Codex")row=r});if(!row)return null;var det=row.querySelector("details.src-caps");return {meta:row.querySelector(".src-meta").textContent,summary:det?det.querySelector("summary").textContent:"",caps:det?det.textContent:"",buttons:row.querySelectorAll("button").length,capsButtons:row.querySelectorAll(".src-caps button,.src-caps a,.src-caps input,.src-caps select").length}})()');
      assert.ok(settingsZh);
      assert.match(settingsZh.meta, /app-server 已附着/);
      assert.match(settingsZh.summary, /审批 部分可用/);
      assert.match(settingsZh.caps, /只处理命令执行与文件变更审批/);
      assert.equal(settingsZh.buttons, 1, 'Codex row keeps only the existing enable/disable switch');
      assert.equal(settingsZh.capsButtons, 0, 'capability summary adds no buttons');
      // English language pass: summary, source note and outcome labels are all localized.
      await ev('setView("today"); localStorage.setItem("hozo-lang", "en"); applyLang(); load(true); true');
      await domWait(ev, 'window.__hozoLoadBusy === false && !!document.querySelector("#todayList .card .codex-approval-source")', 'English card rendered');
      const en = await ev('(function(){var card=document.querySelector("#todayList .card");return {title:card.querySelector(".card-title").textContent,note:card.querySelector(".codex-approval-source").textContent,buttons:Array.from(card.querySelectorAll(".actions button")).map(function(b){return b.textContent}),quick:card.querySelectorAll("[data-quick-grant]").length}})()');
      assert.match(en.title, /Codex requests approval to run：echo dom/);
      assert.match(en.note, /Codex native UI may show the same request; the first answer wins/);
      assert.equal(en.buttons.length, 2, 'the existing two approval buttons are preserved (their labels are not part of this slice)');
      assert.equal(en.quick, 0);
      const enOutcome = await ev("({ zh: uiOutcomeLabel('codex-request-cleared', false), en: uiOutcomeLabel('codex-request-cleared', true), run: uiOutcomeLabel('codex-approved-item-completed', true), clearedZh: uiResolutionStatusLabel('returned_to_source', false), clearedEn: uiResolutionStatusLabel('returned_to_source', true) })");
      assert.match(enOutcome.zh, /来源已清除请求（未确认决定由谁提交）/);
      assert.match(enOutcome.en, /Source cleared the request \(who submitted the decision is unconfirmed\)/);
      assert.match(enOutcome.run, /Source ran the approved item \(not task completion\)/);
      assert.equal(enOutcome.clearedZh, '已退回来源');
      assert.equal(enOutcome.clearedEn, 'Returned to source');
      // Simulate the daemon handling serverRequest/resolved from another client: broker cancelled + honest resolution.
      assert.equal(broker.cancel(request.id), true);
      ledger.append({ kind: 'resolution', at: new Date().toISOString(), resolution: {
        id: 'res-codex-dom', requestId: request.id, capability: 'codex.approval', status: 'returned_to_source', attempt: 1,
        idempotencyKey: request.id + ':returned_to_source:1', at: new Date().toISOString(), settledAt: new Date().toISOString(),
        receipt: { at: new Date().toISOString(), source: 'codex', outcome: CODEX_APPROVAL_OUTCOMES.REQUEST_CLEARED, detail: 'cleared' },
        error: 'Codex source request was cleared before Hozo submitted a decision; another client may have answered first',
      } });
      await ev('localStorage.setItem("hozo-lang", "zh"); applyLang(); load(true); true');
      await domWait(ev, 'window.__hozoLoadBusy === false && document.querySelectorAll("#todayList .card").length === 0', 'resolved card cleared from focus');
      const after = await ev('(function(){var closed=document.getElementById("closedList");var all=document.querySelector("#surfaceGroups");var text="";document.querySelectorAll(".qrow").forEach(function(r){if(r.textContent.indexOf("Codex 请求批准执行命令")>=0)text+=r.textContent});return {text:text,hasPendingButton:!!document.querySelector("#todayList .card .actions button")}})()');
      assert.equal(after.hasPendingButton, false);
      assert.match(after.text, /来源已清除请求（未确认决定由谁提交）/);
      assert.equal(/已允许|已拒绝/.test(after.text), false, 'a cleared request never shows an accept/decline result');
    });
  } finally {
    try { await ui?.close(); } catch {}
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});
