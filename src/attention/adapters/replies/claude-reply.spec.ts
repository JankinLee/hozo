import { useReadyTestModel } from '../../test-ready-model.js';
useReadyTestModel();
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Ledger } from '../../infrastructure/ledger.js';
import { loadFrame } from '../../application/frame.js';
import { ingestRequest } from '../../application/ingest.js';
import { normalizeClaudeHook } from '../integrations/claude.js';
import { startAttentionDaemon } from '../../transport/daemon.js';
import {
  CLAUDE_REPLY_MAX_CHARS,
  CLAUDE_REPLY_TIMEOUT_MS,
  claudeReplyView,
  finishClaudeReply,
  isClaudeReplyableRequest,
  isRetryableClaudeReply,
  latestClaudeRepliesById,
  markClaudeReplyRunning,
  reconcileClaudeRepliesOnRestart,
  requestClaudeReply,
  sweepClaudeReplyTimeouts,
} from './claude-reply.js';
import { claudeReplyArgs, claudeVersionAtLeast, createClaudeReplyRunner, parseClaudeStreamLine, parseClaudeVersion } from './claude-reply-runner.js';
import type { AttentionRequest, ClaudeReplyRecord, LedgerEvent } from '../../core/types.js';

const S1 = '11111111-1111-4111-8111-111111111111';
const S2 = '22222222-2222-4222-8222-222222222222';
const S3 = '33333333-3333-4333-8333-333333333333';
const FRAME = [
  '# frame', '', '```yaml',
  'domain: work', 'version: 1', 'status: active', 'todo: []',
  'never: ["never-match"]',
  'goal:', '  - { id: g1, text: "claude replies", doneWhen: "ok" }',
  'outOfScope: []',
  'windows:', '  - { id: w1, start: "00:00", end: "23:59", depth: deep, days: [all] }',
  'priorityRules: []',
  'budget: { deepPerDay: 50, glancePerDay: 50, interruptionsPerHour: 50 }',
  '```', '',
].join('\n');
const config = { intervalSeconds: 3600, excludeCwd: [], excludeSessionIds: [], prepareLlm: false, judgeLlm: false };
const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

async function waitFor<T>(fn: () => T | Promise<T>, what: string, timeoutMs = 3000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > deadline) throw new Error('timeout waiting for ' + what);
    await delay(5);
  }
}

function stopPayload(dir: string, sessionId: string, promptId = 'p1', text = 'Claude finished', overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { hook_event_name: 'Stop', session_id: sessionId, cwd: dir, prompt_id: promptId, last_assistant_message: text, ...overrides };
}

function appendRequest(ledger: Ledger, request: AttentionRequest): void {
  ledger.append({ kind: 'request_received', at: new Date().toISOString(), request });
}

function latest(ledger: Ledger, replyId: string): ClaudeReplyRecord {
  const record = latestClaudeRepliesById(ledger.all()).get(replyId);
  assert.ok(record, 'reply record exists');
  return record;
}

class FakeChild extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  stdinText = '';
  killed = false;
  constructor() {
    super();
    this.stdin.on('data', (chunk: Buffer | string) => { this.stdinText += chunk.toString(); });
  }
  kill(): boolean { this.killed = true; return true; }
}

type LiveMode = 'no' | 'yes' | 'throw';

function makeRunnerRig(ledgerPath: string, opts: { live?: LiveMode; timeoutMs?: number; version?: string | 'throw'; maxLineChars?: number } = {}) {
  const spawnCalls: Array<{ exe: string; args: string[]; options: any; child: FakeChild }> = [];
  const liveCalls: any[] = [];
  let live: LiveMode = opts.live ?? 'no';
  let version: string | 'throw' = opts.version ?? '2.1.283';
  const runner = createClaudeReplyRunner({
    ledgerPath,
    claudeExe: 'fake-claude.exe',
    timeoutMs: opts.timeoutMs ?? 2000,
    liveCheckTimeoutMs: 50,
    versionCheckTimeoutMs: 50,
    maxLineChars: opts.maxLineChars,
    versionCheck: async () => {
      if (version === 'throw') throw new Error('claude --version failed');
      return version;
    },
    checkLive: async (ctx) => {
      liveCalls.push(ctx);
      if (live === 'throw') throw new Error('agents lookup failed');
      return { live: live === 'yes' };
    },
    spawnFn: (exe, args, options) => {
      const child = new FakeChild();
      spawnCalls.push({ exe, args, options, child });
      return child as any;
    },
  });
  return { runner, spawnCalls, liveCalls, setLive: (mode: LiveMode) => { live = mode; }, setVersion: (v: string | 'throw') => { version = v; } };
}

function feed(child: FakeChild, messages: unknown[], code: number | null = 0): void {
  for (const message of messages) child.stdout.write(JSON.stringify(message) + '\n');
  child.stdout.end();
  child.stderr.end();
  child.emit('close', code, null);
}

