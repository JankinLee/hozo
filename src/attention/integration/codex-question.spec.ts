import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { startAttentionDaemon } from '../transport/daemon.js';
import { Ledger } from '../infrastructure/ledger.js';
import type { LedgerEvent, ResolutionRecord } from '../core/types.js';
import {
  CODEX_USER_INPUT_METHOD,
  CodexAppServerClient,
  type CodexTransport,
  type CodexTransportCloseInfo,
} from '../adapters/integrations/codex-app-server.js';
import { CODEX_QUESTION_OUTCOMES, isCodexTerminalResolution } from '../core/codex-approval-outcomes.js';
import { attachDistinction } from '../core/distinction.js';
import { loadFrame } from '../application/frame.js';

// Isolate config, user home and attention data under one temp root so tests never write the repo
// attention/ runtime state, live ~/.hozo, or the developer's hozo.config.json.
const isolatedConfigDir = mkdtempSync(join(tmpdir(), 'hozo-codex-question-config-'));
const isolatedConfigPath = join(isolatedConfigDir, 'hozo.config.json');
const isolatedHome = join(isolatedConfigDir, 'home');
const isolatedAttentionDir = join(isolatedConfigDir, 'attention');
mkdirSync(isolatedHome, { recursive: true });
mkdirSync(isolatedAttentionDir, { recursive: true });
writeFileSync(isolatedConfigPath, JSON.stringify({ attention: { runtime: true }, model: { provider: 'deepseek', name: 'deepseek-flash', apiKey: 'sk-test-ready' } }));
const previousEnv = {
  HOZO_CONFIG: process.env.HOZO_CONFIG,
  HOZO_ATTENTION_DIR: process.env.HOZO_ATTENTION_DIR,
  HOZO_HOME: process.env.HOZO_HOME,
  HOZO_ENV_FILE: process.env.HOZO_ENV_FILE,
  HOZO_ATTENTION_RUNTIME: process.env.HOZO_ATTENTION_RUNTIME,
};
delete process.env.HOZO_ATTENTION_RUNTIME;
process.env.HOZO_CONFIG = isolatedConfigPath;
process.env.HOZO_ATTENTION_DIR = isolatedAttentionDir;
process.env.HOZO_HOME = isolatedHome;
process.env.HOZO_ENV_FILE = join(isolatedConfigDir, 'absent.env');
after(() => {
  try { rmSync(isolatedConfigDir, { recursive: true, force: true }); } catch { /* best effort */ }
  for (const [key, value] of Object.entries(previousEnv)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
});

const FRAME = [
  '# frame', '', '```yaml',
  'domain: work', 'version: 1', 'status: active', 'todo: []',
  'never: ["never-match"]',
  'goal:', '  - { id: g1, text: "codex question", doneWhen: "ok" }',
  'outOfScope: []',
  'windows:', '  - { id: w1, start: "00:00", end: "23:59", depth: deep, days: [all] }',
  'priorityRules: []',
  'budget: { deepPerDay: 50, glancePerDay: 50, interruptionsPerHour: 50 }',
  '```', '',
].join('\n');
const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
async function waitFor<T>(fn: () => Promise<T | undefined | false | null> | T | undefined | false | null, what: string, timeoutMs = 6000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > deadline) throw new Error('timeout waiting for ' + what);
    await delay(10);
  }
}

class FakeCodexServerTransport implements CodexTransport {
  written: string[] = [];
  sent: any[] = [];
  initializeParams: any[] = [];
  loadedThreads: string[] = [];
  threadCwds: Record<string, string | undefined> = {};
  resumed: string[] = [];
  approvalResponses: Array<{ id: any; decision: string }> = [];
  userInputResponses: Array<{ id: any; answers: any }> = [];
  initializeCount = 0;
  closed = false;
  private closeNotified = false;
  private dataHandlers = new Set<(chunk: string | Uint8Array) => void>();
  private closeHandlers = new Set<(info: CodexTransportCloseInfo) => void>();
  private stderrHandlers = new Set<(chunk: string) => void>();
  write(data: string): void {
    if (this.closed) throw new Error('fake transport closed');
    this.written.push(data);
    for (const line of data.split('\n')) {
      if (!line.trim()) continue;
      const message = JSON.parse(line);
      this.sent.push(message);
      this.handleMessage(message);
    }
  }
  private handleMessage(message: any): void {
    if (message.method === 'initialize') {
      this.initializeCount += 1;
      this.initializeParams.push(message.params);
      queueMicrotask(() => this.pushMessage({ id: message.id, result: { userAgent: 'fake-codex/0.179.0', codexHome: 'fake', platformFamily: 'test', platformOs: 'test' } }));
      return;
    }
    if (message.method === 'initialized') return;
    if (message.method === 'thread/loaded/list') {
      queueMicrotask(() => this.pushMessage({ id: message.id, result: { data: [...this.loadedThreads], nextCursor: null } }));
      return;
    }
    if (message.method === 'thread/resume') {
      this.resumed.push(String(message.params?.threadId));
      const cwd = this.threadCwds[String(message.params?.threadId)];
      queueMicrotask(() => this.pushMessage({ id: message.id, result: { thread: { id: message.params.threadId, sessionId: 'session-' + message.params.threadId, ...(typeof cwd === 'string' && cwd.length > 0 ? { cwd } : {}) } } }));
      return;
    }
    if (message.method === undefined && message.id !== undefined && message.result && typeof message.result === 'object') {
      if (typeof message.result.decision === 'string') this.approvalResponses.push({ id: message.id, decision: message.result.decision });
      if (message.result.answers && typeof message.result.answers === 'object') this.userInputResponses.push({ id: message.id, answers: message.result.answers });
    }
  }
  pushMessage(message: unknown): void {
    const chunk = JSON.stringify(message) + '\n';
    for (const handler of [...this.dataHandlers]) handler(chunk);
  }
  sendApproval(rpcId: string | number, params: Record<string, unknown>): void {
    this.pushMessage({ id: rpcId, method: 'item/commandExecution/requestApproval', params });
  }
  sendUserInput(rpcId: string | number, params: Record<string, unknown>): void {
    this.pushMessage({ id: rpcId, method: CODEX_USER_INPUT_METHOD, params });
  }
  sendNotification(method: string, params: unknown): void {
    this.pushMessage({ method, params });
  }
  onData(handler: (chunk: string | Uint8Array) => void): () => void {
    this.dataHandlers.add(handler);
    return () => { this.dataHandlers.delete(handler); };
  }
  onClose(handler: (info: CodexTransportCloseInfo) => void): () => void {
    this.closeHandlers.add(handler);
    return () => { this.closeHandlers.delete(handler); };
  }
  onStderr(handler: (chunk: string) => void): () => void {
    this.stderrHandlers.add(handler);
    return () => { this.stderrHandlers.delete(handler); };
  }
  close(): void {
    if (this.closeNotified) return;
    this.closeNotified = true;
    this.closed = true;
    for (const handler of [...this.closeHandlers]) handler({ reason: 'closed' });
  }
  emitClose(info: CodexTransportCloseInfo = { reason: 'error', error: new Error('connection lost') }): void {
    if (this.closeNotified) return;
    this.closeNotified = true;
    this.closed = true;
    for (const handler of [...this.closeHandlers]) handler(info);
  }
}

