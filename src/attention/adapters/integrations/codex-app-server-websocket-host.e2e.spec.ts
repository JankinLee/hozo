import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { execFileSync, spawn as nodeSpawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CODEX_COMMAND_APPROVAL_METHOD,
  codexTextInput,
  correlateCodexSourceEvents,
  resolveCodexExe,
  type CodexAppServerClient,
  type CodexApprovalRequestEvent,
  type CodexItemCompletedEvent,
  type CodexNormalizedEvent,
  type CodexNotificationContext,
  type CodexProtocolIssue,
  type CodexServerRequestResolvedEvent,
  type CodexTurnCompletedEvent,
} from './codex-app-server.js';
import {
  codexDaemonControlSocketPath,
  createCodexDaemonClient,
} from './codex-app-server-websocket.js';

/**
 * Real Codex 0.179.0 app-server host E2E for the control-socket WebSocket transport (explicit
 * opt-in). Without HOZO_CODEX_WS_HOST_E2E=1 the test is skipped as UNOBSERVED (never a silent
 * pass). It starts a standalone \`codex app-server --listen unix://<explicit temp socket>\` (never a
 * daemon, no real CODEX_HOME, no real model/account) with a temp CODEX_HOME/config.toml pointing
 * at a local fake Responses SSE server and a temp working directory.
 *
 * Connector used is the production default: direct net.connect({path}) to the AF_UNIX socket on
 * POSIX, and \`codex app-server proxy --sock <path>\` as a raw byte tunnel on Windows (Node's net
 * local domain on win32 cannot dial AF_UNIX). In both cases this transport performs the WebSocket
 * HTTP Upgrade handshake and framing itself; proxy stdout is never handed to the JSONL framer.
 */
const HOST_E2E_ENABLED = process.env.HOZO_CODEX_WS_HOST_E2E === '1';
const SKIP_REASON = 'UNOBSERVED: set HOZO_CODEX_WS_HOST_E2E=1 to run the real codex app-server 0.179.0 WebSocket host E2E';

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

async function waitGone(pid: number | undefined, what: string, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (isAlive(pid)) {
    if (Date.now() > deadline) throw new Error('process still alive: ' + what + ' pid=' + String(pid));
    await delay(20);
  }
}

async function removeDir(dir: string): Promise<void> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 40; attempt += 1) {
    try { rmSync(dir, { recursive: true, force: true }); return; } catch (error) { lastError = error; await delay(150); }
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
    '[features]',
    'plugins = false',
    '',
    '[analytics]',
    'enabled = false',
    '',
  ].join('\n'), 'utf8');
}

function writeCommand(relativeFile: string, value: string): string {
  return process.platform === 'win32'
    ? 'Set-Content -Path ' + relativeFile + ' -Value ' + value
    : 'printf ' + value + ' > ' + relativeFile;
}

function listProcessesContaining(fragment: string): string[] {
  if (process.platform === 'win32') {
    const script = 'Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -and $_.CommandLine.Contains($env:HOZO_E2E_FRAGMENT) } | ForEach-Object { $_.CommandLine }';
    try {
      const out = execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], {
        encoding: 'utf8',
        env: { ...process.env, HOZO_E2E_FRAGMENT: fragment },
      });
      return out.split(/\r?\n/).map((line) => line.trim()).filter((line) => line.length > 0);
    } catch { return []; }
  }
  try {
    const out = execFileSync('ps', ['-eo', 'args='], { encoding: 'utf8' });
    return out.split('\n').map((line) => line.trim()).filter((line) => line.includes(fragment));
  } catch { return []; }
}

interface E2EContext {
  base: string;
  home: string;
  work: string;
  socketPath: string;
  server: ChildProcess;
  serverPid: number | undefined;
  fake: FakeResponsesServer;
  client: CodexAppServerClient;
  events: CodexNormalizedEvent[];
  notifications: CodexNotificationContext[];
  issues: CodexProtocolIssue[];
  diagnostics: string[];
}

async function killSpawnedServer(server: ChildProcess, pid: number | undefined): Promise<void> {
  if (!pid) return;
  if (isAlive(pid)) {
    if (process.platform === 'win32') {
      try { execFileSync('taskkill', ['/pid', String(pid), '/t', '/f'], { stdio: 'ignore' }); } catch { /* already gone */ }
    } else {
      try { process.kill(-pid, 'SIGKILL'); } catch { try { server.kill('SIGKILL'); } catch { /* already gone */ } }
    }
    await waitGone(pid, 'real codex app-server');
  }
}

