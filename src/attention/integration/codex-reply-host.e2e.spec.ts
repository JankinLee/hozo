import { test, after, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { execFileSync, spawn as nodeSpawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startAttentionDaemon, type AttentionDaemonHandle } from '../transport/daemon.js';
import { Ledger } from '../infrastructure/ledger.js';
import {
  codexTextInput,
  resolveCodexExe,
  type CodexAppServerClient,
  type CodexNormalizedEvent,
  type CodexTurnCompletedEvent,
} from '../adapters/integrations/codex-app-server.js';
import { codexDaemonControlSocketPath, createCodexDaemonClient } from '../adapters/integrations/codex-app-server-websocket.js';
import { latestCodexRepliesById } from '../adapters/replies/codex-reply.js';

/**
 * Real Codex 0.179.0 host E2E for the Hozo Codex reply slice (explicit opt-in). Without
 * HOZO_CODEX_REPLY_HOST_E2E=1 the test is skipped as UNOBSERVED (never a silent pass). It starts a
 * real `codex app-server --listen unix://<temp control socket>` (no daemon) with a temp CODEX_HOME
 * and a local fake Responses SSE server, starts the real Hozo daemon with a temp frame/ledger/sources
 * whose Codex transcript path points at the temp CODEX_HOME/sessions, attaches Hozo over the WS
 * transport (proxy tunnel on Windows), and drives a second WebSocket client as the Codex TUI. The
 * first TUI turn writes a real rollout and a Hozo Codex turn-end card; Hozo's /api/codex/reply then
 * sends one real turn/start on that existing thread, the fake provider receives the reply input, the
 * real host emits turn/completed, Hozo's reply record becomes succeeded (turn ended only) and the new
 * transcript turn-end card is ingested. Negative checks: double-click, active turn and disabled
 * source produce no extra turn. It never touches the real CODEX_HOME, a real model/account or daemon.
 */
const HOST_E2E_ENABLED = process.env.HOZO_CODEX_REPLY_HOST_E2E === '1';
const SKIP_REASON = 'UNOBSERVED: set HOZO_CODEX_REPLY_HOST_E2E=1 to run the real codex app-server 0.179.0 Codex reply host E2E';

// One temp root holds the config, fake user home and attention runtime state; restored and removed in after().
const isolatedConfigDir = mkdtempSync(join(tmpdir(), 'hozo-codex-reply-e2e-cfg-'));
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
  'goal:', '  - { id: g1, text: "codex reply host", doneWhen: "ok" }',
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
interface FakeResponsesServer {
  port: number;
  requests: HttpRecord[];
  heldCount(): number;
  releaseHeld(): void;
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

async function startFakeResponsesServer(): Promise<FakeResponsesServer> {
  const requests: HttpRecord[] = [];
  const held: http.ServerResponse[] = [];
  let seq = 0;
  const completion = (id: string, text: string) => {
    const item = { id, type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] };
    return [
      { type: 'response.output_item.added', output_index: 0, item: { ...item, status: 'in_progress', content: [] } },
      { type: 'response.output_text.delta', item_id: id, output_index: 0, content_index: 0, delta: text },
      { type: 'response.output_text.done', item_id: id, output_index: 0, content_index: 0, text },
      { type: 'response.output_item.done', output_index: 0, item },
      { type: 'response.completed', response: { id: 'resp_' + id, object: 'response', status: 'completed', model: 'fake-model', output: [item], usage: { input_tokens: 10, input_tokens_details: { cached_tokens: 0 }, output_tokens: 5, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 15 } } },
    ];
  };
  const respond = (res: http.ServerResponse, text: string) => {
    seq += 1;
    writeSse(res, completion('msg_host_' + seq, text));
  };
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
      // Hold only when the LATEST user message is the marker turn; older HOLD_TURN history must not
      // hold later turns' provider responses.
      const input: any[] = Array.isArray(body.input) ? body.input : [];
      let lastUser = '';
      for (let i = input.length - 1; i >= 0; i -= 1) {
        const entry = input[i];
        if (entry && typeof entry === 'object' && entry.role === 'user') { lastUser = JSON.stringify(entry); break; }
      }
      if (lastUser.includes('HOLD_TURN')) { held.push(res); return; }
      respond(res, 'Host E2E fake reply ' + (seq + 1));
    });
  });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', () => resolve()); });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('fake responses server has no TCP address');
  return {
    port: address.port, requests,
    heldCount: () => held.length,
    releaseHeld: () => { for (const res of held.splice(0)) respond(res, 'Held turn released.'); },
    async close() {
      for (const res of held.splice(0)) { try { res.end(); } catch { /* best effort */ } }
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
  sessions: string;
  socketPath: string;
  server: ChildProcess;
  serverPid: number | undefined;
  fake: FakeResponsesServer;
  client: CodexAppServerClient;
  events: CodexNormalizedEvent[];
  daemon: AttentionDaemonHandle;
  ui: string;
  uiBase: string;
  uiToken: string;
  framePath: string;
  ledgerPath: string;
  sourcesPath: string;
  daemonClosed: boolean;
  clientClosed: boolean;
}

async function setupHostE2E(): Promise<HostContext> {
  const base = mkdtempSync(join(tmpdir(), 'hrp-'));
  const home = join(base, 'h');
  const work = join(base, 'w');
  const sessions = join(home, 'sessions');
  mkdirSync(home, { recursive: true });
  mkdirSync(work, { recursive: true });
  const fake = await startFakeResponsesServer();
  writeCodexHome(home, fake.port);
  const socketPath = codexDaemonControlSocketPath({ CODEX_HOME: home });
  const exe = resolveCodexExe();
  const codexEnv: NodeJS.ProcessEnv = {
    ...process.env,
    CODEX_HOME: home,
    SPIKE_API_KEY: 'spike-reply-host-e2e-dummy-key',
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
    experimentalApi: true, unhandledServerRequestPolicy: 'defer',
    onEvent: (event) => { events.push(event); },
  });
  const framePath = join(base, 'frame.md');
  const ledgerPath = join(base, 'ledger.jsonl');
  const sourcesPath = join(base, 'sources.yaml');
  writeFileSync(framePath, FRAME);
  // The Codex transcript source reads the temp CODEX_HOME/sessions tree; backfill lets the rollout
  // written by the TUI-simulator turn be ingested on first sight.
  writeFileSync(sourcesPath, 'version: 1\nsources:\n  codex:\n    enabled: true\n    paths: [' + JSON.stringify(sessions) + ']\n    backfill: true\n');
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
  return {
    base, home, work, sessions, socketPath, server, serverPid: server.pid, fake, client, events, daemon,
    ui: daemon.ui!.url, uiBase: daemon.ui!.url.replace(/\/$/, ''), uiToken: tokenMatch![1],
    framePath, ledgerPath, sourcesPath, daemonClosed: false, clientClosed: false,
  };
}

