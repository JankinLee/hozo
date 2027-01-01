import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn as nodeSpawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CODEX_COMMAND_APPROVAL_METHOD,
  CODEX_ELICITATION_METHOD,
  CODEX_FILE_CHANGE_APPROVAL_METHOD,
  CODEX_PERMISSIONS_APPROVAL_METHOD,
  CODEX_USER_INPUT_METHOD,
  CodexAppServerClient,
  CodexAppServerError,
  CodexJsonlFramer,
  codexAppServerArgs,
  codexBusinessId,
  codexBusinessIdentity,
  codexBusinessKey,
  codexTextInput,
  correlateCodexSourceEvents,
  createCodexAppServerClient,
  createCodexStdioTransport,
  isCodexSafeApprovalDecision,
  normalizeCodexApprovalRequest,
  normalizeCodexServerNotification,
  normalizeCodexUserInputRequest,
  parseCodexJsonRpcLine,
  resolveCodexExe,
  validateCodexUserInputAnswers,
  type CodexApprovalRequestEvent,
  type CodexAppServerClientOptions,
  type CodexClientCloseInfo,
  type CodexNormalizedEvent,
  type CodexNotificationContext,
  type CodexProtocolIssue,
  type CodexServerRequestOutcome,
  type CodexSpawnFn,
  type CodexTransport,
  type CodexTransportCloseInfo,
  type CodexUserInputRequestEvent,
} from './codex-app-server.js';

const fixture = JSON.parse(readFileSync(new URL('./fixtures/codex-app-server-0.179.0-host.json', import.meta.url), 'utf8'));
const INIT_RESULT = fixture.initializeResponse.result;
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
async function waitFor<T>(fn: () => T | undefined | false | null, what: string, timeoutMs = 3000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = fn();
    if (value) return value;
    if (Date.now() > deadline) throw new Error('timeout waiting for ' + what);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

class FakeTransport implements CodexTransport {
  written: string[] = [];
  sent: any[] = [];
  closeCount = 0;
  closed = false;
  failWrites: Error | undefined;
  private dataHandlers = new Set<(chunk: string | Uint8Array) => void>();
  private closeHandlers = new Set<(info: CodexTransportCloseInfo) => void>();
  private stderrHandlers = new Set<(chunk: string) => void>();
  private closeNotified = false;
  write(data: string): void {
    if (this.closed) throw new CodexAppServerError('TRANSPORT_CLOSED', 'fake transport closed');
    if (this.failWrites) throw this.failWrites;
    this.written.push(data);
    for (const line of data.split('\n')) if (line.trim()) this.sent.push(JSON.parse(line));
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
    this.closeCount += 1;
    this.emitClose({ reason: 'closed' });
  }
  push(chunk: string | Uint8Array): void {
    for (const handler of [...this.dataHandlers]) handler(chunk);
  }
  pushMessage(message: unknown): void {
    this.push(JSON.stringify(message) + '\n');
  }
  pushLine(line: string): void {
    this.push(line + '\n');
  }
  emitClose(info: CodexTransportCloseInfo): void {
    if (this.closeNotified) return;
    this.closeNotified = true;
    this.closed = true;
    for (const handler of [...this.closeHandlers]) handler(info);
  }
  pushStderr(chunk: string): void {
    for (const handler of [...this.stderrHandlers]) handler(chunk);
  }
  responsesFor(id: unknown): any[] {
    return this.sent.filter((message) => message.id === id && message.method === undefined);
  }
}

function makeRig(options: CodexAppServerClientOptions = {}) {
  const transport = new FakeTransport();
  const events: CodexNormalizedEvent[] = [];
  const issues: CodexProtocolIssue[] = [];
  const notifications: CodexNotificationContext[] = [];
  const closeInfos: CodexClientCloseInfo[] = [];
  const client = new CodexAppServerClient(transport, {
    requestTimeoutMs: 500,
    ...options,
    onEvent: (event) => { events.push(event); options.onEvent?.(event); },
    onNotification: (notification) => { notifications.push(notification); options.onNotification?.(notification); },
    onProtocolIssue: (issue) => { issues.push(issue); options.onProtocolIssue?.(issue); },
    onClose: (info) => { closeInfos.push(info); options.onClose?.(info); },
  });
  return { transport, client, events, issues, notifications, closeInfos };
}

async function initRig(options: CodexAppServerClientOptions = {}) {
  const rig = makeRig(options);
  const pending = rig.client.initialize();
  const request = rig.transport.sent[rig.transport.sent.length - 1];
  assert.equal(request.method, 'initialize');
  rig.transport.pushMessage({ id: request.id, result: INIT_RESULT });
  await pending;
  return rig;
}

// ---------------------------------------------------------------------------
// JSONL parser / framer
// ---------------------------------------------------------------------------

test('JSONL line parser: blanks ignored, envelopes accepted, invalid JSON/non-objects/one-line-multi-message rejected', () => {
  assert.deepEqual(parseCodexJsonRpcLine(''), { kind: 'empty' });
  assert.deepEqual(parseCodexJsonRpcLine('   \t'), { kind: 'empty' });
  assert.deepEqual(parseCodexJsonRpcLine('\r'), { kind: 'empty' });
  const notification = parseCodexJsonRpcLine(JSON.stringify({ method: 'initialized', params: {} }));
  assert.equal(notification.kind, 'message');
  const request = parseCodexJsonRpcLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }));
  assert.equal(request.kind, 'message');
  assert.ok(request.kind === 'message' && 'method' in request.message && 'id' in request.message && request.message.method === 'initialize');
  const result = parseCodexJsonRpcLine(JSON.stringify({ id: 0, result: { decision: 'decline' } }) + '\r');
  assert.equal(result.kind, 'message');
  assert.ok(result.kind === 'message' && 'result' in result.message);
  const error = parseCodexJsonRpcLine(JSON.stringify({ id: 'a', error: { code: -32601, message: 'nope' } }));
  assert.ok(error.kind === 'message' && 'error' in error.message);
  const invalid = [
    'not json',
    '[]',
    '123',
    '"text"',
    'null',
    JSON.stringify({ id: 1, method: 'x', jsonrpc: '1.0' }),
    JSON.stringify({ id: 1, method: 42 }),
    JSON.stringify({ id: null, method: 'x' }),
    JSON.stringify({ id: 1 }),
    JSON.stringify({ id: 1, result: 1, error: { code: 1, message: 'both' } }),
    JSON.stringify({ id: 1, error: { code: 'x', message: 'bad' } }),
    '{"id":1,"result":1}{"id":2,"result":2}',
  ];
  for (const line of invalid) {
    const parsed = parseCodexJsonRpcLine(line);
    assert.equal(parsed.kind, 'error', 'must reject: ' + line);
    assert.ok(parsed.kind === 'error' && parsed.error.fatal);
  }
  const tooLong = parseCodexJsonRpcLine('{"id":1,"result":"' + 'x'.repeat(100) + '"}', { maxLineChars: 50 });
  assert.ok(tooLong.kind === 'error' && tooLong.error.code === 'LINE_TOO_LONG');
});

