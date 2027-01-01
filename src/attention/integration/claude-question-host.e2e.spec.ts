import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { startAttentionDaemon } from '../transport/daemon.js';
import { installClaudeHooks, normalizeClaudeHook } from '../adapters/integrations/claude.js';
import { Ledger } from '../infrastructure/ledger.js';
import { resolveClaudeExe } from '../adapters/replies/claude-reply-runner.js';
import type { LedgerEvent } from '../core/types.js';

const HOST_E2E = process.env.HOZO_CLAUDE_HOST_E2E === '1';
const SKIP_REASON = 'UNOBSERVED: set HOZO_CLAUDE_HOST_E2E=1 to run the real Claude Code 2.1.283 host AskUserQuestion E2E (requires local Claude CLI); this test is skipped, not passed, by default';
const EXPECTED_CLAUDE_VERSION = '2.1.283';
const FRAME = [
  '# frame', '', '```yaml', 'domain: work', 'version: 1', 'status: active', 'todo: []',
  'never: ["never-match"]', 'goal:', '  - { id: g1, text: "claude host question e2e", doneWhen: "ok" }',
  'outOfScope: []', 'windows:', '  - { id: w1, start: "00:00", end: "23:59", depth: deep, days: [all] }',
  'priorityRules: []', 'budget: { deepPerDay: 50, glancePerDay: 50, interruptionsPerHour: 50 }', '```', '',
].join('\n');
const HOZO_SOURCE_YAML = 'version: 1\nsources:\n  claude:\n    enabled: true\n    paths: []\n';
const delay = (ms: number) => new Promise(r => setTimeout(r, ms));
const posix = (p: string) => p.replace(/\\/g, '/');

function rawQuestions() {
  return [
    { question: 'Which mode?', header: 'Mode', multiSelect: false, options: [{ label: 'Fast', description: 'quick' }, { label: 'Safe', description: 'careful' }] },
    { question: 'Which features?', header: 'Features', multiSelect: true, options: [{ label: 'Alpha', description: 'first' }, { label: 'Beta', description: 'second' }, { label: 'Gamma', description: 'third' }] },
    { question: 'Anything else?', header: 'Notes', multiSelect: false, options: [{ label: 'None', description: 'nothing' }, { label: 'Other', description: 'something else' }] },
  ];
}

function sse(res: any, events: Array<[string, unknown]>) {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
  for (const [event, data] of events) res.write('event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n');
  res.end();
}

async function startMockAnthropic(questions: unknown[]) {
  const requests: any[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let body: any = null; try { body = JSON.parse(raw); } catch {}
      requests.push({ method: req.method, url: req.url, body });
      if (req.method === 'POST' && /messages/.test(req.url || '') && !/count_tokens/.test(req.url || '')) {
        const serialized = JSON.stringify(body?.messages ?? []);
        if (!serialized.includes('tool_result')) {
          const input = JSON.stringify({ questions });
          sse(res, [
            ['message_start', { type: 'message_start', message: { id: 'msg_mock_q1', type: 'message', role: 'assistant', model: 'claude-sonnet-4-5', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } } }],
            ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_mock_q1', name: 'AskUserQuestion', input: {} } }],
            ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: input } }],
            ['content_block_stop', { type: 'content_block_stop', index: 0 }],
            ['message_delta', { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 20 } }],
            ['message_stop', { type: 'message_stop' }],
          ]);
        } else {
          sse(res, [
            ['message_start', { type: 'message_start', message: { id: 'msg_mock_q2', type: 'message', role: 'assistant', model: 'claude-sonnet-4-5', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 20, output_tokens: 1 } } }],
            ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }],
            ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'MOCK_DONE' } }],
            ['content_block_stop', { type: 'content_block_stop', index: 0 }],
            ['message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 5 } }],
            ['message_stop', { type: 'message_stop' }],
          ]);
        }
        return;
      }
      if (/count_tokens/.test(req.url || '')) { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ input_tokens: 100 })); return; }
      res.writeHead(404, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { type: 'not_found_error', message: 'mock' } }));
    });
  });
  await new Promise<void>((resolveListen, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', () => resolveListen()); });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return {
    port: address.port,
    requests,
    close: () => new Promise<void>((resolveClose, reject) => server.close(err => (err ? reject(err) : resolveClose()))),
  };
}