async function cleanupHostE2E(ctx: HostContext | undefined): Promise<void> {
  if (!ctx) return;
  const errors: string[] = [];
  if (!ctx.daemonClosed) { try { await ctx.daemon.close(); } catch (e) { errors.push('daemon: ' + String(e)); } }
  if (!ctx.clientClosed) { try { await ctx.client.close(); } catch (e) { errors.push('client: ' + String(e)); } }
  await delay(100);
  const proxyLeftovers = listProcessesContaining(ctx.socketPath).filter((line) => line.includes('app-server') && line.includes('proxy'));
  if (proxyLeftovers.length > 0) errors.push('proxy tunnel still alive: ' + proxyLeftovers.join(' | '));
  try { await killSpawnedServer(ctx.server, ctx.serverPid); } catch (e) { errors.push('server: ' + String(e)); }
  try { await ctx.fake.close(); } catch (e) { errors.push('fake: ' + String(e)); }
  try { await removeDir(ctx.base); } catch (e) { errors.push('temp: ' + String(e)); }
  if (errors.length > 0) throw new Error('E2E cleanup failed: ' + errors.join('; '));
}

async function getStatus(ctx: HostContext): Promise<any> {
  return await (await fetch(ctx.uiBase + '/api/status')).json();
}
async function inboxAll(ctx: HostContext): Promise<any[]> {
  const inbox: any = await (await fetch(ctx.uiBase + '/api/inbox')).json();
  const out: any[] = [];
  const seen = new Set<string>();
  for (const item of [...(inbox.items ?? []), ...((inbox.surface?.groups ?? []).flatMap((g: any) => g.items ?? []))]) {
    if (item && typeof item.id === 'string' && !seen.has(item.id)) { seen.add(item.id); out.push(item); }
  }
  return out;
}
async function waitCardForTurn(ctx: HostContext, turnId: string): Promise<any> {
  return await waitFor(async () => {
    const all = await inboxAll(ctx);
    return all.find((item) => item?.request?.source === 'codex' && item.request.sourceRef?.turnId === turnId && item.request.sourceRef?.origin === 'transcript-turn-end');
  }, 'Hozo Codex transcript turn-end card for turn ' + turnId);
}
async function postReply(ctx: HostContext, body: Record<string, unknown>, token: string | null = ctx.uiToken): Promise<{ status: number; json: any }> {
  const res = await fetch(ctx.uiBase + '/api/codex/reply', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { 'x-hozo-token': token } : {}) },
    body: JSON.stringify(body),
  });
  let json: any = null;
  try { json = await res.json(); } catch { /* ignore */ }
  return { status: res.status, json };
}
function replyRecords(ctx: HostContext) {
  return [...latestCodexRepliesById(new Ledger(ctx.ledgerPath).all()).values()];
}
function providerSaw(ctx: HostContext, text: string): number {
  return ctx.fake.requests.filter((r) => JSON.stringify(Array.isArray(r.body?.input) ? r.body.input : []).includes(text)).length;
}

