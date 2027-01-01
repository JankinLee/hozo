import { test, after, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { execFileSync, spawn as nodeSpawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startAttentionDaemon, type AttentionDaemonHandle } from '../../transport/daemon.js';
import { Ledger } from '../../infrastructure/ledger.js';
import type { LedgerEvent, ResolutionRecord } from '../../core/types.js';
import {
  CODEX_COMMAND_APPROVAL_METHOD,
  codexTextInput,
  resolveCodexExe,
  type CodexAppServerClient,
  type CodexApprovalRequestEvent,
  type CodexItemCompletedEvent,
  type CodexNormalizedEvent,
  type CodexServerRequestResolvedEvent,
  type CodexTurnCompletedEvent,
} from './codex-app-server.js';
import { codexDaemonControlSocketPath, createCodexDaemonClient } from './codex-app-server-websocket.js';
import { CODEX_APPROVAL_OUTCOMES } from '../../core/codex-approval-outcomes.js';

/**
 * Real Codex 0.179.0 host E2E for the Hozo approval slice (explicit opt-in). Without
 * HOZO_CODEX_APPROVAL_HOST_E2E=1 all tests are skipped as UNOBSERVED (never a silent pass).
 * It starts a real `codex app-server --listen unix://<temp control socket>` with a temp CODEX_HOME and
 * a local fake Responses SSE server, starts the Hozo daemon with a temp frame/ledger/sources/config so
 * the daemon's attach-only bridge connects automatically, and connects a second WebSocket client
 * (simulating the Codex TUI) that starts the thread/turn. Hozo's real /api/inbox + /api/resolution
 * path answers the approval. Never touches the real CODEX_HOME, a real model/account, or a real daemon.
 */
const HOST_E2E_ENABLED = process.env.HOZO_CODEX_APPROVAL_HOST_E2E === '1';
const SKIP_REASON = 'UNOBSERVED: set HOZO_CODEX_APPROVAL_HOST_E2E=1 to run the real codex app-server 0.179.0 Codex approval host E2E';

// One temp root holds the config, fake user home and attention runtime state; restored and removed in after().
const isolatedConfigDir = mkdtempSync(join(tmpdir(), 'hozo-codex-appr-cfg-'));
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
  'goal:', '  - { id: g1, text: "codex approval host", doneWhen: "ok" }',
  'outOfScope: []',
  'windows:', '  - { id: w1, start: "00:00", end: "23:59", depth: deep, days: [all] }',
  'priorityRules: []',
  'budget: { deepPerDay: 50, glancePerDay: 50, interruptionsPerHour: 50 }',
  '```', '',
].join('\n');
const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function waitFor<T>(fn: () => T | undefined | false | null | Promise<T | undefined | false | null>, what: string, timeoutMs = 30_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > deadline) throw new Error('timeout waiting for ' + what);
    await delay(20);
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
interface FakeResponsesServer { port: number; requests: HttpRecord[]; close(): Promise<void>; }

function writeSse(res: http.ServerResponse, events: unknown[]): void {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
  for (const event of events) {
    const typed = event as { type: string };
    res.write('event: ' + typed.type + '\n');
    res.write('data: ' + JSON.stringify(event) + '\n\n');
  }
  res.end();
}