function sampleInit(sessionId = S1): Record<string, unknown> {
  return { type: 'system', subtype: 'init', session_id: sessionId, uuid: 'init-uuid', cwd: '/', model: 'x' };
}

function sampleResult(sessionId = S1, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { type: 'result', subtype: 'success', is_error: false, result: 'all good', session_id: sessionId, permission_denials: [], ...extra };
}

test('R16 pure state machine: Stop-only eligibility, immutable text/idempotency, one active per session/item, terminal transitions', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-claude-reply-pure-'));
  const ledger = new Ledger(join(dir, 'ledger.jsonl'));
  const req = normalizeClaudeHook(stopPayload(dir, S1, 'p1', 'first answer'))!;
  assert.ok(req);
  appendRequest(ledger, req);
  assert.equal(isClaudeReplyableRequest(req), true, 'Claude Stop with UUID session + cwd is replyable');

  const sub = normalizeClaudeHook(stopPayload(dir, S1, 'p1', 'sub', { hook_event_name: 'SubagentStop' }))!;
  assert.equal(isClaudeReplyableRequest(sub), false, 'SubagentStop is never replyable (its session_id is the parent)');
  const perm = normalizeClaudeHook({ hook_event_name: 'PermissionRequest', session_id: S1, cwd: dir, tool_name: 'Bash', tool_input: { command: 'ls' } })!;
  assert.equal(isClaudeReplyableRequest(perm), false, 'PermissionRequest is an approval, not a reply target');
  const note = normalizeClaudeHook({ hook_event_name: 'Notification', session_id: S1, cwd: dir, message: 'x' })!;
  assert.equal(isClaudeReplyableRequest(note), false);
  const fail = normalizeClaudeHook({ hook_event_name: 'StopFailure', session_id: S1, cwd: dir, error: 'x' })!;
  assert.equal(isClaudeReplyableRequest(fail), false);
  const interrupt = normalizeClaudeHook({ hook_event_name: 'Interrupt', session_id: S1, cwd: dir })!;
  assert.equal(isClaudeReplyableRequest(interrupt), false);
  assert.equal(isClaudeReplyableRequest({ ...req, source: 'dsh' }), false);
  assert.equal(isClaudeReplyableRequest({ ...sub, sourceRef: { ...sub.sourceRef, origin: 'transcript-end-turn' } }), false, 'SubagentStop cannot sneak in through transcript origin');
  assert.equal(isClaudeReplyableRequest({ ...req, sourceRef: { ...req.sourceRef, sessionId: 's1' } }), false, 'non-UUID session is rejected');
  assert.equal(isClaudeReplyableRequest({ ...req, sourceRef: { ...req.sourceRef, cwd: 'relative/dir' } }), false, 'relative cwd is rejected');
  const transcript = { ...req, sourceRef: { sessionId: S1, cwd: dir, promptId: '', origin: 'transcript-end-turn' } };
  assert.equal(isClaudeReplyableRequest(transcript), true, 'readClaude transcript end_turn with cwd is replyable');

  assert.equal(requestClaudeReply(ledger, { itemId: 'missing', text: 'hi' }).status, 404);
  assert.equal(requestClaudeReply(ledger, { itemId: req.id, text: '   ' }).status, 400);
  assert.equal(requestClaudeReply(ledger, { itemId: req.id, text: 'x'.repeat(CLAUDE_REPLY_MAX_CHARS + 1) }).status, 400);
  assert.equal(requestClaudeReply(ledger, { itemId: req.id, sessionId: S2, text: 'hi' }).status, 400);
  assert.equal(requestClaudeReply(ledger, { itemId: req.id, text: '/status' }).status, 400);
  assert.equal(requestClaudeReply(ledger, { itemId: req.id, text: '!dir' }).status, 400);
  const missingCwdReq = normalizeClaudeHook(stopPayload('Z:/no-such-hozo-dir-' + Date.now(), S1))!;
  appendRequest(ledger, missingCwdReq);
  assert.equal(requestClaudeReply(ledger, { itemId: missingCwdReq.id, text: 'hi' }).status, 400, 'non-existing cwd is rejected');

  const first = requestClaudeReply(ledger, { itemId: req.id, sessionId: S1, text: '  please continue  ' });
  assert.equal(first.ok, true);
  const replyId = first.reply!.replyId;
  assert.equal(first.reply!.state, 'submitting');
  assert.equal(first.reply!.text, 'please continue');
  assert.equal(first.reply!.sessionId, S1);
  assert.equal(first.reply!.cwd, dir);
  assert.equal(first.reply!.itemId, req.id);
  assert.match(replyId, /^[0-9a-f-]{36}$/);

  const dup = requestClaudeReply(ledger, { itemId: req.id, sessionId: S1, text: 'please continue' });
  assert.equal(dup.ok, true);
  assert.equal(dup.idempotent, true);
  assert.equal(dup.reply!.replyId, replyId);
  assert.equal(requestClaudeReply(ledger, { itemId: req.id, text: 'different text' }).status, 409, 'active item cannot be changed');

  const req2 = normalizeClaudeHook(stopPayload(dir, S1, 'p2', 'second answer'))!;
  appendRequest(ledger, req2);
  assert.equal(requestClaudeReply(ledger, { itemId: req2.id, text: 'other' }).status, 409, 'one active reply per session, even for another item');

  const req3 = normalizeClaudeHook(stopPayload(dir, S2, 'p1', 'other session'))!;
  appendRequest(ledger, req3);
  const otherSession = requestClaudeReply(ledger, { itemId: req3.id, text: 'go' });
  assert.equal(otherSession.ok, true, 'a different session can reply concurrently');

  const running = markClaudeReplyRunning(ledger, replyId, new Date('2026-12-18T00:00:01.000Z'));
  assert.equal(running?.state, 'running');
  assert.equal(running?.startedAt, '2026-12-18T00:00:01.000Z');
  assert.equal(markClaudeReplyRunning(ledger, replyId), undefined, 'second running transition is inert');
  const done = finishClaudeReply(ledger, replyId, {
    state: 'succeeded', exitCode: 0, resultSubtype: 'success', isError: false, resultSummary: 'all good',
    permissionDenials: 0, actualSessionId: S1,
  }, new Date('2026-12-18T00:00:02.000Z'));
  assert.equal(done?.state, 'succeeded');
  assert.equal(done?.finishedAt, '2026-12-18T00:00:02.000Z');
  assert.equal(done?.isError, false);
  assert.equal(done?.actualSessionId, S1);
  assert.equal(finishClaudeReply(ledger, replyId, { state: 'failed', errorCode: 'late' }), undefined, 'terminal state cannot be overwritten');
  assert.equal(latest(ledger, replyId).state, 'succeeded');
  assert.equal(requestClaudeReply(ledger, { itemId: req.id, text: 'please continue' }).idempotent, true, 'same text replays terminal record');
  assert.equal(requestClaudeReply(ledger, { itemId: req.id, text: 'please continue', replyId }).idempotent, true);
  assert.equal(requestClaudeReply(ledger, { itemId: req.id, text: 'edited text', replyId }).status, 409, 'text is immutable for the same replyId');
  assert.equal(requestClaudeReply(ledger, { itemId: req.id, text: 'edited text' }).status, 409, 'a finished item does not accept different text');
  assert.equal(requestClaudeReply(ledger, { itemId: req2.id, text: 'other' }).ok, true, 'after the first reply is terminal, another item of the same session may be submitted');
});