test('real Codex 0.179.0 host E2E: transcript turn-end card → /api/codex/reply → real turn/start + provider input + turn/completed; new transcript card ingested; double-click/active-turn/source-disabled negatives', { skip: HOST_E2E_ENABLED ? false : SKIP_REASON }, async (t: TestContext) => {
  let ctx: HostContext | undefined;
  try {
    ctx = await setupHostE2E();
    t.diagnostic('temp CODEX_HOME=' + ctx.home + ' temp cwd=' + ctx.work + ' server pid=' + String(ctx.serverPid));
    const status = await waitFor(async () => {
      const st = await getStatus(ctx!);
      return st.integrations?.codex?.attached === true ? st : undefined;
    }, 'Hozo daemon attached to the real shared app-server');
    assert.equal(status.codexReplyAvailable, true, 'attached + source enabled advertises Codex reply');
    const codexReplyCap = status.sourceCapabilities.sources.find((x: any) => x.source === 'codex').capabilities.find((x: any) => x.capability === 'reply');
    assert.equal(codexReplyCap.support, 'partial');
    assert.equal(codexReplyCap.state, 'available');
    assert.equal(codexReplyCap.evidence, 'turn-outcome');

    // Second WS client simulating the TUI: starts the thread + a real turn whose rollout creates Hozo's card.
    await ctx.client.initialize();
    const started = await ctx.client.threadStart({ cwd: ctx.work, approvalPolicy: 'on-request', sandbox: 'read-only' });
    const threadId = started.thread.id;
    t.diagnostic('thread.id=' + threadId + ' thread.sessionId=' + started.thread.sessionId);
    const firstInput = 'First host turn from the TUI simulator.';
    const firstTurn = await ctx.client.turnStart({ threadId, input: [codexTextInput(firstInput)] });
    const firstCompleted = await waitFor(() => ctx!.events.find((e): e is CodexTurnCompletedEvent => e.type === 'turnCompleted' && e.turnId === firstTurn.turn.id), 'real first turn/completed');
    assert.equal(firstCompleted.status, 'completed');
    const card = await waitCardForTurn(ctx, firstTurn.turn.id);
    assert.equal(card.request.sourceRef.threadId, threadId, 'Hozo maps the transcript card to the real app-server thread id from the rollout');
    assert.equal(card.request.sourceRef.sessionId, started.thread.sessionId);
    assert.equal(card.request.sourceRef.origin, 'transcript-turn-end');
    assert.equal(card.request.sourceRef.transcriptEvent, 'task_complete');
    assert.equal(card.codexReply, undefined, 'no reply state before Hozo sends one');
    const sessionId = card.request.sourceRef.sessionId;

    // Reply through the authenticated Hozo API.
    const replyText = 'Please continue: reply host E2E input 7c1a.';
    const sent = await postReply(ctx, { requestId: card.id, text: replyText, sessionId });
    assert.equal(sent.status, 200, JSON.stringify(sent.json));
    assert.equal(sent.json.ok, true);
    assert.equal(sent.json.idempotent, false);
    const replyId = sent.json.replyId;
    assert.ok(replyId);
    assert.ok(['running', 'succeeded'].includes(sent.json.reply.state));
    assert.equal(sent.json.reply.threadId, threadId);
    assert.equal(sent.json.reply.text, replyText);
    const succeeded = await waitFor(() => {
      const r = latestCodexRepliesById(new Ledger(ctx!.ledgerPath).all()).get(replyId);
      return r?.state === 'succeeded' ? r : undefined;
    }, 'Hozo Codex reply succeeded from the real turn/completed');
    assert.equal(succeeded.itemId, card.id);
    assert.equal(succeeded.threadId, threadId);
    assert.ok(succeeded.turnId && succeeded.turnId !== firstTurn.turn.id, 'a new real turn was created on the existing thread');
    assert.equal(succeeded.turnStatus, 'completed');
    assert.ok(succeeded.completedAt);
    assert.equal(succeeded.errorCode, undefined);
    const replyTurnId = succeeded.turnId!;

    // The real app-server broadcast turn/completed for the reply turn to the other client too.
    const replyCompleted = await waitFor(() => ctx!.events.find((e): e is CodexTurnCompletedEvent => e.type === 'turnCompleted' && e.turnId === replyTurnId), 'real reply turn/completed');
    assert.equal(replyCompleted.status, 'completed');
    assert.equal(replyCompleted.threadId, threadId);
    assert.equal(replyCompleted.semantics.provesSuccess, false, 'turn/completed never proves task delivery');

    // The fake provider really received the reply as user input in a later request.
    const providerHits = await waitFor(() => {
      const hits = ctx!.fake.requests.filter((r) => JSON.stringify(Array.isArray(r.body?.input) ? r.body.input : []).includes(replyText));
      return hits.length > 0 ? hits : undefined;
    }, 'fake provider request carrying the Hozo reply text');
    assert.equal(providerHits.length, 1, 'the reply text reached the provider exactly once');
    const replyRequestIndex = ctx.fake.requests.indexOf(providerHits[0]);
    const firstRequestIndex = ctx.fake.requests.findIndex((r) => JSON.stringify(Array.isArray(r.body?.input) ? r.body.input : []).includes(firstInput));
    assert.ok(firstRequestIndex >= 0 && replyRequestIndex > firstRequestIndex, 'reply input came in a new provider round after the first turn');

    // The new transcript turn-end card from the reply turn is ingested as a regular Codex card.
    const newCard = await waitCardForTurn(ctx, replyTurnId);
    assert.notEqual(newCard.id, card.id);
    assert.equal(newCard.request.sourceRef.threadId, threadId);
    assert.equal(newCard.request.sourceRef.sessionId, sessionId);
    const oldAfter = await waitFor(async () => {
      const all = await inboxAll(ctx!);
      const item = all.find((x) => x.id === card.id);
      return item?.codexReply?.state === 'succeeded' ? item : undefined;
    }, 'read model attaches succeeded codexReply to the old card');
    assert.equal(oldAfter.codexReply.retryable, false, 'succeeded reply is never retryable');
    assert.equal(oldAfter.codexReply.turnId, replyTurnId);
    assert.equal(readFileSync(ctx.ledgerPath, 'utf8').includes('"codexReply"'), false, 'codexReply is a read-model projection, not fabricated ledger data');
    assert.equal(JSON.stringify(oldAfter.codexReply).includes('approval'), false, 'reply record carries no approval payload');
    assert.equal(JSON.stringify(oldAfter.codexReply).includes('requestUserInput'), false, 'reply record carries no question payload');

    // Double-click / duplicate submission: idempotent replay, no second turn or provider input.
    const providerRequestsAfterReply = ctx.fake.requests.length;
    const again = await postReply(ctx, { requestId: card.id, text: replyText, sessionId });
    assert.equal(again.status, 200);
    assert.equal(again.json.idempotent, true);
    assert.equal(again.json.reply.replyId, replyId);
    const againWithId = await postReply(ctx, { requestId: card.id, text: replyText, sessionId, replyId });
    assert.equal(againWithId.status, 200);
    assert.equal(againWithId.json.idempotent, true);
    await delay(300);
    assert.equal(providerSaw(ctx, replyText), 1, 'double-click never produced a second provider round');
    assert.equal(ctx.fake.requests.length, providerRequestsAfterReply, 'no new provider request from the double-click');
    assert.equal(replyRecords(ctx).filter((r) => r.itemId === card.id).length, 1, 'one reply record per item');

    // Negative: active turn on the thread. Start a held real turn from the TUI simulator, then try to reply
    // to the new transcript card: Hozo must reject with thread_active and send nothing.
    const activeCard = newCard;
    const holdText = 'HOLD_TURN active host turn from the TUI simulator.';
    const heldTurn = await ctx.client.turnStart({ threadId, input: [codexTextInput(holdText)] });
    await waitFor(() => ctx!.fake.heldCount() >= 1 && ctx!.fake.requests.some((r) => JSON.stringify(Array.isArray(r.body?.input) ? r.body.input : []).includes('HOLD_TURN')), 'held provider request (thread active)');
    const activeReplyText = 'reply after active turn 5d2b';
    const active = await postReply(ctx, { requestId: activeCard.id, text: activeReplyText });
    assert.equal(active.status, 409, JSON.stringify(active.json));
    assert.equal(active.json.code, 'thread_active');
    assert.equal(active.json.retryable, true);
    assert.equal(active.json.reply.state, 'failed');
    assert.equal(active.json.reply.turnId, undefined, 'rejected before any turn was started');
    assert.equal(providerSaw(ctx, activeReplyText), 0, 'active turn: nothing reached the provider');
    assert.equal(ctx.events.some((e) => e.type === 'turnCompleted' && e.turnId === heldTurn.turn.id), false, 'the held turn is still active');
    // Release the held turn; the real turn completes and its transcript card is ingested.
    ctx.fake.releaseHeld();
    const heldCompleted = await waitFor(() => ctx!.events.find((e): e is CodexTurnCompletedEvent => e.type === 'turnCompleted' && e.turnId === heldTurn.turn.id), 'held real turn completed');
    assert.equal(heldCompleted.status, 'completed');
    await waitCardForTurn(ctx, heldTurn.turn.id);
    await waitFor(async () => {
      const all = await inboxAll(ctx!);
      const st = await getStatus(ctx!);
      return st.integrations?.codex?.attached === true && all.some((x) => x.request?.sourceRef?.turnId === heldTurn.turn.id);
    }, 'Hozo back to idle with the held-turn card ingested');

    // Explicit retry of the safe pre-send failure (same replyId + text) now that the thread is idle.
    const retry = await postReply(ctx, { requestId: activeCard.id, text: activeReplyText, replyId: active.json.reply.replyId });
    assert.equal(retry.status, 200, JSON.stringify(retry.json));
    assert.equal(retry.json.retry, true);
    assert.equal(retry.json.reply.replyId, active.json.reply.replyId);
    const retried = await waitFor(() => {
      const r = latestCodexRepliesById(new Ledger(ctx!.ledgerPath).all()).get(active.json.reply.replyId);
      return r?.state === 'succeeded' ? r : undefined;
    }, 'explicit retry succeeded after the active turn ended');
    assert.ok(retried.turnId && retried.turnId !== heldTurn.turn.id);
    assert.equal(providerSaw(ctx, activeReplyText), 1, 'the retry reached the provider exactly once');
    const retryCard = await waitCardForTurn(ctx, retried.turnId!);

    // Negative: source disabled while the shared app-server is still running → reply is refused, no turn.
    const disabledSources = readFileSync(ctx.sourcesPath, 'utf8').replace('enabled: true', 'enabled: false');
    writeFileSync(ctx.sourcesPath, disabledSources);
    const disabledStatus = await waitFor(async () => {
      const st = await getStatus(ctx!);
      return st.codexReplyAvailable === false && st.integrations?.codex?.attached === false ? st : undefined;
    }, 'source disabled detaches the Codex attacher');
    assert.equal(disabledStatus.integrations.codex.socketPresent, true, 'the shared app-server control socket is still present');
    assert.equal(isAlive(ctx.serverPid), true, 'Hozo never stops the user-shared app-server');
    const disabledReplyText = 'reply while source disabled 9a4e';
    const providerCountBeforeDisabled = ctx.fake.requests.length;
    const disabledRes = await postReply(ctx, { requestId: retryCard.id, text: disabledReplyText });
    assert.equal(disabledRes.status, 409, JSON.stringify(disabledRes.json));
    assert.equal(disabledRes.json.code, 'source_disabled');
    await delay(250);
    assert.equal(providerSaw(ctx, disabledReplyText), 0, 'disabled source: nothing reached the provider');
    assert.equal(ctx.fake.requests.length, providerCountBeforeDisabled, 'disabled source: no new provider request');
    assert.equal(replyRecords(ctx).filter((r) => r.itemId === retryCard.id).length, 0, 'no reply record for the un-replied latest card');

    // Close Hozo first: it must not stop the app-server; the proxy tunnel is cleaned up.
    await ctx.daemon.close();
    ctx.daemonClosed = true;
    assert.equal(isAlive(ctx.serverPid), true, 'closing Hozo leaves the shared app-server running');
    // The TUI-simulator client holds its own proxy tunnel; close it before checking for leftovers.
    await ctx.client.close();
    ctx.clientClosed = true;
    await delay(200);
    assert.equal(isAlive(ctx.serverPid), true, 'closing both clients leaves the shared app-server running');
    const leftovers = listProcessesContaining(ctx.socketPath).filter((line) => line.includes('app-server') && line.includes('proxy'));
    assert.deepEqual(leftovers, [], 'no app-server proxy tunnel remains after Hozo daemon and client close');
    t.diagnostic('reply turn id=' + replyTurnId + ' new card=' + newCard.id + ' retried card=' + retryCard.id);
  } finally {
    await cleanupHostE2E(ctx);
  }
});
