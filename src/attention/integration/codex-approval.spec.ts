import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { startAttentionDaemon } from '../transport/daemon.js';
import { Ledger } from '../infrastructure/ledger.js';
import type { LedgerEvent, ResolutionRecord } from '../core/types.js';
import {
  CODEX_COMMAND_APPROVAL_METHOD,
  CodexAppServerClient,
  type CodexTransport,
  type CodexTransportCloseInfo,
} from '../adapters/integrations/codex-app-server.js';
import { CODEX_APPROVAL_OUTCOMES } from '../core/codex-approval-outcomes.js';
import { attachDistinction } from '../core/distinction.js';
import { loadFrame } from '../application/frame.js';

// Isolate config, user home and attention data under one temp root so tests never write the repo
// attention/ runtime state, live ~/.hozo, or the developer's hozo.config.json.
const isolatedConfigDir = mkdtempSync(join(tmpdir(), 'hozo-codex-approval-config-'));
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
  'goal:', '  - { id: g1, text: "codex approval", doneWhen: "ok" }',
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
  resumed: string[] = [];
  approvalResponses: Array<{ id: any; decision: string }> = [];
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
      queueMicrotask(() => this.pushMessage({ id: message.id, result: { thread: { id: message.params.threadId, sessionId: 'session-' + message.params.threadId } } }));
      return;
    }
    if (message.method === undefined && message.id !== undefined && message.result && typeof message.result.decision === 'string') {
      this.approvalResponses.push({ id: message.id, decision: message.result.decision });
    }
  }
  pushMessage(message: unknown): void {
    const chunk = JSON.stringify(message) + '\n';
    for (const handler of [...this.dataHandlers]) handler(chunk);
  }
  sendApproval(rpcId: string | number, params: Record<string, unknown>): void {
    this.pushMessage({ id: rpcId, method: CODEX_COMMAND_APPROVAL_METHOD, params });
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

function commandApprovalParams(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    threadId: 'thread-1', turnId: 'turn-1', itemId: 'item-1', startedAtMs: 1000,
    command: 'echo hello', cwd: 'F:/work', reason: 'needs approval to run a command',
    approvalId: 'appr-1', kind: 'command', availableDecisions: ['accept', 'acceptWithExecpolicyAmendment', 'cancel'],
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
  const dir = mkdtempSync(join(tmpdir(), 'hozo-codex-approval-'));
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
  const result: SetupResult = {
    dir, daemon, ledgerPath, sourcesPath, ui: daemon.ui!.url, token: m![1], hosts,
    async close() {
      try { await daemon.close(); } catch { /* best effort */ }
      try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
    },
  };
  return result;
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
async function cardFor(s: SetupResult, requestId?: string): Promise<any> {
  return await waitFor(async () => {
    const data = await inbox(s);
    const items = data?.items ?? [];
    return items.find((item: any) => item.pendingAction?.capability === 'codex.approval' && (!requestId || item.id === requestId));
  }, 'codex.approval card');
}
function resolutionsFor(ledgerPath: string, requestId?: string): ResolutionRecord[] {
  return (new Ledger(ledgerPath).all() as LedgerEvent[])
    .filter((event): event is Extract<LedgerEvent, { kind: 'resolution' }> => event.kind === 'resolution')
    .map((event) => event.resolution)
    .filter((resolution) => !requestId || resolution.requestId === requestId);
}
function ledgerText(ledgerPath: string): string { return readFileSync(ledgerPath, 'utf8'); }
async function resolveVerb(s: SetupResult, requestId: string, verb: string): Promise<Response> {
  return await fetch(s.ui + 'api/resolution', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-hozo-token': s.token },
    body: JSON.stringify({ requestId, verb }),
  });
}

test('daemon auto-attaches, subscribes loaded threads, claims a codex.approval card and settles accept via item.completed', async () => {
  const s = await setup();
  try {
    const { status, host } = await waitAttached(s);
    assert.equal(status.integrations.codex.socketPresent, true);
    assert.equal(status.integrations.codex.attached, true);
    assert.equal(status.integrations.codex.lastError, null);
    assert.equal(status.integrations.codex.experimentalApiDeclared, true, 'the attacher declares experimentalApi:true');
    assert.equal(host.initializeParams[0].capabilities.experimentalApi, true, 'initialize params carry the experimentalApi declaration');
    const codexApproval = status.sourceCapabilities.sources.find((x: any) => x.source === 'codex').capabilities.find((c: any) => c.capability === 'approval');
    assert.equal(codexApproval.support, 'partial');
    assert.equal(codexApproval.state, 'available');
    assert.equal(codexApproval.evidence, 'item-outcome');
    assert.deepEqual(codexApproval.requirements.map((r: any) => [r.code, r.met]), [
      ['source-enabled', true], ['codex-app-server-control-socket', true], ['codex-app-server-attached', true],
    ]);
    host.loadedThreads = ['thread-1'];
    await waitFor(() => host.resumed.includes('thread-1'), 'thread/loaded/list + thread/resume subscription');
    assert.equal(host.initializeCount, 1);
    host.sendApproval('srv-1', commandApprovalParams());
    const item = await cardFor(s);
    const requestId = item.id;
    assert.match(requestId, /^codex:approval:[0-9a-f]{32}$/);
    assert.equal(item.request.source, 'codex');
    assert.equal(item.request.class, 'decide');
    assert.equal(item.request.kind, 'decision');
    assert.equal(item.request.priority, 2);
    assert.equal(item.request.noMerge, true);
    assert.equal(item.request.evidenceText, undefined, 'raw command/diff is never copied into evidenceText');
    assert.match(item.request.summary, /^Codex 请求批准执行命令：echo hello/);
    assert.ok(item.request.summary.length <= 400);
    assert.equal(item.request.sourceRef.approvalRequestId.startsWith('codex:'), true);
    assert.equal(item.request.sourceRef.codexApprovalMethod, CODEX_COMMAND_APPROVAL_METHOD);
    assert.equal(item.request.sourceRef.threadId, 'thread-1');
    assert.equal(item.request.sourceRef.turnId, 'turn-1');
    assert.equal(item.request.sourceRef.itemId, 'item-1');
    assert.equal(item.request.sourceRef.approvalId, 'appr-1');
    assert.deepEqual(item.request.sourceRef.safeDecisions, ['accept', 'decline', 'cancel']);
    assert.equal(item.pendingAction.capability, 'codex.approval');
    assert.deepEqual(item.pendingAction.options.map((o: any) => o.verb), ['allow_once', 'reject']);
    assert.equal(host.approvalResponses.length, 0, 'Hozo never auto-approves or auto-declines');
    assert.equal(ledgerText(s.ledgerPath).includes('acceptWithExecpolicyAmendment'), false, 'unsafe server-offered expansion decisions stay out of the ledger');
    // No quick-grant / automatic grant path is exposed for codex.approval.
    const quick = await fetch(s.ui + 'api/autonomy/quick-grant', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': s.token },
      body: JSON.stringify({ capability: 'codex.approval', toolName: 'exec', requestId }),
    });
    assert.equal(quick.status, 400);
    assert.equal((await quick.json() as any).code, 'quick-grant-capability-invalid');
    // Duplicate event delivery (new connection id, same business key) is idempotent.
    host.sendApproval('srv-1-dup', commandApprovalParams());
    await delay(40);
    const duplicateCards = (await inbox(s)).items.filter((x: any) => x.pendingAction?.capability === 'codex.approval');
    assert.equal(duplicateCards.length, 1);
    const allowed = await resolveVerb(s, requestId, 'allow_once');
    assert.equal(allowed.status, 200);
    await waitFor(() => host.approvalResponses.some((r) => r.id === 'srv-1' && r.decision === 'accept'), 'accept JSON-RPC result written');
    const submitted = await waitFor(() => resolutionsFor(s.ledgerPath, requestId).find((r) => r.status === 'submitted'), 'submitted resolution');
    assert.equal(submitted.capability, 'codex.approval');
    assert.equal(submitted.verb, 'allow_once');
    assert.equal(submitted.by, 'user');
    assert.equal(submitted.receipt, undefined, 'submitted has no success receipt');
    assert.equal(submitted.idempotencyKey, requestId + ':allow_once:1');
    // resolved after Hozo submitted is not a success and does not time out early.
    host.sendNotification('serverRequest/resolved', { threadId: 'thread-1', requestId: 'srv-1' });
    await delay(60);
    assert.equal(resolutionsFor(s.ledgerPath, requestId).at(-1)?.status, 'submitted');
    host.sendNotification('item/completed', { threadId: 'thread-1', turnId: 'turn-1', item: { id: 'item-1', type: 'commandExecution', status: 'completed' } });
    host.sendNotification('turn/completed', { threadId: 'thread-1', turn: { id: 'turn-1', status: 'completed' } });
    const settled = await waitFor(() => resolutionsFor(s.ledgerPath, requestId).find((r) => r.status === 'succeeded'), 'succeeded via item/completed');
    assert.equal(settled.receipt?.source, 'codex');
    assert.equal(settled.receipt?.outcome, CODEX_APPROVAL_OUTCOMES.APPROVED_ITEM_COMPLETED);
    assert.match(settled.receipt?.detail ?? '', /does not prove task completion or delivery/);
    assert.equal(settled.verb, 'allow_once');
    // A terminal Codex outcome closes the card out of the inbox into the closed surface group.
    await waitFor(async () => {
      const data = await inbox(s);
      return !data.items.some((x: any) => x.id === requestId) && data.surface.groups.find((g: any) => g.id === 'closed').items.some((x: any) => x.id === requestId);
    }, 'terminal Codex card moved to closed');
    // Duplicate approval after settlement never writes a second response.
    host.sendApproval('srv-after', commandApprovalParams());
    await delay(40);
    assert.equal(host.approvalResponses.length, 1);
  } finally {
    await s.close();
  }
});