test('JSONL framer: arbitrary chunk splits, coalesced lines, CRLF/blank lines, multi-byte UTF-8 split, overlength/truncated fail closed', () => {
  const lines: string[] = [];
  const errors: string[] = [];
  const framer = new CodexJsonlFramer({ maxLineChars: 1024, onLine: (line) => lines.push(line), onError: (error) => errors.push(error.code) });
  const text = JSON.stringify({ id: 1, result: { text: '你好，世界' } }) + '\r\n' + '\n' + JSON.stringify({ method: 'x' }) + '\n';
  const bytes = Buffer.from(text, 'utf8');
  const chineseByte = bytes.indexOf(Buffer.from('你', 'utf8'));
  assert.ok(chineseByte > 0);
  const cuts = [0, 1, 5, chineseByte + 1, chineseByte + 2, chineseByte + 3, bytes.length - 3, bytes.length];
  for (let i = 0; i < cuts.length - 1; i += 1) framer.push(new Uint8Array(bytes.subarray(cuts[i], cuts[i + 1])));
  framer.end();
  assert.deepEqual(errors, []);
  assert.equal(lines.length, 2);
  assert.deepEqual(JSON.parse(lines[0]), { id: 1, result: { text: '你好，世界' } });
  assert.deepEqual(JSON.parse(lines[1]), { method: 'x' });

  const overLines: string[] = [];
  const overErrors: string[] = [];
  const over = new CodexJsonlFramer({ maxLineChars: 10, onLine: (line) => overLines.push(line), onError: (error) => overErrors.push(error.code) });
  over.push('12345678901');
  assert.equal(over.isFailed, true);
  assert.deepEqual(overErrors, ['LINE_TOO_LONG']);
  over.push('{"id":1,"result":1}\n');
  over.end();
  assert.deepEqual(overLines, [], 'framing stops after the first overlength line');
  assert.deepEqual(overErrors, ['LINE_TOO_LONG']);

  const truncLines: string[] = [];
  const truncErrors: string[] = [];
  const trunc = new CodexJsonlFramer({ onLine: (line) => truncLines.push(line), onError: (error) => truncErrors.push(error.code) });
  trunc.push('{"id":1,"result":1}');
  trunc.end();
  assert.deepEqual(truncLines, []);
  assert.deepEqual(truncErrors, ['TRUNCATED_LINE']);

  const blankErrors: string[] = [];
  const blank = new CodexJsonlFramer({ onLine: (line) => lines.push(line), onError: (error) => blankErrors.push(error.code) });
  blank.push('   \n\r\n');
  blank.end();
  assert.deepEqual(blankErrors, []);

  // Exactly-at-limit line with CRLF split between chunks must not be reported as overlong.
  const crLines: string[] = [];
  const crErrors: string[] = [];
  const cr = new CodexJsonlFramer({ maxLineChars: 10, onLine: (line) => crLines.push(line), onError: (error) => crErrors.push(error.code) });
  cr.push('1234567890\r');
  assert.equal(cr.isFailed, false);
  cr.push('\n');
  cr.end();
  assert.deepEqual(crLines, ['1234567890']);
  assert.deepEqual(crErrors, []);

  // Invalid UTF-8 must fail closed instead of being decoded to U+FFFD and dispatched.
  const badLines: string[] = [];
  const badErrors: string[] = [];
  const bad = new CodexJsonlFramer({ onLine: (line) => badLines.push(line), onError: (error) => badErrors.push(error.code) });
  bad.push(new Uint8Array([0x7b, 0x22, 0x69, 0x64, 0x22, 0x3a, 0x31, 0x2c, 0x22, 0x72, 0x65, 0x73, 0x75, 0x6c, 0x74, 0x22, 0x3a, 0x22, 0xff, 0x22, 0x7d, 0x0a]));
  bad.end();
  assert.equal(bad.isFailed, true);
  assert.deepEqual(badLines, []);
  assert.deepEqual(badErrors, ['INVALID_MESSAGE']);
});

// ---------------------------------------------------------------------------
// Handshake
// ---------------------------------------------------------------------------

test('handshake: initialize must come first, initialized notification only after initialize result, ready only afterwards, duplicate initialize rejected', async () => {
  const rig = makeRig();
  await assert.rejects(rig.client.request('thread/start', {}), (error: any) => error.code === 'NOT_INITIALIZED');
  assert.equal(rig.transport.written.length, 0, 'no request may be sent before initialize');
  assert.equal(rig.client.state, 'idle');
  assert.equal(rig.client.ready, false);
  await assert.rejects(rig.client.respondApproval(0, 'decline'), (error: any) => error.code === 'NOT_INITIALIZED');

  const pending = rig.client.initialize();
  assert.equal(rig.transport.sent.length, 1);
  const init = rig.transport.sent[0];
  assert.deepEqual(init, {
    id: 1,
    method: 'initialize',
    params: { clientInfo: { name: 'hozo', title: 'Hozo', version: '1.1.0' }, capabilities: { experimentalApi: false } },
  });
  assert.equal(rig.client.state, 'initializing');
  assert.equal(rig.client.ready, false, 'not ready before the initialize response');
  assert.equal(rig.client.initializedSent, false);
  assert.equal(rig.client.experimentalApiDeclared, false);
  assert.equal(rig.transport.sent.length, 1, 'initialized notification must not be sent before the response');

  rig.transport.pushMessage({ method: 'thread/started', params: { thread: { id: 'early' } } });
  await assert.rejects(rig.client.initialize(), (error: any) => error.code === 'ALREADY_INITIALIZED', 'concurrent duplicate initialize rejected client-side');

  rig.transport.pushMessage({ id: 1, result: INIT_RESULT });
  const response = await pending;
  assert.equal(response.platformOs, 'windows');
  assert.equal(rig.client.state, 'ready');
  assert.equal(rig.client.ready, true);
  assert.equal(rig.client.initializedSent, true);
  assert.equal(rig.client.experimentalApiDeclared, false, 'experimentalApi omitted/false is not recorded as declared');
  assert.equal(rig.transport.sent.length, 2);
  assert.deepEqual(rig.transport.sent[1], { method: 'initialized', params: {} });
  assert.equal('id' in rig.transport.sent[1], false);
  assert.equal('jsonrpc' in rig.transport.sent[0], false, 'outgoing envelope omits jsonrpc like the verified host wire format');
  await assert.rejects(rig.client.initialize(), (error: any) => error.code === 'ALREADY_INITIALIZED');
  assert.equal(rig.transport.sent.filter((message) => message.method === 'initialize').length, 1);
  assert.ok(rig.issues.some((issue) => issue.kind === 'notification_before_ready' && issue.method === 'thread/started'));
  await rig.client.close();
});

test('handshake: explicit experimentalApi=true is declared and recorded; initialize RPC error / timeout fail closed', async () => {
  const rig = await initRig({ experimentalApi: true });
  assert.equal(rig.transport.sent[0].params.capabilities.experimentalApi, true);
  assert.equal(rig.client.experimentalApiDeclared, true);
  await rig.client.close();

  const failedRig = makeRig();
  const failed = failedRig.client.initialize();
  failedRig.transport.pushMessage({ id: 1, error: { code: -32600, message: 'Not initialized' } });
  await assert.rejects(failed, (error: any) => error.code === 'RPC_ERROR' && error.rpcCode === -32600 && error.method === 'initialize');
  assert.equal(failedRig.client.ready, false);
  assert.equal(failedRig.client.state, 'failed');
  assert.equal(failedRig.transport.closeCount, 1);
  await assert.rejects(failedRig.client.request('thread/start', {}), (error: any) => error.code === 'CLOSED');

  const slowRig = makeRig({ requestTimeoutMs: 25 });
  const slow = slowRig.client.initialize();
  await assert.rejects(slow, (error: any) => error.code === 'REQUEST_TIMEOUT' && error.requestId === 1 && error.method === 'initialize');
  assert.equal(slowRig.client.ready, false);
  assert.equal(slowRig.client.state, 'failed');
  assert.equal(slowRig.transport.closeCount, 1);
  slowRig.transport.pushMessage({ id: 1, result: INIT_RESULT });
  await tick();
  assert.equal(slowRig.client.ready, false, 'late initialize response never revives a timed-out client');
});

// ---------------------------------------------------------------------------
// Requests, timeouts, response routing, close/fail-closed
// ---------------------------------------------------------------------------

