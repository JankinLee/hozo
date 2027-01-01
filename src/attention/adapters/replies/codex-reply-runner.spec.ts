import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Ledger } from '../../infrastructure/ledger.js';
import type { AttentionRequest, CodexReplyRecord } from '../../core/types.js';
import { CodexAppServerError } from '../integrations/codex-app-server.js';
import type { CodexThreadRuntimeSnapshot, CodexThreadSessionResolution } from '../integrations/codex-app-server-attach.js';
import { createCodexReplyRunner, type CodexReplyAppServer } from './codex-reply-runner.js';
import {
  isRetryableCodexReply,
  latestCodexRepliesById,
  requestCodexReply,
} from './codex-reply.js';

const NOW = () => Date.parse('2027-01-01T01:00:00.000Z');
const card: AttentionRequest = {
  id: 'codex:s1:t1:complete', source: 'codex', summary: 'Codex 任务完成',
  class: 'outcome', priority: 1, kind: 'status', provenance: 'agent_output',
  sourceRef: { sessionId: 's1', threadId: 'thread-1', origin: 'transcript-turn-end' },
};
const idle: CodexThreadRuntimeSnapshot = { id: 'thread-1', sessionId: 's1', status: 'idle', activeFlags: [] };
const active: CodexThreadRuntimeSnapshot = { id: 'thread-1', sessionId: 's1', status: 'active', activeFlags: [] };
const notLoaded: CodexThreadRuntimeSnapshot = { id: 'thread-1', sessionId: 's1', status: 'notLoaded', activeFlags: [] };

class FakeAppServer implements CodexReplyAppServer {
  attached = true;
  subscribed = true;
  reads: (CodexThreadRuntimeSnapshot | Error)[] = [];
  resumes: (CodexThreadRuntimeSnapshot | Error)[] = [];
  turnQueue: Array<{ turnId?: string; error?: Error; onStart?: () => void }> = [];
  readCalls: string[] = [];
  resumeCalls: string[] = [];
  turnCalls: Array<{ threadId: string; text: string }> = [];
  knownTurns: string[] = [];
  sessionResolution: CodexThreadSessionResolution = { reason: 'not_found' };
  onRead?: () => void;

  isAttached(): boolean { return this.attached; }
  isThreadSubscribed(): boolean { return this.subscribed; }
  knownTurnIds(): Set<string> { return new Set(this.knownTurns); }
  resolveThreadIdBySession(): CodexThreadSessionResolution { return this.sessionResolution; }
  async threadRead(threadId: string): Promise<CodexThreadRuntimeSnapshot> {
    this.readCalls.push(threadId);
    if (this.onRead) this.onRead();
    const item = this.reads.length > 0 ? this.reads.shift()! : idle;
    if (item instanceof Error) throw item;
    return item;
  }
  async threadResume(threadId: string): Promise<CodexThreadRuntimeSnapshot> {
    this.resumeCalls.push(threadId);
    const item = this.resumes.length > 0 ? this.resumes.shift()! : idle;
    if (item instanceof Error) throw item;
    this.subscribed = true;
    return item;
  }
  async turnStart(threadId: string, text: string): Promise<{ turnId: string }> {
    this.turnCalls.push({ threadId, text });
    const entry = this.turnQueue.shift() ?? { turnId: 'turn-new' };
    if (entry.onStart) entry.onStart();
    if (entry.error) throw entry.error;
    return { turnId: entry.turnId ?? 'turn-new' };
  }
}

interface Harness {
  dir: string;
  ledger: Ledger;
  app: FakeAppServer;
  runner: ReturnType<typeof createCodexReplyRunner>;
  close(): void;
}

function setup(opts: { enabled?: () => boolean; request?: AttentionRequest } = {}): Harness {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-codex-reply-runner-'));
  const ledger = new Ledger(join(dir, 'ledger.jsonl'));
  const request = opts.request ?? card;
  ledger.append({ kind: 'request_received', at: '2027-01-01T00:00:00.000Z', request });
  const app = new FakeAppServer();
  const runner = createCodexReplyRunner({ ledgerPath: ledger.filePath, appServer: app, nowMs: NOW, ...(opts.enabled ? { isEnabled: opts.enabled } : {}) });
  return { dir, ledger, app, runner, close: () => rmSync(dir, { recursive: true, force: true }) };
}

function createReply(h: Harness, now: Date = new Date(NOW())): CodexReplyRecord {
  const res = requestCodexReply(h.ledger, { itemId: card.id, text: 'please continue' }, now);
  assert.equal(res.ok, true, 'seed reply: ' + res.error);
  return res.reply!;
}