function userInputParams(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    threadId: 'thread-1', turnId: 'turn-1', itemId: 'call_q1', isBlocking: true, autoResolutionMs: null,
    questions: [
      {
        id: 'deploy_window', header: '部署窗口', question: '选择哪个部署窗口？', isOther: true, isSecret: false,
        options: [
          { label: '今晚 (Recommended)', description: '影响小' },
          { label: '明早', description: '更稳妥' },
        ],
      },
    ],
    ...overrides,
  };
}

interface SetupResult {
  dir: string;
  daemon: Awaited<ReturnType<typeof startAttentionDaemon>>;
  ledgerPath: string;
  sourcesPath: string;
  ui: string;
  token: string;
  hosts: FakeCodexServerTransport[];
  close(): Promise<void>;
}

async function setup(extra: any = {}): Promise<SetupResult> {
  const { codexAppServer: codexExtra, config: configExtra, codexEnabled, seed, ...daemonExtra } = extra;
  const dir = mkdtempSync(join(tmpdir(), 'hozo-codex-question-'));
  const framePath = join(dir, 'frame.md');
  const ledgerPath = join(dir, 'ledger.jsonl');
  const sourcesPath = join(dir, 'sources.yaml');
  writeFileSync(framePath, FRAME);
  writeFileSync(sourcesPath, 'version: 1\nsources:\n  codex:\n    enabled: ' + (codexEnabled === false ? 'false' : 'true') + '\n    paths: []\n');
  if (typeof seed === 'function') seed(ledgerPath, framePath);
  const codexHome = join(dir, 'codex-home');
  mkdirSync(join(codexHome, 'app-server-control'), { recursive: true });
  writeFileSync(join(codexHome, 'app-server-control', 'app-server-control.sock'), '', 'utf8');
  const hosts: FakeCodexServerTransport[] = [];
  const daemon = await startAttentionDaemon({
    token: 'hook-token', port: 0, framePath, ledgerPath, sourcesPath,
    heartbeatPath: join(dir, 'daemon.json'), spoolPath: join(dir, 'retry.jsonl'),
    config: { intervalSeconds: 3600, excludeCwd: [], excludeSessionIds: [], prepareLlm: false, judgeLlm: false, ...(configExtra ?? {}) },
    uiPort: 0, tickIntervalMs: 25,
    ...daemonExtra,
    codexAppServer: {
      env: { ...process.env, CODEX_HOME: codexHome },
      loadedListPollMs: 5, socketProbeMs: 30, attachRetryDelaysMs: [5, 10, 20],
      ...(codexExtra ?? {}),
      createClient: (options) => {
        const transport = new FakeCodexServerTransport();
        hosts.push(transport);
        return new CodexAppServerClient(transport, {
          experimentalApi: options.experimentalApi,
          unhandledServerRequestPolicy: options.unhandledServerRequestPolicy,
          requestTimeoutMs: options.requestTimeoutMs,
          onEvent: options.onEvent,
          onProtocolIssue: options.onProtocolIssue,
          onDiagnostic: options.onDiagnostic,
          onClose: options.onClose,
        });
      },
    },
  });
  assert.ok(daemon.ui, 'ui server should start on uiPort=0');
  const html = await (await fetch(daemon.ui!.url)).text();
  const m = /<meta name="hozo-token" content="([^"]+)"/.exec(html);
  assert.ok(m, 'ui token embedded');
  return {
    dir, daemon, ledgerPath, sourcesPath, ui: daemon.ui!.url, token: m![1], hosts,
    async close() {
      try { await daemon.close(); } catch { /* best effort */ }
      try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
    },
  };
}