test('requests: incrementing ids, typed method wrappers, exact params, same-id response routing, RPC errors', async () => {
  const rig = await initRig();
  assert.equal(rig.transport.sent.length, 2);

  const startPromise = rig.client.threadStart({ cwd: '<work>', approvalPolicy: 'on-request', sandbox: 'read-only' });
  const startRequest = rig.transport.sent[2];
  assert.deepEqual(startRequest, { id: 2, method: 'thread/start', params: { cwd: '<work>', approvalPolicy: 'on-request', sandbox: 'read-only' } });
  rig.transport.pushMessage({ id: 2, result: { thread: { id: 'thread-1', sessionId: 'session-1' }, model: 'fake' } });
  const started = await startPromise;
  assert.equal(started.thread.id, 'thread-1');
  assert.equal(started.thread.sessionId, 'session-1');

  const resumePromise = rig.client.threadResume({ threadId: 'thread-1' });
  assert.deepEqual(rig.transport.sent[3], { id: 3, method: 'thread/resume', params: { threadId: 'thread-1' } });
  rig.transport.pushMessage({ id: 3, result: { thread: { id: 'thread-1', sessionId: 'session-1' } } });
  assert.equal((await resumePromise).thread.sessionId, 'session-1');

  const turnStartPromise = rig.client.turnStart({ threadId: 'thread-1', input: [codexTextInput('hello')] });
  assert.deepEqual(rig.transport.sent[4], { id: 4, method: 'turn/start', params: { threadId: 'thread-1', input: [{ type: 'text', text: 'hello' }] } });
  rig.transport.pushMessage({ id: 4, result: { turn: { id: 'turn-1', status: 'inProgress' } } });
  assert.equal((await turnStartPromise).turn.id, 'turn-1');

  const steerPromise = rig.client.turnSteer({ threadId: 'thread-1', input: [codexTextInput('steer')], expectedTurnId: 'turn-1' });
  assert.deepEqual(rig.transport.sent[5], { id: 5, method: 'turn/steer', params: { threadId: 'thread-1', input: [{ type: 'text', text: 'steer' }], expectedTurnId: 'turn-1' } });
  rig.transport.pushMessage({ id: 5, result: { turnId: 'turn-1' } });
  assert.equal((await steerPromise).turnId, 'turn-1');

  const loadedPromise = rig.client.threadLoadedList({ limit: 10 });
  assert.deepEqual(rig.transport.sent[6], { id: 6, method: 'thread/loaded/list', params: { limit: 10 } });
  rig.transport.pushMessage({ id: 6, result: { data: ['thread-1'], nextCursor: null } });
  assert.deepEqual((await loadedPromise).data, ['thread-1']);

  const readPromise = rig.client.threadRead({ threadId: 'thread-1', includeTurns: false });
  assert.deepEqual(rig.transport.sent[7], { id: 7, method: 'thread/read', params: { threadId: 'thread-1', includeTurns: false } });
  rig.transport.pushMessage({ id: 7, result: { thread: { id: 'thread-1', sessionId: 'session-1' } } });
  assert.equal((await readPromise).thread.id, 'thread-1');

  const unsubPromise = rig.client.threadUnsubscribe('thread-1');
  assert.deepEqual(rig.transport.sent[8], { id: 8, method: 'thread/unsubscribe', params: { threadId: 'thread-1' } });
  rig.transport.pushMessage({ id: 8, result: { status: 'unsubscribed' } });
  assert.equal((await unsubPromise).status, 'unsubscribed');

  const errorPromise = rig.client.request('thread/read', { threadId: 'missing' });
  rig.transport.pushMessage({ id: 9, error: { code: -32602, message: 'thread not found: SECRET-DETAIL', data: { secret: 'DATA-SECRET' } } });
  await assert.rejects(errorPromise, (error: any) => error.code === 'RPC_ERROR' && error.rpcCode === -32602 && error.requestId === 9 && error.method === 'thread/read' && error.data?.secret === 'DATA-SECRET');
  assert.equal(rig.client.ready, true);
  await rig.client.close();
});

test('request timeout clears pending; late response id is ignored and reported; next request still works', async () => {
  const rig = await initRig();
  const slow = rig.client.request('slow/method', {}, { timeoutMs: 25 });
  await assert.rejects(slow, (error: any) => error.code === 'REQUEST_TIMEOUT' && error.requestId === 2 && error.method === 'slow/method');
  rig.transport.pushMessage({ id: 2, result: { late: true } });
  await tick();
  assert.ok(rig.issues.some((issue) => issue.kind === 'unknown_response_id' && issue.requestId === 2 && issue.fatal === false));
  rig.transport.pushMessage({ id: 999, result: { unknown: true } });
  await tick();
  assert.ok(rig.issues.some((issue) => issue.kind === 'unknown_response_id' && issue.requestId === 999));
  const next = rig.client.request('thread/read', { threadId: 't' });
  assert.equal(rig.transport.sent[rig.transport.sent.length - 1].id, 3, 'ids keep increasing after timeout');
  rig.transport.pushMessage({ id: 3, result: { thread: { id: 't', sessionId: 's' } } });
  assert.deepEqual(await next, { thread: { id: 't', sessionId: 's' } });
  assert.equal(rig.client.ready, true);
  await rig.client.close();
});

test('close rejects pending requests, clears timers, calls transport.close once, rejects later operations and ignores late inbound data', async () => {
  const rig = await initRig();
  const first = rig.client.request('thread/start', { cwd: '<work>' });
  const second = rig.client.request('thread/start', { cwd: '<work>' });
  await rig.client.close();
  await assert.rejects(first, (error: any) => error.code === 'CLOSED' && error.requestId === 2);
  await assert.rejects(second, (error: any) => error.code === 'CLOSED' && error.requestId === 3);
  assert.equal(rig.transport.closeCount, 1);
  assert.equal(rig.client.state, 'closed');
  assert.equal(rig.client.ready, false);
  await rig.client.close();
  assert.equal(rig.transport.closeCount, 1, 'close is idempotent');
  await assert.rejects(rig.client.request('thread/start', {}), (error: any) => error.code === 'CLOSED');
  await assert.rejects(rig.client.initialize(), (error: any) => error.code === 'CLOSED');
  rig.transport.pushMessage({ id: 2, result: { thread: { id: 'late', sessionId: 'late' } } });
  await tick();
  assert.equal(rig.issues.some((issue) => issue.kind === 'unknown_response_id'), false, 'data after close is ignored, not processed');
  assert.equal(rig.closeInfos.length, 1);
});

test('transport disconnect rejects pending requests and fails closed with no ready state', async () => {
  const rig = await initRig();
  const pending = rig.client.request('thread/read', { threadId: 't' });
  rig.transport.emitClose({ reason: 'exit', code: 1, signal: null });
  await assert.rejects(pending, (error: any) => error.code === 'TRANSPORT_CLOSED' && error.requestId === 2);
  assert.equal(rig.client.ready, false);
  assert.equal(rig.client.state, 'closed');
  assert.ok(rig.issues.some((issue) => issue.kind === 'transport_closed' && issue.fatal === true));
  await assert.rejects(rig.client.request('thread/read', { threadId: 't' }), (error: any) => error.code === 'CLOSED');
  assert.equal(rig.closeInfos.length, 1);

  const rig2 = await initRig();
  const pending2 = rig2.client.request('thread/read', { threadId: 't' });
  rig2.transport.emitClose({ reason: 'error', error: new Error('pipe broke') });
  await assert.rejects(pending2, (error: any) => error.code === 'TRANSPORT_ERROR');
  assert.equal(rig2.client.state, 'failed');
  assert.equal(rig2.client.ready, false);
  assert.ok(rig2.closeInfos[0].error instanceof CodexAppServerError);
});

test('write failure fails closed and rejects pending requests', async () => {
  const rig = await initRig();
  rig.transport.failWrites = new Error('broken pipe');
  await assert.rejects(rig.client.request('thread/start', {}), (error: any) => error.code === 'WRITE_FAILED' && error.requestId === 2);
  assert.equal(rig.client.state, 'failed');
  assert.equal(rig.transport.closeCount, 1);
  await assert.rejects(rig.client.request('thread/start', {}), (error: any) => error.code === 'CLOSED');
});

test('malformed JSON, non-object line and overlength line are fatal fail-closed framing errors', async () => {
  for (const badLine of ['not json', '[]', JSON.stringify({ id: 1 })]) {
    const rig = await initRig();
    const pending = rig.client.request('thread/read', { threadId: 't' });
    rig.transport.pushLine(badLine);
    await assert.rejects(pending, (error: any) => error.code === 'INVALID_JSON' || error.code === 'NON_OBJECT_MESSAGE' || error.code === 'INVALID_MESSAGE');
    assert.equal(rig.client.ready, false);
    assert.equal(rig.client.state, 'failed');
    assert.equal(rig.transport.closeCount, 1);
    assert.ok(rig.issues.some((issue) => issue.fatal && (issue.kind === 'invalid_json' || issue.kind === 'non_object_message' || issue.kind === 'invalid_message')));
    await assert.rejects(rig.client.request('thread/read', { threadId: 't' }), (error: any) => error.code === 'CLOSED');
  }
  const rig = await initRig({ maxLineChars: 600 });
  const pending = rig.client.request('thread/read', { threadId: 't' });
  rig.transport.pushLine('x'.repeat(700));
  await assert.rejects(pending, (error: any) => error.code === 'LINE_TOO_LONG');
  assert.equal(rig.client.state, 'failed');
  assert.ok(rig.issues.some((issue) => issue.kind === 'line_too_long' && issue.fatal === true));
  rig.transport.pushLine('x'.repeat(700));
  assert.equal(rig.issues.filter((issue) => issue.kind === 'line_too_long').length, 1, 'no crash / repeated issue after fail-closed');
  await tick();
});

// ---------------------------------------------------------------------------
// Server requests: approvals, user input, unknown/unsupported
// ---------------------------------------------------------------------------