async function setupE2E(command: string, finalText: string, onApproval: (event: CodexApprovalRequestEvent) => Promise<void>): Promise<E2EContext> {
  // Short temp name: the AF_UNIX socket path must stay under SUN_LEN (~108 bytes on Windows).
  const base = mkdtempSync(join(tmpdir(), 'hws-'));
  let serverForCleanup: ChildProcess | undefined;
  let fakeForCleanup: FakeResponsesServer | undefined;
  try {
    const home = join(base, 'h');
    const work = join(base, 'w');
    mkdirSync(home, { recursive: true });
    mkdirSync(work, { recursive: true });
    const fake = await startFakeResponsesServer({ command, finalText });
    fakeForCleanup = fake;
    writeCodexHome(home, fake.port);
    const socketPath = codexDaemonControlSocketPath({ CODEX_HOME: home });
    const exe = resolveCodexExe();
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      CODEX_HOME: home,
      SPIKE_API_KEY: 'spike-ws-host-e2e-dummy-key',
      // Defensive: a fresh temp CODEX_HOME must never clone the curated plugin repo from the network.
      GIT_ALLOW_PROTOCOL: 'file',
      GIT_TERMINAL_PROMPT: '0',
    };
    const listen = 'unix://' + socketPath.split('\\').join('/');
    const server = nodeSpawn(exe, ['app-server', '--listen', listen], {
      cwd: work,
      env,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      ...(process.platform !== 'win32' ? { detached: true } : {}),
    });
    serverForCleanup = server;
    let serverOutput = '';
    server.stdout?.on('data', (chunk: Buffer | string) => { serverOutput += chunk.toString(); });
    server.stderr?.on('data', (chunk: Buffer | string) => { serverOutput += chunk.toString(); });
    let earlyExit: string | undefined;
    server.once('exit', (code, signal) => { earlyExit = 'exit ' + String(code) + '/' + String(signal); });
    const controlDir = join(home, 'app-server-control');
    let sawSocket = false;
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      try {
        if (readdirSync(controlDir).includes('app-server-control.sock')) { sawSocket = true; break; }
      } catch { /* directory not created yet */ }
      if (earlyExit) break;
      await delay(50);
    }
    if (!sawSocket) {
      throw new Error('real codex app-server did not create the control socket' + (earlyExit ? ' (' + earlyExit + ')' : '') + ': ' + serverOutput.slice(0, 1500));
    }
    const events: CodexNormalizedEvent[] = [];
    const notifications: CodexNotificationContext[] = [];
    const issues: CodexProtocolIssue[] = [];
    const diagnostics: string[] = [];
    const client = createCodexDaemonClient({
      socketPath,
      env: { CODEX_HOME: home, GIT_ALLOW_PROTOCOL: 'file', GIT_TERMINAL_PROMPT: '0' },
      requestTimeoutMs: 25_000,
      connectTimeoutMs: 10_000,
      closeTimeoutMs: 1_000,
      experimentalApi: false,
      onEvent: (event) => { events.push(event); },
      onNotification: (notification) => { notifications.push(notification); },
      onProtocolIssue: (issue) => { issues.push(issue); },
      onDiagnostic: (chunk) => { diagnostics.push(chunk); },
    });
    client.onServerRequest(CODEX_COMMAND_APPROVAL_METHOD, async (context) => {
      const event = context.event;
      if (!event || event.type !== 'approvalRequest') throw new Error('unexpected approval context');
      await onApproval(event);
      return { kind: 'handled' };
    });
    return {
      base, home, work, socketPath, server, serverPid: server.pid, fake, client,
      events, notifications, issues, diagnostics,
    };
  } catch (error) {
    const cleanupErrors: string[] = [];
    if (serverForCleanup) {
      try { await killSpawnedServer(serverForCleanup, serverForCleanup.pid); } catch (e) { cleanupErrors.push('server: ' + String(e)); }
    }
    if (fakeForCleanup) {
      try { await fakeForCleanup.close(); } catch (e) { cleanupErrors.push('fake: ' + String(e)); }
    }
    try { await removeDir(base); } catch (e) { cleanupErrors.push('temp: ' + String(e)); }
    if (cleanupErrors.length > 0) {
      throw new Error('setup failed: ' + String(error) + '; cleanup failed: ' + cleanupErrors.join('; '));
    }
    throw error;
  }
}

async function killServerTree(ctx: E2EContext): Promise<void> {
  await killSpawnedServer(ctx.server, ctx.serverPid);
}

async function cleanupE2E(ctx: E2EContext | undefined): Promise<void> {
  if (!ctx) return;
  const errors: string[] = [];
  try { await ctx.client.close(); } catch (e) { errors.push('client: ' + String(e)); }
  try { await killServerTree(ctx); } catch (e) { errors.push('server: ' + String(e)); }
  try { await ctx.fake.close(); } catch (e) { errors.push('fake: ' + String(e)); }
  try { await removeDir(ctx.base); } catch (e) { errors.push('temp: ' + String(e)); }
  if (errors.length > 0) throw new Error('E2E cleanup failed: ' + errors.join('; '));
}

async function closeAndWait(ctx: E2EContext): Promise<void> {
  await ctx.client.close();
  assert.equal(ctx.client.state, 'closed');
  assert.equal(ctx.client.ready, false);
  assert.equal(isAlive(ctx.serverPid), true, 'the standalone app-server is a separate process the transport never stops');
  const proxyLeftovers = listProcessesContaining(ctx.socketPath).filter((line) => line.includes('app-server') && line.includes('proxy'));
  assert.deepEqual(proxyLeftovers, [], 'no codex app-server proxy tunnel may remain after client.close()');
  await killServerTree(ctx);
  await waitGone(ctx.serverPid, 'real codex app-server');
}

