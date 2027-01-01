import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { startAttentionDaemon } from '../transport/daemon.js';
import { Ledger } from '../infrastructure/ledger.js';
import type { Allocation, AttentionRequest, Frame, LedgerEvent } from '../core/types.js';
import {
  CodexAppServerClient,
  type CodexTransport,
  type CodexTransportCloseInfo,
} from '../adapters/integrations/codex-app-server.js';
import { attachDistinction } from '../core/distinction.js';
import { activeLedgerEvents } from '../core/archive.js';
import { loadFrame } from '../application/frame.js';

// Isolate config, user home and attention data under one temp root so tests never write the repo
// attention/ runtime state, live ~/.hozo, or the developer's hozo.config.json.
const isolatedConfigDir = mkdtempSync(join(tmpdir(), 'hozo-codex-reply-config-'));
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
  'goal:', '  - { id: g1, text: "codex reply", doneWhen: "ok" }',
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

class FakeCodexReplyTransport implements CodexTransport {
  sent: any[] = [];
  turnStarts: any[] = [];
  threadResumes: string[] = [];
  threadReads: string[] = [];
  threadStarts: any[] = [];
  readStatusByThread: Record<string, 'idle' | 'active' | 'notLoaded'> = {};
  loadedThreads: string[] = ['thread-1'];
  turnMode: 'normal' | 'reject' | 'hang' | 'merge' = 'normal';
  mergeTurnId?: string;
  autoComplete = true;
  nextTurnSeq = 0;
  closed = false;
  private closeNotified = false;
  private dataHandlers = new Set<(chunk: string | Uint8Array) => void>();
  private closeHandlers = new Set<(info: CodexTransportCloseInfo) => void>();
  private stderrHandlers = new Set<(chunk: string) => void>();
  write(data: string): void {
    if (this.closed) throw new Error('fake transport closed');
    for (const line of data.split('\n')) {
      if (!line.trim()) continue;
      const message = JSON.parse(line);
      this.sent.push(message);
      this.handleMessage(message);
    }
  }
  private handleMessage(message: any): void {
    if (message.method === 'initialize') {
      queueMicrotask(() => this.pushMessage({ id: message.id, result: { userAgent: 'fake-codex/0.179.0', codexHome: 'fake', platformFamily: 'test', platformOs: 'test' } }));
      return;
    }
    if (message.method === 'initialized') return;
    if (message.method === 'thread/loaded/list') {
      queueMicrotask(() => this.pushMessage({ id: message.id, result: { data: [...this.loadedThreads], nextCursor: null } }));
      return;
    }
    if (message.method === 'thread/start') {
      this.threadStarts.push(message.params);
      queueMicrotask(() => this.pushMessage({ id: message.id, error: { code: -32600, message: 'thread/start is forbidden in this test' } }));
      return;
    }
    if (message.method === 'thread/resume') {
      const threadId = String(message.params?.threadId);
      this.threadResumes.push(threadId);
      queueMicrotask(() => this.pushMessage({ id: message.id, result: { thread: { id: threadId, sessionId: threadId === 'thread-1' ? 's1' : 's-' + threadId, cwd: 'F:/work', status: { type: 'idle' } } } }));
      return;
    }
    if (message.method === 'thread/read') {
      const threadId = String(message.params?.threadId);
      this.threadReads.push(threadId);
      const status = this.readStatusByThread[threadId] ?? 'idle';
      const statusObj = status === 'active' ? { type: 'active', activeFlags: [] } : status === 'notLoaded' ? { type: 'notLoaded' } : { type: 'idle' };
      queueMicrotask(() => this.pushMessage({ id: message.id, result: { thread: { id: threadId, sessionId: threadId === 'thread-1' ? 's1' : 's-' + threadId, cwd: 'F:/work', status: statusObj } } }));
      return;
    }
    if (message.method === 'turn/start') {
      this.turnStarts.push(message.params);
      const threadId = String(message.params?.threadId);
      if (this.turnMode === 'reject') {
        queueMicrotask(() => this.pushMessage({ id: message.id, error: { code: -32600, message: 'turn rejected by fake host' } }));
        return;
      }
      if (this.turnMode === 'hang') return;
      if (this.turnMode === 'merge' && this.mergeTurnId) {
        const mergedTurnId = this.mergeTurnId;
        queueMicrotask(() => this.pushMessage({ id: message.id, result: { turn: { id: mergedTurnId, status: 'inProgress' } } }));
        return;
      }
      const turnId = 'turn-' + (++this.nextTurnSeq);
      queueMicrotask(() => {
        this.pushMessage({ id: message.id, result: { turn: { id: turnId, status: 'inProgress' } } });
        this.pushMessage({ method: 'turn/started', params: { threadId, turn: { id: turnId, status: 'inProgress' } } });
        if (this.autoComplete) {
          setTimeout(() => {
            this.pushMessage({ method: 'thread/status/changed', params: { threadId, status: { type: 'idle' } } });
            this.pushMessage({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } });
          }, 10);
        }
      });
      return;
    }
  }
  pushMessage(message: unknown): void {
    const chunk = JSON.stringify(message) + '\n';
    for (const handler of [...this.dataHandlers]) handler(chunk);
  }
  emitTurnCompleted(threadId: string, turnId: string, status: string): void {
    this.pushMessage({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status } } });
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
  emitClose(): void {
    if (this.closeNotified) return;
    this.closeNotified = true;
    this.closed = true;
    for (const handler of [...this.closeHandlers]) handler({ reason: 'error', error: new Error('connection lost') });
  }
}