async function startFakeResponsesServer(options: { command: string; finalText: string; warmupText?: string }): Promise<FakeResponsesServer> {
  const requests: HttpRecord[] = [];
  let functionCallIssued = false;
  let warmupDone = false;
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      let body: any = null;
      try { body = raw ? JSON.parse(raw) : null; } catch { /* handled below */ }
      requests.push({ url: req.url, headers: req.headers, body });
      if (req.method !== 'POST' || req.url !== '/v1/responses' || !body || typeof body !== 'object') {
        res.statusCode = 404; res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ error: { message: 'unexpected request' } })); return;
      }
      const tools: any[] = Array.isArray(body.tools) ? body.tools : [];
      const execTool = tools.find((tool) => tool && (tool.name === 'exec_command' || tool.function?.name === 'exec_command'));
      const input: any[] = Array.isArray(body.input) ? body.input : [];
      if (options.warmupText && !warmupDone && JSON.stringify(input).includes(options.warmupText)) {
        warmupDone = true;
        const text = 'Warm-up complete.';
        const item = { id: 'msg_warmup_1', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] };
        writeSse(res, [
          { type: 'response.output_item.added', output_index: 0, item: { id: 'msg_warmup_1', type: 'message', role: 'assistant', status: 'in_progress', content: [] } },
          { type: 'response.output_text.delta', item_id: 'msg_warmup_1', output_index: 0, content_index: 0, delta: text },
          { type: 'response.output_text.done', item_id: 'msg_warmup_1', output_index: 0, content_index: 0, text },
          { type: 'response.output_item.done', output_index: 0, item },
          { type: 'response.completed', response: { id: 'resp_warmup_1', object: 'response', status: 'completed', model: 'fake-model', output: [item], usage: { input_tokens: 10, input_tokens_details: { cached_tokens: 0 }, output_tokens: 5, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 15 } } },
        ]);
        return;
      }
      const hasToolOutput = input.some((item) => item && typeof item === 'object' && item.type === 'function_call_output');
      if (hasToolOutput || functionCallIssued) {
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
        res.statusCode = 500; res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ error: { message: 'exec_command tool was not offered by the host' } })); return;
      }
      functionCallIssued = true;
      const args = JSON.stringify({ cmd: options.command });
      const item = { id: 'fc_e2e_1', type: 'function_call', status: 'completed', arguments: args, call_id: 'call_e2e_1', name: 'exec_command' };
      writeSse(res, [
        { type: 'response.output_item.added', output_index: 0, item: { ...item, status: 'in_progress', arguments: '' } },
        { type: 'response.output_item.done', output_index: 0, item },
        { type: 'response.completed', response: { id: 'resp_e2e_1', object: 'response', status: 'completed', model: 'fake-model', output: [item], usage: { input_tokens: 10, input_tokens_details: { cached_tokens: 0 }, output_tokens: 5, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 15 } } },
      ]);
    });
  });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', () => resolve()); });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('fake responses server has no TCP address');
  return {
    port: address.port, requests,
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
      const out = execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', env: { ...process.env, HOZO_E2E_FRAGMENT: fragment } });
      return out.split(/\r?\n/).map((line) => line.trim()).filter((line) => line.length > 0);
    } catch { return []; }
  }
  try {
    const out = execFileSync('ps', ['-eo', 'args='], { encoding: 'utf8' });
    return out.split('\n').map((line) => line.trim()).filter((line) => line.includes(fragment));
  } catch { return []; }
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

interface HostContext {
  base: string;
  home: string;
  work: string;
  socketPath: string;
  server: ChildProcess;
  serverPid: number | undefined;
  fake: FakeResponsesServer;
  client: CodexAppServerClient;
  daemon: AttentionDaemonHandle;
  ui: string;
  uiToken: string;
  framePath: string;
  ledgerPath: string;
  sourcesPath: string;
  events: CodexNormalizedEvent[];
}