test('real Codex 0.179.0 host E2E over control-socket WebSocket (direct UDS on POSIX, proxy raw tunnel on Windows): approval decline flow', { skip: HOST_E2E_ENABLED ? false : SKIP_REASON }, async (t: TestContext) => {
  const resolvedExe = resolveCodexExe();
  const connector = process.platform === 'win32'
    ? 'codex app-server proxy --sock <temp control socket> (raw byte tunnel; this transport does the WS handshake/frames)'
    : 'direct net.connect({path}) to the temp AF_UNIX control socket';
  t.diagnostic('codex executable: ' + resolvedExe);
  t.diagnostic('connector: ' + connector);
  const finalText = 'WS E2E decline path complete: the write command was declined.';
  const command = writeCommand('codex-ws-e2e-declined.txt', 'declined-must-not-exist');
  const approvals: CodexApprovalRequestEvent[] = [];
  let ctx: E2EContext | undefined;
  try {
    ctx = await setupE2E(command, finalText, async (event) => {
      approvals.push(event);
      await ctx!.client.respondApproval(event, 'decline');
    });
    t.diagnostic('temp CODEX_HOME=' + ctx.home + ' temp cwd=' + ctx.work + ' server pid=' + String(ctx.serverPid));
    assert.equal(existsSync(ctx.socketPath) || process.platform === 'win32', true, 'temp control socket exists (Windows AF_UNIX stat may report EACCES; the server created it)');
    const initialized = await ctx.client.initialize();
    t.diagnostic('initialize.userAgent=' + initialized.userAgent);
    assert.match(initialized.userAgent, /0\.179\.0/, 'host is the verified codex-cli 0.179.0 line');
    assert.equal(ctx.client.experimentalApiDeclared, false, 'experimentalApi default false works with the real host over WS and is recorded as not declared');
    assert.equal(ctx.client.ready, true);
    assert.equal(ctx.client.initializedSent, true);
    assert.equal(ctx.client.pid, undefined, 'the WebSocket transport exposes no pid (proxy child is owned by the transport, not the app-server)');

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
    assert.ok(approval.facts.command?.includes('codex-ws-e2e-declined.txt'), 'command source fact is preserved');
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
    assert.equal(JSON.stringify(ctx.events).includes('"succeeded"'), false);
    assert.equal(ctx.events.some((event: any) => event.provesSuccess === true || event.success === true), false);

    assert.equal(ctx.fake.execCommandToolOffered, true, 'the fake model used the exec_command tool actually offered in the Responses request');
    assert.equal(ctx.fake.execCommandCmdParamOffered, true);
    assert.equal(ctx.fake.functionCallName, 'exec_command');
    assert.equal(ctx.fake.requests.length, 2, 'one function_call round and one follow-up final assistant round after the decline');
    assert.equal(ctx.fake.requests[0].url, '/v1/responses');
    assert.equal(ctx.fake.requests[0].headers.authorization, 'Bearer spike-ws-host-e2e-dummy-key', 'dummy env_key is used only against the local fake server');
    assert.equal(ctx.fake.requests[1].body.input.some((item: any) => item?.type === 'function_call_output'), true, 'second model round contains the tool output for the declined command');
    assert.equal(existsSync(join(ctx.work, 'codex-ws-e2e-declined.txt')), false, 'declined command never wrote the file');
    assert.equal(ctx.issues.filter((issue) => issue.fatal).length, 0, 'no fatal protocol issues during the real host turn over WebSocket');
    assert.ok(ctx.notifications.some((notification) => notification.method === 'serverRequest/resolved'));
    t.diagnostic('events=' + ctx.events.map((event) => event.type + (event.type === 'itemCompleted' ? (':' + event.itemType + ':' + String(event.status ?? '')) : '')).join(' -> '));
    t.diagnostic('real HTTP rounds=' + ctx.fake.requests.length + ' declinedFileExists=' + existsSync(join(ctx.work, 'codex-ws-e2e-declined.txt')));
    t.diagnostic('proxy/transport diagnostics bytes=' + ctx.diagnostics.join('').length);
    await closeAndWait(ctx);
    t.diagnostic('closed WS client; verified no proxy tunnel remains and terminated the standalone app-server pid=' + String(ctx.serverPid));
  } finally {
    await cleanupE2E(ctx);
    if (ctx) {
      assert.equal(existsSync(ctx.base), false, 'temporary E2E directory must be removed even on failure paths');
      const remaining = listProcessesContaining(ctx.home).filter((line) => line.includes('app-server') || line.includes('proxy'));
      assert.deepEqual(remaining, [], 'no matching app-server/proxy process may remain after cleanup');
      t.diagnostic('post-cleanup matching processes=' + JSON.stringify(remaining));
    }
  }
});