test('real-host command approval fixture: stable business id/key, source facts, safe choices only, same-id safe default decline', async () => {
  const rig = await initRig();
  const raw = fixture.commandApprovalRequest;
  rig.transport.pushMessage(raw);
  const event = await waitFor(() => rig.events.find((item): item is CodexApprovalRequestEvent => item.type === 'approvalRequest'), 'approval event');
  assert.equal(event.method, CODEX_COMMAND_APPROVAL_METHOD);
  assert.equal(event.jsonRpcId, 0);
  assert.equal(event.threadId, raw.params.threadId);
  assert.equal(event.turnId, raw.params.turnId);
  assert.equal(event.itemId, raw.params.itemId);
  assert.equal(event.approvalId, undefined);
  assert.equal(event.approvalKind, 'command');
  assert.equal(event.identity.approvalId, 'command', 'approvalId falls back to kind when absent (local dedupe design)');
  assert.equal(event.identity.kind, 'command');
  assert.equal(event.identity.source, 'codex');
  assert.equal(event.businessId, codexBusinessId(event.identity));
  assert.equal(event.businessKey, codexBusinessKey(event.identity));
  assert.match(event.businessId, /^codex:[0-9a-f]{32}$/);
  assert.equal(event.automaticAction, 'none');
  assert.ok(event.facts.command?.includes('Set-Content -Path codex-probe-write.txt -Value ok'));
  assert.equal(event.facts.cwd, '<work>');
  assert.deepEqual(event.facts.serverAvailableDecisions, ['accept', 'acceptWithExecpolicyAmendment', 'cancel']);
  assert.equal(event.facts.hasExpansionOptions, true, 'source fact records that the server offered an expansion option');
  assert.deepEqual(event.safeDecisions, ['accept', 'decline', 'cancel']);
  assert.equal(event.safeDecisions.includes('acceptForSession' as any), false);
  assert.equal(JSON.stringify(event).includes('acceptForSession'), false, 'the approval event never exposes acceptForSession as a choice');
  assert.equal('decision' in event, false, 'event is not a Hozo decision');
  const response = await waitFor(() => rig.transport.responsesFor(0)[0], 'safe default refusal');
  assert.deepEqual(response, { id: 0, result: { decision: 'decline' } });
  assert.equal(JSON.stringify(rig.transport.sent).includes('"accept"'), false, 'no handler means safe refusal, never auto-accept');
  assert.equal(rig.transport.written.filter((line) => line.includes('"id":0')).length, 1);
  await rig.client.close();
});

test('approval handler result is routed back with the server JSON-RPC id and unsafe handler results are refused safely', async () => {
  const rig = await initRig();
  const seen: any[] = [];
  rig.client.onServerRequest(CODEX_COMMAND_APPROVAL_METHOD, (context) => {
    seen.push(context);
    return { kind: 'result', result: { decision: 'accept' } };
  });
  rig.transport.pushMessage({ ...fixture.commandApprovalRequest, id: 41 });
  const response = await waitFor(() => rig.transport.responsesFor(41)[0], 'approval response');
  assert.deepEqual(response, { id: 41, result: { decision: 'accept' } });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].jsonRpcId, 41);
  assert.equal(seen[0].event.type, 'approvalRequest');
  assert.equal(rig.transport.responsesFor(41).length, 1, 'exactly one response is written');
  await rig.client.close();

  for (const unsafe of [{ decision: 'acceptForSession' }, { decision: { acceptWithExecpolicyAmendment: { execpolicy_amendment: ['x'] } } }, { decision: 'accept', extra: true }, { decision: 'maybe' }]) {
    const unsafeRig = await initRig();
    unsafeRig.client.onServerRequest(CODEX_COMMAND_APPROVAL_METHOD, () => ({ kind: 'result', result: unsafe }));
    unsafeRig.transport.pushMessage({ ...fixture.commandApprovalRequest, id: 'unsafe-1' });
    const safeResponse = await waitFor(() => unsafeRig.transport.responsesFor('unsafe-1')[0], 'safe refusal');
    assert.deepEqual(safeResponse, { id: 'unsafe-1', result: { decision: 'decline' } }, 'unsafe handler result is converted to decline');
    assert.ok(unsafeRig.issues.some((issue) => issue.kind === 'invalid_handler_result'));
    await unsafeRig.client.close();
  }
});

test('an explicitly handled unknown method returning result:undefined gets a JSON-RPC error, never a malformed id-only response', async () => {
  const rig = await initRig();
  rig.client.onServerRequest('future/method', () => ({ kind: 'result', result: undefined } as any));
  rig.transport.pushMessage({ id: 'undef-result', method: 'future/method', params: {} });
  const response = await waitFor(() => rig.transport.responsesFor('undef-result')[0], 'error response');
  assert.equal(response.id, 'undef-result');
  assert.equal('result' in response, false);
  assert.ok(response.error && Number.isFinite(response.error.code), 'an explicit JSON-RPC error is written');
  assert.ok(rig.issues.some((issue) => issue.kind === 'invalid_handler_result'));
  await rig.client.close();
});

test('respondApproval accepts only accept/decline/cancel, refuses session/policy expansion without writing or consuming the request', async () => {
  const rig = await initRig({ unhandledServerRequestPolicy: 'defer' });
  rig.transport.pushMessage({ ...fixture.commandApprovalRequest, id: 'srv-approval' });
  const approval = await waitFor(() => rig.events.find((item): item is CodexApprovalRequestEvent => item.type === 'approvalRequest'), 'approval event');
  assert.equal(approval.jsonRpcId, 'srv-approval');
  assert.equal(rig.transport.responsesFor('srv-approval').length, 0, 'defer leaves the request to the caller');

  const forbidden: unknown[] = ['acceptForSession', { decision: 'accept' }, { acceptWithExecpolicyAmendment: { execpolicy_amendment: ['rm'] } }, 'applyNetworkPolicyAmendment', 'yes', ''];
  for (const decision of forbidden) {
    await assert.rejects(
      rig.client.respondApproval(approval, decision as string),
      (error: any) => error.code === 'FORBIDDEN_APPROVAL_DECISION',
    );
  }
  assert.equal(rig.transport.responsesFor('srv-approval').length, 0, 'forbidden responses write nothing');
  assert.equal(rig.client.ready, true);
  await rig.client.respondApproval(approval, 'decline');
  assert.deepEqual(rig.transport.responsesFor('srv-approval'), [{ id: 'srv-approval', result: { decision: 'decline' } }]);
  await assert.rejects(rig.client.respondApproval(approval, 'cancel'), (error: any) => error.code === 'SERVER_REQUEST_NOT_PENDING');
  await rig.client.close();

  const rig2 = await initRig({ unhandledServerRequestPolicy: 'defer' });
  rig2.transport.pushMessage({ ...fixture.commandApprovalRequest, id: 7 });
  const approval2 = await waitFor(() => rig2.events.find((item): item is CodexApprovalRequestEvent => item.type === 'approvalRequest'), 'approval event 2');
  await rig2.client.respondApproval(7, 'cancel');
  assert.deepEqual(rig2.transport.responsesFor(7), [{ id: 7, result: { decision: 'cancel' } }]);
  await assert.rejects(rig2.client.respondApproval(approval2, 'accept'), (error: any) => error.code === 'SERVER_REQUEST_NOT_PENDING');
  await rig2.client.close();
});

test('fileChange approval: string JSON-RPC id is echoed with same type, reason/grantRoot and cached file changes are source facts', async () => {
  const rig = await initRig();
  const threadId = 'thread-file';
  const turnId = 'turn-file';
  const itemId = 'item-file';
  rig.transport.pushMessage({
    method: 'item/started',
    params: { threadId, turnId, item: { type: 'fileChange', id: itemId, status: 'inProgress', changes: [{ path: 'a.txt', kind: { type: 'update' }, diff: '@@ -1 +1 @@' }] } },
  });
  await tick();
  const seen: any[] = [];
  rig.client.onServerRequest(CODEX_FILE_CHANGE_APPROVAL_METHOD, (context) => {
    seen.push(context);
    return { kind: 'result', result: { decision: 'cancel' } };
  });
  rig.transport.pushMessage({
    method: CODEX_FILE_CHANGE_APPROVAL_METHOD,
    id: 'srv-file-1',
    params: { threadId, turnId, itemId, startedAtMs: 123, reason: 'write file', grantRoot: '<work>' },
  });
  const response = await waitFor(() => rig.transport.responsesFor('srv-file-1')[0], 'fileChange response');
  assert.deepEqual(response, { id: 'srv-file-1', result: { decision: 'cancel' } });
  assert.equal(typeof response.id, 'string', 'string id stays a string');
  const event = seen[0].event as CodexApprovalRequestEvent;
  assert.equal(event.method, CODEX_FILE_CHANGE_APPROVAL_METHOD);
  assert.equal(event.facts.reason, 'write file');
  assert.equal(event.facts.grantRoot, '<work>');
  assert.deepEqual(event.facts.fileChanges, [{ path: 'a.txt', kind: { type: 'update' }, diff: '@@ -1 +1 @@' }]);
  assert.deepEqual(event.safeDecisions, ['accept', 'decline', 'cancel']);
  assert.equal(rig.issues.length, 0);
  await rig.client.close();
});