test('user reject writes decline and item.completed declined settles codex-declined-item-declined; opposite status is a failed conflict', async () => {
  const s = await setup();
  try {
    const { host } = await waitAttached(s);
    host.loadedThreads = ['thread-1'];
    await waitFor(() => host.resumed.includes('thread-1'), 'subscribed');
    host.sendApproval('srv-decline', commandApprovalParams({ approvalId: 'appr-decline' }));
    const card = await cardFor(s);
    assert.equal((await resolveVerb(s, card.id, 'reject')).status, 200);
    await waitFor(() => host.approvalResponses.some((r) => r.id === 'srv-decline' && r.decision === 'decline'), 'decline decision');
    await waitFor(() => resolutionsFor(s.ledgerPath, card.id).some((r) => r.status === 'submitted'), 'submitted');
    host.sendNotification('serverRequest/resolved', { threadId: 'thread-1', requestId: 'srv-decline' });
    host.sendNotification('item/completed', { threadId: 'thread-1', turnId: 'turn-1', item: { id: 'item-1', type: 'commandExecution', status: 'declined' } });
    const declined = await waitFor(() => resolutionsFor(s.ledgerPath, card.id).find((r) => r.status === 'succeeded'), 'declined outcome settled');
    assert.equal(declined.receipt?.outcome, CODEX_APPROVAL_OUTCOMES.DECLINED_ITEM_DECLINED);
    assert.match(declined.receipt?.detail ?? '', /source declined the action/);
    // A second approval accepted by Hozo but reported declined by the source is a conflict, never success.
    host.sendApproval('srv-conflict', commandApprovalParams({ approvalId: 'appr-conflict', turnId: 'turn-2', itemId: 'item-2', command: 'echo conflict' }));
    const conflictCard = await cardFor(s, undefined);
    assert.notEqual(conflictCard.id, card.id);
    assert.equal((await resolveVerb(s, conflictCard.id, 'allow_once')).status, 200);
    await waitFor(() => host.approvalResponses.some((r) => r.id === 'srv-conflict' && r.decision === 'accept'), 'conflict accept written');
    await waitFor(() => resolutionsFor(s.ledgerPath, conflictCard.id).some((r) => r.status === 'submitted'), 'conflict submitted');
    host.sendNotification('item/completed', { threadId: 'thread-1', turnId: 'turn-2', item: { id: 'item-2', type: 'commandExecution', status: 'declined' } });
    const conflict = await waitFor(() => resolutionsFor(s.ledgerPath, conflictCard.id).find((r) => r.status === 'failed'), 'conflict failed');
    assert.equal(conflict.receipt?.outcome, CODEX_APPROVAL_OUTCOMES.ITEM_DECLINED_AFTER_ACCEPT);
    assert.match(conflict.error ?? '', /conflicts with Hozo submitted accept/);
    assert.equal(resolutionsFor(s.ledgerPath, conflictCard.id).some((r) => r.status === 'succeeded'), false);
  } finally { await s.close(); }
});

