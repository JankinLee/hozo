import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  CodexAppServerError,
  type CodexAppServerClient,
  type CodexApprovalRequestEvent,
  type CodexNormalizedEvent,
  type CodexSafeApprovalDecision,
  type CodexUserInputAnswers,
  type CodexUserInputRequestEvent,
} from './codex-app-server.js';
import {
  CodexAppServerAttacher,
  type CodexAppServerClientFactoryOptions,
  type CodexIntegrationStatus,
} from './codex-app-server-attach.js';

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
async function waitFor<T>(fn: () => T | undefined | false | null, what: string, timeoutMs = 3000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = fn();
    if (value) return value;
    if (Date.now() > deadline) throw new Error('timeout waiting for ' + what);
    await delay(2);
  }
}

class FakeClient {
  readonly options: CodexAppServerClientFactoryOptions;
  initializeCalls = 0;
  closeCalls = 0;
  closed = false;
  loadedQueue: Array<{ data: string[]; nextCursor: string | null }> = [];
  listCalls = 0;
  resumeCalls: string[] = [];
  resumeCwd?: string;
  resumeFailures = new Map<string, number>();
  approveCalls: Array<{ event: CodexApprovalRequestEvent; decision: CodexSafeApprovalDecision }> = [];
  userInputCalls: Array<{ event: CodexUserInputRequestEvent; answers: CodexUserInputAnswers }> = [];
  failInitialize?: CodexAppServerError;
  initializeGate?: Promise<void>;
  constructor(options: CodexAppServerClientFactoryOptions) { this.options = options; }
  get experimentalApiDeclared(): boolean { return this.options.experimentalApi === true; }
  async initialize(): Promise<unknown> {
    this.initializeCalls += 1;
    if (this.initializeGate) await this.initializeGate;
    if (this.failInitialize) throw this.failInitialize;
    return { userAgent: 'fake', codexHome: 'fake', platformFamily: 'test', platformOs: 'test' };
  }
  async threadLoadedList(): Promise<{ data: string[]; nextCursor: string | null }> {
    this.listCalls += 1;
    if (this.loadedQueue.length > 1) return this.loadedQueue.shift()!;
    return this.loadedQueue[0] ?? { data: [], nextCursor: null };
  }
  async threadResume(params: { threadId: string }): Promise<unknown> {
    this.resumeCalls.push(params.threadId);
    const left = this.resumeFailures.get(params.threadId) ?? 0;
    if (left > 0) {
      this.resumeFailures.set(params.threadId, left - 1);
      throw new CodexAppServerError('RPC_ERROR', 'rollout not ready');
    }
    return { thread: { id: params.threadId, sessionId: 'session-' + params.threadId, ...(this.resumeCwd !== undefined ? { cwd: this.resumeCwd } : {}) } };
  }
  async respondApproval(event: CodexApprovalRequestEvent, decision: CodexSafeApprovalDecision): Promise<void> {
    this.approveCalls.push({ event, decision });
  }
  async respondUserInput(event: CodexUserInputRequestEvent, answers: CodexUserInputAnswers): Promise<void> {
    this.userInputCalls.push({ event, answers });
  }
  async close(): Promise<void> { this.closeCalls += 1; this.closed = true; this.options.onClose({ state: 'closed' }); }
  emitEvent(event: CodexNormalizedEvent): void { this.options.onEvent(event); }
  emitClose(info: Parameters<CodexAppServerClientFactoryOptions['onClose']>[0]): void { this.options.onClose(info); }
}

interface Harness {
  optionsSeen: CodexAppServerClientFactoryOptions[];
  clients: FakeClient[];
  events: CodexNormalizedEvent[];
  statuses: CodexIntegrationStatus[];
  closes: Array<{ state: string; code?: string }>;
  attach(overrides?: Record<string, unknown>): CodexAppServerAttacher;
}