test('requestUserInput: questions projection, answers shape validation, same-id response, no answers/secrets in events or issue logs', async () => {
  const raw = fixture.requestUserInputRequestSchemaDerived;
  const rig = await initRig({ unhandledServerRequestPolicy: 'defer' });
  rig.transport.pushMessage(raw);
  const event = await waitFor(() => rig.events.find((item): item is CodexUserInputRequestEvent => item.type === 'userInputRequest'), 'user input event');
  assert.equal(event.method, CODEX_USER_INPUT_METHOD);
  assert.equal(event.experimental, true);
  assert.equal(event.jsonRpcId, 'srv-request-user-input');
  assert.equal(event.isBlocking, true);
  assert.equal(event.autoResolutionMs, undefined);
  assert.equal(event.automaticAction, 'none');
  assert.deepEqual(event.questions, [
    { id: 'q1', header: '部署窗口', question: '选择哪个窗口？', options: [{ label: '今晚', description: '影响小' }, { label: '明早', description: '更稳妥' }], isOther: true, isSecret: false },
    { id: 'q2', header: '凭证', question: '输入部署口令', options: [], isOther: false, isSecret: true },
  ]);
  assert.equal(JSON.stringify(event).includes('TOP-SECRET-ANSWER'), false);
  assert.equal('answers' in event, false);

  const invalidAnswers: unknown[] = [
    null, [], 'x', {}, { q1: [] }, { q1: { answers: 'x' } }, { q1: { answers: [1] } }, { q1: { answers: ['ok'], extra: 1 } },
    { unknown: { answers: ['x'] } }, { '': { answers: ['x'] } },
  ];
  for (const bad of invalidAnswers) {
    await assert.rejects(rig.client.respondUserInput(event, bad), (error: any) => error.code === 'INVALID_USER_INPUT_ANSWERS');
  }
  assert.equal(rig.transport.responsesFor('srv-request-user-input').length, 0, 'invalid answers write nothing');
  assert.equal(rig.issues.length, 0, 'answer validation does not report payload contents');

  const answers = { q1: { answers: ['今晚'] }, q2: { answers: ['TOP-SECRET-ANSWER'] } };
  await rig.client.respondUserInput(event, answers);
  const response = rig.transport.responsesFor('srv-request-user-input')[0];
  assert.deepEqual(response, { id: 'srv-request-user-input', result: { answers } });
  assert.equal(typeof response.id, 'string');
  assert.equal(JSON.stringify(rig.events).includes('TOP-SECRET-ANSWER'), false);
  assert.equal(JSON.stringify(rig.notifications).includes('TOP-SECRET-ANSWER'), false);
  assert.equal(JSON.stringify(rig.issues).includes('TOP-SECRET-ANSWER'), false);
  await assert.rejects(rig.client.respondUserInput(event, answers), (error: any) => error.code === 'SERVER_REQUEST_NOT_PENDING');
  await rig.client.close();

  const validated = validateCodexUserInputAnswers({ q1: { answers: ['a', 'b'] } }, [{ id: 'q1' }]);
  assert.deepEqual(JSON.parse(JSON.stringify(validated)), { q1: { answers: ['a', 'b'] } });
  assert.throws(() => validateCodexUserInputAnswers({ q1: { answers: ['a'] } }, [{ id: 'q2' }]), (error: any) => error.code === 'INVALID_USER_INPUT_ANSWERS');
});

test('requestUserInput handler: valid answers map is returned with the same id, malformed answers get a JSON-RPC error never fabricated success', async () => {
  const raw = fixture.requestUserInputRequestSchemaDerived;
  const rig = await initRig();
  rig.client.onServerRequest(CODEX_USER_INPUT_METHOD, () => ({ kind: 'result', result: { answers: { q1: { answers: ['A'] }, q2: { answers: ['B'] } } } }));
  rig.transport.pushMessage(raw);
  const response = await waitFor(() => rig.transport.responsesFor('srv-request-user-input')[0], 'user input response');
  assert.deepEqual(response, { id: 'srv-request-user-input', result: { answers: { q1: { answers: ['A'] }, q2: { answers: ['B'] } } } });
  await rig.client.close();

  const badRig = await initRig();
  badRig.client.onServerRequest(CODEX_USER_INPUT_METHOD, () => ({ kind: 'result', result: { answers: { q1: { answers: ['SECRET-VALUE'] }, unknown: { answers: ['x'] } } } }));
  badRig.transport.pushMessage({ ...raw, id: 88 });
  const errorResponse = await waitFor(() => badRig.transport.responsesFor(88)[0], 'invalid answers error');
  assert.equal(errorResponse.id, 88);
  assert.equal(errorResponse.result, undefined, 'no fabricated result');
  assert.equal(errorResponse.error.code, -32602);
  assert.equal(JSON.stringify(errorResponse).includes('SECRET-VALUE'), false);
  assert.ok(badRig.issues.some((issue) => issue.kind === 'invalid_handler_result'));
  assert.equal(JSON.stringify(badRig.issues).includes('SECRET-VALUE'), false);
  await badRig.client.close();

  const unhandledRig = await initRig();
  unhandledRig.transport.pushMessage({ ...raw, id: 'unhandled-q' });
  const refused = await waitFor(() => unhandledRig.transport.responsesFor('unhandled-q')[0], 'unhandled user input refused');
  assert.equal(refused.error.code, -32601);
  assert.equal(refused.result, undefined);
  const unsupported = await waitFor(() => unhandledRig.events.find((item) => item.type === 'userInputRequest'), 'user input event still visible');
  assert.equal(unsupported.type, 'userInputRequest');
  await unhandledRig.client.close();
});

test('real 0.179.0 host fixture: numeric id 0 requestUserInput/response/resolved round-trip (Plan-mode observed shape)', async () => {
  const raw = fixture.requestUserInputRequest;
  const rig = await initRig({ unhandledServerRequestPolicy: 'defer' });
  rig.transport.pushMessage(raw);
  const event = await waitFor(() => rig.events.find((item): item is CodexUserInputRequestEvent => item.type === 'userInputRequest'), 'real user input event');
  assert.equal(event.method, CODEX_USER_INPUT_METHOD);
  assert.equal(event.jsonRpcId, 0, 'the real host uses numeric JSON-RPC id 0');
  assert.equal(event.isBlocking, true);
  assert.equal(event.autoResolutionMs, undefined, 'autoResolutionMs:null is normalized away');
  assert.equal(event.questions.length, 1);
  assert.equal(event.questions[0].id, 'deploy_window');
  assert.equal(event.questions[0].isOther, true, 'real host forces isOther:true');
  assert.equal(event.questions[0].isSecret, false, 'real host forces isSecret:false');
  assert.deepEqual(event.questions[0].options, [
    { label: '今晚 (Recommended)', description: '影响小' },
    { label: '明早', description: '更稳妥' },
  ]);
  assert.equal('answers' in event, false);
  await rig.client.respondUserInput(event, fixture.requestUserInputResponse.result.answers);
  const response = rig.transport.responsesFor(0)[0];
  assert.deepEqual(response, fixture.requestUserInputResponse);
  assert.equal(typeof response.id, 'number');
  const resolved = normalizeCodexServerNotification(fixture.serverRequestResolvedAfterUserInput.method, fixture.serverRequestResolvedAfterUserInput.params);
  assert.ok(resolved && resolved.type === 'serverRequestResolved');
  assert.equal((resolved as any).requestId, 0);
  assert.equal((resolved as any).semantics.provesSuccess, false);
  assert.equal(rig.events.some((item) => item && typeof item === 'object' && 'answers' in item), false, 'answers are never stored in normalized events');
  await rig.client.close();
});