test('R16 timeouts/restart are unconfirmed and never auto-retried; safe pre-spawn failures retry only by same replyId', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-claude-reply-state-'));
  const ledger = new Ledger(join(dir, 'ledger.jsonl'));
  const t0 = new Date('2026-12-18T00:00:00.000Z');
  const t0ms = t0.getTime();

  const reqA = normalizeClaudeHook(stopPayload(dir, S1, 'p1', 'a'))!;
  appendRequest(ledger, reqA);
  const a = requestClaudeReply(ledger, { itemId: reqA.id, text: 'go' }, t0).reply!;
  finishClaudeReply(ledger, a.replyId, { state: 'failed', errorCode: 'session_active', error: 'still live' }, new Date(t0ms + 1));
  assert.equal(isRetryableClaudeReply(latest(ledger, a.replyId)), true);
  const retried = requestClaudeReply(ledger, { itemId: reqA.id, text: 'go', replyId: a.replyId }, new Date(t0ms + 2));
  assert.equal(retried.ok, true);
  assert.equal(retried.retry, true);
  assert.equal(retried.reply!.state, 'submitting');
  assert.equal(latest(ledger, a.replyId).state, 'submitting');
  markClaudeReplyRunning(ledger, a.replyId, new Date(t0ms + 3));
  finishClaudeReply(ledger, a.replyId, { state: 'failed', errorCode: 'result_error', error: 'bad result' }, new Date(t0ms + 4));
  assert.equal(isRetryableClaudeReply(latest(ledger, a.replyId)), false);
  assert.equal(requestClaudeReply(ledger, { itemId: reqA.id, text: 'go', replyId: a.replyId }, new Date(t0ms + 5)).status, 409, 'post-spawn failure is not retryable');
  const sameAfterFail = requestClaudeReply(ledger, { itemId: reqA.id, text: 'go' }, new Date(t0ms + 5));
  assert.equal(sameAfterFail.ok, true);
  assert.equal(sameAfterFail.idempotent, true);
  assert.equal(sameAfterFail.reply!.state, 'failed', 'same text never resets a failed record without explicit retry');
  assert.equal(sameAfterFail.reply!.replyId, a.replyId);

  const reqB = normalizeClaudeHook(stopPayload(dir, S2, 'p1', 'b'))!;
  appendRequest(ledger, reqB);
  const b = requestClaudeReply(ledger, { itemId: reqB.id, text: 'go' }, t0).reply!;
  markClaudeReplyRunning(ledger, b.replyId, new Date(t0ms + 1));
  const bView = claudeReplyView(latest(ledger, b.replyId), t0ms + 1 + CLAUDE_REPLY_TIMEOUT_MS + 1);
  assert.equal(bView.state, 'unconfirmed');
  assert.equal(sweepClaudeReplyTimeouts(ledger, t0ms + 1 + CLAUDE_REPLY_TIMEOUT_MS + 1), 1);
  assert.equal(latest(ledger, b.replyId).state, 'unconfirmed');
  assert.equal(latest(ledger, b.replyId).errorCode, 'timeout');
  assert.equal(requestClaudeReply(ledger, { itemId: reqB.id, text: 'go', replyId: b.replyId }).status, 409, 'timeout is not retryable');
  const afterTimeoutNoId = requestClaudeReply(ledger, { itemId: reqB.id, text: 'go' });
  assert.equal(afterTimeoutNoId.idempotent, true);
  assert.equal(afterTimeoutNoId.reply!.state, 'unconfirmed');
  assert.equal(latest(ledger, b.replyId).state, 'unconfirmed');

  const reqC = normalizeClaudeHook(stopPayload(dir, S3, 'p1', 'c'))!;
  appendRequest(ledger, reqC);
  const c = requestClaudeReply(ledger, { itemId: reqC.id, text: 'go' }, t0).reply!;
  markClaudeReplyRunning(ledger, c.replyId, new Date(t0ms + 1));
  assert.equal(reconcileClaudeRepliesOnRestart(ledger, new Date(t0ms + 9)), 1);
  assert.equal(latest(ledger, c.replyId).state, 'unconfirmed');
  assert.equal(latest(ledger, c.replyId).errorCode, 'daemon_restart');
  assert.equal(requestClaudeReply(ledger, { itemId: reqC.id, text: 'go', replyId: c.replyId }).status, 409, 'restart-orphaned reply is not retryable');
});