test('serverRequest/resolved before a Hozo decision clears the card, records an honest non-success and sends no JSON-RPC response', async () => {
  const s = await setup();
  try {
    const { host } = await waitAttached(s);
    host.sendApproval('srv-clear', commandApprovalParams());
    const card = await cardFor(s);
    host.sendNotification('serverRequest/resolved', { threadId: 'thread-1', requestId: 'srv-clear' });
    const cleared = await waitFor(() => resolutionsFor(s.ledgerPath, card.id).find((r) => r.status === 'returned_to_source'), 'returned_to_source');
    assert.equal(cleared.verb, undefined);
    assert.equal(cleared.by, undefined);
    assert.equal(cleared.receipt?.outcome, CODEX_APPROVAL_OUTCOMES.REQUEST_CLEARED);
    assert.match(cleared.error ?? '', /another client may have answered first/);
    assert.equal(host.approvalResponses.length, 0, 'no decision was sent by Hozo');
    assert.equal(resolutionsFor(s.ledgerPath, card.id).some((r) => r.status === 'submitted' || r.status === 'succeeded'), false);
    await waitFor(async () => { const data = await inbox(s); return !data.items.some((x: any) => x.id === card.id) && !data.items.some((x: any) => x.pendingAction?.capability === 'codex.approval'); }, 'cleared card removed');
  } finally { await s.close(); }
});

