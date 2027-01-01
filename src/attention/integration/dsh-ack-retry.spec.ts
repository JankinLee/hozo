import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';

const delay = (ms: number) => new Promise(r => setTimeout(r, ms));
async function waitFor<T>(fn: () => Promise<T | undefined> | T | undefined, what: string): Promise<T> {
  for (let i = 0; i < 250; i++) { const v = await fn(); if (v) return v; await delay(20); }
  throw new Error('timeout waiting for ' + what);
}

test('DSH plugin acks retry bounded times after a transient failure and stop once acknowledged', async () => {
  // @ts-expect-error the DSH plugin is plain JS and has no declaration file
  const plugin: any = await import('../../../integrations/dsh-plugin/index.js');
  let approvalAcks = 0;
  let questionAcks = 0;
  let approvalRequests = 0;
  let questionRequests = 0;
  const server = createServer((req, res) => {
    req.resume();
    const send = (status: number, body: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (req.method === 'POST' && req.url === '/hook/dsh/approval') {
      approvalRequests += 1;
      send(200, { handled: true, outcome: 'allowed-once', resolutionId: 'res-retry-approval', ackUrl: '/hook/dsh/approval/ack' });
      return;
    }
    if (req.method === 'POST' && req.url === '/hook/dsh/approval/ack') {
      approvalAcks += 1;
      send(approvalAcks === 1 ? 500 : 200, { ok: approvalAcks >= 2 });
      return;
    }
    if (req.method === 'POST' && req.url === '/hook/dsh/question') {
      questionRequests += 1;
      send(200, { handled: true, answers: [{ id: 'q1', selected: ['A'] }], resolutionId: 'res-retry-question', ackUrl: '/hook/dsh/question/ack' });
      return;
    }
    if (req.method === 'POST' && req.url === '/hook/dsh/question/ack') {
      questionAcks += 1;
      send(questionAcks === 1 ? 500 : 200, { ok: questionAcks >= 2 });
      return;
    }
    send(404, { error: 'not found' });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as any).port as number;
  const base = 'http://127.0.0.1:' + port;
  try {
    // Approval: the ack is sent only after approval/asked + host approval/decided; first POST fails 500.
    plugin.noteApprovalSessionEvent({ type: 'approval/asked', data: { id: 'appr-retry', toolName: 'bash', callId: 'call-retry' } }, { id: 's1' });
    const req = { agent: { id: 'a1', session: { id: 's1', header: { cwd: 'F:/proj' } } }, toolName: 'bash', callId: 'call-retry', reason: 'retry test' };
    const approvalOutcome = await plugin.answerApproval(req, async () => 'next-called', {
      pluginConfig: { approvals: true, excludeCwd: [], excludeSessionIds: [] },
      hookConfig: { token: 'hook-token', dsh_approval_url: base + '/hook/dsh/approval' },
      timeoutMs: 5000,
    });
    assert.equal(approvalOutcome, 'allowed-once');
    assert.equal(approvalRequests, 1);
    assert.equal(approvalAcks, 0, 'ack waits for the host approval/decided event');
    plugin.noteApprovalSessionEvent({ type: 'approval/decided', data: { id: 'appr-retry', outcome: 'allowed-once' } }, { id: 's1' });
    await waitFor(() => approvalAcks >= 2 ? true : undefined, 'approval ack retry');
    await delay(400);
    assert.equal(approvalAcks, 2, 'first ack 500 is retried once, then the 200 stops further attempts');
    // Question: ack failure retries once before returning answers; answers are still returned to the source.
    const questionReq = { questions: [{ id: 'q1', question: 'Pick?' }], agent: { id: 'a1', session: { id: 's1', header: { cwd: 'F:/proj' } } }, signal: new AbortController().signal, timeout: { id: 'deadline-1' } };
    const questionOut = await plugin.answerQuestion(questionReq, async () => 'next-called', {
      pluginConfig: { questions: true, approvals: false, excludeCwd: [], excludeSessionIds: [] },
      hookConfig: { token: 'hook-token', dsh_question_url: base + '/hook/dsh/question' },
      timeoutMs: 5000,
    });
    assert.deepEqual(questionOut, { answers: [{ id: 'q1', selected: ['A'] }] });
    assert.equal(questionRequests, 1);
    assert.equal(questionAcks, 2, 'first question ack 500 is retried once');
    await delay(400);
    assert.equal(questionAcks, 2, 'no extra question ack attempts after success');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
