import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CODEX_COMMAND_APPROVAL_METHOD,
  codexTextInput,
  correlateCodexSourceEvents,
  createCodexAppServerClient,
  resolveCodexExe,
  type CodexAppServerClient,
  type CodexApprovalRequestEvent,
  type CodexNormalizedEvent,
  type CodexNotificationContext,
  type CodexProtocolIssue,
  type CodexTurnCompletedEvent,
  type CodexItemCompletedEvent,
  type CodexServerRequestResolvedEvent,
} from './codex-app-server.js';

/**
 * Real Codex host E2E (explicit opt-in). Without HOZO_CODEX_HOST_E2E=1 both tests are skipped as
 * UNOBSERVED (never a silent pass). It uses a temp CODEX_HOME/config.toml pointing at a local fake
 * Responses SSE server, a temp working directory and real `codex app-server --stdio`; it never
 * calls a real model/account and never touches the real CODEX_HOME.
 */
const HOST_E2E_ENABLED = process.env.HOZO_CODEX_HOST_E2E === '1';
const SKIP_REASON = 'UNOBSERVED: set HOZO_CODEX_HOST_E2E=1 to run the real codex app-server 0.179.0 host E2E';

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function waitFor<T>(fn: () => T | undefined | false | null, what: string, timeoutMs = 30_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = fn();
    if (value) return value;
    if (Date.now() > deadline) throw new Error('timeout waiting for ' + what);
    await delay(10);
  }
}

function isAlive(pid: number | undefined): boolean {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (error: any) { return error?.code !== 'ESRCH'; }
}

async function waitGone(pid: number | undefined, what: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (isAlive(pid)) {
    if (Date.now() > deadline) throw new Error('process still alive: ' + what + ' pid=' + String(pid));
    await delay(20);
  }
}

async function removeDir(dir: string): Promise<void> {
  let lastError: unknown;
  // Windows can keep a short-lived handle on the temp working directory after the stdio app-server
  // exits (e.g. a Codex sandbox helper still winding down). Retry for up to ~30s: a 6s budget was
  // observed to fail with EPERM under that race even though every functional assertion had passed.
  for (let attempt = 0; attempt < 120; attempt += 1) {
    try { rmSync(dir, { recursive: true, force: true }); return; } catch (error) { lastError = error; await delay(attempt < 40 ? 150 : 300); }
  }
  throw lastError;
}

interface HttpRecord { url: string | undefined; headers: http.IncomingHttpHeaders; body: any; }

interface FakeResponsesServer {
  port: number;
  requests: HttpRecord[];
  execCommandToolOffered: boolean;
  execCommandCmdParamOffered: boolean;
  functionCallName: string | undefined;
  close(): Promise<void>;
}

function writeSse(res: http.ServerResponse, events: unknown[]): void {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
  for (const event of events) {
    const typed = event as { type: string };
    res.write('event: ' + typed.type + '\n');
    res.write('data: ' + JSON.stringify(event) + '\n\n');
  }
  res.end();
}

