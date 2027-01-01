import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { parseDocument } from 'yaml';
import { Ledger } from '../infrastructure/ledger.js';
import { startUiServer } from './ui.js';
import { writeFrame } from '../application/bootstrap.js';
import { attachDistinction } from '../core/distinction.js';
import { loadFrame } from '../application/frame.js';
import { saveSources, type SourceConfig } from '../infrastructure/sources.js';
import type { Allocation, AttentionRequest, Frame } from '../core/types.js';
import {
  applyCodexReplyTurnCompleted,
  markCodexReplyBeforeSendFailed,
  markCodexReplyRunning,
  markCodexReplyUnconfirmed,
  requestCodexReply,
} from '../adapters/replies/codex-reply.js';
import type { CodexReplyRunner } from '../adapters/replies/codex-reply-runner.js';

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
  const profile = mkdtempSync(join(tmpdir(), 'hozo-codex-reply-ui-dom-'));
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
  writeFrame(path, { goal: 'codex reply', doneWhen: 'done', never: [] });
  const raw = readFileSync(path, 'utf8');
  const m = raw.match(/```yaml\n([\s\S]*?)\n```/);
  assert.ok(m);
  const doc = parseDocument(m![1]);
  doc.set('windows', [{ id: 'always', start: '00:00', end: '23:59', depth: 'deep', days: ['all'] }]);
  doc.set('quiet', []);
  writeFileSync(path, raw.replace(m![0], '```yaml\n' + doc.toString() + '\n```'));
}

function seedRequest(ledger: Ledger, frame: Frame, request: AttentionRequest, partial: Partial<Allocation> = {}): void {
  ledger.append({ kind: 'request_received', at: '2027-01-01T00:00:00.000Z', request });
  const allocation: Allocation = {
    requestIds: [request.id], disposition: 'accept', release: 'wait', execution: 'n/a', form: 'now',
    priority: request.priority, visibility: 'surfaced', mergedFrom: [], priorRefs: [], reason: 'outcome', decidedAt: new Date().toISOString(),
    ...partial,
  };
  const distinction = attachDistinction(request, frame, allocation);
  ledger.append({ kind: 'allocation', at: allocation.decidedAt, allocation });
  ledger.append({ kind: 'distinction', at: allocation.decidedAt, distinction });
}

function codexCard(id: string, threadId = 'thread-1'): AttentionRequest {
  return {
    id, source: 'codex', summary: 'Codex 任务完成：' + id,
    class: 'outcome', priority: 1, kind: 'status', provenance: 'agent_output',
    sourceRef: { sessionId: 's1', threadId, origin: 'transcript-turn-end', turnId: 't-' + id, transcriptEvent: 'task_complete' },
  };
}

function stubRunner(started: string[], overrides: Partial<CodexReplyRunner> = {}): CodexReplyRunner {
  return {
    resolveThreadId: () => ({ ok: true, threadId: 'thread-1' }),
    start: async (replyId: string) => { started.push(replyId); return { ok: true }; },
    handleTurnCompleted: () => {},
    handleDetach: () => {},
    sweep: () => {},
    close: () => {},
    isAttached: () => true,
    ...overrides,
  };
}

/** JS snippet that finds the Codex reply box for an item id without attribute-selector quoting. */
function boxExpr(itemId: string): string {
  return 'Array.from(document.querySelectorAll("[data-codex-reply-for]")).find(function(n){return n.getAttribute("data-codex-reply-for")===' + JSON.stringify(itemId) + '})';
}

async function defineHelper(ev: (expr: string) => Promise<any>): Promise<void> {
  // Runs in the page; lets later expressions use window.__box(id) without escaping attribute selectors.
  await ev('window.__box=function(id){return Array.from(document.querySelectorAll("[data-codex-reply-for]")).find(function(n){return n.getAttribute("data-codex-reply-for")===id})}; true');
}

const stateExpr = (itemId: string): string => '(()=>{var b=window.__box(' + JSON.stringify(itemId) + ');var s=b?b.querySelector("[data-codex-reply-state]"):null;return s?s.getAttribute("data-codex-reply-state"):""})()';