async function setupHostE2E(command: string, finalText: string): Promise<HostContext> {
  const base = mkdtempSync(join(tmpdir(), 'hca-'));
  const home = join(base, 'h');
  const work = join(base, 'w');
  mkdirSync(home, { recursive: true });
  mkdirSync(work, { recursive: true });
  const fake = await startFakeResponsesServer({ command, finalText, warmupText: 'Warm up this thread.' });
  writeCodexHome(home, fake.port);
  const socketPath = codexDaemonControlSocketPath({ CODEX_HOME: home });
  const exe = resolveCodexExe();
  const codexEnv: NodeJS.ProcessEnv = {
    ...process.env,
    CODEX_HOME: home,
    SPIKE_API_KEY: 'spike-approval-host-e2e-dummy-key',
    GIT_ALLOW_PROTOCOL: 'file',
    GIT_TERMINAL_PROMPT: '0',
  };
  const listen = 'unix://' + socketPath.split('\\').join('/');
  const server = nodeSpawn(exe, ['app-server', '--listen', listen], {
    cwd: work, env: codexEnv, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    ...(process.platform !== 'win32' ? { detached: true } : {}),
  });
  let serverOutput = '';
  server.stdout?.on('data', (chunk: Buffer | string) => { serverOutput += chunk.toString(); });
  server.stderr?.on('data', (chunk: Buffer | string) => { serverOutput += chunk.toString(); });
  let earlyExit: string | undefined;
  server.once('exit', (code, signal) => { earlyExit = 'exit ' + String(code) + '/' + String(signal); });
  const controlDir = join(home, 'app-server-control');
  let sawSocket = false;
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    try { if (readdirSync(controlDir).includes('app-server-control.sock')) { sawSocket = true; break; } } catch { /* not created yet */ }
    if (earlyExit) break;
    await delay(50);
  }
  if (!sawSocket) {
    try { await fake.close(); } catch {}
    try { await removeDir(base); } catch {}
    throw new Error('real codex app-server did not create the control socket' + (earlyExit ? ' (' + earlyExit + ')' : '') + ': ' + serverOutput.slice(0, 1500));
  }
  const events: CodexNormalizedEvent[] = [];
  const client = createCodexDaemonClient({
    socketPath, env: codexEnv, requestTimeoutMs: 25_000, connectTimeoutMs: 10_000, closeTimeoutMs: 1_000,
    experimentalApi: false, unhandledServerRequestPolicy: 'defer',
    onEvent: (event) => { events.push(event); },
  });
  const framePath = join(base, 'frame.md');
  const ledgerPath = join(base, 'ledger.jsonl');
  const sourcesPath = join(base, 'sources.yaml');
  writeFileSync(framePath, FRAME);
  writeFileSync(sourcesPath, 'version: 1\nsources:\n  codex:\n    enabled: true\n    paths: []\n');
  const daemon = await startAttentionDaemon({
    token: 'hook-token', port: 0, framePath, ledgerPath, sourcesPath,
    heartbeatPath: join(base, 'heartbeat.json'), spoolPath: join(base, 'retry.jsonl'),
    config: { intervalSeconds: 3600, excludeCwd: [], excludeSessionIds: [], prepareLlm: false, judgeLlm: false },
    uiPort: 0, tickIntervalMs: 100,
    codexAppServer: {
      env: codexEnv,
      loadedListPollMs: 120, socketProbeMs: 100, attachRetryDelaysMs: [150, 300, 700],
      resumeRetryLimit: 2, resumeRetryCooldownMs: 200,
      requestTimeoutMs: 25_000, closeTimeoutMs: 1_000, connectTimeoutMs: 10_000,
    },
  });
  assert.ok(daemon.ui, 'Hozo UI server should start');
  const html = await (await fetch(daemon.ui!.url)).text();
  const tokenMatch = /<meta name="hozo-token" content="([^"]+)"/.exec(html);
  assert.ok(tokenMatch, 'UI token embedded');
  return { base, home, work, socketPath, server, serverPid: server.pid, fake, client, daemon, ui: daemon.ui!.url, uiToken: tokenMatch![1], framePath, ledgerPath, sourcesPath, events };
}

async function cleanupHostE2E(ctx: HostContext | undefined): Promise<void> {
  if (!ctx) return;
  const errors: string[] = [];
  try { await ctx.daemon.close(); } catch (e) { errors.push('daemon: ' + String(e)); }
  try { await ctx.client.close(); } catch (e) { errors.push('client: ' + String(e)); }
  try { await killSpawnedServer(ctx.server, ctx.serverPid); } catch (e) { errors.push('server: ' + String(e)); }
  try { await ctx.fake.close(); } catch (e) { errors.push('fake: ' + String(e)); }
  try { await removeDir(ctx.base); } catch (e) { errors.push('temp: ' + String(e)); }
  if (errors.length > 0) throw new Error('E2E cleanup failed: ' + errors.join('; '));
}

function codexResolutions(ledgerPath: string, requestId?: string): ResolutionRecord[] {
  return (new Ledger(ledgerPath).all() as LedgerEvent[])
    .filter((event): event is Extract<LedgerEvent, { kind: 'resolution' }> => event.kind === 'resolution')
    .map((event) => event.resolution)
    .filter((resolution) => !requestId || resolution.requestId === requestId);
}