function makeHarness(overrides: Record<string, unknown> = {}, configure?: (client: FakeClient, index: number) => void): Harness {
  const optionsSeen: CodexAppServerClientFactoryOptions[] = [];
  const clients: FakeClient[] = [];
  const events: CodexNormalizedEvent[] = [];
  const statuses: CodexIntegrationStatus[] = [];
  const closes: Array<{ state: string; code?: string }> = [];
  const harness: Harness = {
    optionsSeen, clients, events, statuses, closes,
    attach(extra = {}) {
      return new CodexAppServerAttacher({
        probeSocket: () => true,
        socketProbeMs: 5,
        loadedListPollMs: 3,
        attachRetryDelaysMs: [2, 2, 2],
        resumeRetryCooldownMs: 60_000,
        resumeRetryLimit: 2,
        onEvent: (event) => events.push(event),
        onClose: (info) => closes.push(info),
        onStatus: (status) => statuses.push(status),
        createClient: (options) => {
          optionsSeen.push(options);
          const client = new FakeClient(options);
          configure?.(client, clients.length);
          clients.push(client);
          return client as unknown as CodexAppServerClient;
        },
        ...overrides,
        ...extra,
      });
    },
  };
  return harness;
}

test('attacher stays quietly detached without a control socket and never creates a client', async () => {
  const h = makeHarness();
  let present = false;
  const attacher = h.attach({ probeSocket: () => present });
  try {
    attacher.start();
    await delay(30);
    assert.equal(attacher.status().socketPresent, false);
    assert.equal(attacher.status().attached, false);
    assert.equal(attacher.status().lastError, null);
    assert.equal(h.optionsSeen.length, 0, 'no client/proxy is created when the daemon socket is absent');
    assert.equal(h.closes.length, 0);
    present = true;
    await waitFor(() => attacher.status().attached, 'late attach after socket appears');
    assert.equal(h.optionsSeen.length, 1);
  } finally {
    await attacher.stop();
  }
  await delay(20);
  assert.equal(h.optionsSeen.length, 1, 'no retries after stop');
});

test('attacher declares experimentalApi:true with explicit defer, summarizes loaded threads and subscribes each once', async () => {
  const h = makeHarness({}, (client) => {
    client.loadedQueue = [
      { data: ['t1'], nextCursor: 'page-2' },
      { data: ['t2'], nextCursor: null },
    ];
  });
  const attacher = h.attach({ requestTimeoutMs: 1234, closeTimeoutMs: 4321, connectTimeoutMs: 2222 });
  try {
    attacher.start();
    await waitFor(() => attacher.status().attached, 'attached');
    const seen = h.optionsSeen[0];
    assert.equal(seen.experimentalApi, true, 'Hozo opts in to receive experimental server requests (e.g. requestUserInput)');
    assert.equal(seen.unhandledServerRequestPolicy, 'defer', 'no blocking/auto-answering server handler is registered');
    await waitFor(() => attacher.status().experimentalApiDeclared, 'experimentalApi declaration is reported only after initialize');
    assert.equal(attacher.status().experimentalApiDeclared, true);
    assert.equal(seen.clientInfo.name, 'hozo');
    assert.equal(seen.requestTimeoutMs, 1234);
    assert.equal(seen.closeTimeoutMs, 4321);
    assert.equal(seen.connectTimeoutMs, 2222);
    assert.equal(Object.prototype.hasOwnProperty.call(seen, 'onServerRequest'), false);
    await waitFor(() => attacher.status().subscribedThreads === 2, 'both pages subscribed');
    assert.deepEqual(h.clients[0].resumeCalls, ['t1', 't2']);
    await delay(30);
    assert.deepEqual(h.clients[0].resumeCalls, ['t1', 't2'], 'already-subscribed threads are not resumed again on later polls');
    h.clients[0].loadedQueue = [{ data: ['t2', 't3'], nextCursor: null }];
    await waitFor(() => attacher.status().subscribedThreads === 2 && h.clients[0].resumeCalls.includes('t3'), 'new thread subscribed');
    assert.equal(h.clients[0].resumeCalls.filter(id => id === 't2').length, 1);
    assert.equal(h.clients[0].resumeCalls.filter(id => id === 't3').length, 1);
  } finally {
    await attacher.stop();
  }
  assert.equal(attacher.status().attached, false);
  assert.equal(h.clients[0].closed, true);
  assert.equal(h.clients[0].closeCalls >= 1, true);
});

