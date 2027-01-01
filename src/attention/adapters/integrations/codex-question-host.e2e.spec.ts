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
  CODEX_USER_INPUT_METHOD,
  codexTextInput,
  resolveCodexExe,
  type CodexAppServerClient,
  type CodexNormalizedEvent,
  type CodexServerRequestResolvedEvent,
  type CodexTurnCompletedEvent,
  type CodexUserInputRequestEvent,
} from './codex-app-server.js';
import { codexDaemonControlSocketPath, createCodexDaemonClient } from './codex-app-server-websocket.js';
import { CODEX_QUESTION_OUTCOMES } from '../../core/codex-approval-outcomes.js';

/**
 * Real Codex 0.179.0 host E2E for the Hozo structured-question slice (explicit opt-in). Without
 * HOZO_CODEX_QUESTION_HOST_E2E=1 all tests are skipped as UNOBSERVED (never a silent pass).
 * It starts a real `codex app-server --listen unix://<temp control socket>` with a temp CODEX_HOME and
 * a local fake Responses SSE server, starts the Hozo daemon with a temp frame/ledger/sources/config so
 * the daemon's attach-only bridge connects and declares experimentalApi:true, and connects a second
 * WebSocket client (simulating the Codex TUI) that initializes with experimentalApi:true and starts a
 * Plan-mode turn (turn/start collaborationMode:{mode:'plan',settings:{model:'fake-model'}}). The fake
 * provider emits a namespaced function_call message_user.request_user_input; Hozo's real /api/inbox +
 * /api/resolution path answers it. Never touches the real CODEX_HOME, a real model/account, or a real daemon.
 */
const HOST_E2E_ENABLED = process.env.HOZO_CODEX_QUESTION_HOST_E2E === '1';
const SKIP_REASON = 'UNOBSERVED: set HOZO_CODEX_QUESTION_HOST_E2E=1 to run the real codex app-server 0.179.0 Codex question host E2E';

// One temp root holds the config, fake user home and attention runtime state; restored and removed in after().
const isolatedConfigDir = mkdtempSync(join(tmpdir(), 'hozo-codex-question-e2e-cfg-'));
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
  'goal:', '  - { id: g1, text: "codex question host", doneWhen: "ok" }',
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

const QUESTION_ARGS = {
  questions: [{
    id: 'deploy_window',
    header: '部署窗口',
    question: '选择哪个部署窗口？',
    options: [
      { label: '今晚 (Recommended)', description: '影响小' },
      { label: '明早', description: '更稳妥' },
    ],
  }],
};

function writeSse(res: http.ServerResponse, events: unknown[]): void {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
  for (const event of events) {
    const typed = event as { type: string };
    res.write('event: ' + typed.type + '\n');
    res.write('data: ' + JSON.stringify(event) + '\n\n');
  }
  res.end();
}