test('unsupported server requests (permissions, elicitation, unknown method, invalid params) are refused with same id and never auto-accepted', async () => {
  const rig = await initRig();
  rig.transport.pushMessage({ id: 7, method: CODEX_PERMISSIONS_APPROVAL_METHOD, params: { threadId: 't', turnId: 'u', itemId: 'i', startedAtMs: 1, environmentId: null, cwd: '<work>', reason: 'extra', permissions: {} } });
  rig.transport.pushMessage({ id: 'mcp-1', method: CODEX_ELICITATION_METHOD, params: { threadId: 't', turnId: null, serverName: 'srv', environmentId: null, mode: 'form', message: 'x', requestedSchema: {}, _meta: null } });
  rig.transport.pushMessage({ id: 'unknown-1', method: 'future/method', params: { threadId: 't' } });
  rig.transport.pushMessage({ id: 'bad-1', method: CODEX_COMMAND_APPROVAL_METHOD, params: { threadId: 't' } });
  await waitFor(() => rig.transport.sent.filter((message) => message.method === undefined && message.error).length === 4, 'four refusals');
  assert.deepEqual(rig.transport.responsesFor(7), [{ id: 7, error: { code: -32601, message: 'Codex server request is not handled by this client: ' + CODEX_PERMISSIONS_APPROVAL_METHOD } }]);
  assert.equal(rig.transport.responsesFor('mcp-1')[0].error.code, -32601);
  assert.equal(rig.transport.responsesFor('unknown-1')[0].error.code, -32601);
  assert.equal(rig.transport.responsesFor('bad-1')[0].error.code, -32602);
  for (const id of [7, 'mcp-1', 'unknown-1', 'bad-1']) {
    const response = rig.transport.responsesFor(id)[0];
    assert.equal('result' in response, false, 'no success-shaped result for refused request ' + String(id));
  }
  const unsupported = rig.events.filter((event) => event.type === 'unsupportedServerRequest');
  assert.equal(unsupported.length, 4);
  assert.deepEqual(unsupported.map((event: any) => [event.method, event.reason, event.supported, event.automaticAction]), [
    [CODEX_PERMISSIONS_APPROVAL_METHOD, 'not_implemented_in_adapter', false, 'none'],
    [CODEX_ELICITATION_METHOD, 'not_implemented_in_adapter', false, 'none'],
    ['future/method', 'unknown_method', false, 'none'],
    [CODEX_COMMAND_APPROVAL_METHOD, 'invalid_params', false, 'none'],
  ]);
  assert.equal(rig.events.some((event) => event.type === 'approvalRequest'), false, 'malformed approval params do not become a usable approval event');
  assert.ok(rig.issues.some((issue) => issue.kind === 'invalid_params' && issue.method === CODEX_COMMAND_APPROVAL_METHOD));
  assert.equal(rig.client.ready, true);
  await rig.client.close();
});

test('async handler: close while awaiting leaves the pending request unanswered and never writes after close; handler errors safe-refuse without leaking error text', async () => {
  const rig = await initRig();
  let release!: (value: CodexServerRequestOutcome) => void;
  const gate = new Promise<CodexServerRequestOutcome>((resolve) => { release = resolve; });
  rig.client.onServerRequest(CODEX_COMMAND_APPROVAL_METHOD, async () => gate);
  rig.transport.pushMessage({ ...fixture.commandApprovalRequest, id: 55 });
  await tick();
  assert.equal(rig.transport.responsesFor(55).length, 0, 'no response before async handler resolves');
  const closing = rig.client.close();
  release({ kind: 'result', result: { decision: 'accept' } });
  await closing;
  await tick();
  assert.equal(rig.transport.responsesFor(55).length, 0, 'late handler result after close is not written');
  assert.equal(rig.closeInfos.length, 1);

  const throwRig = await initRig();
  throwRig.client.onServerRequest(CODEX_COMMAND_APPROVAL_METHOD, () => { throw new Error('HANDLER-SECRET-DETAIL'); });
  throwRig.transport.pushMessage({ ...fixture.commandApprovalRequest, id: 'throw-1' });
  const refusal = await waitFor(() => throwRig.transport.responsesFor('throw-1')[0], 'handler error refusal');
  assert.deepEqual(refusal, { id: 'throw-1', result: { decision: 'decline' } });
  assert.ok(throwRig.issues.some((issue) => issue.kind === 'handler_error' && issue.method === CODEX_COMMAND_APPROVAL_METHOD));
  assert.equal(JSON.stringify(throwRig.issues).includes('HANDLER-SECRET-DETAIL'), false);
  await throwRig.client.close();

  const errorOutcomeRig = await initRig();
  errorOutcomeRig.client.onServerRequest(CODEX_COMMAND_APPROVAL_METHOD, () => ({ kind: 'error', code: -32000, message: 'no decision' }));
  errorOutcomeRig.transport.pushMessage({ ...fixture.commandApprovalRequest, id: 'err-outcome' });
  const errorOutcome = await waitFor(() => errorOutcomeRig.transport.responsesFor('err-outcome')[0], 'handler error outcome');
  assert.deepEqual(errorOutcome, { id: 'err-outcome', error: { code: -32000, message: 'no decision' } });
  await errorOutcomeRig.client.close();
});

// ---------------------------------------------------------------------------
// Source events, correlation and local business ids
// ---------------------------------------------------------------------------

test('source events: serverRequest/resolved, item/completed and turn/completed normalize as facts with provesSuccess=false, never succeeded', async () => {
  const rig = await initRig();
  rig.transport.pushMessage(fixture.serverRequestResolved);
  rig.transport.pushMessage(fixture.commandExecutionCompletedDeclined);
  rig.transport.pushMessage(fixture.agentMessageCompleted);
  rig.transport.pushMessage(fixture.turnCompleted);
  await tick();
  assert.equal(rig.events.length, 4);
  const [resolved, commandItem, agentItem, turn] = rig.events as any[];
  assert.equal(resolved.type, 'serverRequestResolved');
  assert.equal(resolved.method, 'serverRequest/resolved');
  assert.equal(resolved.requestId, 0);
  assert.equal(resolved.threadId, fixture.commandApprovalRequest.params.threadId);
  assert.equal(resolved.semantics.provesSuccess, false);
  assert.match(resolved.semantics.note, /does not prove/);
  assert.equal(commandItem.type, 'itemCompleted');
  assert.equal(commandItem.itemId, 'call_1');
  assert.equal(commandItem.itemType, 'commandExecution');
  assert.equal(commandItem.status, 'declined');
  assert.ok(commandItem.command.includes('Set-Content'));
  assert.equal(commandItem.cwd, '<work>');
  assert.equal(commandItem.semantics.provesSuccess, false);
  assert.equal(agentItem.itemType, 'agentMessage');
  assert.equal(agentItem.text, 'Fake final answer: probe complete.');
  assert.equal(agentItem.status, undefined);
  assert.equal(agentItem.semantics.provesSuccess, false);
  assert.equal(turn.type, 'turnCompleted');
  assert.equal(turn.turnId, fixture.commandApprovalRequest.params.turnId);
  assert.equal(turn.status, 'completed');
  assert.equal(turn.semantics.provesSuccess, false);
  assert.match(turn.semantics.note, /does not prove/);
  assert.equal(JSON.stringify(rig.events).includes('"succeeded"'), false);
  assert.equal(rig.events.some((event: any) => event.success === true || event.provesSuccess === true), false);
  assert.equal(rig.notifications.length, 4);
  assert.equal(rig.notifications[0].method, 'serverRequest/resolved');
  assert.equal(typeof rig.notifications[0].raw.emittedAtMs, 'number', 'raw notification context keeps host envelope fields');
  await rig.client.close();
});

test('serverRequest/resolved only correlates by requestId and clears pending without signifying success or approval', async () => {
  const rig = await initRig({ unhandledServerRequestPolicy: 'defer' });
  rig.transport.pushMessage({ ...fixture.commandApprovalRequest, id: 70 });
  const approval = await waitFor(() => rig.events.find((item): item is CodexApprovalRequestEvent => item.type === 'approvalRequest'), 'approval event');
  assert.equal(rig.transport.responsesFor(70).length, 0);
  rig.transport.pushMessage({ method: 'serverRequest/resolved', params: { threadId: approval.threadId, requestId: 70 } });
  const resolved = await waitFor(() => rig.events.find((item) => item.type === 'serverRequestResolved'), 'resolved event');
  assert.equal(resolved.type, 'serverRequestResolved');
  await assert.rejects(rig.client.respondApproval(approval, 'accept'), (error: any) => error.code === 'SERVER_REQUEST_NOT_PENDING');
  assert.equal(rig.transport.responsesFor(70).length, 0, 'no success/approval response is synthesized');
  assert.equal(rig.events.some((event: any) => event.type === 'approvalRequest' && event.status !== undefined), false);
  await rig.client.close();

  const wrongThreadRig = await initRig({ unhandledServerRequestPolicy: 'defer' });
  wrongThreadRig.transport.pushMessage({ ...fixture.commandApprovalRequest, id: 71 });
  const approval2 = await waitFor(() => wrongThreadRig.events.find((item): item is CodexApprovalRequestEvent => item.type === 'approvalRequest'), 'approval event 2');
  wrongThreadRig.transport.pushMessage({ method: 'serverRequest/resolved', params: { threadId: 'other-thread', requestId: 71 } });
  await tick();
  await wrongThreadRig.client.respondApproval(approval2, 'decline');
  assert.deepEqual(wrongThreadRig.transport.responsesFor(71), [{ id: 71, result: { decision: 'decline' } }], 'a resolved for another thread does not clear the pending request');
  await wrongThreadRig.client.close();
});