test('real Codex 0.179.0 host E2E: Hozo attaches automatically, rejects a real command approval, and records the source item outcome honestly without persisting command tail', { skip: HOST_E2E_ENABLED ? false : SKIP_REASON }, async (t: TestContext) => {
  const secretTail = 'SENSITIVE_COMMAND_TAIL_MUST_NOT_REACH_LEDGER_42b7';
  const baseCommand = writeCommand('codex-approval-declined.txt', 'declined-must-not-exist');
  const command = baseCommand + ' # ' + 'x'.repeat(420) + ' ' + secretTail;
  const finalText = 'Approval host E2E decline path complete.';
  let ctx: HostContext | undefined;
  try {
    ctx = await setupHostE2E(command, finalText);
    t.diagnostic('temp CODEX_HOME=' + ctx.home + ' temp cwd=' + ctx.work + ' server pid=' + String(ctx.serverPid));
    const status = await waitFor(async () => {
      const st: any = await (await fetch(ctx!.ui + 'api/status')).json();
      return st.integrations?.codex?.attached === true ? st : undefined;
    }, 'Hozo daemon auto-attached to the real shared app-server');
    assert.equal(status.integrations.codex.socketPresent, true);
    assert.equal(status.integrations.codex.attached, true);
    assert.equal(status.integrations.codex.lastError, null);
    assert.equal(status.integrations.codex.experimentalApiDeclared, true, 'Hozo attaches with experimentalApi:true to receive experimental server requests');
    const codexApproval = status.sourceCapabilities.sources.find((x: any) => x.source === 'codex').capabilities.find((x: any) => x.capability === 'approval');
    assert.equal(codexApproval.state, 'available');
    assert.equal(codexApproval.support, 'partial');
    const codexQuestion = status.sourceCapabilities.sources.find((x: any) => x.source === 'codex').capabilities.find((x: any) => x.capability === 'question');
    assert.equal(codexQuestion.state, 'available');
    assert.equal(codexQuestion.support, 'partial');
    await ctx.client.initialize();
    assert.equal(ctx.client.experimentalApiDeclared, false);
    const started = await ctx.client.threadStart({ cwd: ctx.work, approvalPolicy: 'on-request', sandbox: 'read-only' });
    // A brand-new thread has no rollout yet, so the first thread/resume fails with 'no rollout found'.
    // Run one harmless warm-up turn first (real TUI usage usually resumes an existing thread), then
    // Hozo's bounded retry subscribes to the loaded thread before the approval turn starts.
    const warmupTurn = await ctx.client.turnStart({ threadId: started.thread.id, input: [codexTextInput('Warm up this thread.')] });
    await waitFor(() => ctx!.events.find((e): e is CodexTurnCompletedEvent => e.type === 'turnCompleted' && e.turnId === warmupTurn.turn.id), 'real warm-up turn/completed');
    await waitFor(async () => {
      const st: any = await (await fetch(ctx!.ui + 'api/status')).json();
      return st.integrations?.codex?.subscribedThreads >= 1;
    }, 'Hozo subscribed to the loaded thread via thread/loaded/list + thread/resume');
    const turnStarted = await ctx.client.turnStart({ threadId: started.thread.id, input: [codexTextInput('Use exec_command to write a file.')] });
    const item = await waitFor(async () => {
      const inbox: any = await (await fetch(ctx!.ui + 'api/inbox')).json();
      return (inbox.items ?? []).find((x: any) => x.pendingAction?.capability === 'codex.approval');
    }, 'codex.approval card in Hozo /api/inbox');
    const requestId = item.id;
    assert.match(requestId, /^codex:approval:[0-9a-f]{32}$/);
    assert.equal(item.request.source, 'codex');
    assert.equal(item.request.class, 'decide');
    assert.equal(item.request.kind, 'decision');
    assert.equal(item.request.priority, 2);
    assert.equal(item.request.noMerge, true);
    assert.equal(item.request.evidenceText, undefined, 'raw command never enters evidenceText');
    assert.ok(item.request.summary.length <= 400);
    assert.match(item.request.summary, /^Codex 请求批准执行命令/);
    assert.equal(item.request.summary.includes(secretTail), false, 'the tail beyond the 400-char preview is not shown or persisted');
    assert.equal(item.request.sourceRef.codexApprovalMethod, CODEX_COMMAND_APPROVAL_METHOD);
    assert.equal(item.request.sourceRef.threadId, started.thread.id);
    assert.equal(item.request.sourceRef.turnId, turnStarted.turn.id);
    assert.deepEqual(item.pendingAction.options.map((o: any) => o.verb), ['allow_once', 'reject']);
    assert.equal(item.pendingAction.capability, 'codex.approval');
    const approval = ctx.events.find((e): e is CodexApprovalRequestEvent => e.type === 'approvalRequest' && e.method === CODEX_COMMAND_APPROVAL_METHOD);
    assert.ok(approval, 'the real host broadcast the approval request to the second (TUI-simulating) WebSocket client too');
    assert.equal(approval!.threadId, started.thread.id);
    assert.equal(approval!.turnId, turnStarted.turn.id);
    assert.equal(JSON.stringify(approval).includes('acceptForSession'), false);
    // The user picks reject in Hozo; the real app-server must receive decline.
    const res = await fetch(ctx.ui + 'api/resolution', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': ctx.uiToken },
      body: JSON.stringify({ requestId, verb: 'reject' }),
    });
    assert.equal(res.status, 200);
    await waitFor(async () => {
      const st: any = await (await fetch(ctx!.ui + 'api/status')).json();
      return st.integrations?.codex?.attached === true;
    }, 'still attached while resolving');
    const itemCompleted = await waitFor(() => ctx!.events.find((e): e is CodexItemCompletedEvent => e.type === 'itemCompleted' && e.itemType === 'commandExecution' && e.itemId === approval!.itemId), 'real declined command item/completed');
    assert.equal(itemCompleted.status, 'declined');
    const turnCompleted = await waitFor(() => ctx!.events.find((e): e is CodexTurnCompletedEvent => e.type === 'turnCompleted' && e.turnId === turnStarted.turn.id), 'real turn/completed');
    assert.equal(turnCompleted.status, 'completed');
    const resolved = await waitFor(() => ctx!.events.find((e): e is CodexServerRequestResolvedEvent => e.type === 'serverRequestResolved' && e.requestId === approval!.jsonRpcId && e.threadId === started.thread.id), 'real serverRequest/resolved');
    assert.equal(resolved.semantics.provesSuccess, false);
    const final = await waitFor(() => codexResolutions(ctx!.ledgerPath, requestId).find((r) => r.status === 'succeeded'), 'Hozo succeeded resolution from item.completed');
    assert.equal(final.capability, 'codex.approval');
    assert.equal(final.verb, 'reject');
    assert.equal(final.by, 'user');
    assert.equal(final.receipt?.source, 'codex');
    assert.equal(final.receipt?.outcome, CODEX_APPROVAL_OUTCOMES.DECLINED_ITEM_DECLINED);
    assert.match(final.receipt?.detail ?? '', /source declined the action/);
    const records = codexResolutions(ctx.ledgerPath, requestId);
    assert.deepEqual(records.map((r) => r.status), ['submitted', 'succeeded']);
    assert.equal(records[0].receipt, undefined, 'submitted carries no success receipt');
    const ledgerRaw = readFileSync(ctx.ledgerPath, 'utf8');
    assert.equal(ledgerRaw.includes(secretTail), false, 'sensitive command tail is not persisted');
    assert.equal(ledgerRaw.includes('acceptForSession'), false);
    assert.equal(ledgerRaw.includes('acceptWithExecpolicyAmendment'), false);
    assert.equal(existsSync(join(ctx.work, 'codex-approval-declined.txt')), false, 'declined command never wrote the file');
    await waitFor(async () => {
      const inbox: any = await (await fetch(ctx!.ui + 'api/inbox')).json();
      return !(inbox.items ?? []).some((x: any) => x.id === requestId) && !(inbox.items ?? []).some((x: any) => x.pendingAction?.capability === 'codex.approval');
    }, 'resolved Codex card cleared from pending inbox');
    assert.equal(ctx.fake.requests.length >= 2, true, 'fake model saw the function call and the follow-up round');
    t.diagnostic('decline flow: requestId=' + requestId + ' item=' + approval!.itemId + ' resolved.requestId=' + JSON.stringify(resolved.requestId) + ' outcomes=' + records.map((r) => r.status + ':' + (r.receipt?.outcome ?? '')).join(' -> '));
  } finally {
    await cleanupHostE2E(ctx);
    if (ctx) {
      assert.equal(existsSync(ctx.base), false, 'temporary E2E directory removed');
      const remaining = listProcessesContaining(ctx.home).filter((line) => line.includes('app-server') || line.includes('proxy'));
      assert.deepEqual(remaining, [], 'no app-server/proxy process may remain after cleanup');
      t.diagnostic('post-cleanup matching processes=' + JSON.stringify(remaining));
    }
  }
});