test('thread resume failures are retried a bounded number of times then cool down quietly', async () => {
  let now = Date.now();
  const h = makeHarness({ resumeRetryLimit: 2, resumeRetryCooldownMs: 5_000, nowMs: () => now }, (client) => {
    client.loadedQueue = [{ data: ['t1'], nextCursor: null }];
    client.resumeFailures.set('t1', 99);
  });
  const attacher = h.attach();
  try {
    attacher.start();
    await waitFor(() => { now = Date.now(); return h.clients[0]?.resumeCalls.length >= 2; }, 'two bounded resume attempts');
    await delay(40);
    assert.equal(h.clients[0].resumeCalls.length, 2, 'no error-spamming retries after the attempt limit');
    assert.equal(h.clients[0].resumeCalls.every(id => id === 't1'), true);
    assert.equal(attacher.status().lastError, null, 'rollout unavailability is not reported as an attach error');
    assert.equal(attacher.status().attached, true);
    now = Date.now() + 5_100;
    await waitFor(() => h.clients[0].resumeCalls.length >= 3, 'cooldown elapsed gives a fresh bounded cycle');
    assert.ok(h.clients[0].listCalls >= 1);
    assert.equal(h.statuses.length >= 1, true);
  } finally {
    await attacher.stop();
  }
});

test('attacher records thread cwd from thread/resume, clears it when the thread unloads or the connection closes, and never leaks it across stop', async () => {
  const h = makeHarness({}, (client) => {
    client.loadedQueue = [{ data: ['t1'], nextCursor: null }];
    client.resumeCwd = 'F:/work/project';
  });
  const attacher = h.attach();
  try {
    attacher.start();
    await waitFor(() => attacher.status().attached && attacher.status().subscribedThreads === 1, 'attached + subscribed');
    assert.equal(attacher.threadCwd('t1'), 'F:/work/project', 'cwd is captured from the thread/resume response');
    assert.equal(attacher.threadCwd('not-loaded'), undefined);
    h.clients[0].loadedQueue = [{ data: [], nextCursor: null }];
    await waitFor(() => attacher.status().subscribedThreads === 0, 'thread unloaded');
    assert.equal(attacher.threadCwd('t1'), undefined, 'cwd is cleared when the thread is no longer loaded');
    h.clients[0].loadedQueue = [{ data: ['t1'], nextCursor: null }];
    h.clients[0].resumeCwd = 'F:/work/reloaded';
    await waitFor(() => attacher.status().subscribedThreads === 1 && h.clients[0].resumeCalls.length >= 2, 'thread reloaded and resumed again');
    assert.equal(attacher.threadCwd('t1'), 'F:/work/reloaded', 'cwd is refreshed from the new resume response');
    h.clients[0].emitClose({ state: 'failed', error: new CodexAppServerError('TRANSPORT_ERROR', 'gone') });
    assert.equal(attacher.threadCwd('t1'), undefined, 'cwd map is cleared on connection close before any reattach');
  } finally {
    await attacher.stop();
  }
  await delay(20);
  assert.equal(attacher.threadCwd('t1'), undefined);
});

test('attach/initialize failures retry with backoff, expose only a safe code, and stop cleanly', async () => {
  let failuresLeft = 2;
  const h = makeHarness({}, (client) => {
    if (failuresLeft > 0) { failuresLeft -= 1; client.failInitialize = new CodexAppServerError('WS_CONNECT_REFUSED', 'refused at C:/secret/path'); }
  });
  const attacher = h.attach({ attachRetryDelaysMs: [2, 2, 2] });
  try {
    attacher.start();
    await waitFor(() => attacher.status().attached, 'attached after retries');
    assert.equal(h.clients.length, 3);
    assert.equal(h.clients[0].closeCalls >= 1, true, 'failed clients are closed');
    assert.equal(h.clients[1].closeCalls >= 1, true);
    const failedStatus = h.statuses.find(s => s.attached === false && s.lastError !== null);
    assert.ok(failedStatus);
    assert.equal(failedStatus!.lastError, 'WS_CONNECT_REFUSED');
    assert.equal(JSON.stringify(h.statuses).includes('secret'), false, 'status never leaks paths or raw server messages');
    assert.equal(attacher.status().lastError, null);
  } finally {
    await attacher.stop();
  }
});

test('bounded attach retries do not loop tightly after exhaustion; status is cleared when the socket disappears', async () => {
  let present = true;
  const h = makeHarness({}, (client) => { client.failInitialize = new CodexAppServerError('REQUEST_TIMEOUT', 'timed out'); });
  const attacher = h.attach({ probeSocket: () => present, attachRetryDelaysMs: [1, 1], socketProbeMs: 60 });
  try {
    attacher.start();
    await waitFor(() => h.clients.length >= 3, 'initial bounded attempts');
    await delay(20);
    assert.equal(h.clients.length, 3, 'after the retry budget the attacher waits for the slow probe');
    assert.equal(attacher.status().lastError, 'REQUEST_TIMEOUT');
    present = false;
    await waitFor(() => attacher.status().socketPresent === false, 'slow probe observes socket disappearance');
    assert.equal(attacher.status().lastError, null);
    const counts = h.clients.length;
    await delay(80);
    assert.equal(h.clients.length, counts, 'no new client attempts without a socket');
  } finally {
    await attacher.stop();
  }
});