async function startFakeResponsesServer(options: { command: string; finalText: string }): Promise<FakeResponsesServer> {
  const requests: HttpRecord[] = [];
  let functionCallIssued = false;
  let functionCallItem: Record<string, unknown> | undefined;
  let finalTextSent = false;
  let execCommandToolOffered = false;
  let execCommandCmdParamOffered = false;
  let functionCallName: string | undefined;
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      let body: any = null;
      try { body = raw ? JSON.parse(raw) : null; } catch { /* handled below */ }
      requests.push({ url: req.url, headers: req.headers, body });
      if (req.method !== 'POST' || req.url !== '/v1/responses' || !body || typeof body !== 'object') {
        res.statusCode = 404;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ error: { message: 'unexpected request' } }));
        return;
      }
      const tools: any[] = Array.isArray(body.tools) ? body.tools : [];
      const execTool = tools.find((tool) => tool && (tool.name === 'exec_command' || tool.function?.name === 'exec_command'));
      if (execTool) {
        execCommandToolOffered = true;
        const props = execTool.parameters?.properties ?? execTool.function?.parameters?.properties ?? {};
        execCommandCmdParamOffered = Object.prototype.hasOwnProperty.call(props, 'cmd');
      }
      const input: any[] = Array.isArray(body.input) ? body.input : [];
      const hasToolOutput = input.some((item) => item && typeof item === 'object' && item.type === 'function_call_output');
      if (hasToolOutput || functionCallIssued) {
        if (finalTextSent) {
          // A duplicate/retried final request: answer with the same terminal assistant message.
        }
        finalTextSent = true;
        const text = options.finalText;
        const item = { id: 'msg_e2e_1', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] };
        writeSse(res, [
          { type: 'response.output_item.added', output_index: 0, item: { id: 'msg_e2e_1', type: 'message', role: 'assistant', status: 'in_progress', content: [] } },
          { type: 'response.output_text.delta', item_id: 'msg_e2e_1', output_index: 0, content_index: 0, delta: text },
          { type: 'response.output_text.done', item_id: 'msg_e2e_1', output_index: 0, content_index: 0, text },
          { type: 'response.output_item.done', output_index: 0, item },
          { type: 'response.completed', response: { id: 'resp_e2e_2', object: 'response', status: 'completed', model: 'fake-model', output: [item], usage: { input_tokens: 10, input_tokens_details: { cached_tokens: 0 }, output_tokens: 5, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 15 } } },
        ]);
        return;
      }
      if (!execTool) {
        res.statusCode = 500;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ error: { message: 'exec_command tool was not offered by the host' } }));
        return;
      }
      functionCallIssued = true;
      functionCallName = 'exec_command';
      const args = JSON.stringify({ cmd: options.command });
      const item = { id: 'fc_e2e_1', type: 'function_call', status: 'completed', arguments: args, call_id: 'call_e2e_1', name: 'exec_command' };
      functionCallItem = item;
      writeSse(res, [
        { type: 'response.output_item.added', output_index: 0, item: { ...item, status: 'in_progress', arguments: '' } },
        { type: 'response.output_item.done', output_index: 0, item },
        { type: 'response.completed', response: { id: 'resp_e2e_1', object: 'response', status: 'completed', model: 'fake-model', output: [item], usage: { input_tokens: 10, input_tokens_details: { cached_tokens: 0 }, output_tokens: 5, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 15 } } },
      ]);
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('fake responses server has no TCP address');
  return {
    port: address.port,
    requests,
    get execCommandToolOffered() { return execCommandToolOffered; },
    get execCommandCmdParamOffered() { return execCommandCmdParamOffered; },
    get functionCallName() { return functionCallName; },
    async close() {
      const closed = new Promise<void>((resolve) => server.close(() => resolve()));
      await delay(50);
      (server as any).closeAllConnections?.();
      await closed;
    },
  };
}

function writeCodexHome(home: string, port: number): void {
  writeFileSync(join(home, 'config.toml'), [
    'model = "fake-model"',
    'model_provider = "fake"',
    '',
    '[model_providers.fake]',
    'name = "Fake"',
    'base_url = "http://127.0.0.1:' + port + '/v1"',
    'wire_api = "responses"',
    'env_key = "SPIKE_API_KEY"',
    'requires_openai_auth = false',
    '',
  ].join('\n'), 'utf8');
}

function writeCommand(relativeFile: string, value: string): string {
  return process.platform === 'win32'
    ? 'Set-Content -Path ' + relativeFile + ' -Value ' + value
    : 'printf ' + value + ' > ' + relativeFile;
}

interface E2EContext {
  base: string;
  home: string;
  work: string;
  fake: FakeResponsesServer;
  client: CodexAppServerClient;
  events: CodexNormalizedEvent[];
  notifications: CodexNotificationContext[];
  issues: CodexProtocolIssue[];
}