test('30s generic sweep does not time out a submitted approval waiting for a long command; explicit TTL expires it as unconfirmed', async () => {
  let now = Date.UTC(2027, 0, 1, 0, 0, 0);
  const s = await setup({ nowMs: () => now, codexAppServer: { outcomeTtlMs: 120_000 } });
  try {
    const { host } = await waitAttached(s);
    host.sendApproval('srv-long', commandApprovalParams());
    const card = await cardFor(s);
    assert.equal((await resolveVerb(s, card.id, 'allow_once')).status, 200);
    await waitFor(() => host.approvalResponses.length === 1, 'accept written');
    await waitFor(() => resolutionsFor(s.ledgerPath, card.id).some((r) => r.status === 'submitted'), 'submitted');
    now += 31_000;
    await delay(120);
    assert.equal(resolutionsFor(s.ledgerPath, card.id).at(-1)?.status, 'submitted', 'the 30s generic sweep must skip active Codex approvals');
    now += 95_000;
    const expired = await waitFor(() => resolutionsFor(s.ledgerPath, card.id).find((r) => r.status === 'timeout'), 'explicit TTL timeout');
    assert.equal(expired.receipt?.outcome, CODEX_APPROVAL_OUTCOMES.OUTCOME_UNCONFIRMED);
    assert.equal(resolutionsFor(s.ledgerPath, card.id).some((r) => r.status === 'succeeded'), false);
    host.sendNotification('item/completed', { threadId: 'thread-1', turnId: 'turn-1', item: { id: 'item-1', type: 'commandExecution', status: 'completed' } });
    await delay(80);
    assert.equal(resolutionsFor(s.ledgerPath, card.id).at(-1)?.status, 'timeout', 'late item/completed after TTL cannot upgrade a settled unconfirmed record');
  } finally { await s.close(); }
});