test('real Codex 0.179.0 host E2E: Hozo allows once, the real app-server executes a harmless temp command, and Hozo records approved-item-completed (not task delivery)', { skip: HOST_E2E_ENABLED ? false : SKIP_REASON }, async (t: TestContext) => {
  const finalText = 'Approval host E2E accept path complete.';
  const command = writeCommand('codex-approval-accepted.txt', 'approved');
  let ctx: HostContext | undefined;
  try {
    ctx = await setupHostE2E(command, finalText);
    t.diagnostic('temp CODEX_HOME=' + ctx.home + ' temp cwd=' + ctx.work + ' server pid=' + String(ctx.serverPid));
    const status = await waitFor(async () => {
      const st: any = await (await fetch(ctx!.ui + 'api/status')).json();
      return st.integrations?.codex?.attached === true ? st : undefined;
    }, 'Hozo daemon auto-attached to the real shared app-server');
    assert.equal(status.integrations.codex.attached, true);
    await ctx.client.initialize();
    const started = await ctx.client.threadStart({ cwd: ctx.work, approvalPolicy: 'on-request', sandbox: 'read-only' });
    // A brand-new thread has no rollout yet, so the first thread/resume fails with 'no rollout found'.
    // Run one harmless warm-up turn first (real TUI usage usually resumes an existing thread), then
    // Hozo's bounded retry subscribes to the loaded thread before the approval turn starts.
    const warmupTurn = await ctx.client.turnStart({ threadId: started.thread.id, input: [codexTextInput('Warm up this thread.')] });
    await waitFor(() => ctx!.events.find((e): e is CodexTurnCompletedEvent => e.type === 'turnCompleted' && e.turnId === warmupTurn.turn.id), 'real warm-up turn/completed');
    await waitFor(async () => {
      const st: any = await (await fetch(ctx!.ui + 'api/status')).json();
      return st.integrations?.codex?.subscribedThreads >= 1;
    }, 'Hozo subscribed to the loaded thread');
    const turnStarted = await ctx.client.turnStart({ threadId: started.thread.id, input: [codexTextInput('Use exec_command to write a file.')] });
    const item = await waitFor(async () => {
      const inbox: any = await (await fetch(ctx!.ui + 'api/inbox')).json();
      return (inbox.items ?? []).find((x: any) => x.pendingAction?.capability === 'codex.approval');
    }, 'codex.approval card in Hozo /api/inbox');
    const requestId = item.id;
    assert.match(item.request.summary, /^Codex 请求批准执行命令/);
    assert.equal(item.request.summary.length <= 400, true);
    const approval = ctx.events.find((e): e is CodexApprovalRequestEvent => e.type === 'approvalRequest' && e.method === CODEX_COMMAND_APPROVAL_METHOD);
    assert.ok(approval);
    const res = await fetch(ctx.ui + 'api/resolution', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': ctx.uiToken },
      body: JSON.stringify({ requestId, verb: 'allow_once' }),
    });
    assert.equal(res.status, 200);
    const itemCompleted = await waitFor(() => ctx!.events.find((e): e is CodexItemCompletedEvent => e.type === 'itemCompleted' && e.itemType === 'commandExecution' && e.itemId === approval!.itemId), 'real completed command item/completed');
    assert.equal(itemCompleted.status, 'completed');
    const turnCompleted = await waitFor(() => ctx!.events.find((e): e is CodexTurnCompletedEvent => e.type === 'turnCompleted' && e.turnId === turnStarted.turn.id), 'real turn/completed');
    assert.equal(turnCompleted.status, 'completed');
    const final = await waitFor(() => codexResolutions(ctx!.ledgerPath, requestId).find((r) => r.status === 'succeeded'), 'Hozo succeeded resolution');
    assert.equal(final.verb, 'allow_once');
    assert.equal(final.receipt?.outcome, CODEX_APPROVAL_OUTCOMES.APPROVED_ITEM_COMPLETED);
    assert.match(final.receipt?.detail ?? '', /does not prove task completion or delivery/);
    const records = codexResolutions(ctx.ledgerPath, requestId);
    assert.deepEqual(records.map((r) => r.status), ['submitted', 'succeeded']);
    assert.equal(existsSync(join(ctx.work, 'codex-approval-accepted.txt')), true, 'accepted harmless command executed in the temp cwd');
    assert.equal(readFileSync(join(ctx.work, 'codex-approval-accepted.txt'), 'utf8').trim(), 'approved');
    const ledgerRaw = readFileSync(ctx.ledgerPath, 'utf8');
    assert.equal(ledgerRaw.includes('acceptForSession'), false);
    assert.equal(final.receipt?.outcome === CODEX_APPROVAL_OUTCOMES.APPROVED_ITEM_COMPLETED, true);
    assert.equal(ledgerRaw.includes('"succeeded":true'), false, 'no fabricated success flags in the ledger');
    t.diagnostic('accept flow: requestId=' + requestId + ' item=' + approval!.itemId + ' item.status=' + itemCompleted.status + ' outcome=' + final.receipt?.outcome + ' fileExists=' + existsSync(join(ctx.work, 'codex-approval-accepted.txt')));
  } finally {
    await cleanupHostE2E(ctx);
    if (ctx) {
      assert.equal(existsSync(ctx.base), false, 'temporary E2E directory removed');
      const remaining = listProcessesContaining(ctx.home).filter((line) => line.includes('app-server') || line.includes('proxy'));
      assert.deepEqual(remaining, [], 'no app-server/proxy process may remain after cleanup');
      t.diagnostic('post-cleanup matching processes=' + JSON.stringify(remaining));
    }
  }
});