test('R16 runner: exact argv, stdin text, cwd, windowsHide/shell false; init+result matching target succeeds', async () => {
  const args = claudeReplyArgs(S1);
  assert.deepEqual(args, ['--resume', S1, '-p', '--output-format', 'stream-json', '--verbose', '--permission-mode', 'manual', '--permission-prompts', 'none']);
  for (const forbidden of ['--fork-session', '--bg', '--bg=', '--dangerously-skip-permissions', '--dangerously-allow']) assert.equal(args.includes(forbidden), false);
  assert.equal(parseClaudeStreamLine(JSON.stringify(sampleInit(S1)))?.init, S1);
  assert.deepEqual(parseClaudeStreamLine(JSON.stringify(sampleResult(S1)))?.result, sampleResult(S1));
  assert.equal(parseClaudeStreamLine('not-json'), undefined, 'non-JSON lines are ignored like HarnessOS parseEvents');
  assert.equal(parseClaudeStreamLine(JSON.stringify({ type: 'assistant', message: {} })), undefined);
  assert.equal(parseClaudeVersion('2.1.283 (Claude Code)'), '2.1.283');
  assert.equal(claudeVersionAtLeast('2.1.259'), true);
  assert.equal(claudeVersionAtLeast('2.1.258'), false);
  assert.equal(claudeVersionAtLeast('2.2.0'), true);

  const dir = mkdtempSync(join(tmpdir(), 'hozo-claude-reply-runner-'));
  const ledger = new Ledger(join(dir, 'ledger.jsonl'));
  const req = normalizeClaudeHook(stopPayload(dir, S1))!;
  appendRequest(ledger, req);
  const created = requestClaudeReply(ledger, { itemId: req.id, text: 'please continue' }).reply!;
  const rig = makeRunnerRig(ledger.filePath);
  try {
    const startPromise = rig.runner.start(created.replyId);
    await waitFor(() => rig.spawnCalls.length === 1, 'runner spawn call');
    const call = rig.spawnCalls[0];
    assert.deepEqual(call.args, args);
    assert.equal(call.exe, 'fake-claude.exe');
    assert.equal(call.options.cwd, dir);
    assert.equal(call.options.shell, false);
    assert.equal(call.options.windowsHide, true);
    assert.deepEqual(call.options.stdio, ['pipe', 'pipe', 'pipe']);
    assert.equal(call.child.stdinText, 'please continue');
    assert.equal(rig.liveCalls.length, 1);
    assert.equal(rig.liveCalls[0].sessionId, S1);
    assert.equal(rig.liveCalls[0].cwd, dir);
    await waitFor(() => latest(ledger, created.replyId).state === 'running', 'running state');
    feed(call.child, [sampleInit(S1), sampleResult(S1, { result: 'final text', permission_denials: [{}] })], 0);
    await startPromise;
    await waitFor(() => latest(ledger, created.replyId).state === 'succeeded', 'succeeded state');
    const cur = latest(ledger, created.replyId);
    assert.equal(cur.exitCode, 0);
    assert.equal(cur.resultSubtype, 'success');
    assert.equal(cur.isError, false);
    assert.equal(cur.actualSessionId, S1);
    assert.equal(cur.resultSummary, 'final text');
    assert.equal(cur.permissionDenials, 1);
    assert.ok(cur.initAt && cur.startedAt && cur.finishedAt);
    assert.equal(rig.spawnCalls.length, 1, 'no auto retry on success');
  } finally {
    await rig.runner.close();
  }
});