test('source disable detaches and cancels pending codex approvals without a response; re-enable re-attaches', async () => {
  const s = await setup();
  try {
    const { host } = await waitAttached(s);
    host.sendApproval('srv-disable', commandApprovalParams());
    const card = await cardFor(s);
    writeFileSync(s.sourcesPath, 'version: 1\nsources:\n  codex:\n    enabled: false\n    paths: []\n');
    const cleared = await waitFor(() => resolutionsFor(s.ledgerPath, card.id).find((r) => r.status === 'returned_to_source'), 'disable cleanup resolution');
    assert.equal(cleared.receipt?.outcome, CODEX_APPROVAL_OUTCOMES.CONNECTION_LOST);
    assert.equal(cleared.verb, undefined);
    assert.equal(host.approvalResponses.length, 0);
    assert.equal(host.closed, true, 'the attached client/proxy tunnel is closed on source disable');
    await waitFor(async () => { const st = await getStatus(s); return st.integrations?.codex?.attached === false || st.integrations?.codex?.attached === undefined; }, 'detached status');
    await waitFor(async () => { const data = await inbox(s); return !data.items.some((x: any) => x.id === card.id); }, 'card cleared');
    writeFileSync(s.sourcesPath, 'version: 1\nsources:\n  codex:\n    enabled: true\n    paths: []\n');
    await waitFor(async () => { const st = await getStatus(s); return st.integrations?.codex?.attached === true && s.hosts.length === 2; }, 're-enabled source re-attaches');
  } finally { await s.close(); }
});

test('connection loss cancels an undecided lease without response and a submitted-unconfirmed approval becomes unconfirmed', async () => {
  const s = await setup();
  try {
    const { host } = await waitAttached(s);
    host.sendApproval('srv-lost-pending', commandApprovalParams({ approvalId: 'lost-pending' }));
    const pendingCard = await cardFor(s);
    host.emitClose({ reason: 'error', error: new Error('socket gone') });
    const cleared = await waitFor(() => resolutionsFor(s.ledgerPath, pendingCard.id).find((r) => r.status === 'returned_to_source'), 'pending cleared on disconnect');
    assert.equal(cleared.receipt?.outcome, CODEX_APPROVAL_OUTCOMES.CONNECTION_LOST);
    assert.equal(host.approvalResponses.length, 0);
    await waitFor(() => s.hosts.length === 2, 'attacher reconnects while socket remains');
    const second = s.hosts[1];
    second.sendApproval('srv-lost-submitted', commandApprovalParams({ approvalId: 'lost-submitted', turnId: 'turn-2', itemId: 'item-2' }));
    const submittedCard = await cardFor(s);
    assert.equal((await resolveVerb(s, submittedCard.id, 'allow_once')).status, 200);
    await waitFor(() => second.approvalResponses.length === 1, 'accept written before loss');
    await waitFor(() => resolutionsFor(s.ledgerPath, submittedCard.id).some((r) => r.status === 'submitted'), 'submitted');
    second.emitClose({ reason: 'error', error: new Error('socket gone again') });
    const unconfirmed = await waitFor(() => resolutionsFor(s.ledgerPath, submittedCard.id).find((r) => r.status === 'timeout'), 'unconfirmed after disconnect');
    assert.equal(unconfirmed.receipt?.outcome, CODEX_APPROVAL_OUTCOMES.OUTCOME_UNCONFIRMED);
    assert.equal(resolutionsFor(s.ledgerPath, submittedCard.id).some((r) => r.status === 'succeeded'), false);
    assert.equal(second.approvalResponses.length, 1, 'no automatic second response');
  } finally { await s.close(); }
});