async function getStatus(s: SetupResult): Promise<any> {
  return await (await fetch(s.ui + 'api/status')).json();
}
async function waitAttached(s: SetupResult): Promise<{ status: any; host: FakeCodexServerTransport }> {
  const status = await waitFor(async () => {
    const st = await getStatus(s);
    return st.integrations?.codex?.attached === true ? st : undefined;
  }, 'Codex app-server attached');
  return { status, host: s.hosts[s.hosts.length - 1] };
}
async function inbox(s: SetupResult): Promise<any> {
  return await (await fetch(s.ui + 'api/inbox')).json();
}
async function cardForQuestion(s: SetupResult, requestId?: string): Promise<any> {
  return await waitFor(async () => {
    const data = await inbox(s);
    const items = data?.items ?? [];
    return items.find((item: any) => item.pendingAction?.capability === 'codex.question' && (!requestId || item.id === requestId));
  }, 'codex.question card');
}
function resolutionsFor(ledgerPath: string, requestId?: string): ResolutionRecord[] {
  return (new Ledger(ledgerPath).all() as LedgerEvent[])
    .filter((event): event is Extract<LedgerEvent, { kind: 'resolution' }> => event.kind === 'resolution')
    .map((event) => event.resolution)
    .filter((resolution) => !requestId || resolution.requestId === requestId);
}
function ledgerText(ledgerPath: string): string { return readFileSync(ledgerPath, 'utf8'); }
async function resolveAnswers(s: SetupResult, requestId: string, answers: unknown): Promise<Response> {
  return await fetch(s.ui + 'api/resolution', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-hozo-token': s.token },
    body: JSON.stringify({ requestId, answers }),
  });
}

test('daemon attaches with experimentalApi:true, exposes codex.question as partial/available, answers with the same JSON-RPC id, settles unconfirmed on resolved and closes/archives honestly', async () => {
  const s = await setup();
  try {
    const { status, host } = await waitAttached(s);
    assert.equal(status.integrations.codex.socketPresent, true);
    assert.equal(status.integrations.codex.attached, true);
    assert.equal(status.integrations.codex.lastError, null);
    assert.equal(status.integrations.codex.experimentalApiDeclared, true, 'Hozo explicitly declared experimentalApi for experimental server requests');
    assert.equal(host.initializeParams.length, 1);
    assert.equal(host.initializeParams[0].capabilities.experimentalApi, true, 'the real initialize params declare experimentalApi:true');
    const codexCaps = status.sourceCapabilities.sources.find((x: any) => x.source === 'codex').capabilities;
    const approval = codexCaps.find((c: any) => c.capability === 'approval');
    const question = codexCaps.find((c: any) => c.capability === 'question');
    assert.equal(approval.support, 'partial');
    assert.equal(approval.state, 'available');
    assert.equal(question.support, 'partial');
    assert.equal(question.state, 'available');
    assert.equal(question.evidence, 'request-resolved');
    assert.deepEqual(question.requirements.map((r: any) => [r.code, r.met]), [
      ['source-enabled', true], ['codex-app-server-control-socket', true], ['codex-app-server-attached', true],
    ]);
    assert.equal(question.limits.includes('codex-question-no-adoption-proof'), true);
    assert.equal(question.limits.includes('codex-question-secret-not-claimed'), true);
    host.loadedThreads = ['thread-1'];
    await waitFor(() => host.resumed.includes('thread-1'), 'thread/loaded/list + thread/resume subscription');
    host.sendUserInput(0, userInputParams());
    const item = await cardForQuestion(s);
    const requestId = item.id;
    assert.match(requestId, /^codex:question:[0-9a-f]{32}$/);
    assert.equal(item.request.source, 'codex');
    assert.equal(item.request.class, 'decide');
    assert.equal(item.request.kind, 'decision');
    assert.equal(item.request.priority, 2);
    assert.equal(item.request.noMerge, true);
    assert.equal(item.request.provenance, 'agent_request');
    assert.equal(item.request.summary, 'Codex 提问：选择哪个部署窗口？');
    assert.match(item.request.evidenceText, /\[部署窗口\] 选择哪个部署窗口？/);
    assert.match(item.request.evidenceText, /选项: 今晚 \(Recommended\) — 影响小 \| 明早 — 更稳妥/);
    assert.equal(item.request.sourceRef.codexQuestionMethod, CODEX_USER_INPUT_METHOD);
    assert.equal(item.request.sourceRef.threadId, 'thread-1');
    assert.equal(item.request.sourceRef.turnId, 'turn-1');
    assert.equal(item.request.sourceRef.itemId, 'call_q1');
    assert.equal(item.request.sourceRef.questionCount, 1);
    assert.equal(typeof item.request.sourceRef.questionRequestId, 'string');
    assert.equal(item.pendingAction.capability, 'codex.question');
    assert.equal(item.pendingAction.options, undefined, 'a question card has no approval options');
    assert.equal(item.pendingAction.questions[0].allowCustom, true, 'isOther=true is exposed as the source fact');
    assert.equal(item.pendingAction.questions[0].multiSelect, undefined, 'Codex questions have no multiSelect');
    assert.equal(host.userInputResponses.length, 0, 'Hozo never auto-answers');
    const quick = await fetch(s.ui + 'api/autonomy/quick-grant', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': s.token },
      body: JSON.stringify({ capability: 'codex.question', toolName: 'x', requestId }),
    });
    assert.equal(quick.status, 400);
    assert.equal((await quick.json() as any).code, 'quick-grant-capability-invalid');
    // Duplicate event delivery (new connection id, same business key) is idempotent.
    host.sendUserInput('srv-dup', userInputParams());
    await delay(40);
    const duplicateCards = (await inbox(s)).items.filter((x: any) => x.pendingAction?.capability === 'codex.question');
    assert.equal(duplicateCards.length, 1);
    assert.equal(host.userInputResponses.length, 0);
    // Answer the real numeric id 0; the write happens only after the user's complete answer.
    const answered = await resolveAnswers(s, requestId, [{ id: 'deploy_window', selected: ['明早'] }]);
    assert.equal(answered.status, 200);
    await waitFor(() => host.userInputResponses.length === 1, 'same-id answers written');
    assert.equal(host.userInputResponses[0].id, 0, 'response uses the same numeric JSON-RPC id');
    assert.deepEqual(host.userInputResponses[0].answers, { deploy_window: { answers: ['明早'] } });
    const submitted = await waitFor(() => resolutionsFor(s.ledgerPath, requestId).find((r) => r.status === 'submitted'), 'submitted resolution');
    assert.equal(submitted.capability, 'codex.question');
    assert.equal(submitted.verb, 'answer');
    assert.equal(submitted.by, 'user');
    assert.equal(submitted.idempotencyKey, requestId + ':answer:1');
    assert.deepEqual(submitted.choice, { questionCount: 1, customCount: 0, choiceDiffered: true });
    assert.equal(submitted.receipt, undefined, 'submitted has no success/adoption receipt');
    assert.equal(JSON.stringify(resolutionsFor(s.ledgerPath, requestId)).includes('明早'), false, 'the selected answer is never stored in a resolution record');
    assert.equal(JSON.stringify(resolutionsFor(s.ledgerPath, requestId)).includes('今晚 (Recommended)'), false, 'option labels never enter resolution records');
    // The real host emits serverRequest/resolved (and no item/completed for this item).
    host.sendNotification('serverRequest/resolved', { threadId: 'thread-1', requestId: 0 });
    const final = await waitFor(() => resolutionsFor(s.ledgerPath, requestId).find((r) => r.status === 'timeout'), 'unconfirmed terminal after resolved');
    assert.equal(final.receipt?.source, 'codex');
    assert.equal(final.receipt?.outcome, CODEX_QUESTION_OUTCOMES.ANSWER_SUBMITTED_UNCONFIRMED);
    assert.match(final.receipt?.detail ?? '', /adoption is unconfirmed/);
    assert.equal(isCodexTerminalResolution(final), true);
    assert.equal(resolutionsFor(s.ledgerPath, requestId).some((r) => r.status === 'succeeded'), false, 'never a success/adoption receipt');
    assert.equal(JSON.stringify(resolutionsFor(s.ledgerPath, requestId)).includes('明早'), false, 'selected answer still absent from every resolution record after terminal settlement');
    await waitFor(async () => {
      const data = await inbox(s);
      return !data.items.some((x: any) => x.id === requestId) && data.surface.groups.find((g: any) => g.id === 'closed').items.some((x: any) => x.id === requestId);
    }, 'terminal question moved to closed');
    const archiveRes = await fetch(s.ui + 'api/archive', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': s.token }, body: JSON.stringify({ requestId }) });
    assert.equal(archiveRes.status, 200);
    const preview: any = await archiveRes.json();
    assert.equal(preview.ok, true);
    assert.equal(preview.preview, true);
    assert.deepEqual(preview.blockers, [], 'terminal unconfirmed question unblocks archive');
    // A late answer click after settlement finds no pending question and writes nothing.
    const late = await resolveAnswers(s, requestId, [{ id: 'deploy_window', selected: ['今晚 (Recommended)'] }]);
    assert.equal(late.status, 404);
    assert.equal(resolutionsFor(s.ledgerPath, requestId).filter((r) => r.status === 'submitted').length, 1);
    // Duplicate question after settlement never writes a second response.
    host.sendUserInput('srv-after', userInputParams());
    await delay(40);
    assert.equal(host.userInputResponses.length, 1);
  } finally { await s.close(); }
});