test('unexpected close clears subscriptions, notifies once, reattaches and re-subscribes; stop prevents further retries', async () => {
  const h = makeHarness({}, (client) => { client.loadedQueue = [{ data: ['t1'], nextCursor: null }]; });
  const attacher = h.attach({ attachRetryDelaysMs: [2, 2] });
  try {
    attacher.start();
    await waitFor(() => attacher.status().attached && attacher.status().subscribedThreads === 1, 'first attach + subscribe');
    h.clients[0].emitClose({ state: 'failed', error: new CodexAppServerError('TRANSPORT_ERROR', 'gone') });
    assert.equal(attacher.status().attached, false);
    assert.equal(h.closes.length, 1);
    assert.equal(h.closes[0].code, 'TRANSPORT_ERROR');
    await waitFor(() => h.clients.length === 2 && attacher.status().attached && attacher.status().subscribedThreads === 1, 're-attached and re-subscribed');
    assert.deepEqual(h.clients[1].resumeCalls, ['t1']);
    await attacher.stop();
    const after = h.clients.length;
    await delay(40);
    assert.equal(h.clients.length, after, 'no reconnect after explicit stop');
    assert.equal(attacher.status().attached, false);
  } finally {
    await attacher.stop();
  }
});

test('stop during initialize closes the client and cancels the attempt without leaking', async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const h = makeHarness({}, (client) => {
    client.initializeGate = gate;
    const originalClose = client.close.bind(client);
    client.close = async () => { release(); await originalClose(); };
  });
  const attacher = h.attach();
  try {
    attacher.start();
    await waitFor(() => h.clients.length === 1 && h.clients[0].initializeCalls === 1, 'initialize in flight');
    await attacher.stop();
    assert.equal(h.clients[0].closed, true);
    assert.equal(attacher.status().attached, false);
    await delay(30);
    assert.equal(h.optionsSeen.length, 1, 'no retry after stop during initialize');
  } finally {
    await attacher.stop();
  }
});

test('events are forwarded only while attached; respondApproval/respondUserInput delegate to the live client', async () => {
  const h = makeHarness();
  const attacher = h.attach();
  const event = { type: 'turnCompleted', source: 'codex', method: 'turn/completed', threadId: 't', turnId: 'u', status: 'completed', semantics: { provesSuccess: false, note: 'x' } } as CodexNormalizedEvent;
  try {
    await assert.rejects(() => attacher.respondApproval({} as CodexApprovalRequestEvent, 'accept'), (error: any) => error?.code === 'CLOSED');
    attacher.start();
    await waitFor(() => attacher.status().attached, 'attached');
    h.clients[0].emitEvent(event);
    assert.deepEqual(h.events, [event]);
    const approval = { type: 'approvalRequest', source: 'codex', method: 'item/commandExecution/requestApproval', jsonRpcId: 1, threadId: 't', turnId: 'u', itemId: 'i', approved: false } as unknown as CodexApprovalRequestEvent;
    await attacher.respondApproval(approval, 'accept');
    assert.equal(h.clients[0].approveCalls.length, 1);
    assert.equal(h.clients[0].approveCalls[0].decision, 'accept');
    await attacher.respondApproval(approval, 'decline');
    assert.equal(h.clients[0].approveCalls[1].decision, 'decline');
    const question = { type: 'userInputRequest', source: 'codex', method: 'item/tool/requestUserInput', jsonRpcId: 0, threadId: 't', turnId: 'u', itemId: 'i', questions: [] } as unknown as CodexUserInputRequestEvent;
    await attacher.respondUserInput(question, { q1: { answers: ['A'] } });
    assert.equal(h.clients[0].userInputCalls.length, 1);
    assert.deepEqual(h.clients[0].userInputCalls[0].answers, { q1: { answers: ['A'] } });
    assert.equal(attacher.status().experimentalApiDeclared, true);
  } finally {
    await attacher.stop();
  }
  assert.equal(attacher.status().experimentalApiDeclared, false);
  h.clients[0].emitEvent(event);
  assert.equal(h.events.length, 1, 'events after stop are ignored');
  await assert.rejects(() => attacher.respondApproval({} as CodexApprovalRequestEvent, 'decline'), (error: any) => error?.code === 'CLOSED');
  await assert.rejects(() => attacher.respondUserInput({} as CodexUserInputRequestEvent, {}), (error: any) => error?.code === 'CLOSED');
});

