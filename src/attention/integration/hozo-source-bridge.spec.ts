import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { readJsonlSourceFile, type GenericConfig } from '../adapters/sources/generic.js';
import { startAttentionDaemon, type AttentionDaemonHandle } from '../transport/daemon.js';
import { Ledger } from '../infrastructure/ledger.js';
import type { JudgeSnapshot, LedgerEvent } from '../core/types.js';

const SERVER = resolve('integrations', 'hozo-source-bridge', 'mcp-server.mjs');
const CLI = resolve('integrations', 'hozo-source-bridge', 'cli.mjs');

async function waitUntil<T>(check: () => T | undefined, timeoutMs = 5000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = check();
    if (value) return value;
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 25));
  }
  throw new Error('timed out waiting for source bridge daemon state');
}

type RpcResponse = { id?: number | null; result?: any; error?: { code: number; message: string } };

async function loadBridge(): Promise<any> {
  // @ts-expect-error plain JS integration package has no declaration file
  return import('../../../integrations/hozo-source-bridge/bridge.mjs');
}

test('source bridge package metadata ships both bins, the repository license and required files', () => {
  const pkg = JSON.parse(readFileSync(join('integrations', 'hozo-source-bridge', 'package.json'), 'utf8'));
  assert.equal(pkg.license, 'Apache-2.0');
  assert.deepEqual(pkg.bin, { 'hozo-source-bridge': './cli.mjs', 'hozo-source-bridge-mcp': './mcp-server.mjs' });
  for (const f of ['bridge.mjs', 'cli.mjs', 'mcp-server.mjs', 'README.md', 'LICENSE']) {
    assert.ok(pkg.files.includes(f), 'packaged file: ' + f);
    assert.equal(existsSync(join('integrations', 'hozo-source-bridge', f)), true, 'present: ' + f);
  }
});