test('custom answers are accepted only when isOther=true; isOther=false rejects custom text via the API and requires an offered option', async () => {
  const s = await setup();
  try {
    const { host } = await waitAttached(s);
    host.sendUserInput('q-nocustom', userInputParams({
      itemId: 'call_nocustom',
      questions: [{
        id: 'mode', header: 'Mode', question: 'Pick a mode', isOther: false, isSecret: false,
        options: [{ label: 'Fast', description: 'quick' }, { label: 'Safe', description: 'careful' }],
      }],
    }));
    const card = await cardForQuestion(s);
    assert.equal(card.pendingAction.questions[0].allowCustom, false, 'isOther=false is preserved as allowCustom=false');
    const customRejected = await resolveAnswers(s, card.id, [{ id: 'mode', selected: [], custom: 'my own mode' }]);
    assert.equal(customRejected.status, 400);
    assert.match((await customRejected.json() as any).error, /custom answer is not allowed/);
    assert.equal(host.userInputResponses.length, 0);
    assert.equal(resolutionsFor(s.ledgerPath, card.id).length, 0);
    assert.equal((await resolveAnswers(s, card.id, [{ id: 'mode', selected: ['Fast'] }])).status, 200);
    await waitFor(() => host.userInputResponses.length === 1, 'selected label written');
    assert.equal(host.userInputResponses[0].id, 'q-nocustom');
    assert.deepEqual(host.userInputResponses[0].answers, { mode: { answers: ['Fast'] } });
    await waitFor(() => resolutionsFor(s.ledgerPath, card.id).some((r) => r.status === 'submitted'), 'submitted');
    host.sendNotification('serverRequest/resolved', { threadId: 'thread-1', requestId: 'q-nocustom' });
    await waitFor(() => resolutionsFor(s.ledgerPath, card.id).some((r) => r.status === 'timeout'), 'unconfirmed');
    // isOther=true allows custom text; the text is written to the source but never to the ledger.
    const secretive = 'CUSTOM_CHOICE_TEXT_DO_NOT_PERSIST_5b1d';
    host.sendUserInput('q-custom', userInputParams({ itemId: 'call_custom' }));
    const customCard = await cardForQuestion(s, undefined);
    assert.equal(customCard.pendingAction.questions[0].allowCustom, true);
    assert.equal((await resolveAnswers(s, customCard.id, [{ id: 'deploy_window', selected: [], custom: secretive }])).status, 200);
    await waitFor(() => host.userInputResponses.length === 2, 'custom answer written');
    assert.deepEqual(host.userInputResponses[1].answers, { deploy_window: { answers: [secretive] } });
    const customSubmitted = await waitFor(() => resolutionsFor(s.ledgerPath, customCard.id).find((r) => r.status === 'submitted'), 'custom submitted');
    assert.deepEqual(customSubmitted.choice, { questionCount: 1, customCount: 1, choiceDiffered: true });
    assert.equal(ledgerText(s.ledgerPath).includes(secretive), false, 'custom answer text never reaches the ledger');
    host.sendNotification('serverRequest/resolved', { threadId: 'thread-1', requestId: 'q-custom' });
    await waitFor(() => resolutionsFor(s.ledgerPath, customCard.id).some((r) => r.status === 'timeout'), 'custom unconfirmed');
    assert.equal(ledgerText(s.ledgerPath).includes(secretive), false);
  } finally { await s.close(); }
});

