import { useReadyTestModel } from '../test-ready-model.js';
useReadyTestModel();
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { startAttentionDaemon } from '../transport/daemon.js';
import { startHookServer } from '../transport/hook-server.js';
import { Ledger } from '../infrastructure/ledger.js';
import { loadFrame } from '../application/frame.js';
import { ingestRequest } from '../application/ingest.js';
import { dshReplyHookUrls, normalizeDshEvent } from '../adapters/integrations/dsh.js';
import {
  applyDshReplyAck,
  applyDshReplyTurnEnd,
  DSH_REPLY_ACCEPT_TIMEOUT_MS,
  DSH_REPLY_MAX_CHARS,
  DSH_REPLY_SUBMIT_TIMEOUT_MS,
  dshReplyView,
  isDshTurnEndRequest,
  latestDshRepliesById,
  latestDshReplyByItem,
  nextDshReplyJobs,
  requestDshReply,
  sweepDshReplyTimeouts,
} from '../adapters/replies/dsh-reply.js';
import type { LedgerEvent } from '../core/types.js';

const FRAME = [
  '# frame', '', '```yaml',
  'domain: work', 'version: 1', 'status: active', 'todo: []',
  'never: ["never-match"]',
  'goal:', '  - { id: g1, text: "dsh replies", doneWhen: "ok" }',
  'outOfScope: []',
  'windows:', '  - { id: w1, start: "00:00", end: "23:59", depth: deep, days: [all] }',
  'priorityRules: []',
  'budget: { deepPerDay: 50, glancePerDay: 50, interruptionsPerHour: 50 }',
  '```', '',
].join('\n');

const config = { intervalSeconds: 3600, excludeCwd: [], excludeSessionIds: [], prepareLlm: false, judgeLlm: false };
const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

async function waitFor<T>(fn: () => T | Promise<T>, what: string, timeoutMs = 4000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > deadline) throw new Error('timeout waiting for ' + what);
    await delay(15);
  }
}

async function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-dsh-reply-'));
  const framePath = join(dir, 'frame.md');
  const ledgerPath = join(dir, 'ledger.jsonl');
  const sourcesPath = join(dir, 'sources.yaml');
  writeFileSync(framePath, FRAME);
  writeFileSync(sourcesPath, 'version: 1\nsources:\n  dsh:\n    enabled: true\n');
  const daemon = await startAttentionDaemon({
    token: 'hook-token', port: 0, framePath, ledgerPath, sourcesPath,
    heartbeatPath: join(dir, 'daemon.json'), spoolPath: join(dir, 'retry.jsonl'),
    config, uiPort: 0,
  });
  assert.ok(daemon.ui, 'ui should start');
  const html = await (await fetch(daemon.ui!.url)).text();
  const m = /<meta name="hozo-token" content="([^"]+)">/.exec(html);
  assert.ok(m, 'ui token embedded');
  const ui = daemon.ui!.url;
  const hookBase = daemon.handle.url.replace(/\/hook\/claude$/, '');
  return { dir, daemon, ledgerPath, framePath, ui, uiToken: m![1], hookBase, hookToken: 'hook-token' };
}

async function seedTurnEnd(ledgerPath: string, framePath: string, sessionId: string, turn: number, text = 'DSH answer') {
  const request = normalizeDshEvent({ kind: 'turn_end', session_id: sessionId, turn, reason: { kind: 'completed' }, text });
  assert.ok(request, 'normalized turn_end');
  await ingestRequest(request, loadFrame(framePath), new Ledger(ledgerPath), { modelReady: true });
  return request.id;
}

function postJson(url: string, body: unknown, headers: Record<string, string> = {}) {
  return fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
}