test('correlation helper joins resolved/item.completed/turn.completed by ids and keeps provesSuccess=false even with resolved alone', () => {
  const raw = fixture.commandApprovalRequest;
  const approval = normalizeCodexApprovalRequest(raw.method, raw.params, raw.id)!;
  const events: CodexNormalizedEvent[] = [
    normalizeCodexServerNotification('serverRequest/resolved', fixture.serverRequestResolved.params)!,
    normalizeCodexServerNotification('item/completed', fixture.commandExecutionCompletedDeclined.params)!,
    normalizeCodexServerNotification('item/completed', fixture.agentMessageCompleted.params)!,
    normalizeCodexServerNotification('turn/completed', fixture.turnCompleted.params)!,
  ];
  const correlated = correlateCodexSourceEvents(approval, events);
  assert.equal(correlated.resolved, true);
  assert.equal(correlated.itemCompletion?.itemId, 'call_1');
  assert.equal(correlated.itemCompletion?.status, 'declined');
  assert.equal(correlated.turnCompletion?.status, 'completed');
  assert.equal(correlated.provesSuccess, false);
  assert.match(correlated.note, /do not establish/);

  const onlyResolved = correlateCodexSourceEvents(approval, [events[0]]);
  assert.equal(onlyResolved.resolved, true);
  assert.equal(onlyResolved.itemCompletion, undefined);
  assert.equal(onlyResolved.turnCompletion, undefined);
  assert.equal(onlyResolved.provesSuccess, false, 'resolved alone never becomes succeeded');

  const stringIdMismatch = correlateCodexSourceEvents({ ...approval, jsonRpcId: '0' }, events);
  assert.equal(stringIdMismatch.resolved, false, 'requestId correlation keeps string/number id types distinct');

  const itemOnly = correlateCodexSourceEvents(approval, [events[1]]);
  assert.equal(itemOnly.resolved, false);
  assert.equal(itemOnly.itemCompletion?.status, 'declined');
  assert.equal(itemOnly.provesSuccess, false);

  const empty = normalizeCodexServerNotification('turn/completed', fixture.turnCompleted.params) as any;
  assert.equal(empty.type, 'turnCompleted');
  assert.throws(() => normalizeCodexServerNotification('serverRequest/resolved', { requestId: 1 }), (error: any) => error.code === 'INVALID_PARAMS');
  assert.throws(() => normalizeCodexServerNotification('item/completed', { threadId: 't', turnId: 'u', item: { type: 'commandExecution' } }), (error: any) => error.code === 'INVALID_PARAMS');
  assert.throws(() => normalizeCodexUserInputRequest({ threadId: 't', turnId: 'u', itemId: 'i', questions: [] }, 1), (error: any) => error.code === 'INVALID_PARAMS');
  assert.throws(() => normalizeCodexApprovalRequest(CODEX_COMMAND_APPROVAL_METHOD, { threadId: 't', turnId: 'u', itemId: 'i', startedAtMs: 'bad' }, 1), (error: any) => error.code === 'INVALID_PARAMS');
});

test('local business id/key helper is deterministic and approvalId-sensitive (not a protocol idempotency key)', () => {
  const base = { method: CODEX_COMMAND_APPROVAL_METHOD, threadId: 't', turnId: 'u', itemId: 'i' };
  const a = codexBusinessIdentity({ ...base, kind: 'command', approvalId: null });
  const b = codexBusinessIdentity({ ...base, kind: 'command' });
  assert.deepEqual(a, { source: 'codex', method: CODEX_COMMAND_APPROVAL_METHOD, threadId: 't', turnId: 'u', itemId: 'i', approvalId: 'command', kind: 'command' });
  assert.equal(codexBusinessKey(a), codexBusinessKey(b));
  assert.equal(codexBusinessId(a), codexBusinessId(b));
  assert.match(codexBusinessId(a), /^codex:[0-9a-f]{32}$/);
  const retry = codexBusinessIdentity({ ...base, kind: 'command', approvalId: 'retry-approval-id' });
  assert.notEqual(codexBusinessId(a), codexBusinessId(retry), 'retry with new approvalId and same itemId must not collide');
  assert.notEqual(codexBusinessKey(a), codexBusinessKey(retry));
  const otherKind = codexBusinessIdentity({ ...base, kind: 'writeStdin' });
  assert.notEqual(codexBusinessId(a), codexBusinessId(otherKind));
  const otherMethod = codexBusinessIdentity({ ...base, kind: 'command', method: CODEX_FILE_CHANGE_APPROVAL_METHOD });
  assert.notEqual(codexBusinessId(a), codexBusinessId(otherMethod));
  const question = codexBusinessIdentity({ method: CODEX_USER_INPUT_METHOD, threadId: 't', turnId: 'u', itemId: 'i' });
  assert.equal(question.approvalId, '');
  assert.equal(question.kind, '');
  assert.deepEqual(codexBusinessIdentity({ ...base, kind: 'command', approvalId: 'explicit' }), { ...a, approvalId: 'explicit' });
  assert.equal(isCodexSafeApprovalDecision('accept'), true);
  assert.equal(isCodexSafeApprovalDecision('acceptForSession'), false);
  assert.equal(isCodexSafeApprovalDecision('acceptWithExecpolicyAmendment'), false);
  assert.equal(isCodexSafeApprovalDecision('applyNetworkPolicyAmendment'), false);
  assert.equal(isCodexSafeApprovalDecision({ decision: 'accept' }), false);
});

// ---------------------------------------------------------------------------
// Stdio subprocess lifecycle (temp fake scripts, no real Codex)
// ---------------------------------------------------------------------------

const FAKE_SERVER_SOURCE = [
  "import { spawn } from 'node:child_process';",
  "import { writeFileSync } from 'node:fs';",
  "const mode = process.argv[2] || 'graceful';",
  "const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');",
  "let grandchild;",
  "const handle = (msg) => {",
  "  if (!msg || typeof msg !== 'object') return;",
  "  if (msg.method === 'initialize' && msg.id !== undefined) {",
  "    const result = { userAgent: 'fake-codex/0.179.0', codexHome: process.env.CODEX_HOME || '', platformFamily: 'test', platformOs: 'fake', cwd: process.cwd(), envFlag: process.env.FAKE_ENV_FLAG || null };",
  "    if (mode === 'stderr-only-init') { process.stderr.write(JSON.stringify({ id: msg.id, result }) + '\\n'); return; }",
  "    send({ id: msg.id, result }); return;",
  "  }",
  "  if (msg.method === 'thread/start' && msg.id !== undefined) { send({ id: msg.id, result: { thread: { id: 'thread-fake', sessionId: 'session-fake' } } }); return; }",
  "  if (msg.method === 'test/spawn-child' && msg.id !== undefined) {",
  "    grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true });",
  "    send({ id: msg.id, result: { childPid: grandchild.pid } }); return;",
  "  }",
  "  if (msg.method === 'test/echo' && msg.id !== undefined) { send({ id: msg.id, result: { params: msg.params ?? null } }); return; }",
  "};",
  "let buffer = '';",
  "process.stdin.setEncoding('utf8');",
  "process.stdin.on('data', (chunk) => {",
  "  buffer += chunk; let index;",
  "  while ((index = buffer.indexOf('\\n')) >= 0) {",
  "    const line = buffer.slice(0, index); buffer = buffer.slice(index + 1);",
  "    if (!line.trim()) continue;",
  "    try { handle(JSON.parse(line)); } catch {}",
  "  }",
  "});",
  "if (mode === 'stubborn' || mode === 'stderr-only-init') { setInterval(() => {}, 1000); }",
  "else { process.stdin.on('end', () => { if (process.env.FAKE_MARKER_FILE) writeFileSync(process.env.FAKE_MARKER_FILE, 'graceful'); process.exit(0); }); }",
  "",
].join('\n');

function isAlive(pid: number | undefined): boolean {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (error: any) { return error?.code !== 'ESRCH'; }
}

async function waitGone(pid: number | undefined, what: string, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (isAlive(pid)) {
    if (Date.now() > deadline) throw new Error('process still alive: ' + what + ' pid=' + String(pid));
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function removeDir(dir: string): Promise<void> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 25; attempt += 1) {
    try { rmSync(dir, { recursive: true, force: true }); return; } catch (error) { lastError = error; await new Promise((resolve) => setTimeout(resolve, 100)); }
  }
  throw lastError;
}