test('isSecret and option-less requests stay unclaimed: no card, no ledger request, no response; later visible questions still work', async () => {
  const s = await setup();
  try {
    const { host } = await waitAttached(s);
    host.sendUserInput('q-secret', userInputParams({
      itemId: 'call_secret',
      questions: [{ id: 'token', header: 'Credential', question: 'Enter deployment token', isOther: true, isSecret: true, options: [{ label: 'A', description: '' }] }],
    }));
    host.sendUserInput('q-nooptions', userInputParams({
      itemId: 'call_nooptions',
      questions: [{ id: 'free', header: 'H', question: 'No options?', isOther: true, isSecret: false, options: null }],
    }));
    await delay(120);
    const events = new Ledger(s.ledgerPath).all();
    assert.equal(events.some((e: any) => e.kind === 'request_received' && String(e.request.id).startsWith('codex:question:')), false, 'unclaimed requests create no request/card');
    assert.equal(events.some((e: any) => e.kind === 'resolution'), false);
    assert.equal(host.userInputResponses.length, 0);
    assert.equal((await inbox(s)).items.some((x: any) => x.pendingAction?.capability === 'codex.question'), false);
    const status = await getStatus(s);
    assert.equal(status.integrations.codex.attached, true, 'unclaimed requests keep the attachment alive');
    host.sendUserInput(0, userInputParams({ itemId: 'call_visible' }));
    const card = await cardForQuestion(s);
    assert.equal(card.request.sourceRef.itemId, 'call_visible');
    assert.equal((await resolveAnswers(s, card.id, [{ id: 'deploy_window', selected: ['今晚 (Recommended)'] }])).status, 200);
    await waitFor(() => host.userInputResponses.length === 1, 'visible question answered');
    assert.deepEqual(host.userInputResponses[0].answers, { deploy_window: { answers: ['今晚 (Recommended)'] } });
  } finally { await s.close(); }
});

test('serverRequest/resolved before a Hozo answer clears the card with returned_to_source/question-cleared and sends no JSON-RPC response', async () => {
  const s = await setup();
  try {
    const { host } = await waitAttached(s);
    host.sendUserInput('q-clear', userInputParams());
    const card = await cardForQuestion(s);
    host.sendNotification('serverRequest/resolved', { threadId: 'thread-1', requestId: 'q-clear' });
    const cleared = await waitFor(() => resolutionsFor(s.ledgerPath, card.id).find((r) => r.status === 'returned_to_source'), 'returned_to_source');
    assert.equal(cleared.verb, undefined);
    assert.equal(cleared.by, undefined);
    assert.equal(cleared.receipt?.outcome, CODEX_QUESTION_OUTCOMES.QUESTION_CLEARED);
    assert.match(cleared.error ?? '', /another client may have answered first/);
    assert.equal(host.userInputResponses.length, 0, 'Hozo wrote no response');
    assert.equal(resolutionsFor(s.ledgerPath, card.id).some((r) => r.status === 'submitted' || r.status === 'succeeded'), false);
    await waitFor(async () => {
      const data = await inbox(s);
      return !data.items.some((x: any) => x.id === card.id) && !data.items.some((x: any) => x.pendingAction?.capability === 'codex.question');
    }, 'cleared card removed');
    const late = await resolveAnswers(s, card.id, [{ id: 'deploy_window', selected: ['早'] }]);
    assert.equal(late.status, 404);
    assert.equal(host.userInputResponses.length, 0);
  } finally { await s.close(); }
});