test('stop→start during a slow initialize and delayed close re-probes, attaches exactly one new client and leaves no timers', async () => {
  let releaseInit!: () => void;
  const initGate = new Promise<void>((resolve) => { releaseInit = resolve; });
  let releaseClose!: () => void;
  const closeGate = new Promise<void>((resolve) => { releaseClose = resolve; });
  const created: FakeClient[] = [];
  let maxOpen = 0;
  const h = makeHarness({}, (client, index) => {
    created.push(client);
    const baseClose = client.close.bind(client);
    if (index === 0) {
      client.initializeGate = initGate;
      client.close = async () => { await closeGate; await baseClose(); };
    }
    maxOpen = Math.max(maxOpen, created.filter((c) => !c.closed).length);
  });
  const attacher = h.attach({ attachRetryDelaysMs: [2, 2], loadedListPollMs: 3, socketProbeMs: 5 });
  try {
    attacher.start();
    await waitFor(() => h.clients[0]?.initializeCalls === 1, 'initialize in flight');
    const stopping = attacher.stop();
    attacher.start();
    releaseInit();
    await delay(10);
    assert.equal(created.length, 1, 'no second client is created while the old attempt/close is still in flight');
    assert.equal(attacher.status().attached, false);
    releaseClose();
    await stopping;
    await waitFor(() => attacher.status().attached && h.clients.length === 2, 'restarted attach completes after old close');
    assert.equal(h.clients[0].closed, true, 'old client is closed');
    assert.equal(h.clients[1].closed, false, 'new client is the single live client');
    assert.equal(maxOpen, 1, 'never two open clients at the same time');
    assert.equal(attacher.status().socketPresent, true);
    assert.equal(attacher.status().lastError, null);
    await attacher.stop();
    assert.equal(h.clients[1].closed, true);
    const afterStop = h.clients.length;
    await delay(30);
    assert.equal(h.clients.length, afterStop, 'no probe/retry timer survives the final stop');
    assert.equal(created.length, 2);
  } finally {
    releaseInit();
    releaseClose();
    await attacher.stop();
  }
});

test('stop→start while already attached and old close is delayed waits for close before opening the next client', async () => {
  let releaseClose!: () => void;
  const closeGate = new Promise<void>((resolve) => { releaseClose = resolve; });
  const created: FakeClient[] = [];
  let maxOpen = 0;
  const h = makeHarness({}, (client, index) => {
    created.push(client);
    if (index === 0) {
      const baseClose = client.close.bind(client);
      client.close = async () => { await closeGate; await baseClose(); };
    }
    maxOpen = Math.max(maxOpen, created.filter((c) => !c.closed).length);
  });
  const attacher = h.attach({ attachRetryDelaysMs: [2, 2], loadedListPollMs: 5, socketProbeMs: 5 });
  try {
    attacher.start();
    await waitFor(() => attacher.status().attached && h.clients.length === 1, 'initial attach');
    const stopping = attacher.stop();
    attacher.start();
    await delay(15);
    assert.equal(h.clients.length, 1, 'no second client opens while the old attached client is still closing');
    assert.equal(attacher.status().attached, false);
    releaseClose();
    await stopping;
    await waitFor(() => attacher.status().attached && h.clients.length === 2, 'restarted attach after old close');
    assert.equal(h.clients[0].closed, true, 'old attached client is closed');
    assert.equal(h.clients[1].closed, false, 'new client is the single live client');
    assert.equal(maxOpen, 1, 'never two open clients at the same time');
    await attacher.stop();
    assert.equal(h.clients[1].closed, true);
    const afterStop = h.clients.length;
    await delay(30);
    assert.equal(h.clients.length, afterStop, 'no probe/retry timer survives the final stop');
  } finally {
    releaseClose();
    await attacher.stop();
  }
});