async function setupE2E(command: string, finalText: string, onApproval: (event: CodexApprovalRequestEvent) => Promise<void>): Promise<E2EContext> {
  const base = mkdtempSync(join(tmpdir(), 'hozo-codex-host-e2e-'));
  const home = join(base, 'codex-home');
  const work = join(base, 'work');
  mkdirSync(home, { recursive: true });
  mkdirSync(work, { recursive: true });
  const fake = await startFakeResponsesServer({ command, finalText });
  writeCodexHome(home, fake.port);
  const events: CodexNormalizedEvent[] = [];
  const notifications: CodexNotificationContext[] = [];
  const issues: CodexProtocolIssue[] = [];
  const client = createCodexAppServerClient({
    cwd: work,
    env: { CODEX_HOME: home, SPIKE_API_KEY: 'spike-host-e2e-dummy-key' },
    requestTimeoutMs: 25_000,
    closeGraceMs: 2_000,
    closeKillWaitMs: 3_000,
    experimentalApi: false,
    onEvent: (event) => { events.push(event); },
    onNotification: (notification) => { notifications.push(notification); },
    onProtocolIssue: (issue) => { issues.push(issue); },
    onDiagnostic: () => { /* stderr diagnostics are intentionally not parsed or dumped here */ },
  });
  client.onServerRequest(CODEX_COMMAND_APPROVAL_METHOD, async (context) => {
    const event = context.event;
    if (!event || event.type !== 'approvalRequest') throw new Error('unexpected approval context');
    await onApproval(event);
    return { kind: 'handled' };
  });
  return { base, home, work, fake, client, events, notifications, issues };
}

async function cleanupE2E(ctx: E2EContext | undefined): Promise<void> {
  if (!ctx) return;
  const pid = ctx.client.pid;
  try { await ctx.client.close(); } catch { /* closing is verified inside the test where it matters */ }
  if (typeof pid === 'number') { try { await waitGone(pid, 'real codex app-server', 5000); } catch { /* removeDir still retries */ } }
  try { await ctx.fake.close(); } catch { /* best effort */ }
  await removeDir(ctx.base);
}

async function closeAndWait(ctx: E2EContext): Promise<void> {
  const pid = ctx.client.pid;
  assert.equal(typeof pid, 'number', 'real stdio transport exposes the child pid');
  await ctx.client.close();
  assert.equal(ctx.client.state, 'closed');
  assert.equal(ctx.client.ready, false);
  await waitGone(pid, 'real codex app-server');
}