function toolResultTexts(body: any): string[] {
  const out: string[] = [];
  for (const message of body?.messages ?? []) {
    if (!Array.isArray(message?.content)) continue;
    for (const block of message.content) {
      if (block?.type === 'tool_result') out.push(typeof block.content === 'string' ? block.content : JSON.stringify(block.content));
    }
  }
  return out;
}

function toolsCallLog(logPath: string): any[] {
  if (!existsSync(logPath)) return [];
  return readFileSync(logPath, 'utf8').split('\n').filter(Boolean).map(line => { try { return JSON.parse(line); } catch { return null; } }).filter(Boolean);
}

function isProcessAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

async function setupHost(extraQuestions?: unknown[]) {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-claude-host-e2e-'));
  const framePath = join(dir, 'frame.md'); const ledgerPath = join(dir, 'ledger.jsonl'); const sourcesPath = join(dir, 'sources.yaml');
  const heartbeatPath = join(dir, 'heartbeat.json'); const spoolPath = join(dir, 'spool.jsonl');
  const claudeConfigDir = join(dir, 'claude-config'); const workDir = join(dir, 'work'); const homeDir = join(dir, 'home');
  mkdirSync(claudeConfigDir, { recursive: true }); mkdirSync(workDir, { recursive: true }); mkdirSync(homeDir, { recursive: true });
  writeFileSync(framePath, FRAME); writeFileSync(sourcesPath, HOZO_SOURCE_YAML);
  const configPath = join(dir, 'hozo.config.json');
  writeFileSync(configPath, JSON.stringify({ model: { provider: 'deepseek', name: 'deepseek-flash', apiKey: 'sk-test-host-e2e' } }));
  const previousEnv = { HOZO_CONFIG: process.env.HOZO_CONFIG, HOZO_ENV_FILE: process.env.HOZO_ENV_FILE, HOZO_HOME: process.env.HOZO_HOME, HOZO_ATTENTION_DIR: process.env.HOZO_ATTENTION_DIR };
  process.env.HOZO_CONFIG = configPath;
  process.env.HOZO_ENV_FILE = join(dir, 'absent.env');
  process.env.HOZO_HOME = join(dir, 'hozo-home');
  process.env.HOZO_ATTENTION_DIR = join(dir, 'attention');
  let daemon: Awaited<ReturnType<typeof startAttentionDaemon>> | undefined;
  let mock: Awaited<ReturnType<typeof startMockAnthropic>> | undefined;
  const activeChildren: any[] = [];
  try {
    daemon = await startAttentionDaemon({
      token: 'hook-token', port: 0, framePath, ledgerPath, sourcesPath, heartbeatPath, spoolPath,
      config: { intervalSeconds: 3600, excludeCwd: [], excludeSessionIds: [], prepareLlm: false, judgeLlm: false },
      uiPort: 0, tickIntervalMs: 500,
    });
    assert.ok(daemon.ui, 'Hozo UI started');
    const html = await (await fetch(daemon.ui!.url)).text();
    const tokenMatch = /<meta name="hozo-token" content="([^"]+)">/.exec(html); assert.ok(tokenMatch);
    const settingsPath = join(claudeConfigDir, 'settings.json');
    installClaudeHooks({ settingsPath, url: daemon.handle.url, token: 'hook-token', confirm: true });
    const settings = JSON.parse(readFileSync(settingsPath, 'utf8'));
    const captureScript = resolve('scripts', 'claude-question-hook-capture.mjs').replace(/\\/g, '/');
    const captureHook = (outName: string) => ({
      type: 'command', timeout: 10,
      command: '"' + posix(process.execPath) + '" "' + captureScript + '" "' + posix(join(dir, outName)) + '"',
    });
    settings.hooks.PreToolUse.push({ matcher: 'AskUserQuestion', hooks: [captureHook('capture-pre.json')] });
    settings.hooks.PostToolUse.push({ matcher: 'AskUserQuestion', hooks: [captureHook('capture-post.json')] });
    settings.hooks.PermissionRequest.push({ matcher: 'AskUserQuestion', hooks: [captureHook('capture-permission.json')] });
    writeFileSync(settingsPath, JSON.stringify(settings, null, 2));
    const mcpConfigPath = join(dir, 'mcp-config.json');
    const mcpLogPath = join(dir, 'mcp.log');
    writeFileSync(mcpConfigPath, JSON.stringify({ mcpServers: { host: { command: process.execPath, args: [resolve('scripts', 'claude-question-host-mcp.mjs')], env: { HOZO_CLAUDE_HOST_LOG: mcpLogPath } } } }));
    mock = await startMockAnthropic(extraQuestions ?? rawQuestions());
    return { dir, framePath, ledgerPath, sourcesPath, heartbeatPath, spoolPath, claudeConfigDir, workDir, homeDir, settingsPath, mcpConfigPath, mcpLogPath, configPath, previousEnv, daemon, ui: daemon.ui!.url, token: tokenMatch![1], mock, activeChildren };
  } catch (error) {
    try { await daemon?.close(); } catch {}
    try { await mock?.close(); } catch {}
    for (const [key, value] of Object.entries(previousEnv)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

async function runClaudeHost(s: Awaited<ReturnType<typeof setupHost>>) {
  const exe = resolveClaudeExe();
  const env: Record<string, string | undefined> = {
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, ComSpec: process.env.ComSpec, PATHEXT: process.env.PATHEXT,
    TEMP: process.env.TEMP, TMP: process.env.TMP, NUMBER_OF_PROCESSORS: process.env.NUMBER_OF_PROCESSORS,
    USERPROFILE: s.homeDir, HOME: s.homeDir, APPDATA: join(s.homeDir, 'AppData', 'Roaming'), LOCALAPPDATA: join(s.homeDir, 'AppData', 'Local'),
    CLAUDE_CONFIG_DIR: s.claudeConfigDir,
    ANTHROPIC_BASE_URL: 'http://127.0.0.1:' + s.mock.port,
    ANTHROPIC_API_KEY: 'sk-ant-api03-dummy-host-e2e-key-not-real-000000000000000000000000000000000000000000000000000000000000000000000000',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_TELEMETRY: '1', DISABLE_ERROR_REPORTING: '1', CLAUDE_CODE_DISABLE_UPDATE_CHECK: '1', NO_COLOR: '1',
  };
  const version = spawnSync(exe, ['--version'], { encoding: 'utf8', env });
  assert.equal(version.status, 0, 'Claude CLI --version failed: ' + version.stderr);
  assert.match(version.stdout, new RegExp(EXPECTED_CLAUDE_VERSION.replace(/\./g, '\\.')), 'real host E2E expects Claude Code ' + EXPECTED_CLAUDE_VERSION + '; observed: ' + version.stdout.trim());
  const args = [
    '-p', 'Ask the user using AskUserQuestion.', '--output-format', 'stream-json', '--verbose', '--permission-mode', 'default',
    '--model', 'claude-sonnet-4-5', '--mcp-config', s.mcpConfigPath, '--permission-prompt-tool', 'mcp__host__approve',
    '--strict-mcp-config', '--setting-sources', 'user', '--no-session-persistence',
  ];
  const child = spawn(exe, args, { cwd: s.workDir, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  s.activeChildren.push(child);
  let stdout = ''; let stderr = '';
  child.stdout?.on('data', (d: Buffer) => { stdout += d.toString(); });
  child.stderr?.on('data', (d: Buffer) => { stderr += d.toString(); });
  const timeout = setTimeout(() => {
    try { if (process.platform === 'win32' && child.pid) spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); else child.kill('SIGKILL'); } catch {}
  }, 90_000);
  const code = await new Promise<number | null>((resolveClose) => { child.on('close', (c) => resolveClose(c)); });
  clearTimeout(timeout);
  return { code, stdout, stderr, argv: args };
}

async function waitFor<T>(fn: () => Promise<T | undefined>, what: string, timeoutMs = 20_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) { const value = await fn(); if (value) return value; if (Date.now() > deadline) throw new Error('timeout waiting for ' + what); await delay(100); }
}

function resolutionsFor(ledgerPath: string, requestId: string) {
  return (new Ledger(ledgerPath).all() as LedgerEvent[]).filter((e): e is Extract<LedgerEvent, { kind: 'resolution' }> => e.kind === 'resolution' && e.resolution.requestId === requestId).map(e => e.resolution);
}

async function cleanupHost(s: Awaited<ReturnType<typeof setupHost>>, _childPid?: number) {
  for (const child of s.activeChildren) {
    try {
      if (child?.pid && child.exitCode === null) {
        if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
        else { try { child.kill('SIGKILL'); } catch {} }
      }
    } catch {}
  }
  try { await s.daemon.close(); } catch {}
  try { await s.mock.close(); } catch {}
  // The MCP host is a child of Claude; wait briefly and ensure it is gone (kill if Claude left it behind).
  const start = toolsCallLog(s.mcpLogPath).find(x => x?.event === 'start');
  if (start && typeof start.pid === 'number') {
    for (let i = 0; i < 20 && isProcessAlive(start.pid); i++) await delay(100);
    if (isProcessAlive(start.pid)) { try { process.kill(start.pid, 'SIGKILL'); } catch {} await delay(100); }
    assert.equal(isProcessAlive(start.pid), false, 'MCP permission-host process must not remain');
  }
  for (const [key, value] of Object.entries(s.previousEnv)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  rmSync(s.dir, { recursive: true, force: true });
  assert.equal(existsSync(s.dir), false, 'E2E temp directory must be removed');
}

test('real Claude Code 2.1.283 host E2E: mixed single/multi/free-text AskUserQuestion roundtrip, tool_result answers and PostToolUse tool_executed receipt', { skip: HOST_E2E ? false : SKIP_REASON }, async () => {
  const s = await setupHost();
  let childPid: number | undefined;
  try {
    const pending = (async () => {
      const run = runClaudeHost(s);
      return run;
    })();
    const item = await waitFor(async () => {
      const inbox: any = await (await fetch(s.ui + 'api/inbox')).json();
      return (inbox.items || []).find((x: any) => String(x.id).startsWith('claude-question:') && x.pendingAction?.capability === 'claude.question');
    }, 'real Claude host PreToolUse pending question');
    assert.equal(item.pendingAction.questions.length, 3);
    assert.equal(item.request.sourceRef.toolName, 'AskUserQuestion');
    assert.equal(item.request.evidenceText.includes('Which mode?'), true);
    const answers = [
      { id: 'q1', selected: ['Safe'] },
      { id: 'q2', selected: ['Alpha', 'Gamma'] },
      { id: 'q3', selected: [], custom: 'CUSTOM-HOST-E2E-NOTE' },
    ];
    const res = await fetch(s.ui + 'api/resolution', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': s.token }, body: JSON.stringify({ requestId: item.id, answers }) });
    assert.equal(res.status, 200, 'Hozo accepted the answer batch');
    const run = await pending;
    // Capture child pid from the promise side is not needed after close; taskkill fallback only while running.
    assert.equal(run.code, 0, 'Claude host exited cleanly; stderr=' + run.stderr.slice(0, 500));
    assert.match(run.stdout, /MOCK_DONE/);
    const expectedAnswers = { 'Which mode?': 'Safe', 'Which features?': 'Alpha, Gamma', 'Anything else?': 'CUSTOM-HOST-E2E-NOTE' };
    // Real Claude host must have accepted Hozo's PreToolUse updatedInput.answers: the mock model receives them in the tool_result.
    await waitFor(async () => s.mock.requests.filter(r => r.body?.messages).length >= 2 || undefined, 'second mock model request with tool_result');
    const modelRequests = s.mock.requests.filter(r => r.body?.messages);
    assert.ok(modelRequests.length >= 2, 'model was called again after the question tool executed');
    const toolResults = modelRequests.flatMap(r => toolResultTexts(r.body));
    assert.ok(toolResults.length >= 1, 'real host produced a tool_result for AskUserQuestion');
    const joinedResults = toolResults.join('\n');
    for (const expected of ['Safe', 'Alpha, Gamma', 'CUSTOM-HOST-E2E-NOTE']) {
      assert.ok(joinedResults.includes(expected), 'tool_result carries the answer returned by Hozo: ' + expected);
    }
    // Hozo resolution must reach succeeded/tool_executed only through the real PostToolUse evidence.
    await waitFor(async () => resolutionsFor(s.ledgerPath, item.id).some(r => r.status === 'succeeded') || undefined, 'real PostToolUse tool_executed resolution');
    const rs = resolutionsFor(s.ledgerPath, item.id);
    assert.deepEqual(rs.map(r => r.status), ['submitted', 'succeeded']);
    assert.equal(rs[0].capability, 'claude.question');
    assert.equal(rs[1].receipt?.source, 'claude');
    assert.equal(rs[1].receipt?.outcome, 'tool_executed');
    assert.equal(rs[1].receipt?.detail?.includes('PostToolUse'), true);
    assert.equal(JSON.stringify(new Ledger(s.ledgerPath).all()).includes('CUSTOM-HOST-E2E-NOTE'), false, 'answer text never enters the ledger');
    // Real payload capture (command hook alongside Hozo's http hook) verifies actual host shape and answer echo.
    const preCapture = JSON.parse(readFileSync(join(s.dir, 'capture-pre.json'), 'utf8'));
    const postCapture = JSON.parse(readFileSync(join(s.dir, 'capture-post.json'), 'utf8'));
    assert.equal(preCapture.hook_event_name, 'PreToolUse');
    assert.equal(preCapture.tool_name, 'AskUserQuestion');
    assert.deepEqual(preCapture.tool_input.questions, rawQuestions());
    assert.equal(normalizeClaudeHook(preCapture)?.id, item.id, 'real PreToolUse payload normalizes to the same stable request id');
    assert.equal(postCapture.hook_event_name, 'PostToolUse');
    assert.equal(postCapture.tool_name, 'AskUserQuestion');
    assert.equal(postCapture.tool_use_id, preCapture.tool_use_id);
    assert.deepEqual(postCapture.tool_response.answers, expectedAnswers, 'real host echoes Hozo answers exactly');
    assert.equal(postCapture.tool_response.answers['Which features?'], 'Alpha, Gamma', 'multiSelect labels use comma-space join');
    if (process.env.HOZO_CLAUDE_HOST_E2E_RAW_CAPTURE) writeFileSync(process.env.HOZO_CLAUDE_HOST_E2E_RAW_CAPTURE, JSON.stringify({ preToolUse: preCapture, postToolUse: postCapture }, null, 2));
    // No successful Hozo approval card was created for this question.
    const all = new Ledger(s.ledgerPath).all() as LedgerEvent[];
    assert.equal(all.some(e => e.kind === 'resolution' && e.resolution.capability === 'claude.permission'), false);
  } finally {
    await cleanupHost(s, childPid);
  }
});

test('real Claude Code 2.1.283 host E2E: short PreToolUse timeout without answer falls back to native/host flow, never Hozo success', { skip: HOST_E2E ? false : SKIP_REASON }, async () => {
  const questions = [{ question: 'Fallback choice?', header: 'Fallback', multiSelect: false, options: [{ label: 'Yes', description: 'accept' }, { label: 'No', description: 'decline' }] }];
  const s = await setupHost(questions);
  try {
    // Shorten ONLY the temporary test settings' Hozo PreToolUse http hook timeout to 2s; do not answer the question.
    const settings = JSON.parse(readFileSync(s.settingsPath, 'utf8'));
    let shortened = false;
    for (const entry of settings.hooks.PreToolUse) {
      for (const hook of entry.hooks) if (hook.type === 'http' && typeof hook.url === 'string' && hook.url.includes('/hook/claude')) { hook.timeout = 2; shortened = true; }
    }
    assert.equal(shortened, true, 'temporary Claude settings had the Hozo PreToolUse http hook');
    writeFileSync(s.settingsPath, JSON.stringify(settings, null, 2));
    const run = await runClaudeHost(s);
    assert.equal(run.code, 0, 'Claude host completed via native/host fallback; stderr=' + run.stderr.slice(0, 500));
    assert.match(run.stdout, /MOCK_DONE/);
    const all = new Ledger(s.ledgerPath).all() as LedgerEvent[];
    const questionRequests = all.filter((e): e is Extract<LedgerEvent, { kind: 'request_received' }> => e.kind === 'request_received' && e.request.id.startsWith('claude-question:'));
    assert.ok(questionRequests.length >= 1, 'Hozo saw the PreToolUse question (and released it on timeout)');
    const requestId = questionRequests[0].request.id;
    const rs = resolutionsFor(s.ledgerPath, requestId);
    assert.equal(rs.some(r => r.status === 'succeeded' || r.status === 'submitted' || r.receipt?.outcome === 'tool_executed'), false, 'no Hozo success or tool_executed receipt on fallback');
    assert.equal(rs.length >= 1, true, 'timeout/abort recorded an honest non-success resolution');
    assert.equal(rs[rs.length - 1].status === 'cancelled' || rs[rs.length - 1].status === 'returned_to_source' || rs[rs.length - 1].status === 'timeout', true, 'fallback resolution is cancelled/returned_to_source/timeout');
    // PermissionRequest AskUserQuestion, if real Claude sends it, is captured but never claimed or recorded by Hozo.
    const permPath = join(s.dir, 'capture-permission.json');
    if (existsSync(permPath)) {
      const permissionPayload = JSON.parse(readFileSync(permPath, 'utf8'));
      assert.equal(permissionPayload.tool_name, 'AskUserQuestion');
      assert.equal(normalizeClaudeHook(permissionPayload), null);
      if (process.env.HOZO_CLAUDE_HOST_E2E_RAW_CAPTURE) writeFileSync(process.env.HOZO_CLAUDE_HOST_E2E_RAW_CAPTURE + '.permission.json', JSON.stringify(permissionPayload, null, 2));
    }
    assert.equal(all.some(e => e.kind === 'resolution' && e.resolution.capability === 'claude.permission'), false, 'PermissionRequest AskUserQuestion is never claimed by Hozo');
    assert.equal(all.some(e => e.kind === 'request_received' && e.request.sourceRef?.hookEventName === 'PermissionRequest'), false, 'PermissionRequest AskUserQuestion creates no card/request');
    // The real permission-prompt host (MCP) handles the fallback: native/host flow, not a Hozo answer.
    const mcpLog = toolsCallLog(s.mcpLogPath);
    const approveCalls = mcpLog.filter(entry => entry?.in?.method === 'tools/call' && entry.in?.params?.arguments?.tool_name === 'AskUserQuestion');
    assert.ok(approveCalls.length >= 1, 'real permission host received the unanswered AskUserQuestion fallback');
    const modelRequests = s.mock.requests.filter(r => r.body?.messages);
    const toolResults = modelRequests.flatMap(r => toolResultTexts(r.body)).join('\n');
    assert.equal(toolResults.includes('CUSTOM-HOST-E2E-NOTE'), false);
    // Real PostToolUse after host-approved no-answer must not upgrade anything.
    const postPath = join(s.dir, 'capture-post.json');
    if (existsSync(postPath)) {
      const post = JSON.parse(readFileSync(postPath, 'utf8'));
      assert.equal(post.tool_name, 'AskUserQuestion');
      assert.equal(typeof post.tool_response?.answers, 'object');
    }
    await delay(300);
    const rsAfter = resolutionsFor(s.ledgerPath, requestId);
    assert.equal(rsAfter.some(r => r.status === 'succeeded' || r.receipt?.outcome === 'tool_executed'), false, 'late/empty PostToolUse never upgrades the timed-out question');
  } finally {
    await cleanupHost(s);
  }
});