test('R14 pure state machine: validation, immutable text, idempotent replay, ack and turn/end completion', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-dsh-reply-pure-'));
  const ledger = new Ledger(join(dir, 'ledger.jsonl'));
  const req = normalizeDshEvent({ kind: 'turn_end', session_id: 's1', turn: 1, reason: { kind: 'completed' }, text: 'hello' })!;
  ledger.append({ kind: 'request_received', at: new Date().toISOString(), request: req });
  assert.equal(isDshTurnEndRequest(req), true);
  assert.equal(isDshTurnEndRequest({ ...req, source: 'other' }), false);
  assert.equal(isDshTurnEndRequest({ ...req, sourceRef: { sessionId: 's1' } }), true, 'legacy turn_end without turn still qualifies by id');

  assert.equal(requestDshReply(ledger, { itemId: 'missing', text: 'x' }).status, 404);
  assert.equal(requestDshReply(ledger, { itemId: req.id, text: '   ' }).status, 400);
  assert.equal(requestDshReply(ledger, { itemId: req.id, text: 'x'.repeat(DSH_REPLY_MAX_CHARS + 1) }).status, 400);
  assert.equal(requestDshReply(ledger, { itemId: req.id, sessionId: 'wrong', text: 'x' }).status, 400);

  const first = requestDshReply(ledger, { itemId: req.id, sessionId: 's1', text: '  hello hello  ' });
  assert.equal(first.ok, true);
  const replyId = first.reply!.replyId;
  assert.equal(first.reply!.state, 'submitted');
  assert.equal(first.reply!.text, 'hello hello');
  assert.equal(first.reply!.sessionId, 's1');
  assert.equal(first.reply!.itemId, req.id);
  assert.match(replyId, /^[0-9a-f-]{36}$/);

  const dup = requestDshReply(ledger, { itemId: req.id, sessionId: 's1', text: 'hello hello' });
  assert.equal(dup.ok, true);
  assert.equal(dup.idempotent, true);
  assert.equal(dup.reply!.replyId, replyId);
  assert.equal(requestDshReply(ledger, { itemId: req.id, text: 'different' }).status, 409);

  const accepted = applyDshReplyAck(ledger, { requestId: replyId, state: 'accepted' });
  assert.equal(accepted.ok, true);
  assert.equal(accepted.reply!.state, 'accepted');
  assert.ok(accepted.reply!.acceptedAt);
  assert.equal(latestDshRepliesById(ledger.all()).get(replyId)!.state, 'accepted');
  assert.equal(requestDshReply(ledger, { itemId: req.id, text: 'hello hello', replyId }).idempotent, true);
  assert.equal(requestDshReply(ledger, { itemId: req.id, text: 'edited text', replyId }).status, 409, 'text is immutable for the same replyId');

  // accepted is not success; only a completed turn/end with the reply rpcId marks completed.
  assert.equal(latestDshRepliesById(ledger.all()).get(replyId)!.state, 'accepted');
  assert.equal(applyDshReplyTurnEnd(ledger, { kind: 'turn_end', session_id: 's1', turn: 2, reason: { kind: 'completed' }, reply_request_ids: [replyId] }), 1);
  const done = latestDshRepliesById(ledger.all()).get(replyId)!;
  assert.equal(done.state, 'completed');
  assert.equal(done.turn, 2);
  assert.equal(done.reason, 'completed');
  assert.ok(done.completedAt);
  assert.equal(applyDshReplyTurnEnd(ledger, { kind: 'turn_end', session_id: 's1', turn: 2, reason: { kind: 'completed' }, reply_request_ids: [replyId] }), 0, 'duplicate turn_end is inert');

  // Non-completed reason => failed, never completed.
  const req2 = normalizeDshEvent({ kind: 'turn_end', session_id: 's2', turn: 1, reason: { kind: 'completed' }, text: 'two' })!;
  ledger.append({ kind: 'request_received', at: new Date().toISOString(), request: req2 });
  const r2 = requestDshReply(ledger, { itemId: req2.id, text: 'go' }).reply!;
  applyDshReplyAck(ledger, { requestId: r2.replyId, state: 'accepted' });
  applyDshReplyTurnEnd(ledger, { kind: 'turn_end', session_id: 's2', turn: 4, reason: { kind: 'blocked' }, reply_request_ids: [r2.replyId] });
  const blocked = latestDshRepliesById(ledger.all()).get(r2.replyId)!;
  assert.equal(blocked.state, 'failed');
  assert.equal(blocked.errorCode, 'turn_blocked');
  assert.equal(blocked.completedAt, undefined);
  assert.equal(requestDshReply(ledger, { itemId: req2.id, text: 'go', replyId: r2.replyId }).status, 409, 'a turn outcome failure cannot be retried by re-prompting the same requestId');

  // Completion evidence can arrive before the worker ack; late accepted ack must not downgrade it.
  const req3 = normalizeDshEvent({ kind: 'turn_end', session_id: 's3', turn: 1, reason: { kind: 'completed' }, text: 'three' })!;
  ledger.append({ kind: 'request_received', at: new Date().toISOString(), request: req3 });
  const r3 = requestDshReply(ledger, { itemId: req3.id, text: 'fast' }).reply!;
  applyDshReplyTurnEnd(ledger, { kind: 'turn_end', session_id: 's3', turn: 9, reason: { kind: 'completed' }, reply_request_ids: [r3.replyId] });
  assert.equal(latestDshRepliesById(ledger.all()).get(r3.replyId)!.state, 'completed');
  applyDshReplyAck(ledger, { requestId: r3.replyId, state: 'accepted' });
  assert.equal(latestDshRepliesById(ledger.all()).get(r3.replyId)!.state, 'completed');

  // A rejected ack is failed with the source code; a completed record is never overwritten by a late rejection.
  const req4 = normalizeDshEvent({ kind: 'turn_end', session_id: 's4', turn: 1, reason: { kind: 'completed' }, text: 'four' })!;
  ledger.append({ kind: 'request_received', at: new Date().toISOString(), request: req4 });
  const r4 = requestDshReply(ledger, { itemId: req4.id, text: 'no' }).reply!;
  applyDshReplyAck(ledger, { requestId: r4.replyId, state: 'rejected', code: 'session/agent-busy', message: 'busy' });
  let r4cur = latestDshRepliesById(ledger.all()).get(r4.replyId)!;
  assert.equal(r4cur.state, 'failed');
  assert.equal(r4cur.errorCode, 'session/agent-busy');
  assert.equal(r4cur.error, 'busy');
  assert.equal(applyDshReplyTurnEnd(ledger, { kind: 'turn_end', session_id: 's4', turn: 1, reason: { kind: 'completed' }, reply_request_ids: [r4.replyId] }), 1, 'later real completion evidence wins over an ack rejection');
  assert.equal(latestDshRepliesById(ledger.all()).get(r4.replyId)!.state, 'completed');
  applyDshReplyAck(ledger, { requestId: r4.replyId, state: 'rejected', code: 'nope' });
  r4cur = latestDshRepliesById(ledger.all()).get(r4.replyId)!;
  assert.equal(r4cur.state, 'completed');
});