test('daemon close cancels pending codex approvals honestly and closes the attachment', async () => {
  const s = await setup();
  let daemonClosed = false;
  try {
    const { host } = await waitAttached(s);
    host.sendApproval('srv-close', commandApprovalParams());
    const card = await cardFor(s);
    await s.daemon.close();
    daemonClosed = true;
    const cleared = resolutionsFor(s.ledgerPath, card.id).find((r) => r.status === 'returned_to_source');
    assert.ok(cleared, 'daemon close records a non-success handoff');
    assert.equal(cleared!.receipt?.outcome, CODEX_APPROVAL_OUTCOMES.CONNECTION_LOST);
    assert.equal(cleared!.verb, undefined);
    assert.equal(host.approvalResponses.length, 0);
    assert.equal(host.closed, true, 'the attachment/proxy is closed');
    await delay(60);
    assert.equal(resolutionsFor(s.ledgerPath, card.id).length, 1, 'no timer writes after close');
  } finally {
    if (!daemonClosed) { try { await s.daemon.close(); } catch {} }
    try { rmSync(s.dir, { recursive: true, force: true }); } catch {}
  }
});

test('notManaged and excluded approvals are not claimed or answered', async () => {
  const notManagedJudge = { class: 'decide', priority: 2, kind: 'decision', intent: 'decision', v: { disagreement: 0.5, monitor: 0.2, option: 0.2, risk: 0.2 }, form: 'now', rationale: 'private permission', boundary: 'notManaged', boundaryItem: 'private' };
  const a = await setup({ config: { judgeLlm: true }, judgeFn: async () => notManagedJudge });
  try {
    const { host } = await waitAttached(a);
    host.sendApproval('srv-notmanaged', commandApprovalParams());
    await delay(150);
    const events = new Ledger(a.ledgerPath).all();
    assert.equal(events.some((e: any) => e.kind === 'request_received' && String(e.request.id).startsWith('codex:approval:')), false, 'notManaged creates no request/card');
    assert.equal(resolutionsFor(a.ledgerPath).length, 0);
    assert.equal(host.approvalResponses.length, 0);
    assert.equal((await inbox(a)).items.some((x: any) => x.pendingAction?.capability === 'codex.approval'), false);
  } finally { await a.close(); }
  const b = await setup({ config: { excludeCwd: ['F:/blocked'] } });
  try {
    const { host } = await waitAttached(b);
    host.sendApproval('srv-excluded', commandApprovalParams({ cwd: 'F:/blocked/sub' }));
    await delay(120);
    assert.equal(new Ledger(b.ledgerPath).all().some((e: any) => e.kind === 'request_received'), false, 'excluded approval is not claimed');
    assert.equal(resolutionsFor(b.ledgerPath).length, 0);
    assert.equal(host.approvalResponses.length, 0);
  } finally { await b.close(); }
});

test('source resolution during a slow Judge abandons the ingest with no card and no response', async () => {
  const slowJudge = { class: 'decide', priority: 2, kind: 'decision', intent: 'decision', v: { disagreement: 0.5, monitor: 0.2, option: 0.2, risk: 0.2 }, form: 'now', rationale: 'slow judge' };
  const s = await setup({ config: { judgeLlm: true }, judgeFn: async () => { await delay(250); return slowJudge; } });
  try {
    const { host } = await waitAttached(s);
    host.sendApproval('srv-slow', commandApprovalParams());
    await delay(30);
    host.sendNotification('serverRequest/resolved', { threadId: 'thread-1', requestId: 'srv-slow' });
    await delay(350);
    const events = new Ledger(s.ledgerPath).all();
    assert.equal(events.some((e: any) => e.kind === 'request_received'), false, 'abandoned ingest claims nothing');
    assert.equal(resolutionsFor(s.ledgerPath).length, 0);
    assert.equal(host.approvalResponses.length, 0);
    assert.equal((await inbox(s)).items.some((x: any) => x.pendingAction?.capability === 'codex.approval'), false);
  } finally { await s.close(); }
});

