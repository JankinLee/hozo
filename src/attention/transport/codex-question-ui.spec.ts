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
  const profile = mkdtempSync(join(tmpdir(), 'hozo-codex-question-dom-'));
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
  writeFrame(path, { goal: 'codex question', doneWhen: 'done', never: [] });
  const raw = readFileSync(path, 'utf8');
  const m = raw.match(/```yaml\n([\s\S]*?)\n```/);
  assert.ok(m);
  const doc = parseDocument(m![1]);
  doc.set('windows', [{ id: 'always', start: '00:00', end: '23:59', depth: 'deep', days: ['all'] }]);
  doc.set('quiet', []);
  writeFileSync(path, raw.replace(m![0], '```yaml\n' + doc.toString() + '\n```'));
}

const domChrome = findChromeExecutable();
test('Codex question form real DOM: source-labelled bilingual form, allowCustom controls the custom field, single-answer validation, no quick-grant, DSH/Claude defaults unchanged', { skip: domChrome ? false : 'Chrome/Edge not installed' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-codex-question-ui-dom-'));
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
    const codexA: AttentionRequest = {
      id: 'codex:question:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      source: 'codex', summary: 'Codex 提问：选择哪个部署窗口？（共 1 题）', class: 'decide', priority: 2, kind: 'decision', noMerge: true, provenance: 'agent_request',
      evidenceText: 'Codex 提问：\n1. [部署窗口] 选择哪个部署窗口？\n   选项: 今晚 (Recommended) — 影响小 | 明早 — 更稳妥',
      sourceRef: {
        questionRequestId: 'codex:business-a', codexQuestionMethod: 'item/tool/requestUserInput', threadId: 'thread-1', turnId: 'turn-1', itemId: 'call-a',
        questionCount: 1,
        questions: [{ id: 'deploy_window', header: '部署窗口', question: '选择哪个部署窗口？', options: [{ label: '今晚 (Recommended)', description: '影响小' }, { label: '明早', description: '更稳妥' }], allowCustom: true }],
      },
    };
    const codexB: AttentionRequest = {
      id: 'codex:question:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      source: 'codex', summary: 'Codex 提问：Pick one?（共 1 题）', class: 'decide', priority: 2, kind: 'decision', noMerge: true, provenance: 'agent_request',
      evidenceText: 'Codex 提问：\n1. [Mode] Pick one?\n   选项: Fast | Safe',
      sourceRef: {
        questionRequestId: 'codex:business-b', codexQuestionMethod: 'item/tool/requestUserInput', threadId: 'thread-1', turnId: 'turn-1', itemId: 'call-b',
        questionCount: 1,
        questions: [{ id: 'mode', header: 'Mode', question: 'Pick one?', options: [{ label: 'Fast' }, { label: 'Safe' }], allowCustom: false }],
      },
    };
    const dshReq: AttentionRequest = { id: 'dsh-q-dom', source: 'dsh', summary: 'DSH 提问：Which mode?（共 1 题）', class: 'decide', priority: 2 };
    const claudeReq: AttentionRequest = { id: 'claude-q-dom', source: 'claude', summary: 'Claude 提问：Which mode?（共 1 题）', class: 'decide', priority: 2, noMerge: true, sourceRef: { hookEventName: 'PreToolUse', sessionId: 's-dom', toolName: 'AskUserQuestion', toolUseId: 'toolu_dom' } };
    for (const [index, req] of [codexA, codexB, dshReq, claudeReq].entries()) {
      ledger.append({ kind: 'request_received', at: '2027-01-01T00:00:00Z', request: req });
      const allocation: Allocation = {
        requestIds: [req.id], disposition: 'accept', release: 'wait', execution: 'n/a', form: 'now',
        priority: 2, visibility: 'surfaced', mergedFrom: [], priorRefs: [], reason: 'decide', decidedAt: '2027-01-01T00:00:0' + index + 'Z',
      };
      const distinction = attachDistinction(req, frame as Frame, allocation);
      ledger.append({ kind: 'allocation', at: allocation.decidedAt, allocation });
      ledger.append({ kind: 'distinction', at: allocation.decidedAt, distinction });
    }
    const broker = new DshApprovalBroker();
    assert.ok(broker.openQuestion(codexA.id, codexA.sourceRef!.questions as any, 'codex.question'));
    assert.ok(broker.openQuestion(codexB.id, codexB.sourceRef!.questions as any, 'codex.question'));
    broker.openQuestion('dsh-q-dom', [{ id: 'q1', question: 'Which mode?', header: 'Mode', options: [{ label: 'Fast' }, { label: 'Safe' }] }], 'dsh.question');
    broker.openQuestion('claude-q-dom', [{ id: 'q1', question: 'Which mode?', header: 'Mode', options: [{ label: 'Fast' }, { label: 'Safe' }] }], 'claude.question');
    ui = await startUiServer({
      port: 0, ledgerPath: ledger.filePath, framePath, sourcesPath, workspace: join(dir, 'ws'), token: 'codex-question-dom-token',
      dshApprovalBroker: broker,
      codexIntegrationStatus: () => ({ socketPresent: true, attached: true, lastError: null, subscribedThreads: 1, experimentalApiDeclared: true }),
      sourceCapabilityOptions: { claudeSettingsPath: join(dir, 'absent-settings.json'), dshHome: join(dir, 'dsh'), codexControlSocketPresent: true },
    });
    await withRealDom(ui.url, async (ev) => {
      await domWait(ev, 'typeof setView === "function" && typeof setSettingsTab === "function" && typeof appendSourceCapabilities === "function" && typeof load === "function"', 'ui loaded');
      const page = await (await fetch(ui!.url)).text();
      assert.ok(page.includes('pa.capability==="codex.question"?(en?"Codex question":"Codex 提问")'), 'question source label derives Codex in both languages');
      assert.ok(page.includes('questionSourceLabel(item&&item.pendingAction,false)') && page.includes('questionSourceLabel(item&&item.pendingAction,true)'), 'the pending note derives its label from the pending source');
      const outcomeLabels = await ev("({ zh: uiOutcomeLabel('codex-answer-unconfirmed', false), en: uiOutcomeLabel('codex-answer-unconfirmed', true), clearedZh: uiOutcomeLabel('codex-question-cleared', false), clearedEn: uiOutcomeLabel('codex-question-cleared', true) })");
      assert.equal(outcomeLabels.zh, '回答已提交，来源采用未确认（不代表模型已采用）');
      assert.equal(outcomeLabels.zh.includes('已清除'), false, 'the unconfirmed label never claims the source cleared the request (TTL/detach/restart paths have no resolved evidence)');
      assert.equal(outcomeLabels.zh.includes('清除'), false);
      assert.equal(outcomeLabels.en, 'Answers submitted; source adoption unconfirmed (not model adoption)');
      assert.equal(outcomeLabels.en.includes('cleared'), false);
      assert.match(outcomeLabels.clearedZh, /来源已清除提问请求/);
      assert.match(outcomeLabels.clearedEn, /Source cleared the question request/);
      await ev('localStorage.setItem("hozo-lang", "zh"); applyLang(); load(true); true');
      await domWait(ev, 'window.__hozoLoadBusy === false && document.querySelectorAll("#todayList .qform").length === 4', 'four question forms rendered');
      const readForms = "(() => { var out={}; Array.from(document.querySelectorAll('#todayList .qform')).forEach(function(q){ var c=q.closest('.card'); out[q.getAttribute('data-qid')]={ aria:q.getAttribute('aria-label'), title:c.querySelector('.card-title').textContent, formButtons:Array.from(q.querySelectorAll('button')).map(function(b){return b.textContent}), cardButtons:Array.from(c.querySelectorAll('button')).map(function(b){return b.textContent}), actions:Array.from(c.querySelectorAll('.actions button')).map(function(b){return b.textContent}), quick:c.querySelectorAll('[data-quick-grant]').length, customs:q.querySelectorAll('.qcustom').length, radios:q.querySelectorAll('input[type=radio]').length, textarea:!!q.querySelector('textarea') }; }); return { forms: out }; })()";
      const zh = await ev(readForms);
      assert.equal(zh.forms[codexA.id].aria, 'Codex 提问');
      assert.equal(zh.forms[codexB.id].aria, 'Codex 提问');
      assert.equal(zh.forms['dsh-q-dom'].aria, 'DSH 提问');
      assert.equal(zh.forms['claude-q-dom'].aria, 'Claude 提问');
      assert.equal(zh.forms[codexA.id].title, 'Codex 提问：选择哪个部署窗口？（共 1 题）');
      assert.equal(zh.forms[codexB.id].title, 'Codex 提问：Pick one?（共 1 题）');
      assert.deepEqual(zh.forms[codexA.id].formButtons, ['提交回答']);
      assert.deepEqual(zh.forms[codexA.id].cardButtons, ['提交回答'], 'no extra buttons on a Codex question card');
      assert.deepEqual(zh.forms[codexA.id].actions, []);
      assert.equal(zh.forms[codexA.id].quick, 0, 'no quick-grant control for codex.question');
      assert.equal(zh.forms[codexB.id].quick, 0);
      assert.equal(zh.forms[codexA.id].customs, 1, 'isOther=true keeps the custom answer textarea');
      assert.equal(zh.forms[codexA.id].radios, 2);
      assert.equal(zh.forms[codexB.id].customs, 0, 'isOther=false hides the custom answer textarea');
      assert.equal(zh.forms[codexB.id].textarea, false);
      assert.equal(zh.forms[codexB.id].radios, 2, 'options remain selectable');
      assert.equal(zh.forms['dsh-q-dom'].customs, 1, 'DSH question default still allows custom answers');
      assert.equal(zh.forms['claude-q-dom'].customs, 1, 'Claude question default still allows custom answers');
      // Settings Sources row shows the new question capability summary honestly and adds no buttons.
      await ev('setView("settings"); setSettingsTab("sources"); applyLang(); true');
      await domWait(ev, 'document.querySelectorAll("#sources .src-row").length === 3 && document.querySelectorAll("#sources .src-caps").length === 3', 'source rows rendered');
      const settingsZh = await ev('(function(){var row=null;document.querySelectorAll("#sources .src-row").forEach(function(r){var t=r.querySelector(".src-title span:last-child");if(t&&t.textContent==="Codex")row=r});if(!row)return null;var det=row.querySelector("details.src-caps");return {summary:det?det.querySelector("summary").textContent:"",caps:det?det.textContent:"",capsButtons:row.querySelectorAll(".src-caps button,.src-caps a,.src-caps input,.src-caps select").length}})()');
      assert.ok(settingsZh);
      assert.match(settingsZh.summary, /审批 部分可用/);
      assert.match(settingsZh.summary, /提问 部分可用/);
      assert.match(settingsZh.caps, /isSecret/);
      assert.match(settingsZh.caps, /default_mode_request_user_input/);
      assert.match(settingsZh.caps, /item\/completed/);
      assert.equal(settingsZh.capsButtons, 0, 'capability summary adds no buttons');
      // English pass: source labels, titles, buttons and custom-field hiding stay localized.
      await ev('setView("today"); localStorage.setItem("hozo-lang", "en"); applyLang(); load(true); true');
      await domWait(ev, 'window.__hozoLoadBusy === false && document.documentElement.lang === "en" && document.querySelectorAll("#todayList .qform").length === 4', 'English question forms');
      const en = await ev(readForms);
      assert.equal(en.forms[codexA.id].aria, 'Codex question');
      assert.equal(en.forms[codexB.id].aria, 'Codex question');
      assert.equal(en.forms[codexA.id].title, 'Codex question: 选择哪个部署窗口？ (1 question)');
      assert.equal(en.forms[codexB.id].title, 'Codex question: Pick one? (1 question)');
      assert.deepEqual(en.forms[codexA.id].formButtons, ['Submit answer']);
      assert.deepEqual(en.forms[codexA.id].cardButtons, ['Submit answer']);
      assert.equal(en.forms[codexA.id].quick, 0);
      assert.equal(en.forms[codexB.id].customs, 0);
      assert.equal(en.forms['dsh-q-dom'].aria, 'DSH question');
      assert.equal(en.forms['claude-q-dom'].aria, 'Claude question');
      assert.equal(/[\u4e00-\u9fff]/.test(en.forms[codexB.id].aria + en.forms[codexB.id].title + en.forms[codexB.id].cardButtons.join(' ')), false, 'Codex question chrome has no Chinese leftovers in EN');
      // Single-answer validation: isOther=false requires choosing an option; custom text cannot be sent.
      await ev('localStorage.setItem("hozo-lang", "zh"); applyLang(); load(true); true');
      await domWait(ev, 'window.__hozoLoadBusy === false && document.documentElement.lang === "zh-CN" && document.querySelectorAll("#todayList .qform").length === 4', 'zh forms for submit');
      const before = await ev("(() => { var form=document.querySelector('#todayList .qform[data-qid=\"" + codexB.id + "\"]'); form.querySelector('button[type=submit]').click(); var err=form.querySelector('.qerror'); return { errHidden: err.hidden, errText: err.textContent, hasTextarea: !!form.querySelector('textarea'), focused: document.activeElement && document.activeElement.tagName }; })()");
      await domWait(ev, "!document.querySelector('#todayList .qform[data-qid=\"" + codexB.id + "\"] .qerror').hidden", 'validation error shown for empty single-select');
      assert.equal(before.errHidden, false);
      assert.equal(before.errText.includes('请回答每个问题'), true);
      assert.equal(before.hasTextarea, false);
      assert.equal(broker.has(codexB.id), true, 'empty submit writes nothing');
      const submitted = await ev("(() => { var form=document.querySelector('#todayList .qform[data-qid=\"" + codexB.id + "\"]'); var radio=form.querySelector('input[type=radio][value=Fast]'); radio.checked=true; form.querySelector('button[type=submit]').click(); return true; })()");
      assert.equal(submitted, true);
      const deadline = Date.now() + 6000;
      while (broker.has(codexB.id) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 40));
      assert.equal(broker.has(codexB.id), false, 'the selected single option was submitted through /api/resolution');
      await domWait(ev, 'document.querySelectorAll("#todayList .qform").length === 3', 'submitted codex question card leaves the form list');
      assert.equal(broker.has(codexA.id), true, 'the untouched question remains pending');
    });
  } finally {
    try { await ui?.close(); } catch {}
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});