test('R14 timeout/retry: stale submitted or accepted -> timeout; only same replyId can retry', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-dsh-reply-timeout-'));
  const ledger = new Ledger(join(dir, 'ledger.jsonl'));
  const req = normalizeDshEvent({ kind: 'turn_end', session_id: 's1', turn: 1, reason: { kind: 'completed' }, text: 'x' })!;
  ledger.append({ kind: 'request_received', at: new Date().toISOString(), request: req });
  const r = requestDshReply(ledger, { itemId: req.id, text: 'retry me' }).reply!;
  assert.equal(nextDshReplyJobs(ledger).length, 1);
  assert.equal(sweepDshReplyTimeouts(ledger, Date.now() + DSH_REPLY_SUBMIT_TIMEOUT_MS + 1000), 1);
  assert.equal(latestDshRepliesById(ledger.all()).get(r.replyId)!.state, 'timeout');
  assert.equal(nextDshReplyJobs(ledger).length, 0);
  assert.equal(requestDshReply(ledger, { itemId: req.id, text: 'retry me' }).status, 409, 'a fresh replyId is refused while the prior reply is unconfirmed');
  const retried = requestDshReply(ledger, { itemId: req.id, text: 'retry me', replyId: r.replyId });
  assert.equal(retried.ok, true);
  assert.equal(retried.reply!.replyId, r.replyId);
  assert.equal(retried.reply!.state, 'submitted');
  assert.equal(nextDshReplyJobs(ledger).length, 1);
  const jobs = nextDshReplyJobs(ledger);
  assert.deepEqual(jobs[0], { requestId: r.replyId, sessionId: 's1', text: 'retry me', mode: 'queue' });

  applyDshReplyAck(ledger, { requestId: r.replyId, state: 'accepted' });
  assert.equal(sweepDshReplyTimeouts(ledger, Date.now() + DSH_REPLY_ACCEPT_TIMEOUT_MS + 1000), 1);
  const timed = latestDshRepliesById(ledger.all()).get(r.replyId)!;
  assert.equal(timed.state, 'timeout');
  assert.equal(timed.errorCode, 'completion_timeout');
  // F1 regression: accepted→completion_timeout retry with the same replyId is dead (DSH hasPromptRequest
  // keeps it accepted and does not re-run), so the server must refuse it and not re-enqueue a job.
  const deadRetry = requestDshReply(ledger, { itemId: req.id, text: 'retry me', replyId: r.replyId });
  assert.equal(deadRetry.ok, false);
  assert.equal(deadRetry.status, 409);
  assert.match(String(deadRetry.error), /already accepted/i);
  assert.equal(nextDshReplyJobs(ledger).length, 0, 'completion_timeout never re-enters the job queue');
  const acceptedView = dshReplyView({ ...r, state: 'accepted', updatedAt: new Date(0).toISOString() }, Date.now());
  assert.equal(acceptedView.state, 'timeout');
  assert.equal(acceptedView.errorCode, 'completion_timeout', 'derived view keeps the non-retryable timeout class');
  const view = dshReplyView({ ...r, state: 'submitted' }, Date.parse(r.updatedAt) + DSH_REPLY_SUBMIT_TIMEOUT_MS + 1);
  assert.equal(view.state, 'timeout');
  assert.equal(view.errorCode, 'ack_timeout');
  assert.equal(dshReplyView({ ...r, state: 'submitted' }, Date.parse(r.updatedAt) + 1).state, 'submitted');
});