test('source bridge: empty JSONL baseline then append is ingested by the existing generic source adapter', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-source-bridge-'));
  try {
    const file = join(dir, 'attention.jsonl');
    const bridge = await loadBridge();
    assert.deepEqual(bridge.SOURCE_FIELDS, { adapter: 'jsonl', key: 'attentionId', summary: 'summary', status: 'status' });
    const init = bridge.initBridgeFile(file);
    assert.equal(init.created, true);
    const cfg: GenericConfig = { adapter: 'jsonl', key: 'attentionId', fields: { summary: 'summary', status: 'status' } };
    const first = readJsonlSourceFile('agent-bridge', file, cfg, { items: {}, lines: {} });
    assert.equal(first.requests.length, 0, 'first poll of an empty bridge file is baseline only');
    const appended = bridge.appendAttentionRequest(file, { summary: '  Please\n review   the release window  ' });
    assert.equal(appended.event.status, 'pending');
    assert.match(appended.event.attentionId, /^bridge-/);
    assert.equal(appended.event.summary, 'Please review the release window');
    const second = readJsonlSourceFile('agent-bridge', file, cfg, first.cursor);
    assert.equal(second.requests.length, 1);
    const req = second.requests[0];
    assert.equal(req.source, 'agent-bridge');
    assert.equal(req.id, 'agent-bridge:' + appended.event.attentionId + ':pending');
    assert.equal(req.class, 'signal');
    assert.equal(req.kind, 'task');
    assert.equal(req.priority, 1);
    assert.equal(req.summary, 'Please review the release window');
    assert.deepEqual(req.sourceRef, { dispatchId: appended.event.attentionId, status: 'pending' });
    const third = readJsonlSourceFile('agent-bridge', file, cfg, second.cursor);
    assert.equal(third.requests.length, 0, 'cursor does not re-ingest the same line');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('source bridge: summary and id validation fails closed without writing', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-source-bridge-'));
  try {
    const file = join(dir, 'attention.jsonl');
    const bridge = await loadBridge();
    bridge.initBridgeFile(file);
    assert.throws(() => bridge.normalizeSummary('   '), /summary is required/);
    assert.equal(bridge.normalizeSummary('x'.repeat(400)).length, 400);
    assert.throws(() => bridge.normalizeSummary('x'.repeat(401)), /limited to 400 characters/);
    assert.throws(() => bridge.normalizeSummary(42), /summary must be a string/);
    assert.throws(() => bridge.normalizeAttentionId('../escape'), /id must be 1-80 chars/);
    assert.throws(() => bridge.appendAttentionRequest(file, { summary: 'valid', id: '../escape' }), /id must be 1-80 chars/);
    assert.equal(readFileSync(file, 'utf8'), '', 'rejected input must not append a line');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('source bridge CLI: init creates an empty file and submit appends one record without writing on failure', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-source-bridge-cli-'));
  try {
    const file = join(dir, 'attention.jsonl');
    const init = spawnSync(process.execPath, [CLI, 'init', '--file', file], { encoding: 'utf8', windowsHide: true });
    assert.equal(init.status, 0, init.stderr);
    const initJson = JSON.parse(init.stdout);
    assert.equal(initJson.ok, true);
    assert.equal(initJson.created, true);
    assert.deepEqual(initJson.configure.fields, { summary: 'summary', status: 'status' });
    assert.equal(readFileSync(file, 'utf8'), '');
    const submit = spawnSync(process.execPath, [CLI, 'submit', '--file', file, '--summary', 'CLI needs attention', '--id', 'cli-1'], { encoding: 'utf8', windowsHide: true });
    assert.equal(submit.status, 0, submit.stderr);
    const submitted = JSON.parse(submit.stdout);
    assert.equal(submitted.ok, true);
    assert.deepEqual(submitted.event, { attentionId: 'cli-1', status: 'pending', summary: 'CLI needs attention' });
    assert.equal(readFileSync(file, 'utf8').trim().split('\n').length, 1);
    const bad = spawnSync(process.execPath, [CLI, 'submit', '--file', file, '--summary', '   '], { encoding: 'utf8', windowsHide: true });
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /summary is required/);
    assert.equal(readFileSync(file, 'utf8').trim().split('\n').length, 1, 'failed submit must not append');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('source bridge CLI: init advertises the optional reply file, options round-trip, and wait returns an explicit local answer', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-source-bridge-choice-cli-'));
  try {
    const file = join(dir, 'attention.jsonl');
    const answers = join(dir, 'answers.jsonl');
    const init = spawnSync(process.execPath, [CLI, 'init', '--file', file, '--answers', answers], { encoding: 'utf8', windowsHide: true });
    assert.equal(init.status, 0, init.stderr);
    const initJson = JSON.parse(init.stdout);
    assert.equal(initJson.answers, resolve(answers));
    assert.deepEqual(initJson.configure.reply, { path: resolve(answers) });
    assert.equal(readFileSync(answers, 'utf8'), '');
    const submit = spawnSync(process.execPath, [CLI, 'submit', '--file', file, '--summary', 'Pick a release path', '--id', 'cli-choice', '--option', '采纳方案 1', '--option', '暂缓'], { encoding: 'utf8', windowsHide: true });
    assert.equal(submit.status, 0, submit.stderr);
    const submitted = JSON.parse(submit.stdout);
    assert.deepEqual(submitted.event.options, [{ id: 'o1', label: '采纳方案 1' }, { id: 'o2', label: '暂缓' }]);
    assert.match(submitted.note, /timeout is not a rejection/);
    const before = spawnSync(process.execPath, [CLI, 'wait', '--answers', answers, '--id', 'cli-choice', '--timeout', '0'], { encoding: 'utf8', windowsHide: true });
    assert.equal(before.status, 0, before.stderr);
    const beforeJson = JSON.parse(before.stdout);
    assert.equal(beforeJson.answered, false);
    assert.equal(beforeJson.answer, null);
    assert.match(beforeJson.note, /not a rejection/);
    appendFileSync(answers, JSON.stringify({ schema: 'hozo.bridgeChoice.v1', answerId: 'a1', requestId: 'agent-bridge:cli-choice:pending', source: 'agent-bridge', sourceKey: 'cli-choice', optionId: 'o1', label: '采纳方案 1', decidedAt: '2027-01-02T10:00:00.000Z' }) + '\n');
    const after = spawnSync(process.execPath, [CLI, 'wait', '--answers', answers, '--id', 'cli-choice', '--timeout', '0'], { encoding: 'utf8', windowsHide: true });
    assert.equal(after.status, 0, after.stderr);
    const afterJson = JSON.parse(after.stdout);
    assert.equal(afterJson.answered, true);
    assert.equal(afterJson.answer.optionId, 'o1');
    assert.equal(afterJson.answer.label, '采纳方案 1');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('source bridge MCP server: initialize, tools/list, submit with options, explicit-choice wait, and input fail-closed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-source-bridge-mcp-'));
  const file = join(dir, 'attention.jsonl');
  const answersFile = join(dir, 'answers.jsonl');
  const bridge = await loadBridge();
  bridge.initBridgeFile(file);
  bridge.initAnswerFile(answersFile);
  const child = spawn(process.execPath, [SERVER, '--file', file, '--answers', answersFile], {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    env: { ...process.env, HOZO_SOURCE_BRIDGE_FILE: '', HOZO_SOURCE_BRIDGE_MAX_PER_MINUTE: '1' },
  });
  let stderr = '';
  child.stderr.on('data', (d: Buffer) => { stderr += d.toString(); });
  child.stdin.on('error', () => {});
  const rl = createInterface({ input: child.stdout });
  const pending = new Map<number, (msg: RpcResponse) => void>();
  let nextId = 0;
  rl.on('line', (line: string) => {
    let msg: RpcResponse;
    try { msg = JSON.parse(line) as RpcResponse; } catch { return; }
    if (typeof msg.id === 'number' && pending.has(msg.id)) {
      const resolvePending = pending.get(msg.id)!;
      pending.delete(msg.id);
      resolvePending(msg);
    }
  });
  const request = (method: string, params?: unknown): Promise<RpcResponse> => new Promise((resolveRequest, rejectRequest) => {
    const id = ++nextId;
    const timer = setTimeout(() => {
      pending.delete(id);
      rejectRequest(new Error('MCP request timed out: ' + method + ' stderr=' + stderr.slice(-500)));
    }, 10000);
    pending.set(id, (msg) => { clearTimeout(timer); resolveRequest(msg); });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) }) + '\n');
  });
  try {
    const init = await request('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'hozo-test', version: '1.0.0' } });
    assert.equal(init.error, undefined);
    assert.equal(init.result.protocolVersion, '2024-11-05');
    assert.equal(init.result.serverInfo.name, 'hozo-source-bridge');
    assert.deepEqual(init.result.capabilities, { tools: {} });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    const listed = await request('tools/list', {});
    assert.equal(listed.error, undefined);
    assert.equal(listed.result.tools.length, 2);
    const tool = listed.result.tools[0];
    assert.equal(tool.name, 'hozo_request_attention');
    assert.equal(tool.inputSchema.additionalProperties, false);
    assert.deepEqual(tool.inputSchema.required, ['summary']);
    assert.equal(tool.inputSchema.properties.summary.maxLength, 400);
    assert.equal(tool.inputSchema.properties.options.maxItems, 6);
    const waitTool = listed.result.tools[1];
    assert.equal(waitTool.name, 'hozo_wait_for_decision');
    assert.deepEqual(waitTool.inputSchema.required, ['attentionId']);
    assert.equal(waitTool.inputSchema.additionalProperties, false);
    const concurrentWait = request('tools/call', { name: 'hozo_wait_for_decision', arguments: { attentionId: 'mcp-none', timeoutSeconds: 2 } });
    const pingPromise = request('ping', {});
    const firstResponse = await Promise.race([pingPromise.then(() => 'ping'), concurrentWait.then(() => 'wait')]);
    assert.equal(firstResponse, 'ping', 'a long wait must not block other MCP requests on the same connection');
    const concurrentWaitResult = await concurrentWait;
    assert.equal(concurrentWaitResult.result.isError, undefined);
    assert.equal(JSON.parse(concurrentWaitResult.result.content[0].text).answered, false);
    const called = await request('tools/call', { name: 'hozo_request_attention', arguments: { summary: '  MCP needs\n attention for release  ', id: 'mcp-test-1', options: [{ id: 'approve', label: 'Approve' }, { label: 'Hold' }] } });
    assert.equal(called.error, undefined);
    assert.equal(called.result.isError, undefined);
    const payload = JSON.parse(called.result.content[0].text);
    assert.equal(payload.submitted, true);
    assert.equal(payload.eventId, 'mcp-test-1');
    assert.equal(payload.status, 'pending');
    assert.equal(payload.decision, null, 'submit-only tool must not claim a user decision');
    assert.deepEqual(payload.options, [{ id: 'approve', label: 'Approve' }, { id: 'o2', label: 'Hold' }]);
    assert.match(payload.note, /does not return a user decision/i);
    const lines = readFileSync(file, 'utf8').trim().split('\n');
    assert.equal(lines.length, 1);
    assert.deepEqual(JSON.parse(lines[0]), { attentionId: 'mcp-test-1', status: 'pending', summary: 'MCP needs attention for release', options: [{ id: 'approve', label: 'Approve' }, { id: 'o2', label: 'Hold' }] });
    const waiting = await request('tools/call', { name: 'hozo_wait_for_decision', arguments: { attentionId: 'mcp-test-1', timeoutSeconds: 0 } });
    assert.equal(waiting.error, undefined);
    assert.equal(waiting.result.isError, undefined);
    const waitingPayload = JSON.parse(waiting.result.content[0].text);
    assert.equal(waitingPayload.answered, false);
    assert.equal(waitingPayload.decision, null, 'no Owner choice means no decision');
    assert.match(waitingPayload.note, /not a rejection/i);
    appendFileSync(answersFile, JSON.stringify({ schema: bridge.ANSWER_SCHEMA, answerId: 'a1', requestId: 'agent-bridge:mcp-test-1:pending', source: 'agent-bridge', sourceKey: 'mcp-test-1', optionId: 'approve', label: 'Approve', optionSource: 'hozo.m10', description: 'Impact A', recommended: true, decidedAt: '2027-01-02T10:00:00.000Z' }) + '\n');
    const answered = await request('tools/call', { name: 'hozo_wait_for_decision', arguments: { attentionId: 'mcp-test-1', timeoutSeconds: 0 } });
    assert.equal(answered.result.isError, undefined);
    const answeredPayload = JSON.parse(answered.result.content[0].text);
    assert.equal(answeredPayload.answered, true);
    assert.equal(answeredPayload.decision.optionId, 'approve');
    assert.equal(answeredPayload.decision.label, 'Approve');
    assert.equal(answeredPayload.decision.optionSource, 'hozo.m10');
    assert.equal(answeredPayload.decision.recommended, true);
    assert.match(answeredPayload.note, /not a general approval or verified source receipt/i);
    const extra = await request('tools/call', { name: 'hozo_request_attention', arguments: { summary: 'x', autoApprove: true } });
    assert.equal(extra.error, undefined);
    assert.equal(extra.result.isError, true);
    assert.match(extra.result.content[0].text, /unexpected argument/);
    const tooLong = await request('tools/call', { name: 'hozo_request_attention', arguments: { summary: 'x'.repeat(401) } });
    assert.equal(tooLong.result.isError, true);
    assert.match(tooLong.result.content[0].text, /limited to 400 characters/);
    const unknown = await request('tools/call', { name: 'hozo_approve', arguments: {} });
    assert.equal(unknown.error?.code, -32602);
    const limited = await request('tools/call', { name: 'hozo_request_attention', arguments: { summary: 'Second valid request in the same minute' } });
    assert.equal(limited.error, undefined);
    assert.equal(limited.result.isError, true);
    assert.match(limited.result.content[0].text, /rate limit exceeded/);
    assert.match(limited.result.content[0].text, /No request was appended/);
    assert.equal(readFileSync(file, 'utf8').trim().split('\n').length, 1, 'failed/rate-limited tool calls must not append');
  } finally {
    rl.close();
    child.stdin.end();
    if (child.exitCode === null) child.kill();
    await new Promise<void>((resolveExit) => {
      if (child.exitCode !== null) { resolveExit(); return; }
      const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} resolveExit(); }, 2000);
      child.once('exit', () => { clearTimeout(timer); resolveExit(); });
    });
    rmSync(dir, { recursive: true, force: true });
  }
});