test('restart recovery: an old submitted codex.approval settles to a terminal unconfirmed timeout receipt, closes the card and unblocks archive even with Codex disabled', async () => {
  const requestId = 'codex:approval:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const resolutionId = 'res-restart-codex';
  const oldAt = '2027-01-01T00:00:00.000Z';
  const s = await setup({
    codexEnabled: false,
    seed(ledgerPath: string, framePath: string) {
      const ledger = new Ledger(ledgerPath);
      const request: any = {
        id: requestId, source: 'codex', summary: 'Codex 请求批准执行命令：echo restart', class: 'decide', priority: 2, kind: 'decision', noMerge: true,
        sourceRef: { approvalRequestId: 'codex:business-restart', codexApprovalMethod: CODEX_COMMAND_APPROVAL_METHOD, threadId: 'thread-old', turnId: 'turn-old', itemId: 'item-old', approvalId: 'appr-old', safeDecisions: ['accept', 'decline', 'cancel'] },
      };
      ledger.append({ kind: 'request_received', at: oldAt, request });
      const frame = loadFrame(framePath);
      const allocation: any = { requestIds: [requestId], disposition: 'accept', release: 'wait', execution: 'n/a', form: 'now', priority: 2, visibility: 'surfaced', mergedFrom: [], priorRefs: [], reason: 'decide', decidedAt: oldAt };
      const distinction = attachDistinction(request, frame, allocation);
      ledger.append({ kind: 'allocation', at: oldAt, allocation });
      ledger.append({ kind: 'distinction', at: oldAt, distinction });
      ledger.append({ kind: 'resolution', at: oldAt, resolution: { id: resolutionId, requestId, verb: 'allow_once', by: 'user', capability: 'codex.approval', status: 'submitted', attempt: 1, idempotencyKey: requestId + ':allow_once:1', at: oldAt } });
    },
  });
  try {
    const latest = await waitFor(() => resolutionsFor(s.ledgerPath, requestId).find((r) => r.status === 'timeout'), 'startup restart recovery timeout');
    assert.equal(latest.capability, 'codex.approval');
    assert.equal(latest.verb, 'allow_once');
    assert.equal(latest.by, 'user');
    assert.equal(latest.receipt?.source, 'codex');
    assert.equal(latest.receipt?.outcome, CODEX_APPROVAL_OUTCOMES.OUTCOME_UNCONFIRMED);
    assert.match(latest.receipt?.detail ?? '', /restarted|not attached/);
    assert.equal(resolutionsFor(s.ledgerPath, requestId).some((r) => r.status === 'succeeded'), false, 'restart recovery never fabricates success/approval');
    const status = await getStatus(s);
    assert.equal(status.integrations.codex.attached, false, 'Codex source is disabled and no attacher is connected');
    assert.equal(s.hosts.length, 0);
    await waitFor(async () => {
      const data = await inbox(s);
      return !data.items.some((x: any) => x.id === requestId) && data.surface.groups.find((g: any) => g.id === 'closed').items.some((x: any) => x.id === requestId);
    }, 'recovered card moved to closed');
    assert.equal((await inbox(s)).items.some((x: any) => x.pendingAction?.capability === 'codex.approval'), false);
    const archiveRes = await fetch(s.ui + 'api/archive', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': s.token }, body: JSON.stringify({ requestId }) });
    assert.equal(archiveRes.status, 200);
    const preview: any = await archiveRes.json();
    assert.equal(preview.ok, true);
    assert.equal(preview.preview, true);
    assert.deepEqual(preview.blockers, [], 'terminal Codex timeout receipt must unblock archive');
    assert.equal(JSON.stringify(preview.blockers ?? []).includes('awaiting_source_ack'), false);
  } finally { await s.close(); }
});

test('daemon close rejects an in-flight tick so it cannot restart the attacher after shutdown begins', async () => {
  let releaseGate!: () => void;
  const gate = new Promise<void>((resolve) => { releaseGate = resolve; });
  let entered!: () => void;
  const enteredPromise = new Promise<void>((resolve) => { entered = resolve; });
  let blockedFirst = false;
  const s = await setup({ tickGate: () => { if (!blockedFirst) { blockedFirst = true; entered(); return gate; } } });
  let closeStarted = false;
  try {
    await enteredPromise;
    const closing = s.daemon.close();
    closeStarted = true;
    releaseGate();
    await closing;
    await delay(80);
    assert.equal(s.hosts.length, 0, 'the in-flight tick must not start the attacher/client after close began');
  } finally {
    if (!closeStarted) { try { await s.daemon.close(); } catch { /* best effort */ } }
    try { rmSync(s.dir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
});