test('R14 length cap counts Unicode code points, not UTF-16 units', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-dsh-reply-codepoints-'));
  const ledger = new Ledger(join(dir, 'ledger.jsonl'));
  const req = normalizeDshEvent({ kind: 'turn_end', session_id: 's-emoji', turn: 1, reason: { kind: 'completed' }, text: 'x' })!;
  ledger.append({ kind: 'request_received', at: new Date().toISOString(), request: req });
  const emoji = '😀'.repeat(DSH_REPLY_MAX_CHARS);
  assert.ok(emoji.length > DSH_REPLY_MAX_CHARS, 'the test string is longer than the cap in UTF-16 units');
  const ok = requestDshReply(ledger, { itemId: req.id, text: emoji });
  assert.equal(ok.ok, true, '4000 code points is accepted');
  assert.equal(ok.reply!.text, emoji);
  const tooLongReq = normalizeDshEvent({ kind: 'turn_end', session_id: 's-emoji2', turn: 1, reason: { kind: 'completed' }, text: 'x' })!;
  ledger.append({ kind: 'request_received', at: new Date().toISOString(), request: tooLongReq });
  assert.equal(requestDshReply(ledger, { itemId: tooLongReq.id, text: '😀'.repeat(DSH_REPLY_MAX_CHARS + 1) }).status, 400);
});