test('R16 runner refuses live session before spawn; explicit same-replyId retry works after exit; live-check error is retryable', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-claude-reply-live-'));
  const ledger = new Ledger(join(dir, 'ledger.jsonl'));
  const req = normalizeClaudeHook(stopPayload(dir, S1))!;
  appendRequest(ledger, req);
  const created = requestClaudeReply(ledger, { itemId: req.id, text: 'go' }).reply!;
  const rig = makeRunnerRig(ledger.filePath, { live: 'yes' });
  try {
    await rig.runner.start(created.replyId);
    await waitFor(() => latest(ledger, created.replyId).state === 'failed', 'session_active failure');
    assert.equal(latest(ledger, created.replyId).errorCode, 'session_active');
    assert.equal(isRetryableClaudeReply(latest(ledger, created.replyId)), true);
    assert.equal(rig.spawnCalls.length, 0, 'live Claude session must not be spawned');
    assert.equal(requestClaudeReply(ledger, { itemId: req.id, text: 'go' }).idempotent, true);
    assert.equal(latest(ledger, created.replyId).state, 'failed');

    rig.setLive('no');
    const retry = requestClaudeReply(ledger, { itemId: req.id, text: 'go', replyId: created.replyId });
    assert.equal(retry.ok, true);
    assert.equal(retry.retry, true);
    assert.equal(retry.reply!.state, 'submitting');
    await rig.runner.start(created.replyId);
    await waitFor(() => rig.spawnCalls.length === 1, 'spawn after explicit retry');
    feed(rig.spawnCalls[0].child, [sampleInit(S1), sampleResult(S1)], 0);
    await waitFor(() => latest(ledger, created.replyId).state === 'succeeded', 'succeeded after retry');
    await delay(20);
    assert.equal(rig.spawnCalls.length, 1, 'never auto-retries after success');
  } finally {
    await rig.runner.close();
  }

  const dir2 = mkdtempSync(join(tmpdir(), 'hozo-claude-reply-livebad-'));
  const ledger2 = new Ledger(join(dir2, 'ledger.jsonl'));
  const req2 = normalizeClaudeHook(stopPayload(dir2, S2))!;
  appendRequest(ledger2, req2);
  const created2 = requestClaudeReply(ledger2, { itemId: req2.id, text: 'go' }).reply!;
  const rig2 = makeRunnerRig(ledger2.filePath, { live: 'throw' });
  try {
    await rig2.runner.start(created2.replyId);
    await waitFor(() => latest(ledger2, created2.replyId).state === 'failed', 'live_check_failed');
    assert.equal(latest(ledger2, created2.replyId).errorCode, 'live_check_failed');
    assert.equal(isRetryableClaudeReply(latest(ledger2, created2.replyId)), true);
    assert.equal(rig2.spawnCalls.length, 0, 'failed live check fails closed');
  } finally {
    await rig2.runner.close();
  }
});