test('source bridge: a real daemon adds the source via Sources UI API, polls it, and judges a bridge-submitted request in a temp ledger', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-source-bridge-daemon-'));
  const previous = { home: process.env.HOZO_HOME, attention: process.env.HOZO_ATTENTION_DIR, config: process.env.HOZO_CONFIG };
  let daemon: AttentionDaemonHandle | undefined;
  try {
    const file = join(dir, 'attention.jsonl');
    const framePath = join(dir, 'frame.md');
    const ledgerPath = join(dir, 'ledger.jsonl');
    const sourcesPath = join(dir, 'sources.yaml');
    const cursorPath = join(dir, 'sources.json');
    const configPath = join(dir, 'hozo.config.json');
    const bridge = await loadBridge();
    bridge.initBridgeFile(file);
    writeFileSync(framePath, [
      '# frame', '', '```yaml',
      'domain: work', 'version: 1', 'status: active', 'todo: []', 'never: ["never-match"]',
      'goal:', '  - { id: g1, text: "daemon goal", doneWhen: "daemon done" }', 'outOfScope: []',
      'windows:', '  - { id: w1, start: "00:00", end: "23:59", depth: deep }', 'priorityRules: []',
      'budget: { deepPerDay: 6, glancePerDay: 20, interruptionsPerHour: 3 }',
      'policies: [P-ATTN-02, P-ATTN-03, P-ATTN-06]', 'autonomy: { level: 2 }', '```', '',
    ].join('\n'));
    writeFileSync(sourcesPath, 'version: 1\nsources: {}\n', 'utf8');
    // Isolated ready config: never called because judgeFn/prepareLlm are stubbed off in this test.
    writeFileSync(configPath, JSON.stringify({ model: { provider: 'deepseek', name: 'deepseek-flash', apiKey: 'sk-test-ready' } }), 'utf8');
    process.env.HOZO_HOME = dir;
    process.env.HOZO_ATTENTION_DIR = dir;
    process.env.HOZO_CONFIG = configPath;
    const fakeJudge: JudgeSnapshot = {
      class: 'decide', priority: 2, kind: 'decision',
      v: { disagreement: 0.5, monitor: 0.2, option: 0.2, risk: 0.2 },
      form: 'defer', rationale: 'source-bridge test judge',
    };
    daemon = await startAttentionDaemon({
      token: 't', port: 0, framePath, ledgerPath, sourcesPath, cursorPath, uiPort: 0,
      heartbeatPath: join(dir, 'daemon.json'), spoolPath: join(dir, 'retry.jsonl'),
      config: { intervalSeconds: 3600, excludeCwd: [], excludeSessionIds: [], prepareLlm: false, judgeLlm: true },
      judgeFn: async () => fakeJudge,
      tickIntervalMs: 80,
    });
    const uiUrl = daemon.ui?.url;
    assert.ok(uiUrl, 'daemon UI server is available for the Sources API');
    const html = await (await fetch(uiUrl)).text();
    const tokenMatch = /<meta name="hozo-token" content="([^"]+)">/.exec(html);
    assert.ok(tokenMatch, 'UI HTML embeds the local token meta');
    const uiToken = tokenMatch![1];
    const added = await fetch(uiUrl + 'api/sources/add', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-hozo-token': uiToken },
      body: JSON.stringify({ id: 'agent-bridge', path: file, adapter: 'jsonl', key: 'attentionId', summary: 'summary', status: 'status' }),
    });
    assert.equal(added.status, 200, 'Sources UI add API accepts the bridge source: ' + (await added.text()));
    await waitUntil(() => {
      try {
        const cursor = JSON.parse(readFileSync(cursorPath, 'utf8'));
        return cursor?.['agent-bridge']?.lines?.[file] === 0 ? true : undefined;
      } catch { return undefined; }
    });
    const appended = bridge.appendAttentionRequest(file, { summary: 'Daemon bridge needs attention', id: 'daemon-1' });
    const expectedId = 'agent-bridge:daemon-1:pending';
    const events = await waitUntil(() => {
      const all = new Ledger(ledgerPath).all();
      const received = all.some((e: any) => e.kind === 'request_received' && e.request.id === expectedId);
      const judged = all.some((e: any) => e.kind === 'judge' && e.requestId === expectedId);
      return received && judged ? all : undefined;
    });
    const received = events.find((e: any) => e.kind === 'request_received' && e.request.id === expectedId) as any;
    assert.equal(received.request.source, 'agent-bridge');
    assert.equal(received.request.summary, 'Daemon bridge needs attention');
    assert.deepEqual(received.request.sourceRef, { dispatchId: appended.event.attentionId, status: 'pending' });
    const judged = events.find((e: any) => e.kind === 'judge' && e.requestId === expectedId) as any;
    assert.equal(judged.judged.class, 'decide', 'the injected judge snapshot was used; no real model call');
    assert.ok(events.some((e: any) => e.kind === 'allocation' && e.allocation.requestIds.includes(expectedId)), 'the normal allocation path records the bridge request');
    assert.equal(events.some((e: any) => e.kind === 'resolution' || e.kind === 'resolved'), false, 'submit-only: no decision/reply is fabricated');
    let sourceEntry: any;
    for (let i = 0; i < 80; i += 1) {
      const statusRes: Response = await fetch(uiUrl + 'api/status', { headers: { 'x-hozo-token': uiToken } });
      assert.equal(statusRes.status, 200, 'GET /api/status');
      const status = await statusRes.json() as any;
      sourceEntry = Array.isArray(status.sources) ? status.sources.find((s: any) => s.id === 'agent-bridge') : undefined;
      if (sourceEntry && sourceEntry.enabled === true && typeof sourceEntry.at === 'string') break;
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 50));
    }
    assert.ok(sourceEntry, 'source added through /api/sources/add is listed by /api/status');
    assert.equal(sourceEntry.enabled, true);
    assert.equal(sourceEntry.detected, true);
    assert.equal(typeof sourceEntry.at, 'string', 'source status carries the daemon poll timestamp');
  } finally {
    if (daemon) await daemon.close();
    if (previous.home === undefined) delete process.env.HOZO_HOME; else process.env.HOZO_HOME = previous.home;
    if (previous.attention === undefined) delete process.env.HOZO_ATTENTION_DIR; else process.env.HOZO_ATTENTION_DIR = previous.attention;
    if (previous.config === undefined) delete process.env.HOZO_CONFIG; else process.env.HOZO_CONFIG = previous.config;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('source bridge + daemon: source options become due choice buttons, resolution writes the reply file, and retry is idempotent', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-source-bridge-choice-daemon-'));
  const previous = { home: process.env.HOZO_HOME, attention: process.env.HOZO_ATTENTION_DIR, config: process.env.HOZO_CONFIG };
  let daemon: AttentionDaemonHandle | undefined;
  try {
    const file = join(dir, 'attention.jsonl');
    const answersFile = join(dir, 'answers.jsonl');
    const framePath = join(dir, 'frame.md');
    const ledgerPath = join(dir, 'ledger.jsonl');
    const sourcesPath = join(dir, 'sources.yaml');
    const cursorPath = join(dir, 'sources.json');
    const configPath = join(dir, 'hozo.config.json');
    const bridge = await loadBridge();
    bridge.initBridgeFile(file);
    bridge.initAnswerFile(answersFile);
    writeFileSync(framePath, [
      '# frame', '', '```yaml',
      'domain: work', 'version: 1', 'status: active', 'todo: []', 'never: ["never-match"]',
      'goal:', '  - { id: g1, text: "daemon goal", doneWhen: "daemon done" }', 'outOfScope: []',
      'windows:', '  - { id: w1, start: "00:00", end: "23:59", depth: deep }', 'priorityRules: []',
      'budget: { deepPerDay: 6, glancePerDay: 20, interruptionsPerHour: 3 }',
      'policies: [P-ATTN-02, P-ATTN-03, P-ATTN-06]', 'autonomy: { level: 2 }', '```', '',
    ].join('\n'));
    writeFileSync(sourcesPath, 'version: 1\nsources: {}\n', 'utf8');
    writeFileSync(configPath, JSON.stringify({ model: { provider: 'deepseek', name: 'deepseek-flash', apiKey: 'sk-test-ready' } }), 'utf8');
    process.env.HOZO_HOME = dir;
    process.env.HOZO_ATTENTION_DIR = dir;
    process.env.HOZO_CONFIG = configPath;
    const fakeJudge: JudgeSnapshot = {
      class: 'decide', priority: 2, kind: 'decision',
      v: { disagreement: 0.5, monitor: 0.2, option: 0.2, risk: 0.2 },
      form: 'now', rationale: 'source-bridge choice test judge',
    };
    daemon = await startAttentionDaemon({
      token: 't', port: 0, framePath, ledgerPath, sourcesPath, cursorPath, uiPort: 0,
      heartbeatPath: join(dir, 'daemon.json'), spoolPath: join(dir, 'retry.jsonl'),
      config: { intervalSeconds: 3600, excludeCwd: [], excludeSessionIds: [], prepareLlm: false, judgeLlm: true },
      judgeFn: async () => fakeJudge,
      tickIntervalMs: 80,
    });
    const uiUrl = daemon.ui?.url;
    assert.ok(uiUrl, 'daemon UI server is available');
    const html = await (await fetch(uiUrl)).text();
    const tokenMatch = /<meta name="hozo-token" content="([^"]+)">/.exec(html);
    assert.ok(tokenMatch, 'UI HTML embeds the local token meta');
    const uiToken = tokenMatch![1];
    const headers = { 'content-type': 'application/json', 'x-hozo-token': uiToken };
    const added = await fetch(uiUrl + 'api/sources/add', {
      method: 'POST',
      headers,
      body: JSON.stringify({ id: 'agent-bridge', path: file, adapter: 'jsonl', key: 'attentionId', summary: 'summary', status: 'status', replyPath: answersFile }),
    });
    assert.equal(added.status, 200, 'Sources UI add API accepts replyPath: ' + (await added.text()));
    await waitUntil(() => {
      try {
        const cursor = JSON.parse(readFileSync(cursorPath, 'utf8'));
        return cursor?.['agent-bridge']?.lines?.[file] === 0 ? true : undefined;
      } catch { return undefined; }
    });
    bridge.appendAttentionRequest(file, {
      summary: 'Choose the release path',
      id: 'choice-e2e',
      options: [{ id: 'adopt', label: '采纳方案 1' }, { id: 'hold', label: '暂缓' }],
    });
    const expectedId = 'agent-bridge:choice-e2e:pending';
    const events = await waitUntil(() => {
      const all = new Ledger(ledgerPath).all();
      const received = all.some((e: any) => e.kind === 'request_received' && e.request.id === expectedId);
      const allocated = all.some((e: any) => e.kind === 'allocation' && e.allocation.requestIds.includes(expectedId));
      return received && allocated ? all : undefined;
    });
    const received = events.find((e: any) => e.kind === 'request_received' && e.request.id === expectedId) as any;
    assert.deepEqual(received.request.options, [{ id: 'adopt', label: '采纳方案 1' }, { id: 'hold', label: '暂缓' }]);
    assert.equal(received.request.noMerge, true);
    let item: any;
    for (let i = 0; i < 100; i += 1) {
      const inboxRes: Response = await fetch(uiUrl + 'api/inbox', { headers: { 'x-hozo-token': uiToken } });
      assert.equal(inboxRes.status, 200, 'GET /api/inbox');
      const inbox = await inboxRes.json() as any;
      item = inbox.surface.groups.flatMap((g: any) => g.items).find((it: any) => it.id === expectedId);
      if (item && item.pendingAction) break;
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 50));
    }
    assert.ok(item, 'surfaced item visible');
    assert.equal(item.deliveryState?.due, true, 'choice buttons only appear on a due item');
    assert.equal(item.pendingAction?.capability, 'bridge.choice');
    assert.deepEqual(item.pendingAction.options.map((o: any) => o.verb), ['adopt', 'hold']);
    const resolved = await fetch(uiUrl + 'api/resolution', {
      method: 'POST', headers, body: JSON.stringify({ requestId: expectedId, verb: 'adopt' }),
    });
    const resolvedText = await resolved.text();
    assert.equal(resolved.status, 200, 'resolution accepted: ' + resolvedText);
    const resolvedBody = JSON.parse(resolvedText) as any;
    assert.equal(resolvedBody.ok, true);
    assert.equal(resolvedBody.capability, 'bridge.choice');
    assert.equal(resolvedBody.written, true);
    const answers = readFileSync(answersFile, 'utf8').trim().split(/\r?\n/).map((line) => JSON.parse(line));
    assert.equal(answers.length, 1);
    assert.equal(answers[0].requestId, expectedId);
    assert.equal(answers[0].sourceKey, 'choice-e2e');
    assert.equal(answers[0].optionId, 'adopt');
    assert.equal(answers[0].label, '采纳方案 1');
    assert.equal(answers[0].schema, bridge.ANSWER_SCHEMA);
    const ledger = new Ledger(ledgerPath).all();
    const resolutions = ledger.filter((e): e is Extract<LedgerEvent, { kind: 'resolution' }> => e.kind === 'resolution' && e.resolution.requestId === expectedId);
    assert.equal(resolutions.length, 1);
    assert.equal(resolutions[0].resolution.capability, 'bridge.choice');
    assert.equal(resolutions[0].resolution.status, 'submitted');
    assert.equal(resolutions[0].resolution.receipt, undefined, 'no source receipt is fabricated');
    assert.equal(ledger.filter((e: any) => e.kind === 'acted' && e.requestId === expectedId).length, 1);
    assert.equal(ledger.filter((e: any) => e.kind === 'delivery' && e.requestId === expectedId).length, 1, 'the local choice records one delivery through the normal budget gate');
    const inboxAfter = await (await fetch(uiUrl + 'api/inbox', { headers: { 'x-hozo-token': uiToken } })).json() as any;
    const closed = inboxAfter.surface.groups.flatMap((g: any) => g.items).find((it: any) => it.id === expectedId);
    assert.ok(closed, 'answered item remains visible as a closed record');
    assert.equal(closed.pendingAction, undefined, 'choice buttons disappear after the explicit answer');
    const retried = await fetch(uiUrl + 'api/resolution', {
      method: 'POST', headers, body: JSON.stringify({ requestId: expectedId, verb: 'adopt' }),
    });
    assert.equal(retried.status, 200);
    const retriedBody = await retried.json() as any;
    assert.equal(retriedBody.ok, true);
    assert.equal(retriedBody.idempotent, true);
    assert.equal(readFileSync(answersFile, 'utf8').trim().split(/\r?\n/).length, 1, 'retry does not duplicate the answer');
    assert.equal(new Ledger(ledgerPath).all().filter((e: any) => e.kind === 'resolution' && e.resolution.requestId === expectedId).length, 1);
    const status = await (await fetch(uiUrl + 'api/status', { headers: { 'x-hozo-token': uiToken } })).json() as any;
    assert.equal(status.sources.find((s: any) => s.id === 'agent-bridge')?.replyChannel, true);
    assert.equal(readFileSync(file, 'utf8').trim().split(/\r?\n/).length, 1, 'the source read file stays untouched');
  } finally {
    if (daemon) await daemon.close();
    if (previous.home === undefined) delete process.env.HOZO_HOME; else process.env.HOZO_HOME = previous.home;
    if (previous.attention === undefined) delete process.env.HOZO_ATTENTION_DIR; else process.env.HOZO_ATTENTION_DIR = previous.attention;
    if (previous.config === undefined) delete process.env.HOZO_CONFIG; else process.env.HOZO_CONFIG = previous.config;
    rmSync(dir, { recursive: true, force: true });
  }
});