test('Codex transcript turn-end card real DOM: reply form/states/bilingual, retry only for pre-send failure, unconfirmed has no retry', { skip: findChromeExecutable() ? false : 'Chrome/Edge not installed' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-codex-reply-ui-'));
  let ui: Awaited<ReturnType<typeof startUiServer>> | undefined;
  try {
    const framePath = join(dir, 'frame.md');
    writeFullWindowFrame(framePath);
    const sourcesPath = join(dir, 'sources.yaml');
    const src = (enabled: boolean, paths: string[]): SourceConfig => ({ enabled, consentAt: null, mode: 'read_only', paths });
    saveSources({ version: 1, sources: { claude: src(false, []), codex: src(true, []), dsh: src(false, []) } }, sourcesPath);
    const ledger = new Ledger(join(dir, 'l.jsonl'));
    const frame = loadFrame(framePath) as Frame;
    const t1 = codexCard('codex:s1:t1:complete');
    const t2 = codexCard('codex:s1:t2:complete');
    const t3 = codexCard('codex:s1:t3:complete');
    for (const r of [t1, t2, t3]) seedRequest(ledger, frame, r);
    // t2: pre-send failure (explicit retry allowed with the same replyId)
    const failed = requestCodexReply(ledger, { itemId: t2.id, text: 'retry me' }, new Date()).reply!;
    markCodexReplyBeforeSendFailed(ledger, failed.replyId, 'thread_active', 'Codex thread has an active turn');
    // t3: unconfirmed (never retryable)
    const unc = requestCodexReply(ledger, { itemId: t3.id, text: 'maybe sent' }, new Date()).reply!;
    markCodexReplyRunning(ledger, unc.replyId, 'turn-unc');
    markCodexReplyUnconfirmed(ledger, unc.replyId, 'connection_lost', 'The Codex app-server connection closed');

    const started: string[] = [];
    ui = await startUiServer({
      port: 0, ledgerPath: ledger.filePath, framePath, sourcesPath, workspace: join(dir, 'ws'), token: 'codex-reply-dom-token',
      codexReplyRunner: stubRunner(started),
      codexIntegrationStatus: () => ({ socketPresent: true, attached: true, lastError: null, subscribedThreads: 1, experimentalApiDeclared: true }),
      sourceCapabilityOptions: { claudeSettingsPath: join(dir, 'absent-settings.json'), dshHome: join(dir, 'dsh'), codexControlSocketPresent: true },
    });
    await withRealDom(ui.url, async (ev) => {
      await domWait(ev, 'typeof load === "function" && typeof setView === "function" && !!document.querySelector("#todayList .codexreply textarea.codexreply-input")', 'Codex reply form rendered');
      await defineHelper(ev);
      await ev('localStorage.setItem("hozo-lang", "zh"); applyLang(); load(true); true');
      await domWait(ev, 'window.__hozoLoadBusy === false && document.querySelectorAll("#todayList .codexreply").length === 3', 'three Codex reply boxes');
      const init = await ev('(function(){var b=window.__box(' + JSON.stringify(t1.id) + ');var card=b?b.closest(".card"):null;var ta=card?card.querySelector("textarea.codexreply-input"):null;var btn=card?card.querySelector("[data-codex-reply-submit]"):null;var note=card?card.querySelector(".codexreply-note"):null;var ack=Array.from(document.querySelectorAll("#todayList .card")).filter(function(c){return Array.from(c.querySelectorAll(".actions button")).some(function(x){return x.textContent.indexOf("收下")>=0})}).length;return {form:ta?1:0,submit:btn?btn.textContent:"",note:note?note.textContent:"",available:window.__hozoStatus.codexReplyAvailable,textareas:document.querySelectorAll("#todayList textarea.codexreply-input").length,codexBoxes:document.querySelectorAll("#todayList .codexreply").length,retryButtons:document.querySelectorAll("#todayList [data-codex-reply-retry]").length,ackCards:ack}})()');
      assert.equal(init.form, 1, 'transcript card has the Codex reply textarea');
      assert.equal(init.submit, '处理 / 回复 Codex');
      assert.equal(init.ackCards, 0, 'Codex turn-end cards replace the local-only acknowledge button');
      assert.match(init.note, /不新建线程或会话，不接管活动回合/, 'form explains turn-on-existing-thread semantics');
      assert.equal(init.available, true);
      assert.equal(init.textareas, 1, 'only the fresh transcript card has a form');
      assert.equal(init.codexBoxes, 3, 'only the three transcript cards have Codex reply boxes');
      assert.equal(init.retryButtons, 1, 'only the pre-send failed record offers retry; unconfirmed has none');
      const failedCard = await ev('(function(){var b=window.__box(' + JSON.stringify(t2.id) + ');var s=b?b.querySelector("[data-codex-reply-state]"):null;return {state:s?s.getAttribute("data-codex-reply-state"):"",text:s?s.textContent:"",retry:!!(b&&b.querySelector("[data-codex-reply-retry]"))}})()');
      assert.equal(failedCard.state, 'failed');
      assert.match(failedCard.text, /Codex 回复失败/);
      assert.match(failedCard.text, /Codex 线程有进行中的回合/, 'known errorCode is mapped to user-facing Chinese wording');
      assert.equal(/thread_active|Codex thread has an active turn/.test(failedCard.text), false, 'Chinese main status shows no internal enum or raw English error');
      assert.equal(failedCard.retry, true);
      const uncCard = await ev('(function(){var b=window.__box(' + JSON.stringify(t3.id) + ');var s=b?b.querySelector("[data-codex-reply-state]"):null;return {state:s?s.getAttribute("data-codex-reply-state"):"",text:s?s.textContent:"",retry:!!(b&&b.querySelector("[data-codex-reply-retry]")),textarea:!!(b&&b.querySelector("textarea.codexreply-input"))}})()');
      assert.equal(uncCard.state, 'unconfirmed');
      assert.match(uncCard.text, /未确认 — 可能已发送，不要重复发送/);
      assert.match(uncCard.text, /连接断开，结果未确认/, 'known errorCode is mapped to user-facing Chinese wording');
      assert.equal(/connection_lost|unconfirmed|The Codex app-server connection closed/.test(uncCard.text), false, 'Chinese unconfirmed status shows no internal enum or raw English error');
      assert.equal(uncCard.retry, false, 'unconfirmed offers no retry button');
      assert.equal(uncCard.textarea, false, 'unconfirmed offers no form');
      const zhStates = await ev('Array.from(document.querySelectorAll("#todayList [data-codex-reply-state]")).map(function(n){return n.textContent}).join(" | ")');
      assert.equal(/thread_active|connection_lost|turn_start|unconfirmed|Codex thread has an active turn|The Codex app-server connection closed/.test(zhStates), false, 'Chinese main read area never leaks internal reply enums or raw English errors');


      // Submit the form on t1.
      await ev('(()=>{var ta=document.querySelector(".codexreply-input");ta.value="please continue";ta.dispatchEvent(new Event("input",{bubbles:true}));document.querySelector("[data-codex-reply-submit]").click();return true})()');
      await domWait(ev, '(()=>{var b=window.__box(' + JSON.stringify(t1.id) + ');var s=b?b.querySelector("[data-codex-reply-state]"):null;return !!s&&s.getAttribute("data-codex-reply-state")==="submitting"})()', 'submitting rendered');
      const afterSubmit = ledger.all().filter((e): e is Extract<typeof e, { kind: 'codex_reply' }> => e.kind === 'codex_reply').map(e => e.reply).filter(r => r.itemId === t1.id);
      assert.equal(afterSubmit.length, 1);
      assert.equal(afterSubmit[0].state, 'submitting');
      assert.equal(afterSubmit[0].text, 'please continue');
      assert.equal(afterSubmit[0].threadId, 'thread-1');
      assert.equal(afterSubmit[0].sessionId, 's1');
      assert.deepEqual(started, [afterSubmit[0].replyId], 'UI submit hits the authenticated /api/codex/reply route and the daemon runner');
      const replyId = afterSubmit[0].replyId;
      assert.equal(await ev('(()=>{var b=window.__box(' + JSON.stringify(t1.id) + ');return b?b.querySelectorAll("textarea.codexreply-input").length:-1})()'), 0, 'no resend form while submitting/submitted');

      markCodexReplyRunning(ledger, replyId, 'turn-ui-1');
      await ev('load(true).then(function(){return true})');
      await domWait(ev, stateExpr(t1.id) + ' === "running"', 'running rendered');
      assert.match(await ev('window.__box(' + JSON.stringify(t1.id) + ').querySelector("[data-codex-reply-state]").textContent'), /Codex 处理中/);
      assert.equal(await ev('(()=>{var b=window.__box(' + JSON.stringify(t1.id) + ');return b?b.querySelectorAll("textarea.codexreply-input").length:-1})()'), 0, 'no form while running');

      applyCodexReplyTurnCompleted(ledger, { threadId: 'thread-1', turnId: 'turn-ui-1', status: 'completed' });
      await ev('load(true).then(function(){return true})');
      await domWait(ev, stateExpr(t1.id) + ' === "succeeded"', 'succeeded rendered');
      assert.equal(await ev('window.__box(' + JSON.stringify(t1.id) + ').querySelector("[data-codex-reply-state]").textContent'), 'Codex 已回复（回合结束；不代表工作已交付验证）');
      await ev('localStorage.setItem("hozo-lang","en"); applyLang(); load(true).then(function(){return true})');
      await domWait(ev, stateExpr(t1.id) + ' === "succeeded"', 'succeeded rendered in English');
      assert.equal(await ev('window.__box(' + JSON.stringify(t1.id) + ').querySelector("[data-codex-reply-state]").textContent'), 'Codex replied (turn ended; not proof the work was delivered or verified)');
      const en = await ev('(function(){var b2=window.__box(' + JSON.stringify(t2.id) + ');var s2=b2?b2.querySelector("[data-codex-reply-state]"):null;var b=window.__box(' + JSON.stringify(t3.id) + ');var s=b?b.querySelector("[data-codex-reply-state]"):null;return {failed:s2?s2.textContent:"",unc:s?s.textContent:"",retry:document.querySelectorAll("[data-codex-reply-retry]").length,textarea:document.querySelectorAll("textarea.codexreply-input").length}})()');
      assert.equal(en.failed, 'Codex reply failed — The Codex thread has an active turn; wait for it to finish before retrying');
      assert.equal(en.failed.includes('thread_active'), false, 'English failed status uses mapped wording, not the errorCode');
      assert.equal(en.unc, 'Unconfirmed — may have been sent; do not resend — The connection closed and the outcome is unconfirmed; check Codex before sending again');
      assert.equal(en.unc.includes('connection_lost'), false, 'English unconfirmed status uses mapped wording, not the errorCode');
      assert.equal(en.unc.includes('The Codex app-server connection closed'), false, 'raw stored error text is not shown in the main read area');
      assert.equal(en.retry, 1, 'only the pre-send failed record keeps a retry button in English');
      assert.equal(en.textarea, 0);
      await ev('localStorage.setItem("hozo-lang","zh"); applyLang(); load(true).then(function(){return true})');
      await domWait(ev, 'window.__hozoLoadBusy === false && window.__box(' + JSON.stringify(t1.id) + ').querySelectorAll("[data-codex-reply-state]").length === 1', 'back to Chinese');

      // Explicit retry on the pre-send failed record reuses the same replyId.
      await ev('window.__box(' + JSON.stringify(t2.id) + ').querySelector("[data-codex-reply-retry]").click(); true');
      await domWait(ev, stateExpr(t2.id) + ' === "submitting"', 'retry resets to submitting');
      const retryRec = new Ledger(ledger.filePath).all().filter((e): e is Extract<typeof e, { kind: 'codex_reply' }> => e.kind === 'codex_reply').map(e => e.reply).filter(r => r.itemId === t2.id).pop()!;
      assert.equal(retryRec.replyId, failed.replyId, 'retry reuses the same replyId');
      assert.equal(retryRec.state, 'submitting');
      assert.equal(retryRec.errorCode, undefined);
      assert.equal(started.filter(id => id === failed.replyId).length, 1, 'runner started once for the explicit retry');
      assert.equal(await ev('document.querySelectorAll("[data-codex-reply-retry]").length'), 0, 'no retry button while the retry is submitting');
      assert.equal(await ev('window.__box(' + JSON.stringify(t1.id) + ').querySelectorAll("[data-codex-reply-retry], textarea.codexreply-input").length'), 0, 'succeeded card never offers another send');
    });
  } finally {
    try { await ui?.close(); } catch {}
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

test('Codex reply UI targets: approval/question/plain cards get no Codex reply UI; glance row transcript card can reply', { skip: findChromeExecutable() ? false : 'Chrome/Edge not installed' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-codex-reply-ui-targets-'));
  let ui: Awaited<ReturnType<typeof startUiServer>> | undefined;
  try {
    const framePath = join(dir, 'frame.md');
    writeFullWindowFrame(framePath);
    const sourcesPath = join(dir, 'sources.yaml');
    writeFileSync(sourcesPath, 'version: 1\nsources:\n  codex:\n    enabled: true\n    paths: []\n');
    const ledger = new Ledger(join(dir, 'l.jsonl'));
    const frame = loadFrame(framePath) as Frame;
    const plain: AttentionRequest = { id: 'plain-card', source: 'test', summary: '普通来源卡片', class: 'decide', priority: 2 };
    const approval: AttentionRequest = {
      id: 'codex:approval:0123456789abcdef0123456789abcdef', source: 'codex', summary: 'Codex 请求批准执行命令：echo ui',
      class: 'decide', priority: 2, kind: 'decision', noMerge: true, provenance: 'agent_request',
      sourceRef: { approvalRequestId: 'b', codexApprovalMethod: 'item/commandExecution/requestApproval', threadId: 'thread-1', turnId: 't1', itemId: 'call_1', safeDecisions: ['accept', 'decline', 'cancel'] },
    };
    const question: AttentionRequest = {
      id: 'codex:question:0123456789abcdef0123456789abcdef', source: 'codex', summary: 'Codex 提问：pick ui',
      class: 'decide', priority: 2, kind: 'decision', noMerge: true, provenance: 'agent_request',
      sourceRef: { questionRequestId: 'q', codexQuestionMethod: 'item/tool/requestUserInput', threadId: 'thread-1', turnId: 't1', itemId: 'call_2', questionCount: 1, questions: [] },
    };
    const glanceCard = codexCard('codex:s1:t9:complete');
    const deferredCard = codexCard('codex:s1:t8:complete');
    for (const r of [plain, approval, question]) seedRequest(ledger, frame, r);
    seedRequest(ledger, frame, glanceCard, { form: 'batch' });
    seedRequest(ledger, frame, deferredCard);
    ledger.append({ kind: 'defer', at: new Date().toISOString(), requestId: deferredCard.id, reason: 'deferred from UI' });
    const started: string[] = [];
    ui = await startUiServer({
      port: 0, ledgerPath: ledger.filePath, framePath, sourcesPath, workspace: join(dir, 'ws'), token: 'codex-reply-targets-token',
      codexReplyRunner: stubRunner(started),
      codexIntegrationStatus: () => ({ socketPresent: true, attached: true, lastError: null, subscribedThreads: 1, experimentalApiDeclared: true }),
      sourceCapabilityOptions: { claudeSettingsPath: join(dir, 'absent-settings.json'), dshHome: join(dir, 'dsh'), codexControlSocketPresent: true },
    });
    await withRealDom(ui.url, async (ev) => {
      await domWait(ev, 'typeof load === "function" && !!document.querySelector("#todayList .card .card-title") && !!document.querySelector("#glanceList .qrow")', 'cards rendered');
      await defineHelper(ev);
      await ev('localStorage.setItem("hozo-lang", "zh"); applyLang(); load(true); true');
      await domWait(ev, 'window.__hozoLoadBusy === false && document.querySelectorAll("#todayList .card").length === 3 && !!document.querySelector("#glanceList .rowreply[data-reply-source=codex]")', 'focus and glance rendered');
      const focus = await ev('(function(){var cards=Array.from(document.querySelectorAll("#todayList .card"));var titles=cards.map(function(c){var n=c.querySelector(".card-title");return n?n.textContent:""});var pl=cards.find(function(c){return c.textContent.indexOf("普通来源卡片")>=0});return {titles:titles,codexReply:document.querySelectorAll("#todayList .codexreply").length,submit:document.querySelectorAll("#todayList [data-codex-reply-submit]").length,retry:document.querySelectorAll("#todayList [data-codex-reply-retry]").length,plainAck:pl?Array.from(pl.querySelectorAll("button")).some(function(b){return b.textContent.indexOf("收下")>=0}):false,approvalPresent:titles.some(function(t){return t.indexOf("Codex 请求批准执行命令")>=0}),questionPresent:titles.some(function(t){return t.indexOf("Codex 提问：pick ui")>=0})}})()');
      assert.equal(focus.titles.length, 3);
      assert.equal(focus.approvalPresent, true, 'approval card is rendered');
      assert.equal(focus.questionPresent, true, 'question card is rendered');
      assert.equal(focus.codexReply, 0, 'approval/question/plain focus cards have no Codex reply box');
      assert.equal(focus.submit, 0, 'no reply submit button on approval/question/plain cards');
      assert.equal(focus.retry, 0, 'no retry button on approval/question/plain cards');
      assert.equal(focus.plainAck, true, 'non-Codex card keeps the local-only acknowledge button');
      const glance = await ev('(function(){var det=document.querySelector("#glanceList .rowreply[data-reply-source=codex]");if(!det)return null;det.open=true;var row=det.closest(".qrow");var ta=det.querySelector("textarea.codexreply-input");var sum=det.querySelector("summary");var btn=det.querySelector("[data-codex-reply-submit]");return {source:det.getAttribute("data-reply-source"),summary:sum?sum.textContent:"",textarea:!!ta,submit:btn?btn.textContent:"",codexReply:det.querySelectorAll(".codexreply").length,ack:row?Array.from(row.querySelectorAll("button")).some(function(x){return x.textContent.indexOf("收下")>=0}):false,defer:!!(row&&row.querySelector("[data-glance-action=defer]"))}})()');
      assert.ok(glance, 'glance transcript row exposes the reply slot');
      assert.equal(glance.source, 'codex');
      assert.match(glance.summary, /处理 \/ 回复 Codex/);
      assert.equal(glance.textarea, true);
      assert.equal(glance.submit, '处理 / 回复 Codex');
      assert.equal(glance.codexReply, 1);
      assert.equal(glance.ack, false, 'glance Codex transcript row never shows the local-only 收下 button');
      assert.equal(glance.defer, true, 'glance Codex transcript row keeps the ordinary Defer action');
      const deferredRow = await ev('(function(){var det=document.querySelector("#deferredList .rowreply[data-reply-source=codex]");if(!det)return null;det.open=true;var row=det.closest(".qrow");return {textarea:!!det.querySelector("textarea.codexreply-input"),submit:det.querySelector("[data-codex-reply-submit]")?det.querySelector("[data-codex-reply-submit]").textContent:"",ack:row?Array.from(row.querySelectorAll("button")).some(function(x){return x.textContent.indexOf("收下")>=0}):false}})()');
      assert.ok(deferredRow, 'deferred Codex transcript row exposes the reply slot');
      assert.equal(deferredRow.textarea, true);
      assert.equal(deferredRow.submit, '处理 / 回复 Codex');
      assert.equal(deferredRow.ack, false, 'deferred Codex transcript row has no local 收下 button');
      await ev('(()=>{var det=document.querySelector("#glanceList .rowreply[data-reply-source=codex]");var ta=det.querySelector("textarea.codexreply-input");ta.value="from glance";ta.dispatchEvent(new Event("input",{bubbles:true}));det.querySelector("[data-codex-reply-submit]").click();return true})()');
      await domWait(ev, '(()=>{var s=document.querySelector("#glanceList .rowreply[data-reply-source=codex] [data-codex-reply-state]");return !!s&&s.getAttribute("data-codex-reply-state")==="submitting"})()', 'glance reply submitted');
      const recs = new Ledger(ledger.filePath).all().filter((e): e is Extract<typeof e, { kind: 'codex_reply' }> => e.kind === 'codex_reply').map(e => e.reply);
      assert.equal(recs.length, 1);
      assert.equal(recs[0].itemId, glanceCard.id);
      assert.equal(recs[0].text, 'from glance');
      assert.equal(recs[0].state, 'submitting');
      assert.deepEqual(started, [recs[0].replyId], 'glance submit goes through the same authenticated Codex reply route');
    });
  } finally {
    try { await ui?.close(); } catch {}
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

test('Codex reply UI follows attached status: form/retry hidden when detached, restored when attached, existing state stays visible', { skip: findChromeExecutable() ? false : 'Chrome/Edge not installed' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-codex-reply-ui-avail-'));
  let ui: Awaited<ReturnType<typeof startUiServer>> | undefined;
  try {
    const framePath = join(dir, 'frame.md');
    writeFullWindowFrame(framePath);
    const sourcesPath = join(dir, 'sources.yaml');
    writeFileSync(sourcesPath, 'version: 1\nsources:\n  codex:\n    enabled: true\n    paths: []\n');
    const ledger = new Ledger(join(dir, 'l.jsonl'));
    const frame = loadFrame(framePath) as Frame;
    const fresh = codexCard('codex:s1:t1:complete');
    const retryable = codexCard('codex:s1:t2:complete');
    const glanceFresh = codexCard('codex:s1:t7:complete');
    seedRequest(ledger, frame, fresh);
    seedRequest(ledger, frame, retryable);
    seedRequest(ledger, frame, glanceFresh, { form: 'batch' });
    const failed = requestCodexReply(ledger, { itemId: retryable.id, text: 'retry me' }, new Date()).reply!;
    markCodexReplyBeforeSendFailed(ledger, failed.replyId, 'thread_active', 'Codex thread has an active turn');
    let attached = true;
    const started: string[] = [];
    ui = await startUiServer({
      port: 0, ledgerPath: ledger.filePath, framePath, sourcesPath, workspace: join(dir, 'ws'), token: 'codex-reply-avail-token',
      codexReplyRunner: stubRunner(started, { isAttached: () => attached }),
      codexIntegrationStatus: () => ({ socketPresent: true, attached, lastError: attached ? null : 'connection_closed', subscribedThreads: attached ? 1 : 0, experimentalApiDeclared: attached }),
      sourceCapabilityOptions: { claudeSettingsPath: join(dir, 'absent-settings.json'), dshHome: join(dir, 'dsh'), codexControlSocketPresent: true },
    });
    await withRealDom(ui.url, async (ev) => {
      await domWait(ev, 'typeof load === "function" && !!document.querySelector("#todayList textarea.codexreply-input")', 'form rendered while attached');
      await defineHelper(ev);
      assert.equal(await ev('window.__hozoStatus.codexReplyAvailable === true'), true);
      assert.equal(await ev('document.querySelectorAll("[data-codex-reply-retry]").length'), 1, 'retry visible while attached');

      attached = false;
      await ev('load(true).then(function(){return true})');
      await domWait(ev, 'window.__hozoStatus.codexReplyAvailable === false && document.querySelectorAll("#todayList textarea.codexreply-input").length === 0 && document.querySelectorAll("#todayList [data-codex-reply-unavailable]").length === 2', 'form and retry hidden when detached');
      assert.equal(await ev('document.querySelectorAll("[data-codex-reply-retry]").length'), 0, 'retry hidden while not attached');
      await domWait(ev, '!!document.querySelector("#glanceList .rowreply[data-reply-source=codex]") && document.querySelectorAll("#glanceList .rowreply[data-reply-source=codex] textarea.codexreply-input").length === 0 && document.querySelectorAll("#glanceList [data-codex-reply-unavailable]").length === 1', 'glance row keeps its collapsed reply slot with an unavailable note when detached');
      assert.match(await ev('document.querySelector("#glanceList [data-codex-reply-unavailable]").textContent'), /Codex 回复当前不可用/);
      assert.equal(await ev('document.querySelectorAll("#glanceList [data-codex-reply-retry]").length'), 0, 'glance never shows retry while detached');
      assert.equal(await ev(stateExpr(retryable.id)), 'failed', 'existing failed state remains visible');
      assert.match(await ev('window.__box(' + JSON.stringify(retryable.id) + ').querySelector(".codexreply-unavailable").textContent'), /Codex 回复当前不可用/);

      attached = true;
      await ev('load(true).then(function(){return true})');
      await domWait(ev, 'window.__hozoStatus.codexReplyAvailable === true && document.querySelectorAll("#todayList textarea.codexreply-input").length === 1 && document.querySelectorAll("#todayList [data-codex-reply-retry]").length === 1', 'form and retry restored when attached again');
      assert.equal(await ev('document.querySelectorAll("[data-codex-reply-unavailable]").length'), 0);
      await domWait(ev, 'document.querySelectorAll("#glanceList .rowreply[data-reply-source=codex] textarea.codexreply-input").length === 1', 'glance reply form restored when attached again');
    });
  } finally {
    try { await ui?.close(); } catch {}
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});
test('Codex reply unconfirmed API: non-2xx ok:false with retryable:false; UI shows the persisted unconfirmed state and offers no retry', { skip: findChromeExecutable() ? false : 'Chrome/Edge not installed' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-codex-reply-ui-unconfirmed-'));
  let ui: Awaited<ReturnType<typeof startUiServer>> | undefined;
  try {
    const framePath = join(dir, 'frame.md');
    writeFullWindowFrame(framePath);
    const sourcesPath = join(dir, 'sources.yaml');
    writeFileSync(sourcesPath, 'version: 1\nsources:\n  codex:\n    enabled: true\n    paths: []\n');
    const ledger = new Ledger(join(dir, 'l.jsonl'));
    const frame = loadFrame(framePath) as Frame;
    const card = codexCard('codex:s1:t1:complete');
    const unknownCard = codexCard('codex:s1:t2:complete');
    const clickCard = codexCard('codex:s1:t3:complete');
    seedRequest(ledger, frame, card);
    seedRequest(ledger, frame, unknownCard);
    seedRequest(ledger, frame, clickCard);
    const unknownReply = requestCodexReply(ledger, { itemId: unknownCard.id, text: 'mystery raw' }, new Date()).reply!;
    markCodexReplyBeforeSendFailed(ledger, unknownReply.replyId, 'mystery_code', 'raw host error /secret/path');
    const started: string[] = [];
    const token = 'codex-reply-unconfirmed-token';
    ui = await startUiServer({
      port: 0, ledgerPath: ledger.filePath, framePath, sourcesPath, workspace: join(dir, 'ws'), token,
      codexReplyRunner: stubRunner(started, {
        start: async (replyId: string) => {
          started.push(replyId);
          markCodexReplyUnconfirmed(ledger, replyId, 'turn_not_created', 'Codex did not create a new turn (input may have been merged into an active turn)');
          return { ok: true, code: 'turn_not_created' };
        },
      }),
      codexIntegrationStatus: () => ({ socketPresent: true, attached: true, lastError: null, subscribedThreads: 1, experimentalApiDeclared: true }),
      sourceCapabilityOptions: { claudeSettingsPath: join(dir, 'absent-settings.json'), dshHome: join(dir, 'dsh'), codexControlSocketPresent: true },
    });
    const base = ui.url.replace(/\/$/, '');
    const res = await fetch(base + '/api/codex/reply', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': token },
      body: JSON.stringify({ requestId: card.id, text: 'unconfirmed ui' }),
    });
    const json: any = await res.json();
    assert.equal(res.status, 409, 'an unconfirmed send is not a 2xx success');
    assert.equal(json.ok, false);
    assert.equal(json.code, 'turn_not_created');
    assert.equal(json.retryable, false);
    assert.equal(json.unconfirmed, true);
    assert.equal(json.reply.state, 'unconfirmed');
    assert.equal(json.reply.turnId, undefined);
    assert.equal(json.reply.errorCode, 'turn_not_created', 'technical errorCode stays available in the API record for audit');
    assert.deepEqual(started, [json.replyId], 'the runner ran once for the single attempt');
    // Replay with the same replyId is rejected and never starts the runner again.
    const replay = await fetch(base + '/api/codex/reply', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': token },
      body: JSON.stringify({ requestId: card.id, text: 'unconfirmed ui', replyId: json.replyId }),
    });
    const replayJson: any = await replay.json();
    assert.equal(replay.status, 409);
    assert.equal(replayJson.ok, false, 'an unconfirmed replay keeps the top-level failure contract');
    assert.equal(replayJson.code, 'turn_not_created', 'replay reports the persisted record errorCode');
    assert.equal(replayJson.error, json.error, 'replay keeps the record error text');
    assert.equal(replayJson.retryable, false);
    assert.equal(replayJson.unconfirmed, true);
    assert.equal(replayJson.replyId, json.replyId);
    assert.equal(replayJson.reply.state, 'unconfirmed');
    assert.equal(replayJson.reply.errorCode, 'turn_not_created');
    // Plain resend without replyId resolves to the same unconfirmed record and keeps the same contract.
    const plainReplay = await fetch(base + '/api/codex/reply', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': token },
      body: JSON.stringify({ requestId: card.id, text: 'unconfirmed ui' }),
    });
    const plainJson: any = await plainReplay.json();
    assert.equal(plainReplay.status, 409);
    assert.equal(plainJson.ok, false, 'plain resend of an unconfirmed item is never a plain error or success');
    assert.equal(plainJson.code, 'turn_not_created');
    assert.equal(plainJson.error, json.error);
    assert.equal(plainJson.retryable, false);
    assert.equal(plainJson.unconfirmed, true);
    assert.equal(plainJson.replyId, json.replyId);
    assert.equal(plainJson.reply.state, 'unconfirmed');
    assert.deepEqual(started, [json.replyId], 'unconfirmed replay never re-runs the runner');
    // Legacy/corrupt unconfirmed record without errorCode: every replay path uses the stable fallback
    // code, never the replay operation code (reply_unconfirmed / item_already_replied).
    const legacyCard = codexCard('codex:s1:t4:complete');
    seedRequest(ledger, frame, legacyCard);
    const legacyAt = '2027-01-01T01:00:00.000Z';
    ledger.append({ kind: 'codex_reply', at: legacyAt, reply: { replyId: 'legacy-unconfirmed-no-code', itemId: legacyCard.id, threadId: 'thread-1', sessionId: 's1', text: 'legacy unconfirmed', state: 'unconfirmed', at: legacyAt, updatedAt: legacyAt } });
    for (const legacyBody of [
      { requestId: legacyCard.id, text: 'legacy unconfirmed', replyId: 'legacy-unconfirmed-no-code' },
      { requestId: legacyCard.id, text: 'legacy unconfirmed' },
    ]) {
      const legacyRes = await fetch(base + '/api/codex/reply', {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': token },
        body: JSON.stringify(legacyBody),
      });
      const legacyJson: any = await legacyRes.json();
      assert.equal(legacyRes.status, 409);
      assert.equal(legacyJson.ok, false);
      assert.equal(legacyJson.code, 'turn_start_unconfirmed', 'a missing errorCode falls back to the stable unconfirmed code');
      assert.equal(legacyJson.retryable, false);
      assert.equal(legacyJson.unconfirmed, true);
      assert.equal(legacyJson.replyId, 'legacy-unconfirmed-no-code');
      assert.equal(legacyJson.reply.state, 'unconfirmed');
    }
    assert.deepEqual(started, [json.replyId], 'legacy unconfirmed replay never re-runs the runner');
    await withRealDom(ui.url, async (ev) => {
      await domWait(ev, 'typeof load === "function" && !!window.__hozoStatus && window.__hozoStatus.codexReplyAvailable === true', 'ui loaded');
      await defineHelper(ev);
      await ev('localStorage.setItem("hozo-lang","zh"); applyLang(); load(true).then(function(){return true})');
      await domWait(ev, stateExpr(card.id) + ' === "unconfirmed"', 'persisted unconfirmed state rendered after the non-2xx response');
      const text = await ev('window.__box(' + JSON.stringify(card.id) + ').querySelector("[data-codex-reply-state]").textContent');
      assert.match(text, /未确认 — 可能已发送，不要重复发送/);
      assert.match(text, /未创建新回合/, 'known unconfirmed errorCode is mapped to user-facing Chinese wording');
      assert.equal(/turn_not_created|turn_start_unconfirmed|unconfirmed|Codex did not create a new turn/.test(text), false, 'no internal enum or raw English error in the Chinese main read area');
      const shape = await ev('(function(){var b=window.__box(' + JSON.stringify(card.id) + ');return {retry:!!(b&&b.querySelector("[data-codex-reply-retry]")),textarea:!!(b&&b.querySelector("textarea.codexreply-input")),submit:!!(b&&b.querySelector("[data-codex-reply-submit]"))}})()');
      assert.equal(shape.retry, false, 'unconfirmed record offers no retry button');
      assert.equal(shape.textarea, false, 'unconfirmed record offers no reply form');
      assert.equal(shape.submit, false);
      await domWait(ev, stateExpr(unknownCard.id) + ' === "failed"', 'unknown-error failed state rendered');
      const unknownText = await ev('window.__box(' + JSON.stringify(unknownCard.id) + ').querySelector("[data-codex-reply-state]").textContent');
      assert.equal(unknownText, 'Codex 回复失败', 'unknown errorCode and raw error are not appended to the main state text');
      assert.equal(/mystery_code|raw host error|secret\/path/.test(unknownText), false, 'raw error details stay out of the main read area');
      const unknownShape = await ev('(function(){var b=window.__box(' + JSON.stringify(unknownCard.id) + ');return {retry:!!(b&&b.querySelector("[data-codex-reply-retry]"))}})()');
      assert.equal(unknownShape.retry, false, 'unknown non-retryable failed record offers no retry');
      // Actual button click path: the non-2xx unconfirmed response takes catch → load(true) and renders
      // the persisted unconfirmed state, with no retry, no form and no stale inline error.
      await domWait(ev, '!!window.__box(' + JSON.stringify(clickCard.id) + ')', 'click target card rendered');
      await ev('(()=>{var b=window.__box(' + JSON.stringify(clickCard.id) + ');var ta=b.querySelector("textarea.codexreply-input");ta.value="click unconfirmed";ta.dispatchEvent(new Event("input",{bubbles:true}));b.querySelector("[data-codex-reply-submit]").click();return true})()');
      await domWait(ev, '(()=>{var b=window.__box(' + JSON.stringify(clickCard.id) + ');var s=b?b.querySelector("[data-codex-reply-state]"):null;return !!s&&s.getAttribute("data-codex-reply-state")==="unconfirmed"})()', 'click-driven unconfirmed state rendered');
      const clickText = await ev('window.__box(' + JSON.stringify(clickCard.id) + ').querySelector("[data-codex-reply-state]").textContent');
      assert.match(clickText, /未确认 — 可能已发送，不要重复发送/);
      assert.match(clickText, /未创建新回合/);
      assert.equal(/turn_not_created|unconfirmed|Codex did not create a new turn/.test(clickText), false, 'click-driven status keeps internal enums and raw error out of the Chinese main read area');
      const clickShape = await ev('(function(){var b=window.__box(' + JSON.stringify(clickCard.id) + ');return {retry:!!(b&&b.querySelector("[data-codex-reply-retry]")),textarea:!!(b&&b.querySelector("textarea.codexreply-input")),submit:!!(b&&b.querySelector("[data-codex-reply-submit]")),err:!!(b&&b.querySelector(".qerror:not([hidden])"))}})()');
      assert.deepEqual(clickShape, { retry: false, textarea: false, submit: false, err: false }, 'after the 409 the persisted unconfirmed state replaces the form; no retry and no stale inline error');
      assert.equal(started.length, 2, 'clicking submit started the runner exactly once for the new card');
      const clickRecords = ledger.all().filter((e): e is Extract<typeof e, { kind: 'codex_reply' }> => e.kind === 'codex_reply').map(e => e.reply).filter(r => r.itemId === clickCard.id);
      const clickLatest = clickRecords[clickRecords.length - 1];
      assert.equal(clickLatest.state, 'unconfirmed');
      assert.equal(clickLatest.errorCode, 'turn_not_created');
      assert.equal(started[1], clickLatest.replyId);
    });
  } finally {
    try { await ui?.close(); } catch {}
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});