test('attacher threadRead/threadResume/turnStart: snapshots, mapping, subscription and turn id tracking', async () => {
  const h = makeHarness();
  const attacher = h.attach();
  try {
    attacher.start();
    await waitFor(() => attacher.status().attached && h.clients.length === 1, 'attached');
    const client = h.clients[0] as any;
    assert.equal(typeof h.optionsSeen[0].onNotification, 'function', 'raw notification observer is wired to the client factory');
    const resumeParams: any[] = [];
    const turnParams: any[] = [];
    client.threadRead = async (params: any) => {
      if (params.threadId === 'bad-id') return { thread: { id: 'other', sessionId: 's', status: { type: 'idle' } } };
      if (params.threadId === 'bad-status') return { thread: { id: params.threadId, sessionId: 's', status: { type: 'mystery' } } };
      if (params.threadId === 'no-status') return { thread: { id: params.threadId, sessionId: 's' } };
      return { thread: { id: params.threadId, sessionId: params.threadId === 't2' ? 's2' : 's1', cwd: 'F:/work', status: { type: params.threadId === 'active-t' ? 'active' : 'idle', activeFlags: params.threadId === 'active-t' ? ['waitingOnApproval'] : undefined } } };
    };
    client.threadResume = async (params: any) => {
      resumeParams.push(params);
      const sessionId = params.threadId === 'shared-2' ? 'shared' : params.threadId === 'shared-1' ? 'shared' : 'session-' + params.threadId;
      return { thread: { id: params.threadId, sessionId, cwd: 'F:/work', status: { type: 'idle' } } };
    };
    client.turnStart = async (params: any) => {
      turnParams.push(params);
      return { turn: { id: 'turn-xyz', status: 'inProgress' } };
    };
    assert.equal(h.optionsSeen[0].onNotification !== undefined, true);
    assert.deepEqual(await attacher.threadRead('t1'), { id: 't1', sessionId: 's1', cwd: 'F:/work', status: 'idle', activeFlags: [] });
    assert.deepEqual(await attacher.threadRead('active-t'), { id: 'active-t', sessionId: 's1', cwd: 'F:/work', status: 'active', activeFlags: ['waitingOnApproval'] });
    for (const bad of ['bad-id', 'bad-status', 'no-status']) {
      await assert.rejects(() => attacher.threadRead(bad), (error: any) => error.code === 'INVALID_RESPONSE', bad + ' fails closed');
    }
    const resumed = await attacher.threadResume('t2');
    assert.equal(resumed.id, 't2');
    assert.equal(resumeParams.length, 1);
    assert.equal(resumeParams[0].threadId, 't2');
    assert.equal(attacher.isThreadSubscribed('t2'), true);
    assert.deepEqual(attacher.resolveThreadIdBySession('session-t2'), { threadId: 't2', reason: 'matched' });
    await attacher.threadResume('shared-1');
    assert.deepEqual(attacher.resolveThreadIdBySession('shared'), { threadId: 'shared-1', reason: 'matched' });
    await attacher.threadResume('shared-2');
    assert.deepEqual(attacher.resolveThreadIdBySession('shared'), { reason: 'ambiguous' }, 'two threads with the same sessionId fail closed');
    assert.deepEqual(attacher.resolveThreadIdBySession('missing'), { reason: 'not_found' });
    // Notification-based turn tracking (turn/started + turn/completed).
    h.clients[0].options.onNotification?.({ method: 'turn/started', params: { threadId: 't1', turn: { id: 'turn-old' } }, raw: {} });
    h.clients[0].options.onNotification?.({ method: 'turn/completed', params: { threadId: 't1', turn: { id: 'turn-old-2' } }, raw: {} });
    assert.deepEqual([...attacher.knownTurnIds('t1')].sort(), ['turn-old', 'turn-old-2']);
    assert.equal(attacher.knownTurnIds('t1').size, 2);
    const snapshot = attacher.knownTurnIds('t1');
    snapshot.add('local-only');
    assert.equal(attacher.knownTurnIds('t1').has('local-only'), false, 'knownTurnIds returns a snapshot copy');
    const started = await attacher.turnStart('t1', 'hello codex');
    assert.equal(started.turnId, 'turn-xyz');
    assert.equal(turnParams.length, 1);
    assert.deepEqual(turnParams[0], { threadId: 't1', input: [{ type: 'text', text: 'hello codex' }] });
    await attacher.stop();
    await assert.rejects(() => attacher.threadRead('t1'), (error: any) => error.code === 'CLOSED', 'stopped attacher fails closed');
    assert.equal(attacher.knownTurnIds('t1').size, 0, 'stop clears tracked turns');
    assert.equal(attacher.resolveThreadIdBySession('session-t2').reason, 'not_found', 'stop clears session mappings');
  } finally {
    await attacher.stop();
  }
});