test('R14 daemon HTTP roundtrip: /api/dsh/reply -> bearer next -> ack accepted -> turn_end completed', async () => {
  const s = await setup();
  try {
    const itemId = await seedTurnEnd(s.ledgerPath, s.framePath, 's-http', 1);
    const auth = { 'x-hozo-token': s.uiToken };
    const noAuth = await postJson(s.ui + 'api/dsh/reply', { requestId: itemId, text: 'hi' });
    assert.equal(noAuth.status, 401);
    const createdRes = await postJson(s.ui + 'api/dsh/reply', { requestId: itemId, text: 'hi' }, auth);
    assert.equal(createdRes.status, 200);
    const createdBody = await createdRes.json() as any;
    const created = createdBody.reply;
    assert.ok(created, 'reply exists after authenticated POST');
    assert.equal(created.state, 'submitted');
    const doubleClick = await postJson(s.ui + 'api/dsh/reply', { requestId: itemId, text: 'hi' }, auth);
    assert.equal(doubleClick.status, 200);
    const doubleBody = await doubleClick.json() as any;
    assert.equal(doubleBody.idempotent, true);
    assert.equal(doubleBody.replyId, created.replyId);

    const nextUrl = s.hookBase + '/hook/dsh/replies/next';
    const ackUrl = s.hookBase + '/hook/dsh/replies/ack';
    assert.equal((await fetch(nextUrl)).status, 401);
    const next = await fetch(nextUrl, { headers: { Authorization: 'Bearer ' + s.hookToken } });
    assert.equal(next.status, 200);
    const nextBody = await next.json() as any;
    assert.equal(nextBody.jobs.length, 1);
    assert.deepEqual(nextBody.jobs[0], { requestId: created!.replyId, sessionId: 's-http', text: 'hi', mode: 'queue' });

    assert.equal((await postJson(ackUrl, { requestId: created!.replyId, state: 'accepted' })).status, 401);
    const ack = await postJson(ackUrl, { requestId: created!.replyId, state: 'accepted' }, { Authorization: 'Bearer ' + s.hookToken });
    assert.equal(ack.status, 200);
    let cur = latestDshRepliesById(new Ledger(s.ledgerPath).all()).get(created!.replyId)!;
    assert.equal(cur.state, 'accepted');

    const afterAccept = await (await fetch(nextUrl, { headers: { Authorization: 'Bearer ' + s.hookToken } })).json() as any;
    assert.equal(afterAccept.jobs.length, 0, 'accepted is no longer redelivered');

    // The inbox read model carries the reply state for the card.
    const inbox1 = await (await fetch(s.ui + 'api/inbox')).json() as any;
    let card: any;
    for (const g of inbox1.surface.groups) for (const it of g.items) if (it.id === itemId) card = it;
    assert.ok(card, 'turn_end item is visible');
    assert.equal(card.dshReply.state, 'accepted');

    // Non-completed outcome -> failed, never completed.
    const failItem = await seedTurnEnd(s.ledgerPath, s.framePath, 's-http-fail', 1);
    const failCreate = await postJson(s.ui + 'api/dsh/reply', { requestId: failItem, text: 'block me' }, auth);
    assert.equal(failCreate.status, 200);
    const failReplyId = (await failCreate.json() as any).replyId;
    await postJson(ackUrl, { requestId: failReplyId, state: 'accepted' }, { Authorization: 'Bearer ' + s.hookToken });
    const failTurn = await postJson(s.hookBase + '/hook/dsh', {
      kind: 'turn_end', session_id: 's-http-fail', turn: 2, reason: { kind: 'blocked' }, text: '', reply_request_ids: [failReplyId],
    }, { Authorization: 'Bearer ' + s.hookToken });
    assert.equal(failTurn.status, 200);
    cur = latestDshRepliesById(new Ledger(s.ledgerPath).all()).get(failReplyId)!;
    assert.equal(cur.state, 'failed');
    assert.equal(cur.errorCode, 'turn_blocked');

    // Completion with reply_request_ids closes the loop.
    const turn = await postJson(s.hookBase + '/hook/dsh', {
      kind: 'turn_end', session_id: 's-http', turn: 2, reason: { kind: 'completed' }, text: 'final answer', reply_request_ids: [created!.replyId],
    }, { Authorization: 'Bearer ' + s.hookToken });
    assert.equal(turn.status, 200);
    cur = latestDshRepliesById(new Ledger(s.ledgerPath).all()).get(created!.replyId)!;
    assert.equal(cur.state, 'completed');
    assert.equal(cur.turn, 2);
    const inbox2 = await (await fetch(s.ui + 'api/inbox')).json() as any;
    card = undefined;
    for (const g of inbox2.surface.groups) for (const it of g.items) if (it.id === itemId) card = it;
    assert.ok(card, 'card still surfaced (not locally acked)');
    assert.equal(card.dshReply.state, 'completed');

    // Validation through HTTP: unknown item, oversized text, non-DSH item.
    assert.equal((await postJson(s.ui + 'api/dsh/reply', { requestId: 'missing', text: 'hi' }, auth)).status, 404);
    assert.equal((await postJson(s.ui + 'api/dsh/reply', { requestId: itemId, text: 'x'.repeat(DSH_REPLY_MAX_CHARS + 1) }, auth)).status, 400);
    const ledger = new Ledger(s.ledgerPath);
    ledger.append({ kind: 'request_received', at: new Date().toISOString(), request: { id: 'plain', source: 'other', summary: 'plain', class: 'decide', priority: 2 } });
    assert.equal((await postJson(s.ui + 'api/dsh/reply', { requestId: 'plain', text: 'hi' }, auth)).status, 400);
    assert.equal((await fetch(s.ui + 'api/dsh/reply', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': s.uiToken }, body: 'not json' })).status, 400);
  } finally {
    await s.daemon.close();
  }
});

test('R14 timeout via API then same-replyId retry is the only way to re-queue', async () => {
  const s = await setup();
  try {
    const itemId = await seedTurnEnd(s.ledgerPath, s.framePath, 's-timeout', 1);
    const auth = { 'x-hozo-token': s.uiToken };
    const first = await postJson(s.ui + 'api/dsh/reply', { requestId: itemId, text: 'wait' }, auth);
    assert.equal(first.status, 200);
    const replyId = (await first.json() as any).replyId;
    sweepDshReplyTimeouts(new Ledger(s.ledgerPath), Date.now() + DSH_REPLY_SUBMIT_TIMEOUT_MS + 1000);
    let cur = latestDshRepliesById(new Ledger(s.ledgerPath).all()).get(replyId)!;
    assert.equal(cur.state, 'timeout');
    assert.equal((await postJson(s.ui + 'api/dsh/reply', { requestId: itemId, text: 'wait' }, auth)).status, 409);
    assert.equal((await postJson(s.ui + 'api/dsh/reply', { requestId: itemId, text: 'other', replyId }, auth)).status, 409);
    const retry = await postJson(s.ui + 'api/dsh/reply', { requestId: itemId, text: 'wait', replyId }, auth);
    assert.equal(retry.status, 200);
    assert.equal((await retry.json() as any).reply.state, 'submitted');
    const next = await (await fetch(s.hookBase + '/hook/dsh/replies/next', { headers: { Authorization: 'Bearer ' + s.hookToken } })).json() as any;
    assert.equal(next.jobs.length, 1);
    assert.equal(next.jobs[0].requestId, replyId);

    // Now ack accepted, then age past the accept timeout: completion_timeout must not be retried with the same replyId.
    const ack = await postJson(s.hookBase + '/hook/dsh/replies/ack', { requestId: replyId, state: 'accepted' }, { Authorization: 'Bearer ' + s.hookToken });
    assert.equal(ack.status, 200);
    sweepDshReplyTimeouts(new Ledger(s.ledgerPath), Date.now() + DSH_REPLY_ACCEPT_TIMEOUT_MS + 1000);
    cur = latestDshRepliesById(new Ledger(s.ledgerPath).all()).get(replyId)!;
    assert.equal(cur.state, 'timeout');
    assert.equal(cur.errorCode, 'completion_timeout');
    const deadRetry = await postJson(s.ui + 'api/dsh/reply', { requestId: itemId, text: 'wait', replyId }, auth);
    assert.equal(deadRetry.status, 409, 'completion_timeout is not re-queued with the same replyId');
    const afterDead = await (await fetch(s.hookBase + '/hook/dsh/replies/next', { headers: { Authorization: 'Bearer ' + s.hookToken } })).json() as any;
    assert.equal(afterDead.jobs.length, 0);
    const inbox = await (await fetch(s.ui + 'api/inbox')).json() as any;
    let card: any;
    for (const g of inbox.surface.groups) for (const it of g.items) if (it.id === itemId) card = it;
    assert.ok(card);
    assert.equal(card.dshReply.state, 'timeout');
    assert.equal(card.dshReply.errorCode, 'completion_timeout');
    const html = await (await fetch(s.ui)).text();
    assert.ok(html.includes('completion_timeout'));
    assert.ok(html.includes('请到 DSH 查看'), 'UI timeout text tells the user to check DSH rather than retry');
  } finally {
    await s.daemon.close();
  }
});

test('R14 DSH plugin reply poll: opt-in, validate job, call public prompt with AbortSignal, ack accepted/rejected', async () => {
  // @ts-expect-error plain JS plugin without declarations
  const plugin: any = await import('../../../integrations/dsh-plugin/index.js');
  let jobs: any[] = [];
  let nextCalls = 0;
  const acks: any[] = [];
  const handle = await startHookServer({
    token: 'hook-token',
    onClaude: () => {},
    onDshReplyNext: () => { nextCalls += 1; return { jobs }; },
    onDshReplyAck: (payload) => { acks.push(payload); return { ok: true }; },
  });
  try {
    const base = handle.url.replace(/\/hook\/claude$/, '');
    const hookConfig = { token: 'hook-token', dsh_reply_next_url: base + '/hook/dsh/replies/next', dsh_reply_ack_url: base + '/hook/dsh/replies/ack' };
    const cfg = (replies: boolean, extra: any = {}) => ({ replies, excludeCwd: [], excludeSessionIds: [], ...extra });
    const promptCalls: any[] = [];
    let promptError: any;
    const fakeCtx = { sessionController: { prompt: async (request: any, signal: AbortSignal) => {
      promptCalls.push({ request, signal });
      if (promptError) throw promptError;
      return { accepted: true };
    } } };
    const sessionFor = (id: string) => ({ id, header: { cwd: 'F:/proj' } });

    jobs = [{ requestId: 'rid-1', sessionId: 's1', text: 'hello DSH', mode: 'queue' }];
    assert.equal(await plugin.pollRepliesOnce(fakeCtx, { pluginConfig: cfg(false), hookConfig }), 0, 'opt-in off means no poll');
    assert.equal(nextCalls, 0);
    assert.equal(await plugin.pollRepliesOnce(fakeCtx, { pluginConfig: cfg(true), hookConfig, sessionFor }), 1);
    assert.equal(promptCalls.length, 1);
    assert.deepEqual(promptCalls[0].request, { requestId: 'rid-1', sessionId: 's1', mode: 'queue', content: [{ type: 'text', text: 'hello DSH' }] });
    assert.ok(promptCalls[0].signal instanceof AbortSignal, 'prompt receives a real AbortSignal');
    assert.deepEqual(acks.at(-1), { requestId: 'rid-1', state: 'accepted' });

    promptError = Object.assign(new Error('session busy'), { code: 'session/agent-busy' });
    jobs = [{ requestId: 'rid-2', sessionId: 's1', text: 'two', mode: 'queue' }];
    assert.equal(await plugin.pollRepliesOnce(fakeCtx, { pluginConfig: cfg(true), hookConfig, sessionFor }), 1);
    assert.deepEqual(acks.at(-1), { requestId: 'rid-2', state: 'rejected', code: 'session/agent-busy', message: 'session busy' });
    promptError = undefined;

    const beforeInvalid = promptCalls.length;
    jobs = [{ requestId: 'rid-3', sessionId: 's1', text: '   ', mode: 'queue' }];
    await plugin.pollRepliesOnce(fakeCtx, { pluginConfig: cfg(true), hookConfig, sessionFor });
    assert.equal(promptCalls.length, beforeInvalid, 'invalid job never reaches prompt');
    assert.equal(acks.at(-1).state, 'rejected');
    assert.equal(acks.at(-1).code, 'invalid_job');
    jobs = [{ requestId: 'rid-4', sessionId: 's1', text: 'x', mode: 'steer' }];
    await plugin.pollRepliesOnce(fakeCtx, { pluginConfig: cfg(true), hookConfig, sessionFor });
    assert.equal(promptCalls.length, beforeInvalid, 'mode other than queue is rejected');
    assert.equal(acks.at(-1).code, 'invalid_job');

    jobs = [{ requestId: 'rid-5', sessionId: 's-excluded', text: 'skip me', mode: 'queue' }];
    await plugin.pollRepliesOnce(fakeCtx, {
      pluginConfig: cfg(true, { excludeSessionIds: ['s-excluded'] }),
      hookConfig,
      sessionFor: (id: string) => ({ id, header: { cwd: '' } }),
    });
    assert.equal(promptCalls.length, beforeInvalid, 'excluded session never reaches prompt');
    assert.equal(acks.at(-1).state, 'rejected');
    assert.equal(acks.at(-1).code, 'excluded');
    jobs = [{ requestId: 'rid-6', sessionId: 's-cold', text: 'cold', mode: 'queue' }];
    await plugin.pollRepliesOnce(fakeCtx, { pluginConfig: cfg(true), hookConfig, sessionFor: () => undefined });
    assert.equal(promptCalls.length, beforeInvalid, 'cold/unverified session fails closed');
    assert.equal(acks.at(-1).state, 'rejected');
    assert.equal(acks.at(-1).code, 'session_unverified');
    jobs = [{ requestId: 'rid-7', sessionId: 's-cold', text: 'cold', mode: 'queue' }];
    await plugin.pollRepliesOnce(fakeCtx, { pluginConfig: cfg(true), hookConfig });
    assert.equal(promptCalls.length, beforeInvalid, 'missing sessionFor fails closed');
    assert.equal(acks.at(-1).code, 'session_unverified');
    assert.equal(plugin.validReplyJob({ requestId: 'r', sessionId: 's', text: 'hi' }).mode, 'queue');
  } finally {
    jobs = [];
    await handle.close();
  }
});

test('R14 DSH plugin event correlation: user/message rpcId -> turn_end reply_request_ids', async () => {
  // @ts-expect-error plain JS plugin without declarations
  const plugin: any = await import('../../../integrations/dsh-plugin/index.js');
  const received: any[] = [];
  const handle = await startHookServer({ token: 'hook-token', onClaude: () => {}, onDsh: (payload) => { received.push(payload); } });
  try {
    const base = handle.url.replace(/\/hook\/claude$/, '');
    const handlers: Record<string, any> = {};
    const ctx = { on: (name: string, fn: any) => { handlers[name] = fn; } };
    plugin.apply(ctx, {
      pluginConfig: { replies: false, excludeCwd: [], excludeSessionIds: [] },
      hookConfig: { token: 'hook-token', dsh_url: base + '/hook/dsh' },
    });
    const session = { id: 's-evt', header: { cwd: 'F:/proj' } };
    handlers['session/event'](session, { type: 'user/message', data: { source: { kind: 'user', rpcId: 'rpc-1' }, content: [] } });
    handlers['session/event'](session, { type: 'user/message', data: { source: { kind: 'time-context' }, content: [] } });
    handlers['session/event'](session, { type: 'turn/end', data: { turn: 7, reason: { kind: 'completed' }, text: 'x' } });
    await waitFor(() => received.length === 1, 'turn_end post');
    assert.deepEqual(received[0].reply_request_ids, ['rpc-1']);
    assert.equal(received[0].kind, 'turn_end');
    assert.equal(received[0].session_id, 's-evt');

    handlers['session/event'](session, { type: 'turn/end', data: { turn: 8, reason: { kind: 'completed' }, text: 'y' } });
    await waitFor(() => received.length === 2, 'second turn_end post');
    assert.deepEqual(received[1].reply_request_ids, [], 'rpc ids do not leak across turns');

    handlers['session/event'](session, { type: 'user/message', data: { source: { kind: 'user', rpcId: 'rpc-2' }, content: [] } });
    handlers['session/event'](session, { type: 'turn/end', data: { turn: 9, reason: { kind: 'error' }, text: 'z' } });
    await waitFor(() => received.length === 3, 'third turn_end post');
    assert.deepEqual(received[2].reply_request_ids, ['rpc-2']);
  } finally {
    await handle.close();
  }
});

test('R14 DSH plugin reply poller is optional-injected via sessionController and stops on effect dispose', async () => {
  // @ts-expect-error plain JS plugin without declarations
  const plugin: any = await import('../../../integrations/dsh-plugin/index.js');
  const realFetch = globalThis.fetch;
  let fetchCalls = 0;
  let stop: any;
  let injected: any;
  try {
    (globalThis as any).fetch = async () => { fetchCalls += 1; return { ok: true, json: async () => ({ jobs: [] }) }; };
    const replyCtx = {
      sessionController: { prompt: async () => ({ accepted: true }) },
      effect: (fn: any) => { stop = fn(); },
    };
    const ctx = { on: () => {}, inject: (deps: any, cb: any) => { injected = deps; cb(replyCtx); } };
    plugin.apply(ctx, {
      pluginConfig: { replies: true, excludeCwd: [], excludeSessionIds: [] },
      hookConfig: { token: 't', dsh_reply_next_url: 'http://127.0.0.1:1/next', dsh_reply_ack_url: 'http://127.0.0.1:1/ack' },
      replyPollIntervalMs: 10,
    });
    assert.deepEqual(injected, ['sessionController']);
    await waitFor(() => fetchCalls >= 1, 'poller started');
    assert.equal(typeof stop, 'function');
    stop();
    await delay(30);
    const settled = fetchCalls;
    await delay(60);
    assert.equal(fetchCalls, settled, 'disposed poller stops fetching');
  } finally {
    (globalThis as any).fetch = realFetch;
  }
});

test('R14 F2/F4 plugin: session header required; failed turn_end POST retries with the same reply ids', async () => {
  // @ts-expect-error plain JS plugin without declarations
  const plugin: any = await import('../../../integrations/dsh-plugin/index.js');
  const realFetch = globalThis.fetch;
  const posts: any[] = [];
  let remainingFailures = 0;
  try {
    (globalThis as any).fetch = async (_url: any, init: any) => {
      if (init && init.method === 'POST') {
        posts.push(JSON.parse(String(init.body)));
        if (remainingFailures > 0) { remainingFailures -= 1; throw new Error('hozo offline'); }
        return { ok: true, status: 200 };
      }
      return { ok: true, json: async () => ({ jobs: [] }) };
    };
    const handlers: Record<string, any> = {};
    const ctx = { on: (name: string, fn: any) => { handlers[name] = fn; } };
    plugin.apply(ctx, {
      pluginConfig: { replies: false, excludeCwd: [], excludeSessionIds: [] },
      hookConfig: { token: 't', dsh_url: 'http://127.0.0.1:1/hook/dsh' },
      turnEndRetryDelaysMs: [5, 10, 20],
    });
    const session = { id: 's-retry', header: { cwd: 'F:/proj' } };
    handlers['session/event'](session, { type: 'user/message', data: { source: { kind: 'user', rpcId: 'rpc-retry' }, content: [] } });
    remainingFailures = 2;
    handlers['session/event'](session, { type: 'turn/end', data: { turn: 4, reason: { kind: 'completed' }, text: 'ok' } });
    await waitFor(() => posts.length >= 3, 'turn_end retry reaches success');
    assert.equal(posts.length, 3, 'two failed POSTs are retried until success');
    for (const post of posts) {
      assert.equal(post.kind, 'turn_end');
      assert.deepEqual(post.reply_request_ids, ['rpc-retry']);
      assert.equal(post.turn, 4);
    }
  } finally {
    (globalThis as any).fetch = realFetch;
  }
});

test('R14 F4 daemon: ingest throw still applies reply completion; spool replay re-ingests turn_end', async () => {
  const s = await setup();
  let daemon2: Awaited<ReturnType<typeof startAttentionDaemon>> | undefined;
  try {
    const prior = normalizeDshEvent({ kind: 'turn_end', session_id: 's-f4', turn: 1, reason: { kind: 'completed' }, text: 'prior' })!;
    const ledger = new Ledger(s.ledgerPath);
    ledger.append({ kind: 'request_received', at: new Date().toISOString(), request: prior });
    const reply = requestDshReply(ledger, { itemId: prior.id, text: 'please continue' }).reply!;
    applyDshReplyAck(ledger, { requestId: reply.replyId, state: 'accepted' });
    assert.equal(latestDshRepliesById(ledger.all()).get(reply.replyId)!.state, 'accepted');

    // Make frame loading throw inside ingest; the turn_end POST must still record reply completion via processHook finally.
    writeFileSync(s.framePath, 'not a frame — loadFrame will throw\n');
    const postRes = await postJson(s.hookBase + '/hook/dsh', {
      kind: 'turn_end', session_id: 's-f4', turn: 2, reason: { kind: 'completed' }, text: 'final', reply_request_ids: [reply.replyId],
    }, { Authorization: 'Bearer ' + s.hookToken });
    assert.equal(postRes.status, 200);
    assert.equal(latestDshRepliesById(new Ledger(s.ledgerPath).all()).get(reply.replyId)!.state, 'completed', 'completion applied even though ingest threw');
    const spoolPath = join(s.dir, 'retry.jsonl');
    const spooled = readFileSync(spoolPath, 'utf8');
    assert.match(spooled, /"kind":"dsh"/);
    assert.match(spooled, /"reply_request_ids":\[".*"\]/);

    // Restore the frame and restart daemon: startup tick replays the spool (processHook finally runs again).
    writeFileSync(s.framePath, FRAME);
    await s.daemon.close();
    daemon2 = await startAttentionDaemon({
      token: 'hook-token', port: 0, framePath: s.framePath, ledgerPath: s.ledgerPath,
      sourcesPath: join(s.dir, 'sources.yaml'), heartbeatPath: join(s.dir, 'daemon.json'), spoolPath,
      config, uiPort: 0,
    });
    const retryRequestId = normalizeDshEvent({ kind: 'turn_end', session_id: 's-f4', turn: 2, reason: { kind: 'completed' }, text: 'final' })!.id;
    await waitFor(() => new Ledger(s.ledgerPath).all().some((e): e is Extract<LedgerEvent, { kind: 'request_received' }> => e.kind === 'request_received' && e.request.id === retryRequestId) && readFileSync(spoolPath, 'utf8').trim() === '', 'spool replay ingests turn_end and drains spool');
    assert.equal(readFileSync(spoolPath, 'utf8').trim(), '', 'spool drained after replay');
    assert.equal(latestDshRepliesById(new Ledger(s.ledgerPath).all()).get(reply.replyId)!.state, 'completed', 'reply stays completed after replay');
  } finally {
    if (daemon2) await daemon2.close();
    try { await s.daemon.close(); } catch {}
  }
});

test('R14 hook.json reply URLs derive from the hook base URL', () => {
  assert.deepEqual(dshReplyHookUrls('http://127.0.0.1:17347/hook/claude'), {
    dsh_reply_next_url: 'http://127.0.0.1:17347/hook/dsh/replies/next',
    dsh_reply_ack_url: 'http://127.0.0.1:17347/hook/dsh/replies/ack',
  });
});