test('R16 runner result classification: mismatch/result error/nonzero fail; EOF without result and timeout are unconfirmed', async () => {
  async function run(messages: unknown[], code: number | null, opts: { timeoutMs?: number; extraWait?: number } = {}) {
    const dir = mkdtempSync(join(tmpdir(), 'hozo-claude-reply-classify-'));
    const ledger = new Ledger(join(dir, 'ledger.jsonl'));
    const req = normalizeClaudeHook(stopPayload(dir, S1))!;
    appendRequest(ledger, req);
    const created = requestClaudeReply(ledger, { itemId: req.id, text: 'go' }).reply!;
    const rig = makeRunnerRig(ledger.filePath, { timeoutMs: opts.timeoutMs ?? 2000 });
    try {
      await rig.runner.start(created.replyId);
      await waitFor(() => rig.spawnCalls.length === 1, 'spawn for classify');
      if (opts.timeoutMs) {
        await waitFor(() => latest(ledger, created.replyId).state === 'unconfirmed', 'runner timeout');
        return { record: latest(ledger, created.replyId), child: rig.spawnCalls[0].child, spawnCount: rig.spawnCalls.length, ledger };
      }
      feed(rig.spawnCalls[0].child, messages, code);
      await waitFor(() => !['submitting', 'running'].includes(latest(ledger, created.replyId).state), 'terminal state');
      return { record: latest(ledger, created.replyId), child: rig.spawnCalls[0].child, spawnCount: rig.spawnCalls.length, ledger };
    } finally {
      await rig.runner.close();
    }
  }

  let r = await run([sampleInit(S2), sampleResult(S1)], 0);
  assert.equal(r.record.state, 'failed');
  assert.equal(r.record.errorCode, 'session_id_mismatch');
  assert.equal(r.record.actualSessionId, S2, 'actualSessionId keeps the init-observed id on mismatch');
  assert.equal(r.record.initSessionId, S2);
  assert.equal(r.record.resultSessionId, S1, 'result session id is preserved separately for audit');

  r = await run([sampleInit(S1), sampleResult(S1, { is_error: true, result: 'oops' })], 0);
  assert.equal(r.record.state, 'failed');
  assert.equal(r.record.errorCode, 'result_error');
  assert.equal(r.record.isError, true);
  assert.equal(r.record.resultSummary, 'oops');

  r = await run([sampleInit(S1), sampleResult(S1)], 3);
  assert.equal(r.record.state, 'failed');
  assert.equal(r.record.errorCode, 'exit_nonzero');
  assert.equal(r.record.exitCode, 3);

  r = await run([sampleInit(S1)], 0);
  assert.equal(r.record.state, 'unconfirmed');
  assert.equal(r.record.errorCode, 'no_result');

  r = await run([], 1);
  assert.equal(r.record.state, 'failed');
  assert.equal(r.record.errorCode, 'startup_failed');

  r = await run([sampleResult(S1)], 0);
  assert.equal(r.record.state, 'failed');
  assert.equal(r.record.errorCode, 'init_missing', 'success requires both init and result');

  r = await run([], 0, { timeoutMs: 25 });
  assert.equal(r.record.state, 'unconfirmed');
  assert.equal(r.record.errorCode, 'timeout');
  assert.equal(r.child.killed, true);
  r.child.emit('close', 0, null); // late close must not overwrite timeout
  assert.equal(r.record.state, 'unconfirmed');
});


test('R16 runner CLI version gate: old/missing CLI fails before live check/spawn; updating and retrying same replyId succeeds', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-claude-reply-version-'));
  const ledger = new Ledger(join(dir, 'ledger.jsonl'));
  const req = normalizeClaudeHook(stopPayload(dir, S1))!;
  appendRequest(ledger, req);
  const created = requestClaudeReply(ledger, { itemId: req.id, text: 'go' }).reply!;
  const rig = makeRunnerRig(ledger.filePath, { version: '2.1.258' });
  try {
    await rig.runner.start(created.replyId);
    await waitFor(() => latest(ledger, created.replyId).state === 'failed', 'old version failure');
    assert.equal(latest(ledger, created.replyId).errorCode, 'claude_version_unsupported');
    assert.equal(isRetryableClaudeReply(latest(ledger, created.replyId)), true);
    assert.equal(rig.liveCalls.length, 0, 'version gate runs before the live check');
    assert.equal(rig.spawnCalls.length, 0, 'old CLI is never spawned');
    rig.setVersion('2.1.259');
    const retry = requestClaudeReply(ledger, { itemId: req.id, text: 'go', replyId: created.replyId });
    assert.equal(retry.ok, true);
    assert.equal(retry.retry, true);
    await rig.runner.start(created.replyId);
    await waitFor(() => rig.spawnCalls.length === 1, 'spawn after version update');
    feed(rig.spawnCalls[0].child, [sampleInit(S1), sampleResult(S1)], 0);
    await waitFor(() => latest(ledger, created.replyId).state === 'succeeded', 'succeeded after version update');
  } finally {
    await rig.runner.close();
  }

  const dir2 = mkdtempSync(join(tmpdir(), 'hozo-claude-reply-version-bad-'));
  const ledger2 = new Ledger(join(dir2, 'ledger.jsonl'));
  const req2 = normalizeClaudeHook(stopPayload(dir2, S2))!;
  appendRequest(ledger2, req2);
  const created2 = requestClaudeReply(ledger2, { itemId: req2.id, text: 'go' }).reply!;
  const rig2 = makeRunnerRig(ledger2.filePath, { version: 'throw' });
  try {
    await rig2.runner.start(created2.replyId);
    await waitFor(() => latest(ledger2, created2.replyId).state === 'failed', 'version check failure');
    assert.equal(latest(ledger2, created2.replyId).errorCode, 'claude_unavailable');
    assert.equal(isRetryableClaudeReply(latest(ledger2, created2.replyId)), true);
    assert.equal(rig2.spawnCalls.length, 0);
  } finally {
    await rig2.runner.close();
  }
});