test('source disable and connection loss cancel undecided questions without a response and settle submitted ones as unconfirmed', async () => {
  const s = await setup();
  try {
    const { host } = await waitAttached(s);
    host.sendUserInput('q-disable-pending', userInputParams({ itemId: 'call_disable_pending' }));
    const pendingCard = await cardForQuestion(s);
    writeFileSync(s.sourcesPath, 'version: 1\nsources:\n  codex:\n    enabled: false\n    paths: []\n');
    const cleared = await waitFor(() => resolutionsFor(s.ledgerPath, pendingCard.id).find((r) => r.status === 'returned_to_source'), 'disable cleanup resolution');
    assert.equal(cleared.receipt?.outcome, CODEX_QUESTION_OUTCOMES.CONNECTION_LOST);
    assert.equal(cleared.verb, undefined);
    assert.equal(host.userInputResponses.length, 0);
    assert.equal(host.closed, true, 'the attached client/proxy tunnel is closed on source disable');
    await waitFor(async () => { const st = await getStatus(s); return st.integrations?.codex?.attached !== true; }, 'detached status');
    await waitFor(async () => { const data = await inbox(s); return !data.items.some((x: any) => x.id === pendingCard.id); }, 'card cleared');
    writeFileSync(s.sourcesPath, 'version: 1\nsources:\n  codex:\n    enabled: true\n    paths: []\n');
    await waitFor(async () => { const st = await getStatus(s); return st.integrations?.codex?.attached === true && s.hosts.length === 2; }, 're-enabled source re-attaches');
    const second = s.hosts[1];
    second.sendUserInput('q-lost-submitted', userInputParams({ itemId: 'call_lost_submitted' }));
    const submittedCard = await cardForQuestion(s);
    assert.equal((await resolveAnswers(s, submittedCard.id, [{ id: 'deploy_window', selected: ['明早'] }])).status, 200);
    await waitFor(() => second.userInputResponses.length === 1, 'answer written before loss');
    await waitFor(() => resolutionsFor(s.ledgerPath, submittedCard.id).some((r) => r.status === 'submitted'), 'submitted');
    second.emitClose({ reason: 'error', error: new Error('socket gone') });
    const unconfirmed = await waitFor(() => resolutionsFor(s.ledgerPath, submittedCard.id).find((r) => r.status === 'timeout'), 'unconfirmed after disconnect');
    assert.equal(unconfirmed.receipt?.outcome, CODEX_QUESTION_OUTCOMES.ANSWER_SUBMITTED_UNCONFIRMED);
    assert.match(unconfirmed.receipt?.detail ?? '', /adoption of the answers is unconfirmed/);
    assert.equal(resolutionsFor(s.ledgerPath, submittedCard.id).some((r) => r.status === 'succeeded'), false);
    assert.equal(second.userInputResponses.length, 1, 'no automatic second response');
  } finally { await s.close(); }
});

test('daemon close cancels pending questions honestly; 30s generic sweep does not time out active submitted questions; explicit TTL expires unconfirmed', async () => {
  let now = Date.UTC(2027, 0, 1, 0, 0, 0);
  const s = await setup({ nowMs: () => now, codexAppServer: { outcomeTtlMs: 120_000 } });
  try {
    const { host } = await waitAttached(s);
    host.sendUserInput('q-long', userInputParams({ itemId: 'call_long' }));
    const card = await cardForQuestion(s);
    assert.equal((await resolveAnswers(s, card.id, [{ id: 'deploy_window', selected: ['明早'] }])).status, 200);
    await waitFor(() => host.userInputResponses.length === 1, 'answer written');
    await waitFor(() => resolutionsFor(s.ledgerPath, card.id).some((r) => r.status === 'submitted'), 'submitted');
    now += 31_000;
    await delay(120);
    assert.equal(resolutionsFor(s.ledgerPath, card.id).at(-1)?.status, 'submitted', 'the 30s generic sweep must skip active Codex questions');
    assert.equal((await inbox(s)).items.some((x: any) => x.pendingAction?.capability === 'codex.question'), false, 'submitted is no longer a pending broker card');
    assert.equal((await inbox(s)).surface.groups.find((g: any) => g.id === 'closed').items.some((x: any) => x.id === card.id), false, 'still not closed while awaiting source resolution');
    now += 95_000;
    const expired = await waitFor(() => resolutionsFor(s.ledgerPath, card.id).find((r) => r.status === 'timeout'), 'explicit TTL timeout');
    assert.equal(expired.receipt?.outcome, CODEX_QUESTION_OUTCOMES.ANSWER_SUBMITTED_UNCONFIRMED);
    assert.equal(resolutionsFor(s.ledgerPath, card.id).some((r) => r.status === 'succeeded'), false);
    host.sendNotification('serverRequest/resolved', { threadId: 'thread-1', requestId: 'q-long' });
    await delay(80);
    assert.equal(resolutionsFor(s.ledgerPath, card.id).at(-1)?.status, 'timeout', 'late resolved cannot upgrade a settled unconfirmed record');
    await waitFor(async () => {
      const data = await inbox(s);
      return data.surface.groups.find((g: any) => g.id === 'closed').items.some((x: any) => x.id === card.id);
    }, 'expired question moved to closed');
    // Pending close path on a fresh daemon: an undecided lease is cancelled honestly on close.
    const closing = await setup();
    let closed = false;
    try {
      const attached = await waitAttached(closing);
      attached.host.sendUserInput('q-close', userInputParams({ itemId: 'call_close' }));
      const closeCard = await cardForQuestion(closing);
      await closing.daemon.close();
      closed = true;
      const record = resolutionsFor(closing.ledgerPath, closeCard.id).find((r) => r.status === 'returned_to_source');
      assert.ok(record, 'daemon close records a non-success handoff');
      assert.equal(record!.receipt?.outcome, CODEX_QUESTION_OUTCOMES.CONNECTION_LOST);
      assert.equal(record!.verb, undefined);
      assert.equal(attached.host.userInputResponses.length, 0);
      assert.equal(attached.host.closed, true);
    } finally {
      if (!closed) { try { await closing.daemon.close(); } catch {} }
      try { rmSync(closing.dir, { recursive: true, force: true }); } catch {}
    }
  } finally { await s.close(); }
});