function latest(h: Harness, replyId: string): CodexReplyRecord {
  return latestCodexRepliesById(h.ledger.all()).get(replyId)!;
}

test('idle subscribed thread: preflight read, one turn/start, running, then matching turn/completed succeeds', async () => {
  const h = setup();
  try {
    const rec = createReply(h);
    h.app.reads.push(idle);
    const out = await h.runner.start(rec.replyId);
    assert.equal(out.ok, true);
    assert.equal(out.reply?.state, 'running');
    assert.equal(out.reply?.turnId, 'turn-new');
    assert.deepEqual(h.app.readCalls, ['thread-1']);
    assert.deepEqual(h.app.resumeCalls, [], 'already subscribed idle thread needs no resume');
    assert.deepEqual(h.app.turnCalls, [{ threadId: 'thread-1', text: 'please continue' }], 'exactly one turn/start with the user text');

    h.runner.handleTurnCompleted({ threadId: 'thread-2', turnId: 'turn-new', status: 'completed' });
    assert.equal(latest(h, rec.replyId).state, 'running', 'wrong thread never correlates');
    h.runner.handleTurnCompleted({ threadId: 'thread-1', turnId: 'turn-other', status: 'completed' });
    assert.equal(latest(h, rec.replyId).state, 'running', 'wrong turnId never correlates');
    h.runner.handleTurnCompleted({ threadId: 'thread-1', turnId: 'turn-new', status: 'completed' });
    const done = latest(h, rec.replyId);
    assert.equal(done.state, 'succeeded');
    assert.equal(done.turnStatus, 'completed');
    assert.equal(done.errorCode, undefined);
    h.runner.handleDetach('connection_lost');
    assert.equal(latest(h, rec.replyId).state, 'succeeded', 'detach never touches a terminal succeeded record');
  } finally { h.close(); }
});

test('active thread is rejected before any turn/start; retry with the same replyId works after it becomes idle', async () => {
  const h = setup();
  try {
    const rec = createReply(h);
    h.app.reads.push(active);
    const out = await h.runner.start(rec.replyId);
    assert.equal(out.ok, false);
    assert.equal(out.code, 'thread_active');
    assert.equal(out.status, 409);
    assert.equal(h.app.turnCalls.length, 0, 'never calls turn/start on an active thread (it would merge into the active turn)');
    const failed = latest(h, rec.replyId);
    assert.equal(failed.state, 'failed');
    assert.equal(failed.errorCode, 'thread_active');
    assert.equal(isRetryableCodexReply(failed), true);
    assert.equal(requestCodexReply(h.ledger, { itemId: card.id, text: 'please continue' }, new Date(NOW())).code, 'reply_not_retryable', 'plain resend asks for the same replyId');
    const retry = requestCodexReply(h.ledger, { itemId: card.id, text: 'please continue', replyId: rec.replyId }, new Date(NOW()));
    assert.equal(retry.retry, true);
    h.app.reads.push(idle);
    const out2 = await h.runner.start(rec.replyId);
    assert.equal(out2.ok, true);
    assert.equal(out2.reply?.state, 'running');
    assert.equal(h.app.turnCalls.length, 1, 'one turn/start after the explicit retry');
  } finally { h.close(); }
});

test('notLoaded thread: thread/resume (never thread/start), fresh idle read, then one turn/start', async () => {
  const h = setup();
  try {
    const rec = createReply(h);
    h.app.reads.push(notLoaded, idle);
    h.app.resumes.push({ ...idle });
    const out = await h.runner.start(rec.replyId);
    assert.equal(out.ok, true);
    assert.equal(out.reply?.state, 'running');
    assert.deepEqual(h.app.resumeCalls, ['thread-1']);
    assert.deepEqual(h.app.readCalls, ['thread-1', 'thread-1']);
    assert.equal(h.app.turnCalls.length, 1);
  } finally { h.close(); }
});

test('loaded-but-unsubscribed thread is resumed to subscribe, re-read idle, then turn/start', async () => {
  const h = setup();
  try {
    h.app.subscribed = false;
    const rec = createReply(h);
    h.app.reads.push(idle, idle);
    h.app.resumes.push(idle);
    const out = await h.runner.start(rec.replyId);
    assert.equal(out.ok, true);
    assert.equal(out.reply?.state, 'running');
    assert.deepEqual(h.app.resumeCalls, ['thread-1']);
    assert.deepEqual(h.app.readCalls, ['thread-1', 'thread-1']);
    assert.equal(h.app.turnCalls.length, 1);
  } finally { h.close(); }
});