async function startFakeResponsesServer(options: { finalText: string; warmupText?: string }): Promise<FakeResponsesServer> {
  const requests: HttpRecord[] = [];
  let functionCallIssued = false;
  let warmupDone = false;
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
      const input: any[] = Array.isArray(body.input) ? body.input : [];
      if (options.warmupText && !warmupDone && JSON.stringify(input).includes(options.warmupText)) {
        warmupDone = true;
        writeSse(res, completion('msg_warmup_1', 'Warm-up complete.'));
        return;
      }
      const hasToolOutput = input.some((item) => item && typeof item === 'object' && item.type === 'function_call_output');
      if (hasToolOutput || functionCallIssued) {
        writeSse(res, completion('msg_question_final', options.finalText));
        return;
      }
      functionCallIssued = true;
      const args = JSON.stringify(QUESTION_ARGS);
      const item = { id: 'fc_question_1', type: 'function_call', status: 'completed', namespace: 'message_user', name: 'request_user_input', call_id: 'call_question_1', arguments: args };
      writeSse(res, [
        { type: 'response.output_item.added', output_index: 0, item: { ...item, status: 'in_progress', arguments: '' } },
        { type: 'response.output_item.done', output_index: 0, item },
        { type: 'response.completed', response: { id: 'resp_question_call', object: 'response', status: 'completed', model: 'fake-model', output: [item], usage: { input_tokens: 10, input_tokens_details: { cached_tokens: 0 }, output_tokens: 5, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 15 } } },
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

async function setupHostE2E(finalText: string, options: { excludeCwd?: (work: string) => string[] } = {}): Promise<HostContext> {
  const base = mkdtempSync(join(tmpdir(), 'hcq-'));
  const home = join(base, 'h');
  const work = join(base, 'w');
  mkdirSync(home, { recursive: true });
  mkdirSync(work, { recursive: true });
  const fake = await startFakeResponsesServer({ finalText, warmupText: 'Warm up this thread.' });
  writeCodexHome(home, fake.port);
  const socketPath = codexDaemonControlSocketPath({ CODEX_HOME: home });
  const exe = resolveCodexExe();
  const codexEnv: NodeJS.ProcessEnv = {
    ...process.env,
    CODEX_HOME: home,
    SPIKE_API_KEY: 'spike-question-host-e2e-dummy-key',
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
  writeFileSync(sourcesPath, 'version: 1\nsources:\n  codex:\n    enabled: true\n    paths: []\n');
  const daemon = await startAttentionDaemon({
    token: 'hook-token', port: 0, framePath, ledgerPath, sourcesPath,
    heartbeatPath: join(base, 'heartbeat.json'), spoolPath: join(base, 'retry.jsonl'),
    config: { intervalSeconds: 3600, excludeCwd: options.excludeCwd ? options.excludeCwd(work) : [], excludeSessionIds: [], prepareLlm: false, judgeLlm: false },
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

function questionResolutions(ledgerPath: string, requestId?: string): ResolutionRecord[] {
  return (new Ledger(ledgerPath).all() as LedgerEvent[])
    .filter((event): event is Extract<LedgerEvent, { kind: 'resolution' }> => event.kind === 'resolution')
    .map((event) => event.resolution)
    .filter((resolution) => !requestId || resolution.requestId === requestId);
}

async function startPlanQuestionTurn(ctx: HostContext): Promise<{ threadId: string; turnId: string }> {
  await ctx.client.initialize();
  assert.equal(ctx.client.experimentalApiDeclared, true, 'the turn-starting client declares experimentalApi:true, required for Plan mode');
  const started = await ctx.client.threadStart({ cwd: ctx.work, approvalPolicy: 'on-request', sandbox: 'read-only' });
  // A brand-new thread has no rollout yet; run a harmless warm-up turn so Hozo's thread/resume can subscribe.
  const warmupTurn = await ctx.client.turnStart({ threadId: started.thread.id, input: [codexTextInput('Warm up this thread.')] });
  await waitFor(() => ctx.events.find((e): e is CodexTurnCompletedEvent => e.type === 'turnCompleted' && e.turnId === warmupTurn.turn.id), 'real warm-up turn/completed');
  await waitFor(async () => {
    const st: any = await (await fetch(ctx.ui + 'api/status')).json();
    return st.integrations?.codex?.subscribedThreads >= 1;
  }, 'Hozo subscribed to the loaded thread via thread/loaded/list + thread/resume');
  const turnStarted = await ctx.client.turnStart({
    threadId: started.thread.id,
    input: [codexTextInput('Ask the user which deployment window to use.')],
    collaborationMode: { mode: 'plan', settings: { model: 'fake-model' } },
  });
  return { threadId: started.thread.id, turnId: turnStarted.turn.id };
}

test('real Codex 0.179.0 host E2E (Plan mode): a namespaced request_user_input reaches Hozo, /api/resolution answers the same JSON-RPC id, the host consumes it in the next provider round, and Hozo records only submitted then unconfirmed (never adoption/success)', { skip: HOST_E2E_ENABLED ? false : SKIP_REASON }, async (t: TestContext) => {
  const secretAnswer = 'HOZO_CUSTOM_WINDOW_ANSWER_9f2c';
  let ctx: HostContext | undefined;
  try {
    // A non-empty excludeCwd that does not match the thread cwd proves the real thread/resume cwd was
    // captured: a missing cwd would fail closed and the question would never be claimed.
    ctx = await setupHostE2E('Question host E2E Hozo-answered path complete.', { excludeCwd: (work) => [join(work, 'excluded-subdir')] });
    t.diagnostic('temp CODEX_HOME=' + ctx.home + ' temp cwd=' + ctx.work + ' server pid=' + String(ctx.serverPid));
    const status = await waitFor(async () => {
      const st: any = await (await fetch(ctx!.ui + 'api/status')).json();
      return st.integrations?.codex?.attached === true ? st : undefined;
    }, 'Hozo daemon auto-attached to the real shared app-server');
    assert.equal(status.integrations.codex.experimentalApiDeclared, true, 'Hozo attacher declared experimentalApi:true');
    const codexQuestion = status.sourceCapabilities.sources.find((x: any) => x.source === 'codex').capabilities.find((x: any) => x.capability === 'question');
    assert.equal(codexQuestion.state, 'available');
    assert.equal(codexQuestion.support, 'partial');
    assert.equal(codexQuestion.evidence, 'request-resolved');
    const { threadId, turnId } = await startPlanQuestionTurn(ctx);
    const item = await waitFor(async () => {
      const inbox: any = await (await fetch(ctx!.ui + 'api/inbox')).json();
      return (inbox.items ?? []).find((x: any) => x.pendingAction?.capability === 'codex.question');
    }, 'codex.question card in Hozo /api/inbox');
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
    assert.match(item.request.evidenceText, /今晚 \(Recommended\) — 影响小/);
    assert.equal(item.request.evidenceText.includes(secretAnswer), false);
    assert.equal(item.request.sourceRef.codexQuestionMethod, CODEX_USER_INPUT_METHOD);
    assert.equal(item.request.sourceRef.threadId, threadId);
    assert.equal(item.request.sourceRef.turnId, turnId);
    assert.equal(item.request.sourceRef.isBlocking, true);
    assert.equal(item.pendingAction.capability, 'codex.question');
    assert.equal(item.pendingAction.questions[0].allowCustom, true, 'the real host forced isOther:true');
    assert.equal(item.pendingAction.options, undefined);
    // The second client (TUI simulator) also received the broadcast experimental request, with the real numeric id 0.
    const question = await waitFor(() => ctx!.events.find((e): e is CodexUserInputRequestEvent => e.type === 'userInputRequest' && e.method === CODEX_USER_INPUT_METHOD), 'real item/tool/requestUserInput broadcast');
    assert.equal(question.jsonRpcId, 0, 'real host uses numeric JSON-RPC id 0');
    assert.equal(question.isBlocking, true);
    assert.equal(question.questions[0].isOther, true);
    assert.equal(question.questions[0].isSecret, false);
    assert.deepEqual(question.questions[0].options.map(o => o.label), ['今晚 (Recommended)', '明早']);
    // The Plan-mode provider request offered the namespaced message_user.request_user_input tool.
    const planRequest = [...ctx.fake.requests].reverse().find((r) => {
      const input: any[] = Array.isArray(r.body?.input) ? r.body.input : [];
      return JSON.stringify(input).includes('Ask the user which deployment window');
    });
    assert.ok(planRequest, 'the Plan-mode turn reached the fake provider');
    const planTools: any[] = Array.isArray(planRequest!.body.tools) ? planRequest!.body.tools : [];
    const namespaceTool = planTools.find((tool: any) => tool && tool.type === 'namespace' && tool.name === 'message_user');
    assert.ok(namespaceTool, 'Plan mode offers the message_user namespace');
    assert.ok(Array.isArray(namespaceTool.tools) && namespaceTool.tools.some((tool: any) => tool.name === 'request_user_input'));
    assert.equal(ctx.fake.requests.some((r) => JSON.stringify(r.body?.input ?? []).includes(secretAnswer)), false, 'nothing answered yet');
    // The user submits a custom free-text answer (isOther:true) through the real Hozo UI API.
    const res = await fetch(ctx.ui + 'api/resolution', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': ctx.uiToken },
      body: JSON.stringify({ requestId, answers: [{ id: 'deploy_window', selected: [], custom: secretAnswer }] }),
    });
    assert.equal(res.status, 200);
    const submitted = await waitFor(() => questionResolutions(ctx!.ledgerPath, requestId).find((r) => r.status === 'submitted'), 'Hozo submitted resolution');
    assert.equal(submitted.capability, 'codex.question');
    assert.equal(submitted.verb, 'answer');
    assert.equal(submitted.by, 'user');
    assert.equal(submitted.idempotencyKey, requestId + ':answer:1');
    assert.deepEqual(submitted.choice, { questionCount: 1, customCount: 1, choiceDiffered: true });
    assert.equal(submitted.receipt, undefined, 'submitted carries no adoption/success receipt');
    assert.equal(readFileSync(ctx.ledgerPath, 'utf8').includes(secretAnswer), false, 'the answer text never reaches the ledger');
    // Host-level answer consumption: the fake provider's next round carries function_call_output with the answers.
    const consumed = await waitFor(() => ctx!.fake.requests.find((r) => {
      const input: any[] = Array.isArray(r.body?.input) ? r.body.input : [];
      return input.some((entry: any) => entry && entry.type === 'function_call_output' && typeof entry.output === 'string' && entry.output.includes(secretAnswer));
    }), 'fake provider function_call_output containing the answers');
    const toolOutputInput: any[] = Array.isArray(consumed.body?.input) ? consumed.body.input : [];
    const toolOutput = toolOutputInput.find((entry: any) => entry && entry.type === 'function_call_output');
    assert.equal(toolOutput.call_id, 'call_question_1');
    assert.deepEqual(JSON.parse(toolOutput.output), { answers: { deploy_window: { answers: [secretAnswer] } } });
    assert.ok(toolOutputInput.some((entry: any) => entry && entry.type === 'function_call' && entry.namespace === 'message_user' && entry.name === 'request_user_input'), 'the provider round echoes the namespaced function_call');
    // The real host then emits serverRequest/resolved (there is no item/completed for this item).
    const resolved = await waitFor(() => ctx!.events.find((e): e is CodexServerRequestResolvedEvent => e.type === 'serverRequestResolved' && e.requestId === 0 && e.threadId === threadId), 'real serverRequest/resolved');
    assert.equal(resolved.semantics.provesSuccess, false);
    const final = await waitFor(() => questionResolutions(ctx!.ledgerPath, requestId).find((r) => r.status === 'timeout'), 'Hozo unconfirmed terminal after resolved');
    assert.equal(final.receipt?.source, 'codex');
    assert.equal(final.receipt?.outcome, CODEX_QUESTION_OUTCOMES.ANSWER_SUBMITTED_UNCONFIRMED);
    assert.match(final.receipt?.detail ?? '', /adoption is unconfirmed/);
    assert.equal(questionResolutions(ctx.ledgerPath, requestId).some((r) => r.status === 'succeeded'), false, 'Hozo never claims answer adoption/success');
    assert.equal(readFileSync(ctx.ledgerPath, 'utf8').includes(secretAnswer), false, 'the answer text is still absent from the ledger after settlement');
    // The turn completes normally at the host; this is still not an adoption receipt.
    const turnCompleted = await waitFor(() => ctx!.events.find((e): e is CodexTurnCompletedEvent => e.type === 'turnCompleted' && e.turnId === turnId), 'real turn/completed');
    assert.equal(turnCompleted.status, 'completed');
    const questionItemCompletions = ctx.events.filter((e) => e.type === 'itemCompleted' && e.threadId === threadId && e.turnId === turnId && e.itemId === question.itemId);
    assert.deepEqual(questionItemCompletions, [], 'the real host emits no item/completed for the requestUserInput item; Hozo settles the question from serverRequest/resolved, not an item outcome');
    assert.equal(ctx.events.some((e) => e.type === 'itemCompleted' && e.itemType === 'requestUserInput'), false, 'no item/completed carries the requestUserInput item type');
    assert.deepEqual(questionResolutions(ctx.ledgerPath, requestId).map((r) => r.status), ['submitted', 'timeout']);
    await waitFor(async () => {
      const inbox: any = await (await fetch(ctx!.ui + 'api/inbox')).json();
      const closedIds = inbox.surface?.groups?.find((g: any) => g.id === 'closed')?.items.map((x: any) => x.id) ?? [];
      return !(inbox.items ?? []).some((x: any) => x.id === requestId) && closedIds.includes(requestId);
    }, 'resolved Codex question moved out of pending into closed');
    const archiveRes = await fetch(ctx.ui + 'api/archive', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': ctx.uiToken }, body: JSON.stringify({ requestId }) });
    assert.equal(archiveRes.status, 200);
    const preview: any = await archiveRes.json();
    assert.equal(preview.ok, true);
    assert.equal(preview.preview, true);
    assert.deepEqual(preview.blockers, [], 'terminal unconfirmed Codex question unblocks archive');
    const late = await fetch(ctx.ui + 'api/resolution', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': ctx.uiToken },
      body: JSON.stringify({ requestId, answers: [{ id: 'deploy_window', selected: ['明早'] }] }),
    });
    assert.equal(late.status, 404, 'a late answer after resolution finds no pending question');
    assert.equal(questionResolutions(ctx.ledgerPath, requestId).filter((r) => r.status === 'submitted').length, 1);
    t.diagnostic('hozo-answered flow: requestId=' + requestId + ' rpcId=' + question.jsonRpcId + ' item=' + question.itemId + ' outcomes=' + questionResolutions(ctx.ledgerPath, requestId).map((r) => r.status + ':' + (r.receipt?.outcome ?? '')).join(' -> ') + ' providerRounds=' + ctx.fake.requests.length);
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

test('real Codex 0.179.0 host E2E (Plan mode): another subscribed client answers the question first; Hozo clears the card with returned_to_source/question-cleared, records no submitted/success, and a late answer is rejected', { skip: HOST_E2E_ENABLED ? false : SKIP_REASON }, async (t: TestContext) => {
  let ctx: HostContext | undefined;
  try {
    ctx = await setupHostE2E('Question host E2E other-client-first path complete.');
    t.diagnostic('temp CODEX_HOME=' + ctx.home + ' temp cwd=' + ctx.work + ' server pid=' + String(ctx.serverPid));
    const status = await waitFor(async () => {
      const st: any = await (await fetch(ctx!.ui + 'api/status')).json();
      return st.integrations?.codex?.attached === true ? st : undefined;
    }, 'Hozo daemon auto-attached to the real shared app-server');
    assert.equal(status.integrations.codex.attached, true);
    let releaseOtherClient!: () => void;
    const otherClientGate = new Promise<void>((resolve) => { releaseOtherClient = resolve; });
    let otherSawQuestion!: () => void;
    const otherSawQuestionPromise = new Promise<void>((resolve) => { otherSawQuestion = resolve; });
    let otherAnswer: string | undefined;
    let otherRpcId: string | number | undefined;
    // The second WebSocket client simulates the Codex TUI: it receives the same broadcast question
    // and answers it only after Hozo has already shown its pending card.
    ctx.client.onServerRequest(CODEX_USER_INPUT_METHOD, async (context) => {
      const event = context.event;
      if (!event || event.type !== 'userInputRequest') return;
      otherRpcId = event.jsonRpcId;
      otherSawQuestion();
      await otherClientGate;
      const answers = { deploy_window: { answers: ['明早'] } };
      await ctx!.client.respondUserInput(event, answers);
      otherAnswer = '明早';
      return { kind: 'handled' };
    });
    const { threadId } = await startPlanQuestionTurn(ctx);
    const item = await waitFor(async () => {
      const inbox: any = await (await fetch(ctx!.ui + 'api/inbox')).json();
      return (inbox.items ?? []).find((x: any) => x.pendingAction?.capability === 'codex.question');
    }, 'codex.question card in Hozo /api/inbox before the other client answers');
    const requestId = item.id;
    assert.equal(item.pendingAction.capability, 'codex.question');
    await waitFor(() => otherSawQuestionPromise.then(() => true), 'second client received the broadcast question');
    assert.equal(otherRpcId, 0);
    releaseOtherClient();
    await waitFor(() => otherAnswer === '明早', 'second client wrote its answers');
    const resolved = await waitFor(() => ctx!.events.find((e): e is CodexServerRequestResolvedEvent => e.type === 'serverRequestResolved' && e.requestId === 0 && e.threadId === threadId), 'real serverRequest/resolved after the other client answered');
    assert.equal(resolved.semantics.provesSuccess, false);
    const cleared = await waitFor(() => questionResolutions(ctx!.ledgerPath, requestId).find((r) => r.status === 'returned_to_source'), 'Hozo honest returned_to_source after another client answered first');
    assert.equal(cleared.capability, 'codex.question');
    assert.equal(cleared.verb, undefined, 'Hozo never records its own answer for the other client answer');
    assert.equal(cleared.by, undefined);
    assert.equal(cleared.receipt?.source, 'codex');
    assert.equal(cleared.receipt?.outcome, CODEX_QUESTION_OUTCOMES.QUESTION_CLEARED);
    assert.match(cleared.error ?? '', /another client may have answered first/);
    const records = questionResolutions(ctx.ledgerPath, requestId);
    assert.equal(records.some((r) => r.status === 'submitted' || r.status === 'succeeded' || r.status === 'timeout'), false, 'another client answering first never becomes Hozo submitted/success');
    assert.deepEqual(records.map((r) => r.status), ['returned_to_source']);
    // Host-level consumption contains the OTHER client's answer, not a Hozo answer.
    const consumed = await waitFor(() => ctx!.fake.requests.find((r) => {
      const input: any[] = Array.isArray(r.body?.input) ? r.body.input : [];
      return input.some((entry: any) => entry && entry.type === 'function_call_output' && typeof entry.output === 'string' && entry.output.includes('明早'));
    }), 'fake provider function_call_output containing the other client answer');
    const toolOutput = (Array.isArray(consumed.body.input) ? consumed.body.input : []).find((entry: any) => entry && entry.type === 'function_call_output');
    assert.deepEqual(JSON.parse(toolOutput.output), { answers: { deploy_window: { answers: ['明早'] } } });
    await waitFor(async () => {
      const inbox: any = await (await fetch(ctx!.ui + 'api/inbox')).json();
      return !(inbox.items ?? []).some((x: any) => x.id === requestId) && !(inbox.items ?? []).some((x: any) => x.pendingAction?.capability === 'codex.question');
    }, 'cleared Codex question card removed from pending inbox');
    const late = await fetch(ctx.ui + 'api/resolution', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': ctx.uiToken },
      body: JSON.stringify({ requestId, answers: [{ id: 'deploy_window', selected: ['今晚 (Recommended)'] }] }),
    });
    assert.equal(late.status, 404, 'no pending question remains after the other client answered');
    assert.equal(questionResolutions(ctx.ledgerPath, requestId).some((r) => r.status === 'submitted' || r.status === 'succeeded'), false);
    assert.equal(JSON.stringify(questionResolutions(ctx.ledgerPath, requestId)).includes('今晚 (Recommended)'), false, 'no answer text enters resolutions');
    t.diagnostic('other-client-first flow: requestId=' + requestId + ' rpcId=' + String(otherRpcId) + ' hozo=' + records.map((r) => r.status + ':' + (r.receipt?.outcome ?? '')).join(' -> ') + ' lateResolutionStatus=' + String(late.status));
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

test('real Codex 0.179.0 host E2E (Plan mode): excludeCwd matching the thread cwd keeps the question unclaimed (no card, no ledger request, no resolution)', { skip: HOST_E2E_ENABLED ? false : SKIP_REASON }, async (t: TestContext) => {
  let ctx: HostContext | undefined;
  try {
    ctx = await setupHostE2E('Question host E2E excludeCwd path complete.', { excludeCwd: (work) => [work] });
    t.diagnostic('temp CODEX_HOME=' + ctx.home + ' temp cwd=' + ctx.work + ' server pid=' + String(ctx.serverPid) + ' excludeCwd=' + ctx.work);
    const status = await waitFor(async () => {
      const st: any = await (await fetch(ctx!.ui + 'api/status')).json();
      return st.integrations?.codex?.attached === true ? st : undefined;
    }, 'Hozo daemon auto-attached to the real shared app-server');
    assert.equal(status.integrations.codex.attached, true);
    let releaseOtherClient!: () => void;
    const otherClientGate = new Promise<void>((resolve) => { releaseOtherClient = resolve; });
    let otherSawQuestion!: () => void;
    const otherSawQuestionPromise = new Promise<void>((resolve) => { otherSawQuestion = resolve; });
    ctx.client.onServerRequest(CODEX_USER_INPUT_METHOD, async (context) => {
      const event = context.event;
      if (!event || event.type !== 'userInputRequest') return;
      otherSawQuestion();
      await otherClientGate;
      await ctx!.client.respondUserInput(event, { deploy_window: { answers: ['明早'] } });
      return { kind: 'handled' };
    });
    const { threadId, turnId } = await startPlanQuestionTurn(ctx);
    await waitFor(() => otherSawQuestionPromise.then(() => true), 'second client received the broadcast question');
    // Give Hozo's bridge time to process the same broadcast; the excluded cwd must never be claimed.
    await delay(500);
    const beforeEvents = new Ledger(ctx.ledgerPath).all();
    assert.equal(beforeEvents.some((e: any) => e.kind === 'request_received' && String(e.request.id).startsWith('codex:question:')), false, 'excluded thread cwd question is never claimed or ingested');
    assert.equal(beforeEvents.some((e: any) => e.kind === 'resolution'), false, 'no resolution is recorded for an unclaimed excluded question');
    const inboxBefore: any = await (await fetch(ctx.ui + 'api/inbox')).json();
    assert.equal((inboxBefore.items ?? []).some((x: any) => x.pendingAction?.capability === 'codex.question'), false, 'no pending card for the excluded cwd');
    assert.equal((inboxBefore.surface?.groups ?? []).some((g: any) => (g.items ?? []).some((x: any) => x.pendingAction?.capability === 'codex.question')), false, 'no surface item carries a codex.question pending action');
    releaseOtherClient();
    const resolved = await waitFor(() => ctx!.events.find((e): e is CodexServerRequestResolvedEvent => e.type === 'serverRequestResolved' && e.requestId === 0 && e.threadId === threadId), 'real serverRequest/resolved after the other client answered');
    assert.equal(resolved.semantics.provesSuccess, false);
    await waitFor(() => ctx!.events.find((e): e is CodexTurnCompletedEvent => e.type === 'turnCompleted' && e.turnId === turnId), 'real turn/completed');
    await delay(150);
    const afterEvents = new Ledger(ctx.ledgerPath).all();
    assert.equal(afterEvents.some((e: any) => e.kind === 'request_received' && String(e.request.id).startsWith('codex:question:')), false, 'still no request/card after the source resolved');
    assert.equal(questionResolutions(ctx.ledgerPath).length, 0, 'excluded question records no resolutions');
    assert.equal((await (await fetch(ctx.ui + 'api/status')).json() as any).integrations.codex.attached, true, 'attachment stays healthy after skipping the excluded question');
    t.diagnostic('excludeCwd flow: thread cwd excluded; hozoClaimed=false; resolutions=0');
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