test('real Codex 0.179.0 host E2E: command approval request is replied with decline, resolved + item declined + assistant text + turn completed', { skip: HOST_E2E_ENABLED ? false : SKIP_REASON }, async (t: TestContext) => {
  const resolvedExe = resolveCodexExe();
  t.diagnostic('codex executable resolved from local install: ' + resolvedExe);
  const finalText = 'E2E decline path complete: the write command was declined.';
  const command = writeCommand('codex-e2e-declined.txt', 'declined-must-not-exist');
  const approvals: CodexApprovalRequestEvent[] = [];
  let ctx: E2EContext | undefined;
  try {
    ctx = await setupE2E(command, finalText, async (event) => {
      approvals.push(event);
      await ctx!.client.respondApproval(event, 'decline');
    });
    const initialized = await ctx.client.initialize();
    t.diagnostic('initialize.userAgent=' + initialized.userAgent);
    assert.match(initialized.userAgent, /0\.179\.0/, 'host is the verified codex-cli 0.179.0 line');
    assert.equal(ctx.client.experimentalApiDeclared, false, 'experimentalApi default false works with the real host and is recorded as not declared');
    assert.equal(ctx.client.ready, true);
    assert.equal(ctx.client.initializedSent, true);
    const pid = ctx.client.pid;
    assert.equal(typeof pid, 'number');

    const started = await ctx.client.threadStart({ cwd: ctx.work, approvalPolicy: 'on-request', sandbox: 'read-only' });
    assert.ok(started.thread.id.length > 0);
    assert.ok(started.thread.sessionId.length > 0, 'sessionId comes from thread.sessionId, never derived');
    t.diagnostic('thread.id=' + started.thread.id + ' thread.sessionId=' + started.thread.sessionId);

    const turnStarted = await ctx.client.turnStart({ threadId: started.thread.id, input: [codexTextInput('Use exec_command to write a file.')] });
    const turnId = turnStarted.turn.id;
    assert.ok(turnId.length > 0);
    t.diagnostic('turn.id=' + turnId);

    const approval = await waitFor(() => approvals[0], 'real item/commandExecution/requestApproval');
    assert.equal(approval.method, CODEX_COMMAND_APPROVAL_METHOD);
    assert.equal(approval.threadId, started.thread.id);
    assert.equal(approval.turnId, turnId);
    assert.equal(approval.itemId, 'call_e2e_1', 'itemId is the model function_call call_id supplied by the host');
    assert.deepEqual(approval.safeDecisions, ['accept', 'decline', 'cancel']);
    assert.equal(approval.automaticAction, 'none');
    assert.ok(approval.facts.command?.includes('codex-e2e-declined.txt'), 'command source fact is preserved');
    assert.equal(approval.facts.cwd?.toLowerCase(), ctx.work.toLowerCase());
    assert.deepEqual(approval.facts.serverAvailableDecisions, ['accept', 'acceptWithExecpolicyAmendment', 'cancel'], 'real host offered an execpolicy amendment; Hozo still only allows accept/decline/cancel');
    assert.equal(approval.facts.hasExpansionOptions, true);
    assert.equal(JSON.stringify(approval).includes('acceptForSession'), false);
    t.diagnostic('approval.jsonRpcId=' + JSON.stringify(approval.jsonRpcId) + ' itemId=' + approval.itemId + ' serverAvailableDecisions=' + JSON.stringify(approval.facts.serverAvailableDecisions));

    const resolved = await waitFor(() => ctx!.events.find((event): event is CodexServerRequestResolvedEvent => event.type === 'serverRequestResolved' && event.requestId === approval.jsonRpcId && event.threadId === approval.threadId), 'real serverRequest/resolved');
    assert.equal(resolved.semantics.provesSuccess, false);
    const commandItem = await waitFor(() => ctx!.events.find((event): event is CodexItemCompletedEvent => event.type === 'itemCompleted' && event.itemId === approval.itemId && event.itemType === 'commandExecution'), 'real declined command item/completed');
    assert.equal(commandItem.status, 'declined');
    assert.equal(commandItem.threadId, started.thread.id);
    assert.equal(commandItem.turnId, turnId);
    assert.equal(commandItem.semantics.provesSuccess, false);
    const assistantItem = await waitFor(() => ctx!.events.find((event): event is CodexItemCompletedEvent => event.type === 'itemCompleted' && event.itemType === 'agentMessage' && event.text === finalText), 'real assistant item/completed');
    assert.equal(assistantItem.semantics.provesSuccess, false);
    const turnCompleted = await waitFor(() => ctx!.events.find((event): event is CodexTurnCompletedEvent => event.type === 'turnCompleted' && event.turnId === turnId), 'real turn/completed');
    assert.equal(turnCompleted.status, 'completed');
    assert.equal(turnCompleted.semantics.provesSuccess, false);

    const resolvedIndex = ctx.events.indexOf(resolved);
    const commandIndex = ctx.events.indexOf(commandItem);
    const assistantIndex = ctx.events.indexOf(assistantItem);
    const turnIndex = ctx.events.indexOf(turnCompleted);
    assert.ok(resolvedIndex < commandIndex && commandIndex < turnIndex, 'resolved precedes declined item/completed which precedes turn/completed');
    assert.ok(assistantIndex < turnIndex, 'assistant message completed before turn/completed');

    const correlated = correlateCodexSourceEvents(approval, ctx.events);
    assert.equal(correlated.resolved, true);
    assert.equal(correlated.itemCompletion?.status, 'declined');
    assert.equal(correlated.turnCompletion?.status, 'completed');
    assert.equal(correlated.provesSuccess, false, 'resolved/item.completed/turn.completed are source facts, never auto-converted to succeeded');
    const resolvedOnly = correlateCodexSourceEvents(approval, [resolved]);
    assert.equal(resolvedOnly.resolved, true);
    assert.equal(resolvedOnly.provesSuccess, false, 'resolved alone does not prove success');
    assert.equal(JSON.stringify(ctx.events).includes('"succeeded"'), false);
    assert.equal(ctx.events.some((event: any) => event.provesSuccess === true || event.success === true), false);

    assert.equal(ctx.fake.execCommandToolOffered, true, 'the fake model used the exec_command tool actually offered in the Responses request');
    assert.equal(ctx.fake.execCommandCmdParamOffered, true);
    assert.equal(ctx.fake.functionCallName, 'exec_command');
    assert.equal(ctx.fake.requests.length, 2, 'one function_call round and one follow-up final assistant round after the decline');
    assert.equal(ctx.fake.requests[0].url, '/v1/responses');
    assert.equal(ctx.fake.requests[0].headers.authorization, 'Bearer spike-host-e2e-dummy-key', 'dummy env_key is used only against the local fake server');
    assert.equal(ctx.fake.requests[1].body.input.some((item: any) => item?.type === 'function_call_output'), true, 'second model round contains the tool output for the declined command');
    assert.equal(existsSync(join(ctx.work, 'codex-e2e-declined.txt')), false, 'declined command never wrote the file');
    assert.equal(ctx.issues.filter((issue) => issue.fatal).length, 0, 'no fatal protocol issues during the real host turn');
    assert.ok(ctx.notifications.some((notification) => notification.method === 'serverRequest/resolved'));
    t.diagnostic('events=' + ctx.events.map((event) => event.type + (event.type === 'itemCompleted' ? (':' + event.itemType + ':' + String(event.status ?? '')) : '')).join(' -> '));
    t.diagnostic('real HTTP rounds=' + ctx.fake.requests.length + ' declinedFileExists=' + existsSync(join(ctx.work, 'codex-e2e-declined.txt')));
    await closeAndWait(ctx);
    t.diagnostic('closed real codex app-server pid=' + String(pid) + ' and verified it exited');
  } finally {
    await cleanupE2E(ctx);
  }
});