test('resume reporting active after an idle read fails closed without turn/start', async () => {
  const h = setup();
  try {
    h.app.subscribed = false;
    const rec = createReply(h);
    h.app.reads.push(idle);
    h.app.resumes.push(active);
    const out = await h.runner.start(rec.replyId);
    assert.equal(out.ok, false);
    assert.equal(out.code, 'thread_active');
    assert.equal(h.app.turnCalls.length, 0);
  } finally { h.close(); }
});

test('thread mapping mismatch: returned thread id or sessionId must match the card', async () => {
  const h = setup();
  try {
    const rec = createReply(h);
    h.app.reads.push({ ...idle, id: 'other-thread' });
    let out = await h.runner.start(rec.replyId);
    assert.equal(out.code, 'thread_map_mismatch');
    // retry with a sessionId mismatch
    const retry = requestCodexReply(h.ledger, { itemId: card.id, text: 'please continue', replyId: rec.replyId }, new Date(NOW()));
    assert.equal(retry.retry, true);
    h.app.reads.push({ ...idle, sessionId: 'different-session' });
    out = await h.runner.start(rec.replyId);
    assert.equal(out.code, 'thread_map_mismatch');
    assert.equal(h.app.turnCalls.length, 0);
  } finally { h.close(); }
});

test('read/resume failures are classified safely and never send a turn', async () => {
  const h = setup();
  try {
    const rec = createReply(h);
    h.app.reads.push(new CodexAppServerError('RPC_ERROR', 'thread not found: /secret/path'));
    let out = await h.runner.start(rec.replyId);
    assert.equal(out.code, 'thread_unavailable');
    assert.equal(JSON.stringify(out).includes('/secret/path'), false, 'raw host errors never reach the reply result');
    assert.equal(h.app.turnCalls.length, 0);

    let retry = requestCodexReply(h.ledger, { itemId: card.id, text: 'please continue', replyId: rec.replyId }, new Date(NOW()));
    assert.equal(retry.retry, true);
    h.app.reads.push(notLoaded);
    h.app.resumes.push(new CodexAppServerError('RPC_ERROR', 'boom'));
    out = await h.runner.start(rec.replyId);
    assert.equal(out.code, 'thread_resume_failed');
    assert.equal(h.app.turnCalls.length, 0);

    retry = requestCodexReply(h.ledger, { itemId: card.id, text: 'please continue', replyId: rec.replyId }, new Date(NOW()));
    assert.equal(retry.retry, true);
    h.app.reads.push(new CodexAppServerError('CLOSED', 'closed'));
    out = await h.runner.start(rec.replyId);
    assert.equal(out.code, 'not_attached');
    assert.equal(out.status, 503);
  } finally { h.close(); }
});

test('turn/start explicit RPC rejection is retryable failed; timeout/connection loss are unconfirmed and never retried', async () => {
  const h = setup();
  try {
    const rec = createReply(h);
    h.app.turnQueue.push({ error: new CodexAppServerError('RPC_ERROR', 'rejected') });
    let out = await h.runner.start(rec.replyId);
    assert.equal(out.ok, false);
    assert.equal(out.code, 'turn_start_rejected');
    assert.equal(out.status, 502);
    let cur = latest(h, rec.replyId);
    assert.equal(cur.state, 'failed');
    assert.equal(cur.turnId, undefined);
    assert.equal(isRetryableCodexReply(cur), true);
    assert.equal(h.app.turnCalls.length, 1);

    const retry = requestCodexReply(h.ledger, { itemId: card.id, text: 'please continue', replyId: rec.replyId }, new Date(NOW()));
    assert.equal(retry.retry, true);
    h.app.turnQueue.push({ error: new CodexAppServerError('REQUEST_TIMEOUT', 'timed out') });
    out = await h.runner.start(rec.replyId);
    assert.equal(out.ok, true);
    assert.equal(out.code, 'turn_start_timeout');
    cur = latest(h, rec.replyId);
    assert.equal(cur.state, 'unconfirmed');
    assert.equal(cur.errorCode, 'turn_start_timeout');
    assert.equal(isRetryableCodexReply(cur), false);
    assert.equal(h.app.turnCalls.length, 2);
    const again = requestCodexReply(h.ledger, { itemId: card.id, text: 'please continue', replyId: rec.replyId }, new Date(NOW()));
    assert.equal(again.code, 'reply_unconfirmed');
    assert.equal(h.app.turnCalls.length, 2, 'unconfirmed never sends a second turn/start');
  } finally { h.close(); }
});

test('connection closed while turn/start is in flight becomes unconfirmed connection_lost', async () => {
  const h = setup();
  try {
    const rec = createReply(h);
    h.app.turnQueue.push({ error: new CodexAppServerError('CLOSED', 'closed during request') });
    const out = await h.runner.start(rec.replyId);
    assert.equal(out.ok, true);
    assert.equal(out.code, 'connection_lost');
    const cur = latest(h, rec.replyId);
    assert.equal(cur.state, 'unconfirmed');
    assert.equal(cur.errorCode, 'connection_lost');
    assert.equal(h.app.turnCalls.length, 1);
  } finally { h.close(); }
});