test('R16 runner caps oversized stdout lines without losing the following init/result', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-claude-reply-linecap-'));
  const ledger = new Ledger(join(dir, 'ledger.jsonl'));
  const req = normalizeClaudeHook(stopPayload(dir, S1))!;
  appendRequest(ledger, req);
  const created = requestClaudeReply(ledger, { itemId: req.id, text: 'go' }).reply!;
  const rig = makeRunnerRig(ledger.filePath, { maxLineChars: 256 });
  try {
    await rig.runner.start(created.replyId);
    await waitFor(() => rig.spawnCalls.length === 1, 'spawn for line cap');
    const child = rig.spawnCalls[0].child;
    const huge = JSON.stringify({ type: 'assistant', message: { content: 'x'.repeat(4000) } });
    // First chunk has no newline and exceeds the cap; the handler must drain it, not buffer or JSON.parse it.
    child.stdout.write(huge.slice(0, 500));
    await delay(1);
    child.stdout.write(huge.slice(500) + '\n' + JSON.stringify(sampleInit(S1)) + '\n' + JSON.stringify(sampleResult(S1)) + '\n');
    child.stdout.end();
    child.stderr.end();
    child.emit('close', 0, null);
    await waitFor(() => latest(ledger, created.replyId).state === 'succeeded', 'succeeded after oversized line');
    assert.equal(latest(ledger, created.replyId).actualSessionId, S1);
  } finally {
    await rig.runner.close();
  }
});

async function setupDaemon() {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-claude-reply-daemon-'));
  const framePath = join(dir, 'frame.md');
  const ledgerPath = join(dir, 'ledger.jsonl');
  const sourcesPath = join(dir, 'sources.yaml');
  writeFileSync(framePath, FRAME);
  writeFileSync(sourcesPath, 'version: 1\nsources:\n  claude:\n    enabled: true\n');
  const rig = makeRunnerRig(ledgerPath);
  const daemon = await startAttentionDaemon({
    token: 'hook-token', port: 0, framePath, ledgerPath, sourcesPath,
    heartbeatPath: join(dir, 'daemon.json'), spoolPath: join(dir, 'retry.jsonl'),
    config, uiPort: 0, claudeReplyRunner: rig.runner,
  });
  assert.ok(daemon.ui, 'ui should start');
  const html = await (await fetch(daemon.ui!.url)).text();
  const m = /<meta name="hozo-token" content="([^"]+)">/.exec(html);
  assert.ok(m, 'ui token embedded');
  return { dir, framePath, ledgerPath, ui: daemon.ui!.url, uiToken: m![1], daemon, rig };
}

async function seedStop(ledgerPath: string, framePath: string, dir: string, sid: string, promptId = 'p1', text = 'Claude answer'): Promise<AttentionRequest> {
  const request = normalizeClaudeHook(stopPayload(dir, sid, promptId, text));
  assert.ok(request, 'normalized Stop');
  await ingestRequest(request, loadFrame(framePath), new Ledger(ledgerPath), { modelReady: true });
  return request;
}

function postJson(url: string, body: unknown, headers: Record<string, string> = {}) {
  return fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
}