test('real Codex 0.179.0 host E2E (optional accept path): harmless command writes a temp file after one-time accept', { skip: HOST_E2E_ENABLED ? false : SKIP_REASON }, async (t: TestContext) => {
  const finalText = 'E2E accept path complete: the harmless write command finished.';
  const command = writeCommand('codex-e2e-accepted.txt', 'approved');
  const approvals: CodexApprovalRequestEvent[] = [];
  let ctx: E2EContext | undefined;
  try {
    ctx = await setupE2E(command, finalText, async (event) => {
      approvals.push(event);
      await ctx!.client.respondApproval(event, 'accept');
    });
    const initialized = await ctx.client.initialize();
    assert.match(initialized.userAgent, /0\.179\.0/);
    const started = await ctx.client.threadStart({ cwd: ctx.work, approvalPolicy: 'on-request', sandbox: 'read-only' });
    const turnStarted = await ctx.client.turnStart({ threadId: started.thread.id, input: [codexTextInput('Use exec_command to write a file.')] });
    const approval = await waitFor(() => approvals[0], 'real approval for harmless accept');
    assert.deepEqual(approval.safeDecisions, ['accept', 'decline', 'cancel']);
    assert.ok(approval.facts.command?.includes('codex-e2e-accepted.txt'));
    const resolved = await waitFor(() => ctx!.events.find((event): event is CodexServerRequestResolvedEvent => event.type === 'serverRequestResolved' && event.requestId === approval.jsonRpcId), 'real resolved for accept');
    assert.equal(resolved.semantics.provesSuccess, false);
    const commandItem = await waitFor(() => ctx!.events.find((event): event is CodexItemCompletedEvent => event.type === 'itemCompleted' && event.itemId === approval.itemId && event.itemType === 'commandExecution'), 'real completed command item');
    assert.equal(commandItem.status, 'completed');
    assert.equal(commandItem.semantics.provesSuccess, false);
    assert.equal(existsSync(join(ctx.work, 'codex-e2e-accepted.txt')), true, 'accepted one-time command wrote the file in the temp cwd');
    assert.equal(readFileSync(join(ctx.work, 'codex-e2e-accepted.txt'), 'utf8').trim(), 'approved');
    const assistantItem = await waitFor(() => ctx!.events.find((event): event is CodexItemCompletedEvent => event.type === 'itemCompleted' && event.itemType === 'agentMessage' && event.text === finalText), 'real assistant item after accept');
    assert.equal(assistantItem.semantics.provesSuccess, false);
    const turnCompleted = await waitFor(() => ctx!.events.find((event): event is CodexTurnCompletedEvent => event.type === 'turnCompleted' && event.turnId === turnStarted.turn.id), 'real turn/completed after accept');
    assert.equal(turnCompleted.status, 'completed');
    assert.equal(turnCompleted.semantics.provesSuccess, false);
    assert.equal(ctx.fake.requests.length, 2);
    assert.equal(ctx.fake.execCommandToolOffered, true);
    assert.equal(ctx.fake.functionCallName, 'exec_command');
    assert.equal(ctx.issues.filter((issue) => issue.fatal).length, 0);
    t.diagnostic('accept path item status=' + commandItem.status + ' exitCode=' + String(commandItem.exitCode) + ' resolved.requestId=' + JSON.stringify(resolved.requestId));
    await closeAndWait(ctx);
  } finally {
    await cleanupE2E(ctx);
  }
});