test('codexAppServerArgs/resolveCodexExe: args are app-server --stdio (never proxy); explicit env override wins', async () => {
  assert.deepEqual(codexAppServerArgs(), ['app-server', '--stdio']);
  assert.notEqual(codexAppServerArgs(), codexAppServerArgs());
  assert.equal(resolveCodexExe({ HOZO_CODEX_BIN: '  C:\\custom\\codex.exe  ' }), 'C:\\custom\\codex.exe');
  if (process.platform === 'win32') {
    const dir = mkdtempSync(join(tmpdir(), 'hozo-codex-resolve-'));
    try {
      const emptyEnv: NodeJS.ProcessEnv = { HOZO_CODEX_BIN: '', APPDATA: join(dir, 'appdata'), USERPROFILE: dir, HOME: dir, PATH: '', Path: '' };
      assert.throws(() => resolveCodexExe(emptyEnv), (error: any) => error?.code === 'CODEX_CLI_NOT_FOUND');
    } finally {
      await removeDir(dir);
    }
  }
});

test('stdio transport: shell:false spawn with cwd/env, real pipes, handshake/request, graceful stdin close exits without force kill', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-codex-stdio-'));
  const script = join(dir, 'fake-codex.mjs');
  const marker = join(dir, 'graceful.marker');
  const workDir = join(dir, 'work');
  mkdirSync(workDir);
  writeFileSync(script, FAKE_SERVER_SOURCE, 'utf8');
  let client: CodexAppServerClient | undefined;
  try {
    const spawnCalls: Array<{ exe: string; args: string[]; options: any }> = [];
    const spawnFn: CodexSpawnFn = (exe, args, options) => {
      spawnCalls.push({ exe, args, options });
      return nodeSpawn(exe, args, options);
    };
    const transport = createCodexStdioTransport({
      exe: process.execPath,
      args: [script, 'graceful'],
      cwd: workDir,
      env: { FAKE_MARKER_FILE: marker, FAKE_ENV_FLAG: 'from-option', CODEX_HOME: join(dir, 'not-touched-home') },
      spawnFn,
      closeGraceMs: 3000,
    });
    assert.equal(spawnCalls.length, 1);
    const call = spawnCalls[0];
    assert.equal(call.exe, process.execPath);
    assert.deepEqual(call.args, [script, 'graceful']);
    assert.equal(call.options.shell, false);
    assert.equal(call.options.windowsHide, true);
    assert.deepEqual(call.options.stdio, ['pipe', 'pipe', 'pipe']);
    assert.equal(call.options.cwd, workDir);
    assert.equal(call.options.env.FAKE_ENV_FLAG, 'from-option');
    assert.equal(call.options.env.FAKE_MARKER_FILE, marker);
    assert.equal(call.options.env.PATH ?? call.options.env.Path, process.env.PATH ?? process.env.Path, 'process env is inherited');
    assert.equal(typeof transport.pid, 'number');
    const parentPid = transport.pid;
    client = new CodexAppServerClient(transport, { requestTimeoutMs: 3000 });
    const initialized = await client.initialize();
    assert.equal(initialized.userAgent, 'fake-codex/0.179.0');
    assert.equal(initialized.cwd, realpathSync(workDir), 'spawn cwd is passed to the child (macOS /var is canonicalized to /private/var)');
    assert.equal(initialized.envFlag, 'from-option', 'spawn env is passed to the child');
    assert.equal(client.ready, true);
    const started = await client.threadStart({ cwd: workDir, approvalPolicy: 'on-request', sandbox: 'read-only' });
    assert.equal(started.thread.id, 'thread-fake');
    assert.equal(started.thread.sessionId, 'session-fake');
    const echoed = await client.request('test/echo', { hello: '世界' });
    assert.deepEqual(echoed, { params: { hello: '世界' } });
    await client.close();
    assert.equal(client.state, 'closed');
    assert.equal(existsSync(marker), true, 'stdin EOF reached the child and it exited gracefully (not force-killed)');
    assert.equal(readFileSync(marker, 'utf8'), 'graceful');
    await waitGone(parentPid, 'graceful fake server');
  } finally {
    if (client) await client.close().catch(() => {});
    await removeDir(dir);
  }
});

test('stdio transport: close escalates after the grace period and kills the Windows process tree (child + grandchild)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-codex-stdio-'));
  const script = join(dir, 'fake-codex.mjs');
  writeFileSync(script, FAKE_SERVER_SOURCE, 'utf8');
  let client: CodexAppServerClient | undefined;
  let grandchildPid: number | undefined;
  let parentPid: number | undefined;
  try {
    const transport = createCodexStdioTransport({ exe: process.execPath, args: [script, 'stubborn'], closeGraceMs: 100, closeKillWaitMs: 2500 });
    parentPid = transport.pid;
    assert.equal(typeof parentPid, 'number');
    client = new CodexAppServerClient(transport, { requestTimeoutMs: 3000 });
    await client.initialize();
    const spawned = await client.request<{ childPid: number }>('test/spawn-child', {});
    grandchildPid = spawned.childPid;
    assert.equal(typeof grandchildPid, 'number');
    assert.equal(isAlive(parentPid), true);
    assert.equal(isAlive(grandchildPid), true);
    await client.close();
    assert.equal(client.state, 'closed');
    await waitGone(parentPid, 'stubborn fake server');
    await waitGone(grandchildPid, 'fake server grandchild');
    await client.close();
    assert.equal(client.state, 'closed');
  } finally {
    if (client) await client.close().catch(() => {});
    // Last-resort cleanup of the test's own fake processes if an assertion failed before close.
    if (isAlive(grandchildPid)) { try { process.kill(grandchildPid!, 'SIGKILL'); } catch {} }
    if (isAlive(parentPid)) { try { process.kill(parentPid!, 'SIGKILL'); } catch {} }
    await removeDir(dir);
  }
});

test('stdio transport: stderr is diagnostic only (never parsed as protocol), initialize times out and cleanup kills the child', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-codex-stdio-'));
  const script = join(dir, 'fake-codex.mjs');
  writeFileSync(script, FAKE_SERVER_SOURCE, 'utf8');
  let client: CodexAppServerClient | undefined;
  try {
    const diagnostics: string[] = [];
    const transport = createCodexStdioTransport({ exe: process.execPath, args: [script, 'stderr-only-init'], closeGraceMs: 80, closeKillWaitMs: 2000 });
    const parentPid = transport.pid;
    client = new CodexAppServerClient(transport, { requestTimeoutMs: 120, onDiagnostic: (chunk) => diagnostics.push(chunk) });
    await assert.rejects(client.initialize(), (error: any) => error.code === 'REQUEST_TIMEOUT' && error.method === 'initialize');
    assert.equal(client.ready, false);
    assert.equal(client.state, 'failed');
    assert.equal(diagnostics.join('').includes('"result"'), true, 'stderr JSON-looking line reaches diagnostics only');
    assert.equal(client.initializedSent, false);
    await waitGone(parentPid, 'stderr-only fake server');
    await client.close();
  } finally {
    if (client) await client.close().catch(() => {});
    await removeDir(dir);
  }
});

test('stdio transport: missing executable fails initialize closed instead of hanging; createCodexAppServerClient factory wires real options', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-codex-stdio-'));
  let client: CodexAppServerClient | undefined;
  try {
    const missing = join(dir, 'definitely-missing-codex.exe');
    const transport = createCodexStdioTransport({ exe: missing, args: ['app-server', '--stdio'], closeGraceMs: 80, closeKillWaitMs: 500 });
    client = new CodexAppServerClient(transport, { requestTimeoutMs: 1000 });
    await assert.rejects(client.initialize(), (error: any) => ['TRANSPORT_ERROR', 'TRANSPORT_CLOSED', 'WRITE_FAILED', 'CLOSED'].includes(error.code));
    assert.equal(client.ready, false);
    await client.close();
    assert.equal(client.ready, false);

    // Factory without injected transport resolves default args and spawns; the missing exe must reject without hanging.
    const factoryClient = createCodexAppServerClient({ exe: missing, requestTimeoutMs: 1000, closeGraceMs: 50, closeKillWaitMs: 200 });
    try {
      await assert.rejects(factoryClient.initialize(), (error: any) => ['TRANSPORT_ERROR', 'TRANSPORT_CLOSED', 'WRITE_FAILED', 'CLOSED'].includes(error.code));
      assert.equal(factoryClient.ready, false);
    } finally {
      await factoryClient.close().catch(() => {});
    }
  } finally {
    if (client) await client.close().catch(() => {});
    await removeDir(dir);
  }
});