test('turn/start returning a turn id already known before the request is not a new turn (unconfirmed)', async () => {
  const h = setup();
  try {
    const rec = createReply(h);
    h.app.knownTurns = ['existing-active-turn'];
    h.app.turnQueue.push({ turnId: 'existing-active-turn' });
    const out = await h.runner.start(rec.replyId);
    assert.equal(out.ok, true);
    assert.equal(out.code, 'turn_not_created');
    const cur = latest(h, rec.replyId);
    assert.equal(cur.state, 'unconfirmed');
    assert.equal(cur.errorCode, 'turn_not_created');
    assert.equal(cur.turnId, undefined, 'a pre-existing turn is never recorded as this reply turn');
  } finally { h.close(); }
});

test('turn/completed arriving before the running record is persisted is applied after turn/start returns', async () => {
  const h = setup();
  try {
    const rec = createReply(h);
    h.app.turnQueue.push({ turnId: 'turn-fast', onStart: () => h.runner.handleTurnCompleted({ threadId: 'thread-1', turnId: 'turn-fast', status: 'completed' }) });
    const out = await h.runner.start(rec.replyId);
    assert.equal(out.ok, true);
    assert.equal(out.reply?.state, 'succeeded', 'cached completion correlates immediately after markRunning');
    assert.equal(latest(h, rec.replyId).state, 'succeeded');
  } finally { h.close(); }
});

test('connection loss detaches every active reply to unconfirmed and a later completion never upgrades it', async () => {
  const h = setup();
  try {
    const rec = createReply(h);
    const out = await h.runner.start(rec.replyId);
    assert.equal(out.reply?.state, 'running');
    h.runner.handleDetach('connection_lost');
    const cur = latest(h, rec.replyId);
    assert.equal(cur.state, 'unconfirmed');
    assert.equal(cur.errorCode, 'connection_lost');
    h.runner.handleTurnCompleted({ threadId: 'thread-1', turnId: 'turn-new', status: 'completed' });
    assert.equal(latest(h, rec.replyId).state, 'unconfirmed');
  } finally { h.close(); }
});

test('double start is single-flight: one turn/start for concurrent start calls', async () => {
  const h = setup();
  try {
    const rec = createReply(h);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let entered = false;
    const originalTurnStart = h.app.turnStart.bind(h.app);
    h.app.turnStart = async (threadId: string, text: string) => {
      entered = true;
      await gate;
      return originalTurnStart(threadId, text);
    };
    const p1 = h.runner.start(rec.replyId);
    const p2 = h.runner.start(rec.replyId);
    while (!entered) await new Promise((r) => setTimeout(r, 1));
    release();
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1.reply?.replyId, r2.reply?.replyId);
    assert.equal(h.app.turnCalls.length, 1, 'single-flight prevents a second turn/start');
    assert.equal(latest(h, rec.replyId).state, 'running');
  } finally { h.close(); }
});

test('disabled source or detached app-server fails before any read/turn call and stays retryable', async () => {
  const h = setup({ enabled: () => false });
  try {
    const rec = createReply(h);
    let out = await h.runner.start(rec.replyId);
    assert.equal(out.code, 'source_disabled');
    assert.equal(out.status, 409);
    assert.equal(h.app.readCalls.length, 0);
    assert.equal(h.app.turnCalls.length, 0);
    assert.equal(isRetryableCodexReply(latest(h, rec.replyId)), true);
  } finally { h.close(); }
  const h2 = setup();
  try {
    const rec = createReply(h2);
    h2.app.attached = false;
    const out = await h2.runner.start(rec.replyId);
    assert.equal(out.code, 'not_attached');
    assert.equal(out.status, 503);
    assert.equal(h2.app.readCalls.length, 0);
  } finally { h2.close(); }
});

test('resolveThreadId only accepts a unique attacher session mapping', () => {
  const h = setup();
  try {
    h.app.sessionResolution = { reason: 'not_found' };
    assert.equal(h.runner.resolveThreadId('s1').ok, false);
    h.app.sessionResolution = { reason: 'ambiguous' };
    assert.equal(h.runner.resolveThreadId('s1').code, 'thread_map_unavailable');
    h.app.sessionResolution = { threadId: 'thread-9', reason: 'matched' };
    assert.deepEqual(h.runner.resolveThreadId('s1'), { ok: true, threadId: 'thread-9' });
  } finally { h.close(); }
});