test('restart recovery: old submitted question settles timeout/unconfirmed, old undecided question returns to source, cards close and archive is unblocked even with Codex disabled', async () => {
  const submittedId = 'codex:question:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const undecidedId = 'codex:question:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
  const resolutionId = 'res-restart-question';
  const oldAt = '2027-01-01T00:00:00.000Z';
  const s = await setup({
    codexEnabled: false,
    seed(ledgerPath: string, framePath: string) {
      const ledger = new Ledger(ledgerPath);
      const frame = loadFrame(framePath);
      const requestA: any = {
        id: submittedId, source: 'codex', summary: 'Codex 提问：选择哪个部署窗口？', class: 'decide', priority: 2, kind: 'decision', noMerge: true,
        provenance: 'agent_request',
        sourceRef: { questionRequestId: 'codex:business-restart-q', codexQuestionMethod: CODEX_USER_INPUT_METHOD, threadId: 'thread-old', turnId: 'turn-old', itemId: 'call-old', isBlocking: true, questionCount: 1, questions: [{ id: 'deploy_window', question: '选择哪个部署窗口？', options: [{ label: '今晚 (Recommended)' }], allowCustom: true }] },
      };
      const requestB: any = {
        id: undecidedId, source: 'codex', summary: 'Codex 提问：另一个问题？', class: 'decide', priority: 2, kind: 'decision', noMerge: true,
        provenance: 'agent_request',
        sourceRef: { questionRequestId: 'codex:business-restart-q2', codexQuestionMethod: CODEX_USER_INPUT_METHOD, threadId: 'thread-old', turnId: 'turn-old', itemId: 'call-old-2', isBlocking: true, questionCount: 1, questions: [{ id: 'q2', question: '另一个问题？', options: [{ label: 'A' }], allowCustom: false }] },
      };
      for (const [index, request] of [requestA, requestB].entries()) {
        ledger.append({ kind: 'request_received', at: oldAt, request });
        const allocation: any = { requestIds: [request.id], disposition: 'accept', release: 'wait', execution: 'n/a', form: 'now', priority: 2, visibility: 'surfaced', mergedFrom: [], priorRefs: [], reason: 'decide', decidedAt: oldAt };
        const distinction = attachDistinction(request, frame, allocation);
        ledger.append({ kind: 'allocation', at: oldAt, allocation });
        ledger.append({ kind: 'distinction', at: oldAt, distinction });
        if (index === 0) {
          ledger.append({ kind: 'resolution', at: oldAt, resolution: { id: resolutionId, requestId: submittedId, verb: 'answer', by: 'user', capability: 'codex.question', status: 'submitted', attempt: 1, idempotencyKey: submittedId + ':answer:1', at: oldAt } });
        }
      }
    },
  });
  try {
    const settled = await waitFor(() => resolutionsFor(s.ledgerPath, submittedId).find((r) => r.status === 'timeout'), 'startup restart recovery timeout');
    assert.equal(settled.capability, 'codex.question');
    assert.equal(settled.verb, 'answer');
    assert.equal(settled.by, 'user');
    assert.equal(settled.receipt?.source, 'codex');
    assert.equal(settled.receipt?.outcome, CODEX_QUESTION_OUTCOMES.ANSWER_SUBMITTED_UNCONFIRMED);
    assert.match(settled.receipt?.detail ?? '', /restarted|not attached/);
    assert.equal(isCodexTerminalResolution(settled), true);
    assert.equal(resolutionsFor(s.ledgerPath, submittedId).some((r) => r.status === 'succeeded'), false, 'restart recovery never fabricates success/adoption');
    const cleared = await waitFor(() => resolutionsFor(s.ledgerPath, undecidedId).find((r) => r.status === 'returned_to_source'), 'undecided request recovered to source');
    assert.equal(cleared.receipt?.outcome, CODEX_QUESTION_OUTCOMES.CONNECTION_LOST);
    assert.equal(cleared.verb, undefined);
    assert.equal(cleared.by, undefined);
    assert.equal(isCodexTerminalResolution(cleared), true);
    const status = await getStatus(s);
    assert.equal(status.integrations.codex.attached, false, 'Codex source is disabled and no attacher is connected');
    assert.equal(status.integrations.codex.experimentalApiDeclared, false);
    assert.equal(s.hosts.length, 0);
    await waitFor(async () => {
      const data = await inbox(s);
      const closedIds = data.surface.groups.find((g: any) => g.id === 'closed')?.items.map((x: any) => x.id) ?? [];
      return !data.items.some((x: any) => x.id === submittedId || x.id === undecidedId) && closedIds.includes(submittedId) && closedIds.includes(undecidedId);
    }, 'recovered cards moved to closed');
    for (const requestId of [submittedId, undecidedId]) {
      const archiveRes = await fetch(s.ui + 'api/archive', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': s.token }, body: JSON.stringify({ requestId }) });
      assert.equal(archiveRes.status, 200);
      const preview: any = await archiveRes.json();
      assert.equal(preview.ok, true);
      assert.deepEqual(preview.blockers, [], 'terminal recovered question must unblock archive: ' + requestId);
    }
  } finally { await s.close(); }
});

test('notManaged and excluded questions are not claimed, carded or answered', async () => {
  const notManagedJudge = { class: 'decide', priority: 2, kind: 'decision', intent: 'decision', v: { disagreement: 0.5, monitor: 0.2, option: 0.2, risk: 0.2 }, form: 'now', rationale: 'private question', boundary: 'notManaged', boundaryItem: 'private' };
  const a = await setup({ config: { judgeLlm: true }, judgeFn: async () => notManagedJudge });
  try {
    const { host } = await waitAttached(a);
    host.sendUserInput(0, userInputParams());
    await delay(150);
    const events = new Ledger(a.ledgerPath).all();
    assert.equal(events.some((e: any) => e.kind === 'request_received' && String(e.request.id).startsWith('codex:question:')), false, 'notManaged creates no request/card');
    assert.equal(resolutionsFor(a.ledgerPath).length, 0);
    assert.equal(host.userInputResponses.length, 0);
    assert.equal((await inbox(a)).items.some((x: any) => x.pendingAction?.capability === 'codex.question'), false);
  } finally { await a.close(); }
  const b = await setup({ config: { excludeSessionIds: ['thread-excluded'] } });
  try {
    const { host } = await waitAttached(b);
    host.sendUserInput(0, userInputParams({ threadId: 'thread-excluded' }));
    await delay(120);
    assert.equal(new Ledger(b.ledgerPath).all().some((e: any) => e.kind === 'request_received'), false, 'excluded question is not claimed');
    assert.equal(resolutionsFor(b.ledgerPath).length, 0);
    assert.equal(host.userInputResponses.length, 0);
  } finally { await b.close(); }
});

test('excludeCwd applies to Codex questions via the thread cwd from thread/resume; excludeSessionIds still applies; a non-excluded cwd still claims', async () => {
  const s = await setup({ config: { excludeCwd: ['F:/blocked'], excludeSessionIds: ['thread-excluded'] } });
  try {
    const { host } = await waitAttached(s);
    host.threadCwds = { 'thread-1': 'F:/blocked/sub', 'thread-excluded': 'F:/allowed', 'thread-2': 'F:/allowed' };
    host.loadedThreads = ['thread-1', 'thread-excluded', 'thread-2'];
    await waitFor(() => host.resumed.includes('thread-1') && host.resumed.includes('thread-excluded') && host.resumed.includes('thread-2'), 'subscribed with thread cwds');
    host.sendUserInput('q-blocked', userInputParams({ threadId: 'thread-1', itemId: 'call_blocked' }));
    host.sendUserInput('q-excluded-session', userInputParams({ threadId: 'thread-excluded', itemId: 'call_excluded_session' }));
    await delay(160);
    const events = new Ledger(s.ledgerPath).all();
    assert.equal(events.some((e: any) => e.kind === 'request_received' && String(e.request.id).startsWith('codex:question:')), false, 'excluded cwd/session questions are not claimed or ingested');
    assert.equal(events.some((e: any) => e.kind === 'resolution'), false);
    assert.equal(host.userInputResponses.length, 0, 'Hozo never answers excluded questions');
    const inboxData: any = await inbox(s);
    assert.equal(inboxData.items.some((x: any) => x.pendingAction?.capability === 'codex.question'), false, 'no card for excluded cwd/session');
    assert.equal(inboxData.surface.groups.some((g: any) => (g.items ?? []).some((x: any) => x.pendingAction?.capability === 'codex.question')), false);
    host.sendUserInput('q-allowed', userInputParams({ threadId: 'thread-2', itemId: 'call_allowed' }));
    const card = await cardForQuestion(s);
    assert.equal(card.request.sourceRef.threadId, 'thread-2');
    assert.equal(card.request.sourceRef.itemId, 'call_allowed');
    assert.equal((await resolveAnswers(s, card.id, [{ id: 'deploy_window', selected: ['明早'] }])).status, 200);
    await waitFor(() => host.userInputResponses.length === 1, 'allowed cwd question answered');
    assert.equal(host.userInputResponses[0].id, 'q-allowed');
    assert.deepEqual(host.userInputResponses[0].answers, { deploy_window: { answers: ['明早'] } });
    host.sendNotification('serverRequest/resolved', { threadId: 'thread-2', requestId: 'q-allowed' });
    await waitFor(() => resolutionsFor(s.ledgerPath, card.id).some((r) => r.status === 'timeout'), 'allowed question settles unconfirmed');
  } finally { await s.close(); }
});

test('excludeCwd configured but thread cwd unknown fails closed for Codex questions (no claim, ledger, card or answer)', async () => {
  const s = await setup({ config: { excludeCwd: ['F:/blocked'] } });
  try {
    const { host } = await waitAttached(s);
    host.loadedThreads = ['thread-1'];
    await waitFor(() => host.resumed.includes('thread-1'), 'subscribed without a cwd in the resume response');
    host.sendUserInput('q-unknown-cwd', userInputParams());
    await delay(160);
    const events = new Ledger(s.ledgerPath).all();
    assert.equal(events.some((e: any) => e.kind === 'request_received' && String(e.request.id).startsWith('codex:question:')), false, 'unknown cwd with excludeCwd fails closed before ingest');
    assert.equal(events.some((e: any) => e.kind === 'resolution'), false);
    assert.equal(host.userInputResponses.length, 0);
    assert.equal((await inbox(s)).items.some((x: any) => x.pendingAction?.capability === 'codex.question'), false);
    assert.equal((await getStatus(s)).integrations.codex.attached, true, 'unclaimed question does not disturb attachment');
  } finally { await s.close(); }
});