test('real Codex 0.179.0 host E2E: another subscribed client answers first; Hozo clears the card with an honest non-success and never records submitted/succeeded', { skip: HOST_E2E_ENABLED ? false : SKIP_REASON }, async (t: TestContext) => {
  const finalText = 'Approval host E2E other-client-first path complete.';
  const command = writeCommand('codex-approval-other-first.txt', 'other-client-must-not-run');
  let ctx: HostContext | undefined;
  try {
    ctx = await setupHostE2E(command, finalText);
    t.diagnostic('temp CODEX_HOME=' + ctx.home + ' temp cwd=' + ctx.work + ' server pid=' + String(ctx.serverPid));
    const status = await waitFor(async () => {
      const st: any = await (await fetch(ctx!.ui + 'api/status')).json();
      return st.integrations?.codex?.attached === true ? st : undefined;
    }, 'Hozo daemon auto-attached to the real shared app-server');
    assert.equal(status.integrations.codex.attached, true);
    let releaseOtherClient!: () => void;
    const otherClientGate = new Promise<void>((resolve) => { releaseOtherClient = resolve; });
    let otherSawApproval!: () => void;
    const otherSawApprovalPromise = new Promise<void>((resolve) => { otherSawApproval = resolve; });
    let otherDecision: string | undefined;
    // The second WebSocket client simulates the Codex TUI: it receives the same broadcast approval
    // and answers decline only after Hozo has already shown its pending card. Hozo has no handler.
    ctx.client.onServerRequest(CODEX_COMMAND_APPROVAL_METHOD, async (context) => {
      const event = context.event;
      if (!event || event.type !== 'approvalRequest') return;
      otherSawApproval();
      await otherClientGate;
      await ctx!.client.respondApproval(event, 'decline');
      otherDecision = 'decline';
      return { kind: 'handled' };
    });
    await ctx.client.initialize();
    const started = await ctx.client.threadStart({ cwd: ctx.work, approvalPolicy: 'on-request', sandbox: 'read-only' });
    // Warm-up turn persists a rollout so Hozo's thread/resume (retried with a short cooldown) subscribes
    // to this newly created thread before the approval turn starts.
    const warmupTurn = await ctx.client.turnStart({ threadId: started.thread.id, input: [codexTextInput('Warm up this thread.')] });
    await waitFor(() => ctx!.events.find((e): e is CodexTurnCompletedEvent => e.type === 'turnCompleted' && e.turnId === warmupTurn.turn.id), 'real warm-up turn/completed');
    await waitFor(async () => {
      const st: any = await (await fetch(ctx!.ui + 'api/status')).json();
      return st.integrations?.codex?.subscribedThreads >= 1;
    }, 'Hozo subscribed to the loaded thread');
    const turnStarted = await ctx.client.turnStart({ threadId: started.thread.id, input: [codexTextInput('Use exec_command to write a file.')] });
    const item = await waitFor(async () => {
      const inbox: any = await (await fetch(ctx!.ui + 'api/inbox')).json();
      return (inbox.items ?? []).find((x: any) => x.pendingAction?.capability === 'codex.approval');
    }, 'codex.approval card in Hozo /api/inbox before the other client answers');
    const requestId = item.id;
    assert.equal(item.pendingAction.capability, 'codex.approval');
    await waitFor(() => otherSawApprovalPromise.then(() => true), 'second client received the broadcast approval');
    // Now the other client (not Hozo) answers decline first.
    releaseOtherClient();
    await waitFor(() => otherDecision === 'decline', 'second client wrote decline');
    const approval = ctx.events.find((e): e is CodexApprovalRequestEvent => e.type === 'approvalRequest' && e.method === CODEX_COMMAND_APPROVAL_METHOD);
    assert.ok(approval, 'second client observed the real approval request');
    const itemCompleted = await waitFor(() => ctx!.events.find((e): e is CodexItemCompletedEvent => e.type === 'itemCompleted' && e.itemType === 'commandExecution' && e.itemId === approval!.itemId), 'real declined command item/completed after the other client answered');
    assert.equal(itemCompleted.status, 'declined');
    const resolved = await waitFor(() => ctx!.events.find((e): e is CodexServerRequestResolvedEvent => e.type === 'serverRequestResolved' && e.requestId === approval!.jsonRpcId && e.threadId === started.thread.id), 'real serverRequest/resolved after the other client answered');
    assert.equal(resolved.semantics.provesSuccess, false);
    const turnCompleted = await waitFor(() => ctx!.events.find((e): e is CodexTurnCompletedEvent => e.type === 'turnCompleted' && e.turnId === turnStarted.turn.id), 'real turn/completed');
    assert.equal(turnCompleted.status, 'completed');
    const cleared = await waitFor(() => codexResolutions(ctx!.ledgerPath, requestId).find((r) => r.status === 'returned_to_source'), 'Hozo honest returned_to_source after another client answered first');
    assert.equal(cleared.capability, 'codex.approval');
    assert.equal(cleared.verb, undefined, 'Hozo never records its own accept/decline result for the other client answer');
    assert.equal(cleared.by, undefined);
    assert.equal(cleared.receipt?.source, 'codex');
    assert.equal(cleared.receipt?.outcome, CODEX_APPROVAL_OUTCOMES.REQUEST_CLEARED);
    assert.match(cleared.error ?? '', /another client may have answered first/);
    const records = codexResolutions(ctx.ledgerPath, requestId);
    assert.equal(records.some((r) => r.status === 'submitted' || r.status === 'succeeded'), false, 'another client answering first must never become Hozo submitted/success');
    assert.deepEqual(records.map((r) => r.status), ['returned_to_source']);
    assert.equal(existsSync(join(ctx.work, 'codex-approval-other-first.txt')), false, 'declined command never wrote the file');
    await waitFor(async () => {
      const inbox: any = await (await fetch(ctx!.ui + 'api/inbox')).json();
      return !(inbox.items ?? []).some((x: any) => x.id === requestId) && !(inbox.items ?? []).some((x: any) => x.pendingAction?.capability === 'codex.approval');
    }, 'cleared Codex card removed from pending inbox');
    // After the source cleared the pending request, a late Hozo API resolution click finds no pending approval
    // and writes nothing: no submitted/succeeded is fabricated.
    const late = await fetch(ctx.ui + 'api/resolution', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': ctx.uiToken },
      body: JSON.stringify({ requestId, verb: 'allow_once' }),
    });
    assert.equal(late.status, 404, 'no pending approval remains after the other client answered');
    assert.equal(codexResolutions(ctx.ledgerPath, requestId).some((r) => r.status === 'submitted' || r.status === 'succeeded'), false);
    assert.equal(records.length, codexResolutions(ctx.ledgerPath, requestId).length);
    t.diagnostic('other-client-first flow: requestId=' + requestId + ' item=' + approval!.itemId + ' item.status=' + itemCompleted.status + ' hozo=' + records.map((r) => r.status + ':' + (r.receipt?.outcome ?? '')).join(' -> ') + ' lateResolutionStatus=' + String(late.status));
  } finally {
    await cleanupHostE2E(ctx);
    if (ctx) {
      assert.equal(existsSync(ctx.base), false, 'temporary E2E directory removed');
      const remaining = listProcessesContaining(ctx.home).filter((line) => line.includes('app-server') || line.includes('proxy'));
      assert.deepEqual(remaining, [], 'no app-server/proxy process may remain after cleanup');
      t.diagnostic('post-cleanup matching processes=' + JSON.stringify(remaining));
    }
  }
});