function transcriptCard(id: string, threadId: string, sessionId = 's1', extra: Partial<AttentionRequest> = {}): AttentionRequest {
  return {
    id, source: 'codex', summary: 'Codex 任务完成：' + id,
    class: 'outcome', priority: 1, kind: 'status', provenance: 'agent_output',
    sourceRef: { sessionId, threadId, origin: 'transcript-turn-end', turnId: 't-' + id, transcriptEvent: 'task_complete' },
    ...extra,
  };
}

function allocationFor(request: AttentionRequest): Allocation {
  return {
    requestIds: [request.id], disposition: 'accept', release: 'wait', execution: 'n/a', form: 'now',
    priority: request.priority, visibility: 'surfaced', mergedFrom: [], priorRefs: [], reason: 'outcome', decidedAt: new Date().toISOString(),
  };
}

interface SetupResult {
  dir: string;
  daemon: Awaited<ReturnType<typeof startAttentionDaemon>>;
  ledgerPath: string;
  sourcesPath: string;
  ui: string;
  token: string;
  hosts: FakeCodexReplyTransport[];
  close(): Promise<void>;
}

async function setup(extra: any = {}): Promise<SetupResult> {
  const { codexExtra, configExtra, codexEnabled, attached, seed, ...daemonExtra } = extra;
  const dir = mkdtempSync(join(tmpdir(), 'hozo-codex-reply-'));
  const framePath = join(dir, 'frame.md');
  const ledgerPath = join(dir, 'ledger.jsonl');
  const sourcesPath = join(dir, 'sources.yaml');
  writeFileSync(framePath, FRAME);
  writeFileSync(sourcesPath, 'version: 1\nsources:\n  codex:\n    enabled: ' + (codexEnabled === false ? 'false' : 'true') + '\n    paths: []\n');
  if (typeof seed === 'function') seed(ledgerPath, framePath);
  const codexHome = join(dir, 'codex-home');
  mkdirSync(join(codexHome, 'app-server-control'), { recursive: true });
  if (attached !== false) writeFileSync(join(codexHome, 'app-server-control', 'app-server-control.sock'), '', 'utf8');
  const hosts: FakeCodexReplyTransport[] = [];
  const daemon = await startAttentionDaemon({
    token: 'hook-token', port: 0, framePath, ledgerPath, sourcesPath,
    heartbeatPath: join(dir, 'daemon.json'), spoolPath: join(dir, 'retry.jsonl'),
    config: { intervalSeconds: 3600, excludeCwd: [], excludeSessionIds: [], prepareLlm: false, judgeLlm: false, ...(configExtra ?? {}) },
    uiPort: 0, tickIntervalMs: 25,
    ...daemonExtra,
    codexAppServer: {
      env: { ...process.env, CODEX_HOME: codexHome },
      loadedListPollMs: 5, socketProbeMs: 30, attachRetryDelaysMs: [5, 10, 20],
      requestTimeoutMs: 400,
      ...(codexExtra ?? {}),
      createClient: (options) => {
        const transport = new FakeCodexReplyTransport();
        hosts.push(transport);
        return new CodexAppServerClient(transport, {
          experimentalApi: options.experimentalApi,
          unhandledServerRequestPolicy: options.unhandledServerRequestPolicy,
          requestTimeoutMs: options.requestTimeoutMs,
          onEvent: options.onEvent,
          ...(options.onNotification ? { onNotification: options.onNotification } : {}),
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

function seedWithCard(extraRequests: AttentionRequest[] = []): (ledgerPath: string, framePath: string) => void {
  return (ledgerPath, framePath) => {
    const ledger = new Ledger(ledgerPath);
    const frame = loadFrame(framePath);
    for (const request of extraRequests) {
      ledger.append({ kind: 'request_received', at: '2027-01-01T00:00:00.000Z', request });
      const allocation = allocationFor(request);
      const distinction = attachDistinction(request, frame as Frame, allocation);
      ledger.append({ kind: 'allocation', at: allocation.decidedAt, allocation });
      ledger.append({ kind: 'distinction', at: allocation.decidedAt, distinction });
    }
  };
}

async function getStatus(s: SetupResult): Promise<any> {
  return await (await fetch(s.ui.replace(/\/$/, '') + '/api/status')).json();
}
async function waitAttached(s: SetupResult): Promise<FakeCodexReplyTransport> {
  await waitFor(async () => (await getStatus(s)).integrations?.codex?.attached === true, 'Codex app-server attached');
  const host = s.hosts[s.hosts.length - 1];
  await waitFor(() => host.threadResumes.includes('thread-1'), 'attacher subscribed to the seeded thread');
  return host;
}
async function postReply(s: SetupResult, body: Record<string, unknown>, token: string | null = s.token): Promise<{ status: number; json: any }> {
  const res = await fetch(s.ui.replace(/\/$/, '') + '/api/codex/reply', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { 'x-hozo-token': token } : {}) },
    body: JSON.stringify(body),
  });
  let json: any = null;
  try { json = await res.json(); } catch { /* ignore */ }
  return { status: res.status, json };
}
function replies(ledgerPath: string) {
  return new Ledger(ledgerPath).all().filter((e): e is Extract<LedgerEvent, { kind: 'codex_reply' }> => e.kind === 'codex_reply').map(e => e.reply);
}
function latestReply(ledgerPath: string, replyId: string) {
  return replies(ledgerPath).filter(r => r.replyId === replyId).pop();
}

test('Codex reply API happy path: real turn/start on the mapped thread, correlated turn/completed, read model, idempotent double-click', async () => {
  const card = transcriptCard('codex:s1:t1:complete', 'thread-1');
  const s = await setup({ seed: seedWithCard([card]) });
  try {
    const host = await waitAttached(s);
    const status = await getStatus(s);
    assert.equal(status.integrations.codex.attached, true);
    assert.equal(status.codexReplyAvailable, true, 'attached + source enabled advertises Codex reply');
    const inbox = await (await fetch(s.ui.replace(/\/$/, '') + '/api/inbox')).json();
    const before = JSON.stringify(inbox);
    assert.equal(before.includes('"codexReply"'), false, 'no reply state is invented before a real record exists');

    // auth + validation failures happen before any record/turn
    const noAuth = await postReply(s, { requestId: card.id, text: 'go on' }, null);
    assert.equal(noAuth.status, 401);
    const empty = await postReply(s, { requestId: card.id, text: '   ' });
    assert.equal(empty.status, 400);
    assert.equal(empty.json.code, 'text_required');
    const tooLong = await postReply(s, { requestId: card.id, text: 'x'.repeat(4001) });
    assert.equal(tooLong.status, 400);
    assert.equal(tooLong.json.code, 'text_too_long');
    assert.equal(host.turnStarts.length, 0);
    assert.equal(replies(s.ledgerPath).length, 0);

    const ok = await postReply(s, { requestId: card.id, text: '  please continue  ', sessionId: 's1' });
    assert.equal(ok.status, 200, JSON.stringify(ok.json));
    assert.equal(ok.json.ok, true);
    assert.equal(ok.json.idempotent, false);
    const replyId = ok.json.replyId;
    assert.ok(replyId);
    assert.equal(ok.json.reply.threadId, 'thread-1');
    assert.equal(ok.json.reply.text, 'please continue');
    assert.ok(['running', 'succeeded'].includes(ok.json.reply.state));
    const done = await waitFor(() => {
      const r = latestReply(s.ledgerPath, replyId);
      return r?.state === 'succeeded' ? r : undefined;
    }, 'reply correlated to real turn/completed');
    assert.equal(done.itemId, card.id);
    assert.equal(done.turnId, 'turn-1');
    assert.equal(done.turnStatus, 'completed');
    assert.ok(done.completedAt);
    assert.equal(done.errorCode, undefined);

    assert.equal(host.turnStarts.length, 1, 'exactly one turn/start');
    assert.deepEqual(host.turnStarts[0], { threadId: 'thread-1', input: [{ type: 'text', text: 'please continue' }] }, 'turn/start carries only the user text on the existing thread');
    assert.equal(host.threadStarts.length, 0, 'Hozo never calls thread/start');
    assert.equal(host.threadReads.includes('thread-1'), true, 'idle preflight used thread/read');

    // double-click / same text: idempotent replay, no second turn
    const again = await postReply(s, { requestId: card.id, text: 'please continue', sessionId: 's1' });
    assert.equal(again.status, 200);
    assert.equal(again.json.idempotent, true);
    assert.equal(again.json.reply.replyId, replyId);
    const againWithId = await postReply(s, { requestId: card.id, text: 'please continue', sessionId: 's1', replyId });
    assert.equal(againWithId.status, 200);
    assert.equal(againWithId.json.idempotent, true);
    assert.equal(host.turnStarts.length, 1, 'double-click produces no second turn');
    const different = await postReply(s, { requestId: card.id, text: 'something else' });
    assert.equal(different.status, 409);
    assert.equal(different.json.code, 'item_already_replied');
    assert.equal(host.turnStarts.length, 1);

    const inboxAfter = await (await fetch(s.ui.replace(/\/$/, '') + '/api/inbox')).json();
    let attachedReply: any;
    for (const group of inboxAfter.surface?.groups ?? inboxAfter.groups ?? []) {
      for (const item of group.items ?? []) if (item.id === card.id) attachedReply = item.codexReply;
    }
    const allItems = JSON.stringify(inboxAfter);
    assert.equal(allItems.includes('"codexReply"'), true, 'read model attaches the latest codexReply to the card');
    if (!attachedReply) {
      const groups = inboxAfter.surface?.groups ?? inboxAfter.groups ?? [];
      for (const g of groups) for (const it of g.items ?? []) if (it.codexReply) attachedReply = it.codexReply;
    }
    assert.ok(attachedReply, 'codexReply present on the seeded card');
    assert.equal(attachedReply.state, 'succeeded');
    assert.equal(attachedReply.turnStatus, 'completed');
    assert.equal(attachedReply.retryable, false, 'succeeded is never retryable');

    // Archive overlay: the codex_reply ledger event of an archived item leaves activeLedgerEvents,
    // status.recent and the read model (never a ghost reply for an archived card).
    new Ledger(s.ledgerPath).append({ kind: 'archive', at: new Date().toISOString(), archiveId: 'archive-codex-reply-test', triggerRequestId: card.id, requestIds: [card.id], scope: 'request', actor: 'user', reason: 'manual_archive' });
    const activeAfterArchive = activeLedgerEvents(new Ledger(s.ledgerPath).all());
    assert.equal(activeAfterArchive.some((e) => e.kind === 'codex_reply' && e.reply.itemId === card.id), false, 'archived item codex_reply event is excluded from active ledger events');
    const statusAfterArchive = await getStatus(s);
    assert.equal((statusAfterArchive.recent ?? []).some((e: any) => e.kind === 'codex_reply'), false, 'status.recent no longer shows the archived item codex_reply');
    const inboxAfterArchive: any = await (await fetch(s.ui.replace(/\/$/, '') + '/api/inbox')).json();
    assert.equal(JSON.stringify(inboxAfterArchive).includes(card.id), false, 'archived card leaves the inbox');
    assert.equal(JSON.stringify(inboxAfterArchive).includes('"codexReply"'), false, 'no codexReply projection survives for the archived item');
  } finally {
    await s.close();
  }
});

test('Codex reply targets and gates: non-transcript cards, archived items, source disabled and unattached fail closed', async () => {
  const transcript = transcriptCard('codex:s1:t1:complete', 'thread-1');
  const approval: AttentionRequest = {
    id: 'codex:approval:0123456789abcdef0123456789abcdef', source: 'codex', summary: 'Codex 请求批准执行命令：echo x',
    class: 'decide', priority: 2, kind: 'decision', noMerge: true, provenance: 'agent_request',
    sourceRef: { approvalRequestId: 'b', codexApprovalMethod: 'item/commandExecution/requestApproval', threadId: 'thread-1', turnId: 't1', itemId: 'call_1' },
  };
  const question: AttentionRequest = {
    id: 'codex:question:0123456789abcdef0123456789abcdef', source: 'codex', summary: 'Codex 提问：pick one',
    class: 'decide', priority: 2, kind: 'decision', noMerge: true, provenance: 'agent_request',
    sourceRef: { questionRequestId: 'q', codexQuestionMethod: 'item/tool/requestUserInput', threadId: 'thread-1', turnId: 't1', itemId: 'call_2', questions: [] },
  };
  const handmade: AttentionRequest = {
    id: 'handmade-codex-card', source: 'codex', summary: 'not a transcript turn-end',
    class: 'outcome', priority: 1, sourceRef: { sessionId: 's1', threadId: 'thread-1' },
  };
  const archived = transcriptCard('codex:s1:t9:complete', 'thread-9', 's1');
  const seed = (ledgerPath: string, framePath: string) => {
    seedWithCard([transcript, approval, question, handmade, archived])(ledgerPath, framePath);
    new Ledger(ledgerPath).append({ kind: 'archive', at: new Date().toISOString(), archiveId: 'archive-test', triggerRequestId: archived.id, requestIds: [archived.id], scope: 'request', actor: 'user', reason: 'manual_archive' });
  };
  const s = await setup({ seed });
  try {
    const host = await waitAttached(s);
    for (const [target, label] of [[approval, 'approval card'], [question, 'question card'], [handmade, 'hand-authored card']] as const) {
      const res = await postReply(s, { requestId: target.id, text: 'reply?' });
      assert.equal(res.status, 400, label + ' is not replyable');
      assert.equal(res.json.code, 'invalid_target');
    }
    const archivedRes = await postReply(s, { requestId: archived.id, text: 'reply?' });
    assert.equal(archivedRes.status, 409);
    assert.equal(archivedRes.json.code, 'archived');
    assert.equal(host.turnStarts.length, 0, 'no invalid target ever triggers turn/start');
    assert.equal(replies(s.ledgerPath).length, 0, 'no reply records are created for invalid targets');
  } finally {
    await s.close();
  }

  const disabled = await setup({ codexEnabled: false, seed: seedWithCard([transcript]) });
  try {
    const status = await getStatus(disabled);
    assert.equal(status.codexReplyAvailable, false);
    assert.equal(status.integrations.codex.attached, false);
    const res = await postReply(disabled, { requestId: transcript.id, text: 'reply?' });
    assert.equal(res.status, 409);
    assert.equal(res.json.code, 'source_disabled');
    assert.equal(replies(disabled.ledgerPath).length, 0);
  } finally {
    await disabled.close();
  }

  const unattached = await setup({ attached: false, seed: seedWithCard([transcript]) });
  try {
    const status = await getStatus(unattached);
    assert.equal(status.codexReplyAvailable, false, 'source enabled but not attached is not available');
    const res = await postReply(unattached, { requestId: transcript.id, text: 'reply?' });
    assert.equal(res.status, 503);
    assert.equal(res.json.code, 'not_attached');
    assert.equal(replies(unattached.ledgerPath).length, 0);
  } finally {
    await unattached.close();
  }
});

test('Codex reply preflight: active turn rejected before send, explicit retry, concurrent double-click yields one turn, unconfirmed never resends', async () => {
  const card1 = transcriptCard('codex:s1:t1:complete', 'thread-1');
  const card2 = transcriptCard('codex:s1:t2:complete', 'thread-1');
  const card3 = transcriptCard('codex:s1:t3:complete', 'thread-1');
  const s = await setup({ seed: seedWithCard([card1, card2, card3]) });
  try {
    const host = await waitAttached(s);
    host.readStatusByThread['thread-1'] = 'active';
    const active = await postReply(s, { requestId: card1.id, text: 'go on' });
    assert.equal(active.status, 409);
    assert.equal(active.json.code, 'thread_active');
    assert.equal(active.json.retryable, true);
    assert.equal(active.json.reply.state, 'failed');
    assert.equal(active.json.reply.errorCode, 'thread_active');
    assert.equal(host.turnStarts.length, 0, 'active turn: nothing is sent');
    const failedId = active.json.reply.replyId;

    host.readStatusByThread['thread-1'] = 'idle';
    const retry = await postReply(s, { requestId: card1.id, text: 'go on', replyId: failedId });
    assert.equal(retry.status, 200, JSON.stringify(retry.json));
    assert.equal(retry.json.retry, true);
    assert.equal(retry.json.reply.replyId, failedId, 'explicit retry reuses the same replyId');
    assert.equal(host.turnStarts.length, 1);
    await waitFor(() => latestReply(s.ledgerPath, failedId)?.state === 'succeeded', 'retry turn completed');
    assert.equal(host.turnStarts.length, 1);

    // card2: concurrent double-click while the first request is still waiting for turn/start.
    host.turnMode = 'hang';
    const first = postReply(s, { requestId: card2.id, text: 'double click' });
    await waitFor(async () => latestReply(s.ledgerPath, replies(s.ledgerPath).filter(r => r.itemId === card2.id)[0]?.replyId) !== undefined, 'submitting record created');
    const replyId2 = replies(s.ledgerPath).filter(r => r.itemId === card2.id)[0].replyId;
    const second = await postReply(s, { requestId: card2.id, text: 'double click' });
    assert.equal(second.status, 200, JSON.stringify(second.json));
    assert.equal(second.json.idempotent, true);
    assert.equal(second.json.reply.replyId, replyId2);
    assert.equal(host.turnStarts.length, 2, 'only one new turn/start for the double-click pair');
    const firstRes = await first;
    assert.equal(firstRes.status, 409, 'an unconfirmed turn/start timeout is never returned as 2xx success');
    assert.equal(firstRes.json.ok, false);
    assert.equal(firstRes.json.code, 'turn_start_timeout');
    assert.equal(firstRes.json.retryable, false);
    assert.equal(firstRes.json.unconfirmed, true);
    assert.equal(firstRes.json.reply.state, 'unconfirmed');
    const unc = await waitFor(() => latestReply(s.ledgerPath, replyId2)?.state === 'unconfirmed' ? latestReply(s.ledgerPath, replyId2) : undefined, 'turn/start timeout becomes unconfirmed');
    assert.equal(unc.errorCode, 'turn_start_timeout');
    assert.equal(host.turnStarts.length, 2);
    const resend = await postReply(s, { requestId: card2.id, text: 'double click', replyId: replyId2 });
    assert.equal(resend.status, 409);
    assert.equal(resend.json.ok, false, 'unconfirmed replay is never reported as success');
    assert.equal(resend.json.code, 'turn_start_timeout', 'replay reports the persisted record errorCode');
    assert.equal(resend.json.retryable, false);
    assert.equal(resend.json.unconfirmed, true);
    assert.equal(resend.json.reply.state, 'unconfirmed');
    assert.equal(resend.json.reply.errorCode, 'turn_start_timeout');
    assert.equal(host.turnStarts.length, 2, 'unconfirmed replies are never resent, even with the same replyId');

    // A turn/start that returns a turn id already observed before the request was merged into an
    // existing active turn: unconfirmed (turn_not_created), non-2xx, no running record, no retry.
    host.turnMode = 'merge';
    host.mergeTurnId = 'turn-existing';
    host.pushMessage({ method: 'turn/started', params: { threadId: 'thread-1', turn: { id: 'turn-existing', status: 'inProgress' } } });
    await delay(50);
    const preexistingRequests = host.turnStarts.length;
    const merged = await postReply(s, { requestId: card3.id, text: 'merged input' });
    assert.equal(merged.status, 409, JSON.stringify(merged.json));
    assert.equal(merged.json.ok, false);
    assert.equal(merged.json.code, 'turn_not_created');
    assert.equal(merged.json.retryable, false);
    assert.equal(merged.json.unconfirmed, true);
    assert.equal(merged.json.reply.state, 'unconfirmed');
    assert.equal(merged.json.reply.turnId, undefined, 'merged input never records the pre-existing turn as this reply turn');
    assert.equal(host.turnStarts.length, preexistingRequests + 1);
    const mergedAgain = await postReply(s, { requestId: card3.id, text: 'merged input', replyId: merged.json.replyId });
    assert.equal(mergedAgain.status, 409);
    assert.equal(mergedAgain.json.ok, false);
    assert.equal(mergedAgain.json.code, 'turn_not_created');
    assert.equal(mergedAgain.json.retryable, false);
    assert.equal(mergedAgain.json.unconfirmed, true);
    assert.equal(mergedAgain.json.replyId, merged.json.replyId);
    assert.equal(mergedAgain.json.reply.state, 'unconfirmed');
    assert.equal(mergedAgain.json.reply.errorCode, 'turn_not_created');
    assert.equal(host.turnStarts.length, preexistingRequests + 1, 'merged unconfirmed reply is never resent');
  } finally {
    await s.close();
  }
});

test('Codex reply outcomes: explicit RPC rejection is retryable failed; failed/interrupted turns are not retryable; connection loss is unconfirmed; restart unconfirmed', async () => {
  const card1 = transcriptCard('codex:s1:t1:complete', 'thread-1');
  const card2 = transcriptCard('codex:s1:t2:complete', 'thread-1');
  const s = await setup({ seed: seedWithCard([card1, card2]) });
  try {
    const host = await waitAttached(s);
    host.turnMode = 'reject';
    const rejected = await postReply(s, { requestId: card1.id, text: 'go' });
    assert.equal(rejected.status, 502);
    assert.equal(rejected.json.code, 'turn_start_rejected');
    assert.equal(rejected.json.retryable, true);
    assert.equal(rejected.json.reply.state, 'failed');
    assert.equal(rejected.json.reply.turnId, undefined, 'no turnId before the host accepted anything');
    const replyId = rejected.json.reply.replyId;
    assert.equal(host.turnStarts.length, 1);

    host.turnMode = 'normal';
    host.autoComplete = false;
    const retry = await postReply(s, { requestId: card1.id, text: 'go', replyId });
    assert.equal(retry.status, 200, JSON.stringify(retry.json));
    assert.equal(retry.json.reply.state, 'running');
    assert.equal(retry.json.reply.turnId, 'turn-1');
    assert.equal(host.turnStarts.length, 2);

    // Explicit failed turn/completed: terminal failed, not retryable with the same replyId.
    host.emitTurnCompleted('thread-1', 'turn-1', 'failed');
    const failed = await waitFor(() => latestReply(s.ledgerPath, replyId)?.state === 'failed' ? latestReply(s.ledgerPath, replyId) : undefined, 'failed turn recorded');
    assert.equal(failed.errorCode, 'turn_failed');
    assert.equal(failed.turnStatus, 'failed');
    assert.equal(isRetryCodex(failed), false);
    const noRetry = await postReply(s, { requestId: card1.id, text: 'go', replyId });
    assert.equal(noRetry.status, 409);
    assert.equal(noRetry.json.code, 'reply_not_retryable');
    assert.equal(noRetry.json.ok, false, 'a terminal failed replay keeps ok:false');
    assert.equal(noRetry.json.retryable, false);
    assert.equal(noRetry.json.reply.state, 'failed');
    assert.equal(noRetry.json.reply.errorCode, 'turn_failed');
    assert.equal(host.turnStarts.length, 2);

    // card2: running reply, then connection loss -> unconfirmed.
    const run = await postReply(s, { requestId: card2.id, text: 'go again' });
    assert.equal(run.status, 200, JSON.stringify(run.json));
    assert.equal(run.json.reply.state, 'running');
    const replyId2 = run.json.reply.replyId;
    assert.equal(host.turnStarts.length, 3);
    host.emitClose();
    const unc = await waitFor(() => latestReply(s.ledgerPath, replyId2)?.state === 'unconfirmed' ? latestReply(s.ledgerPath, replyId2) : undefined, 'connection loss unconfirmed');
    assert.equal(unc.errorCode, 'connection_lost');
    host.emitTurnCompleted('thread-1', 'turn-2', 'completed');
    assert.equal(latestReply(s.ledgerPath, replyId2)?.state, 'unconfirmed', 'a late completion never upgrades unconfirmed');
    assert.equal(host.turnStarts.length, 3, 'connection loss never resends');
  } finally {
    await s.close();
  }

  // Restart recovery: a submitting record left by a previous process becomes unconfirmed; same item never resends.
  const restartedCard = transcriptCard('codex:s1:t7:complete', 'thread-7', 's1');
  const seed = (ledgerPath: string, framePath: string) => {
    seedWithCard([restartedCard])(ledgerPath, framePath);
    new Ledger(ledgerPath).append({ kind: 'codex_reply', at: '2027-01-01T00:00:00.000Z', reply: {
      replyId: 'reply-from-previous-process', itemId: restartedCard.id, threadId: 'thread-7', sessionId: 's1', text: 'old text',
      state: 'submitting', at: '2027-01-01T00:00:00.000Z', updatedAt: '2027-01-01T00:00:00.000Z',
    } });
  };
  const restarted = await setup({ seed });
  try {
    const host = await waitAttached(restarted);
    const rec = latestReply(restarted.ledgerPath, 'reply-from-previous-process');
    assert.equal(rec?.state, 'unconfirmed', 'restart turns any leftover active Codex reply into unconfirmed');
    assert.equal(rec?.errorCode, 'daemon_restart');
    const res = await postReply(restarted, { requestId: restartedCard.id, text: 'old text' });
    assert.equal(res.status, 409, 'restart never resends an old reply');
    assert.equal(host.turnStarts.length, 0);
  } finally {
    await restarted.close();
  }
});

function isRetryCodex(r: { state: string; errorCode?: string } | undefined): boolean {
  return !!r && r.state === 'failed' && ['not_attached', 'source_disabled', 'thread_active', 'thread_unavailable', 'thread_resume_failed', 'thread_system_error', 'thread_status_unknown', 'thread_map_mismatch', 'turn_start_rejected'].includes(r.errorCode ?? '');
}