test('R16 daemon HTTP roundtrip: authenticated /api/claude/reply -> fake spawn -> succeeded; read model shows same state', async () => {
  const s = await setupDaemon();
  try {
    const dir = s.dir;
    const req = await seedStop(s.ledgerPath, s.framePath, dir, S1, 'p1', 'Claude finished a turn');
    const auth = { 'x-hozo-token': s.uiToken };
    assert.equal((await postJson(s.ui + 'api/claude/reply', { requestId: req.id, text: 'hi' })).status, 401, 'API is authenticated');
    const createdRes = await postJson(s.ui + 'api/claude/reply', { requestId: req.id, sessionId: S1, text: '  please continue  ' }, auth);
    assert.equal(createdRes.status, 200);
    const createdBody = await createdRes.json() as any;
    assert.equal(createdBody.ok, true);
    assert.equal(createdBody.reply.state, 'submitting');
    assert.equal(createdBody.reply.text, 'please continue');
    assert.equal(createdBody.reply.itemId, req.id);
    assert.equal(createdBody.reply.sessionId, S1);
    assert.equal(createdBody.reply.cwd, dir);
    const replyId = createdBody.replyId;

    const doubleClick = await postJson(s.ui + 'api/claude/reply', { requestId: req.id, text: 'please continue' }, auth);
    assert.equal(doubleClick.status, 200);
    const doubleBody = await doubleClick.json() as any;
    assert.equal(doubleBody.idempotent, true);
    assert.equal(doubleBody.replyId, replyId);

    await waitFor(() => s.rig.spawnCalls.length === 1, 'daemon runner spawn');
    assert.deepEqual(s.rig.spawnCalls[0].args, claudeReplyArgs(S1));
    assert.equal(s.rig.spawnCalls[0].options.cwd, dir);
    assert.equal(s.rig.spawnCalls[0].child.stdinText, 'please continue');
    assert.equal(s.rig.spawnCalls.length, 1, 'idempotent double click did not spawn twice');

    const inboxRunning = await (await fetch(s.ui + 'api/inbox')).json() as any;
    let card: any;
    for (const g of inboxRunning.surface.groups) for (const it of g.items) if (it.id === req.id) card = it;
    assert.ok(card, 'Stop item is visible in inbox');
    assert.equal(card.claudeReply.state, 'running');
    assert.equal(card.claudeReply.retryable, false);

    feed(s.rig.spawnCalls[0].child, [sampleInit(S1), sampleResult(S1, { result: 'second answer' })], 0);
    await waitFor(() => latest(new Ledger(s.ledgerPath), replyId).state === 'succeeded', 'daemon reply succeeded');
    const cur = latest(new Ledger(s.ledgerPath), replyId);
    assert.equal(cur.exitCode, 0);
    assert.equal(cur.isError, false);
    assert.equal(cur.actualSessionId, S1);
    assert.equal(cur.resultSummary, 'second answer');

    const inboxDone = await (await fetch(s.ui + 'api/inbox')).json() as any;
    card = undefined;
    for (const g of inboxDone.surface.groups) for (const it of g.items) if (it.id === req.id) card = it;
    assert.ok(card, 'card remains after succeeded (no local acknowledge)');
    assert.equal(card.claudeReply.state, 'succeeded');
    assert.equal(card.claudeReply.retryable, false);

    // Validation through HTTP.
    assert.equal((await postJson(s.ui + 'api/claude/reply', { requestId: 'missing', text: 'hi' }, auth)).status, 404);
    assert.equal((await postJson(s.ui + 'api/claude/reply', { requestId: req.id, text: 'x'.repeat(CLAUDE_REPLY_MAX_CHARS + 1) }, auth)).status, 400);
    assert.equal((await postJson(s.ui + 'api/claude/reply', { requestId: req.id, sessionId: S2, text: 'hi' }, auth)).status, 400);
    assert.equal((await postJson(s.ui + 'api/claude/reply', { requestId: req.id, text: '/status' }, auth)).status, 400);
    const ledger = new Ledger(s.ledgerPath);
    const plain: AttentionRequest = { id: 'plain-claude-reply', source: 'other', summary: 'plain', class: 'decide', priority: 2 };
    ledger.append({ kind: 'request_received', at: new Date().toISOString(), request: plain });
    assert.equal((await postJson(s.ui + 'api/claude/reply', { requestId: plain.id, text: 'hi' }, auth)).status, 400);
    assert.equal((await fetch(s.ui + 'api/claude/reply', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': s.uiToken }, body: 'not json' })).status, 400);
  } finally {
    await s.daemon.close();
  }
});

test('R16 daemon HTTP roundtrip: live session refusal is failed + retryable; same replyId retry after exit succeeds', async () => {
  const s = await setupDaemon();
  try {
    const req = await seedStop(s.ledgerPath, s.framePath, s.dir, S1, 'p1', 'live test');
    const auth = { 'x-hozo-token': s.uiToken };
    s.rig.setLive('yes');
    const first = await postJson(s.ui + 'api/claude/reply', { requestId: req.id, text: 'go' }, auth);
    assert.equal(first.status, 200);
    const firstBody = await first.json() as any;
    const replyId = firstBody.replyId;
    await waitFor(() => latest(new Ledger(s.ledgerPath), replyId).state === 'failed', 'session_active over HTTP');
    const failed = latest(new Ledger(s.ledgerPath), replyId);
    assert.equal(failed.errorCode, 'session_active');
    assert.equal(s.rig.spawnCalls.length, 0);
    s.rig.setLive('no');
    const retry = await postJson(s.ui + 'api/claude/reply', { requestId: req.id, text: 'go', replyId }, auth);
    assert.equal(retry.status, 200);
    assert.equal((await retry.json() as any).retry, true);
    await waitFor(() => s.rig.spawnCalls.length === 1, 'retry spawn');
    feed(s.rig.spawnCalls[0].child, [sampleInit(S1), sampleResult(S1)], 0);
    await waitFor(() => latest(new Ledger(s.ledgerPath), replyId).state === 'succeeded', 'retry succeeded');
    await delay(20);
    assert.equal(s.rig.spawnCalls.length, 1);
  } finally {
    await s.daemon.close();
  }
});
