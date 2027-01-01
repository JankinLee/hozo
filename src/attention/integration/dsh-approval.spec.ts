import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { startAttentionDaemon } from '../transport/daemon.js';
import { loadFrame } from '../application/frame.js';
import { deriveMemories } from '../application/autonomy-memory.js';
import { Ledger } from '../infrastructure/ledger.js';
import { normalizeDshApproval } from '../adapters/integrations/dsh.js';
import { terminalStates } from '../core/terminal-state.js';
import { traceRequest } from '../core/trace.js';
import type { LedgerEvent } from '../core/types.js';

// Isolate from the developer's hozo.config.json: the streaming prepare fakes below
// depend on the runtime default; a local attention.runtime=false must not change this suite.
const isolatedConfigDir = mkdtempSync(join(tmpdir(), 'hozo-dsh-approval-config-'));
const isolatedConfigPath = join(isolatedConfigDir, 'hozo.config.json');
writeFileSync(isolatedConfigPath, JSON.stringify({ attention: { runtime: true }, model: { provider: 'deepseek', name: 'deepseek-flash', apiKey: 'sk-test-ready' } }));
delete process.env.HOZO_ATTENTION_RUNTIME; // isolate from an externally disabled runtime as well
process.env.HOZO_CONFIG = isolatedConfigPath;

const FRAME = [
  '# frame', '', '```yaml',
  'domain: work', 'version: 1', 'status: active', 'todo: []',
  'never: ["never-match"]',
  'goal:', '  - { id: g1, text: "dsh approval", doneWhen: "ok" }',
  'outOfScope: []',
  'windows:', '  - { id: w1, start: "00:00", end: "23:59", depth: deep, days: [all] }',
  'priorityRules: []',
  'budget: { deepPerDay: 50, glancePerDay: 50, interruptionsPerHour: 50 }',
  '```', '',
].join('\n');

const config = { intervalSeconds: 3600, excludeCwd: [], excludeSessionIds: [], prepareLlm: false, judgeLlm: false };
const delay = (ms: number) => new Promise(r => setTimeout(r, ms));

function streamResult(text: string) {
  return {
    stream: new ReadableStream({
      start(controller) {
        controller.enqueue({ type: 'stream-start', warnings: [] });
        controller.enqueue({ type: 'text-start', id: '1' });
        controller.enqueue({ type: 'text-delta', id: '1', delta: text });
        controller.enqueue({ type: 'text-end', id: '1' });
        controller.enqueue({ type: 'finish', finishReason: 'stop', usage: { inputTokens: 5, outputTokens: 3, totalTokens: 8 } });
        controller.close();
      },
    }),
    rawCall: { rawPrompt: null, rawSettings: {} },
    rawResponse: { headers: {} },
  };
}

async function setup(dshEnabled = true, frameText = FRAME, extra: any = {}) {
  const { beforeStart, ...daemonExtra } = extra;
  const dir = mkdtempSync(join(tmpdir(), 'hozo-dsh-approval-'));
  const framePath = join(dir, 'frame.md');
  const ledgerPath = join(dir, 'ledger.jsonl');
  const sourcesPath = join(dir, 'sources.yaml');
  writeFileSync(framePath, frameText);
  writeFileSync(sourcesPath, 'version: 1\nsources:\n  dsh:\n    enabled: ' + (dshEnabled ? 'true' : 'false') + '\n');
  if (typeof beforeStart === 'function') beforeStart({ dir, framePath, ledgerPath, sourcesPath });
  const daemon = await startAttentionDaemon({
    token: 'hook-token', port: 0, framePath, ledgerPath, sourcesPath,
    heartbeatPath: join(dir, 'daemon.json'), spoolPath: join(dir, 'retry.jsonl'),
    config, uiPort: 0,
    ...daemonExtra,
  });
  assert.ok(daemon.ui, 'ui server should start on uiPort=0');
  const html = await (await fetch(daemon.ui!.url)).text();
  const m = /<meta name="hozo-token" content="([^"]+)"/.exec(html);
  assert.ok(m, 'ui token should be embedded');
  return { dir, daemon, ledgerPath, token: m![1], ui: daemon.ui!.url, approvalUrl: daemon.handle.url.replace('/hook/claude', '/hook/dsh/approval') };
}

function approvalPayload(id: string, tool = 'bash', reason = 'need permission to run') {
  return { kind: 'approval_request', request_id: id, session_id: 's1', cwd: 'F:/proj', tool_name: tool, call_id: 'call-' + id, reason };
}

async function waitFor<T>(fn: () => Promise<T | undefined>, what: string): Promise<T> {
  for (let i = 0; i < 150; i++) {
    const v = await fn();
    if (v) return v;
    await delay(20);
  }
  throw new Error('timeout waiting for ' + what);
}

/** Test-side DSH source acknowledgement (same POST the real plugin sends after consuming outcome). */
async function ackDsh(s: { approvalUrl: string }, body: any): Promise<void> {
  const r = await fetch(new URL(body.ackUrl, s.approvalUrl), {
    method: 'POST', headers: { authorization: 'Bearer hook-token', 'content-type': 'application/json' },
    body: JSON.stringify({ resolutionId: body.resolutionId, outcome: body.outcome }),
  });
  assert.equal(r.status, 200);
}

test('normalizeDshApproval keeps stable sourceRef and is decide/priority 2', () => {
  const r = normalizeDshApproval(approvalPayload('abc') as any);
  assert.equal(r?.id, 'dsh:approval:abc');
  assert.equal(r?.class, 'decide');
  assert.equal(r?.priority, 2);
  assert.equal(r?.sourceRef?.approvalRequestId, 'abc');
  assert.equal(r?.sourceRef?.toolName, 'bash');
  assert.equal(r?.noMerge, true);
  assert.equal(r?.deadline, undefined, 'DSH protocol timeout must not become an attention deadline');
  assert.ok(typeof r?.sourceRef?.responseDeadline === 'string' && Date.parse(r.sourceRef.responseDeadline) > Date.now());
  assert.equal(normalizeDshApproval({ kind: 'approval_request' }), null);
});

test('DSH approval roundtrip: allow_once becomes allowed-once with resolution receipt', async () => {
  const s = await setup();
  try {
    const approval = fetch(s.approvalUrl, {
      method: 'POST', headers: { authorization: 'Bearer hook-token', 'content-type': 'application/json' },
      body: JSON.stringify(approvalPayload('allow-1')),
    });
    const id = 'dsh:approval:allow-1';
    const item = await waitFor(async () => {
      const j: any = await (await fetch(s.ui + 'api/inbox')).json();
      return j.items.find((x: any) => x.id === id);
    }, 'approval inbox item');
    assert.deepEqual(item.pendingAction.options.map((o: any) => o.verb), ['allow_once', 'reject']);
    const res = await fetch(s.ui + 'api/resolution', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-hozo-token': s.token },
      body: JSON.stringify({ requestId: id, verb: 'allow_once' }),
    });
    assert.equal(res.status, 200);
    assert.equal((await res.json() as any).outcome, 'allowed-once');
    const approvalRes = await approval;
    assert.equal(approvalRes.status, 200);
    const body: any = await approvalRes.json();
    assert.equal(body.handled, true);
    assert.equal(body.outcome, 'allowed-once');
    await ackDsh(s, body);
    const events = new Ledger(s.ledgerPath).all() as LedgerEvent[];
    const resolutions = events.filter((e): e is Extract<LedgerEvent, { kind: 'resolution' }> => e.kind === 'resolution');
    assert.deepEqual(resolutions.map(e => e.resolution.status), ['submitted', 'succeeded']);
    assert.equal(resolutions.at(-1)?.resolution.receipt?.outcome, 'allowed-once');
    assert.equal(resolutions.at(-1)?.resolution.capability, 'dsh.approval');
    assert.match(traceRequest(events, id).map(x => x.text).join('\n'), /resolution succeeded .*outcome=allowed-once/);
    await delay(30);
    const after: any = await (await fetch(s.ui + 'api/inbox')).json();
    assert.equal(after.items.some((x: any) => x.id === id), false, 'resolved item should leave pending');
    const again = await fetch(s.ui + 'api/resolution', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': s.token }, body: JSON.stringify({ requestId: id, verb: 'reject' }) });
    assert.equal(again.status, 404);
  } finally { await s.daemon.close(); }
});

test('DSH source ack is required: outcome response alone stays submitted until ack', async () => {
  const s = await setup();
  try {
    const approval = fetch(s.approvalUrl, { method: 'POST', headers: { authorization: 'Bearer hook-token', 'content-type': 'application/json' }, body: JSON.stringify(approvalPayload('ack-required-1')) });
    const id = 'dsh:approval:ack-required-1';
    await waitFor(async () => { const j: any = await (await fetch(s.ui + 'api/inbox')).json(); return j.items.find((x: any) => x.id === id); }, 'approval item');
    const res = await fetch(s.ui + 'api/resolution', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': s.token }, body: JSON.stringify({ requestId: id, verb: 'allow_once' }) });
    assert.equal(res.status, 200);
    const body: any = await (await approval).json();
    assert.equal(body.outcome, 'allowed-once');
    await delay(30);
    const pre = new Ledger(s.ledgerPath).all().filter((e): e is Extract<LedgerEvent, { kind: 'resolution' }> => e.kind === 'resolution' && e.resolution.requestId === id).map(e => e.resolution.status);
    assert.deepEqual(pre, ['submitted'], 'must not mark succeeded until source ack');
    const ackUrl = new URL(body.ackUrl, s.approvalUrl);
    for (const invalid of [{ resolutionId: body.resolutionId }, { resolutionId: body.resolutionId, outcome: 123 }, { resolutionId: body.resolutionId, outcome: 'rejected' }]) {
      const bad = await fetch(ackUrl, { method: 'POST', headers: { authorization: 'Bearer hook-token', 'content-type': 'application/json' }, body: JSON.stringify(invalid) });
      assert.equal(bad.status, 409);
    }
    const stillSubmitted = new Ledger(s.ledgerPath).all().filter((e): e is Extract<LedgerEvent, { kind: 'resolution' }> => e.kind === 'resolution' && e.resolution.requestId === id).map(e => e.resolution.status);
    assert.deepEqual(stillSubmitted, ['submitted'], 'invalid or mismatched ack must not settle success');
    await ackDsh(s, body);
    const post = new Ledger(s.ledgerPath).all().filter((e): e is Extract<LedgerEvent, { kind: 'resolution' }> => e.kind === 'resolution' && e.resolution.requestId === id).map(e => e.resolution.status);
    assert.deepEqual(post, ['submitted', 'succeeded']);
  } finally { await s.daemon.close(); }
});

test('DSH approval roundtrip: reject becomes rejected; invalid verb leaves pending', async () => {
  const s = await setup();
  try {
    const approval = fetch(s.approvalUrl, { method: 'POST', headers: { authorization: 'Bearer hook-token', 'content-type': 'application/json' }, body: JSON.stringify(approvalPayload('reject-1')) });
    const id = 'dsh:approval:reject-1';
    await waitFor(async () => { const j: any = await (await fetch(s.ui + 'api/inbox')).json(); return j.items.find((x: any) => x.id === id); }, 'approval item');
    const bad = await fetch(s.ui + 'api/resolution', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': s.token }, body: JSON.stringify({ requestId: id, verb: 'maybe' }) });
    assert.equal(bad.status, 400);
    const res = await fetch(s.ui + 'api/resolution', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': s.token }, body: JSON.stringify({ requestId: id, verb: 'reject' }) });
    assert.equal(res.status, 200);
    assert.equal((await res.json() as any).outcome, 'rejected');
    const body: any = await (await approval).json();
    assert.equal(body.outcome, 'rejected');
    await ackDsh(s, body);
    const ev = new Ledger(s.ledgerPath).all().filter((e): e is Extract<LedgerEvent, { kind: 'resolution' }> => e.kind === 'resolution');
    assert.equal(ev.at(-1)?.resolution.status, 'succeeded');
    assert.equal(ev.at(-1)?.resolution.verb, 'reject');
    assert.equal(ev.at(-1)?.resolution.receipt?.outcome, 'rejected');
  } finally { await s.daemon.close(); }
});

test('disabled dsh source: approval payload is not claimed and is not ingested', async () => {
  const s = await setup(false);
  try {
    const r = await fetch(s.approvalUrl, { method: 'POST', headers: { authorization: 'Bearer hook-token', 'content-type': 'application/json' }, body: JSON.stringify(approvalPayload('off-1')) });
    const body: any = await r.json();
    assert.equal(body.handled, false);
    assert.equal(new Ledger(s.ledgerPath).all().length, 0);
  } finally { await s.daemon.close(); }
});

test('abort cancels the pending approval and leaves a cancelled resolution', async () => {
  const s = await setup();
  try {
    const ctrl = new AbortController();
    const approval = fetch(s.approvalUrl, { method: 'POST', headers: { authorization: 'Bearer hook-token', 'content-type': 'application/json' }, body: JSON.stringify(approvalPayload('abort-1')), signal: ctrl.signal }).catch(() => null);
    const id = 'dsh:approval:abort-1';
    await waitFor(async () => { const j: any = await (await fetch(s.ui + 'api/inbox')).json(); return j.items.find((x: any) => x.id === id); }, 'approval item');
    ctrl.abort();
    const final = await waitFor(async () => {
      const ev = new Ledger(s.ledgerPath).all().filter((e): e is Extract<LedgerEvent, { kind: 'resolution' }> => e.kind === 'resolution');
      return ev.find(e => e.resolution.requestId === id && e.resolution.status === 'cancelled');
    }, 'cancelled resolution');
    assert.equal(final.resolution.verb, undefined);
    assert.equal(final.resolution.by, undefined);
    assert.equal(final.resolution.receipt?.outcome, 'cancelled');
    const st = terminalStates(new Ledger(s.ledgerPath).all());
    assert.notEqual(st.get(id), 'resolved', 'cancelled must not be closed');
    const afterCancel: any = await (await fetch(s.ui + 'api/inbox')).json();
    assert.ok(afterCancel.items.some((x: any) => x.id === id), 'cancelled item stays in pending inbox');
    await approval;
  } finally { await s.daemon.close(); }
});
test('DSH plugin approval answerer: opt-in + Hozo pending decision roundtrip', async () => {
  // @ts-expect-error the DSH plugin is plain JS and has no declaration file
  const plugin: any = await import('../../../integrations/dsh-plugin/index.js');
  const s = await setup();
  try {
    const req = { agent: { id: 'a1', session: { id: 's1', header: { cwd: 'F:/proj' } } }, toolName: 'bash', callId: 'c1', reason: 'need to run' };
    const options = { approvals: true, excludeCwd: [], excludeSessionIds: [] };
    const hook = { token: 'hook-token', dsh_approval_url: s.approvalUrl };
    const pending = plugin.answerApproval(req, async () => 'next-called', { pluginConfig: options, hookConfig: hook, timeoutMs: 20000 });
    const item = await waitFor(async () => {
      const j: any = await (await fetch(s.ui + 'api/inbox')).json();
      return j.items.find((x: any) => x.id.startsWith('dsh:approval:'));
    }, 'plugin-generated approval item');
    const res = await fetch(s.ui + 'api/resolution', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': s.token }, body: JSON.stringify({ requestId: item.id, verb: 'allow_once' }) });
    assert.equal(res.status, 200);
    assert.equal(await pending, 'allowed-once');
    const ignored = await plugin.answerApproval(req, async () => 'next-called', { pluginConfig: { ...options, approvals: false }, hookConfig: hook });
    assert.equal(ignored, 'next-called');
    const excluded = await plugin.answerApproval(req, async () => 'next-called', { pluginConfig: { ...options, excludeSessionIds: ['s1'] }, hookConfig: hook });
    assert.equal(excluded, 'next-called');
  } finally { await s.daemon.close(); }
});

test('DSH host approval/decided triggers ack; before host decision it stays submitted', async () => {
  // @ts-expect-error the DSH plugin is plain JS and has no declaration file
  const plugin: any = await import('../../../integrations/dsh-plugin/index.js');
  const s = await setup();
  try {
    const req = { agent: { id: 'a1', session: { id: 's1', header: { cwd: 'F:/proj' } } }, toolName: 'bash', callId: 'host-ack-call-1', reason: 'host ack test' };
    plugin.noteApprovalSessionEvent({ type: 'approval/asked', data: { id: 'appr-host-1', toolName: 'bash', callId: 'host-ack-call-1' } });
    const pending = plugin.answerApproval(req, async () => 'next-called', { pluginConfig: { approvals: true, excludeCwd: [], excludeSessionIds: [] }, hookConfig: { token: 'hook-token', dsh_approval_url: s.approvalUrl }, timeoutMs: 20000 });
    const item = await waitFor(async () => { const j: any = await (await fetch(s.ui + 'api/inbox')).json(); return j.items.find((x: any) => x.id.startsWith('dsh:approval:')); }, 'host ack approval item');
    const res = await fetch(s.ui + 'api/resolution', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': s.token }, body: JSON.stringify({ requestId: item.id, verb: 'allow_once' }) });
    assert.equal(res.status, 200);
    assert.equal(await pending, 'allowed-once');
    await delay(30);
    let statuses = new Ledger(s.ledgerPath).all().filter((e): e is Extract<LedgerEvent, { kind: 'resolution' }> => e.kind === 'resolution' && e.resolution.requestId === item.id).map(e => e.resolution.status);
    assert.deepEqual(statuses, ['submitted'], 'answerApproval returned before DSH host decision; must not be succeeded yet');
    plugin.noteApprovalSessionEvent({ type: 'approval/decided', data: { id: 'appr-host-1', outcome: 'allowed-once' } });
    await waitFor(async () => {
      statuses = new Ledger(s.ledgerPath).all().filter((e): e is Extract<LedgerEvent, { kind: 'resolution' }> => e.kind === 'resolution' && e.resolution.requestId === item.id).map(e => e.resolution.status);
      return statuses.includes('succeeded') ? true : undefined;
    }, 'succeeded after host approval/decided');
    assert.deepEqual(statuses, ['submitted', 'succeeded']);
  } finally { await s.daemon.close(); }
});

test('DSH no-callId approval correlates via session/toolName and acks only after host decided', async () => {
  // @ts-expect-error the DSH plugin is plain JS and has no declaration file
  const plugin: any = await import('../../../integrations/dsh-plugin/index.js');
  const s = await setup();
  try {
    const req = { agent: { id: 'a1', session: { id: 's1', header: { cwd: 'F:/proj' } } }, toolName: 'bash', reason: 'no callid' };
    plugin.noteApprovalSessionEvent({ type: 'approval/asked', data: { id: 'appr-nocall-1', toolName: 'bash' } }, { id: 's1' });
    const pending = plugin.answerApproval(req, async () => 'next-called', { pluginConfig: { approvals: true, excludeCwd: [], excludeSessionIds: [] }, hookConfig: { token: 'hook-token', dsh_approval_url: s.approvalUrl }, timeoutMs: 20000 });
    const item = await waitFor(async () => { const j: any = await (await fetch(s.ui + 'api/inbox')).json(); return j.items.find((x: any) => x.id.startsWith('dsh:approval:')); }, 'no-callid approval item');
    const res = await fetch(s.ui + 'api/resolution', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': s.token }, body: JSON.stringify({ requestId: item.id, verb: 'allow_once' }) });
    assert.equal(res.status, 200);
    assert.equal(await pending, 'allowed-once');
    await delay(30);
    let statuses = new Ledger(s.ledgerPath).all().filter((e): e is Extract<LedgerEvent, { kind: 'resolution' }> => e.kind === 'resolution' && e.resolution.requestId === item.id).map(e => e.resolution.status);
    assert.deepEqual(statuses, ['submitted'], 'no-callId must not ack early either');
    plugin.noteApprovalSessionEvent({ type: 'approval/decided', data: { id: 'appr-nocall-1', outcome: 'allowed-once' } });
    await waitFor(async () => {
      statuses = new Ledger(s.ledgerPath).all().filter((e): e is Extract<LedgerEvent, { kind: 'resolution' }> => e.kind === 'resolution' && e.resolution.requestId === item.id).map(e => e.resolution.status);
      return statuses.includes('succeeded') ? true : undefined;
    }, 'succeeded after host decided without callId');
    assert.deepEqual(statuses, ['submitted', 'succeeded']);
  } finally { await s.daemon.close(); }
});

test('overlapping no-callId approvals fail closed: no asked reuse, both stay submitted', async () => {
  // @ts-expect-error plain JS plugin
  const plugin: any = await import('../../../integrations/dsh-plugin/index.js');
  const s = await setup();
  try {
    const session = { id: 's-overlap', header: { cwd: 'F:/proj' } };
    const reqA = { agent: { id: 'a1', session }, toolName: 'bash', reason: 'overlap-A' };
    const reqB = { agent: { id: 'a1', session }, toolName: 'bash', reason: 'overlap-B' };
    plugin.noteApprovalSessionEvent({ type: 'approval/asked', data: { id: 'appr-overlap-A', toolName: 'bash' } }, session);
    plugin.noteApprovalSessionEvent({ type: 'approval/asked', data: { id: 'appr-overlap-B', toolName: 'bash' } }, session);
    const opts = { pluginConfig: { approvals: true, excludeCwd: [], excludeSessionIds: [] }, hookConfig: { token: 'hook-token', dsh_approval_url: s.approvalUrl }, timeoutMs: 20000 };
    const pa = plugin.answerApproval(reqA, async () => 'next-called', opts);
    const pb = plugin.answerApproval(reqB, async () => 'next-called', opts);
    const items = await waitFor(async () => { const j: any = await (await fetch(s.ui + 'api/inbox')).json(); const its = j.items.filter((x: any) => x.id.startsWith('dsh:approval:')); return its.length === 2 ? its : undefined; }, 'two overlapping approvals');
    const r1 = await fetch(s.ui + 'api/resolution', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': s.token }, body: JSON.stringify({ requestId: items[0].id, verb: 'allow_once' }) });
    const r2 = await fetch(s.ui + 'api/resolution', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': s.token }, body: JSON.stringify({ requestId: items[1].id, verb: 'reject' }) });
    assert.equal(r1.status, 200); assert.equal(r2.status, 200);
    assert.deepEqual([await pa, await pb].sort(), ['allowed-once', 'rejected']);
    await delay(30);
    const statuses = () => new Ledger(s.ledgerPath).all().filter((e): e is Extract<LedgerEvent, { kind: 'resolution' }> => e.kind === 'resolution').map(e => e.resolution.status);
    assert.deepEqual(statuses(), ['submitted', 'submitted']);
    plugin.noteApprovalSessionEvent({ type: 'approval/decided', data: { id: 'appr-overlap-A', outcome: 'allowed-once' } });
    plugin.noteApprovalSessionEvent({ type: 'approval/decided', data: { id: 'appr-overlap-B', outcome: 'rejected' } });
    await delay(100);
    assert.deepEqual(statuses(), ['submitted', 'submitted'], 'ambiguous no-callId matches must not ack or reuse an asked');
  } finally { await s.daemon.close(); }
});

test('two approval requests with the same summary are not merged', async () => {
  const s = await setup();
  try {
    const a = approvalPayload('same-a'); const b = approvalPayload('same-b');
    const fa = fetch(s.approvalUrl, { method: 'POST', headers: { authorization: 'Bearer hook-token', 'content-type': 'application/json' }, body: JSON.stringify(a) });
    const fb = fetch(s.approvalUrl, { method: 'POST', headers: { authorization: 'Bearer hook-token', 'content-type': 'application/json' }, body: JSON.stringify(b) });
    const ia = 'dsh:approval:same-a', ib = 'dsh:approval:same-b';
    await waitFor(async () => { const j: any = await (await fetch(s.ui + 'api/inbox')).json(); const ids = j.items.map((x: any) => x.id); return ids.includes(ia) && ids.includes(ib); }, 'both same-summary approval items');
    const events = new Ledger(s.ledgerPath).all();
    assert.equal(events.filter(e => e.kind === 'merge').length, 0);
    const r1 = await fetch(s.ui + 'api/resolution', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': s.token }, body: JSON.stringify({ requestId: ia, verb: 'allow_once' }) });
    const r2 = await fetch(s.ui + 'api/resolution', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': s.token }, body: JSON.stringify({ requestId: ib, verb: 'reject' }) });
    assert.equal(r1.status, 200); assert.equal(r2.status, 200);
    assert.equal((await (await fa).json() as any).outcome, 'allowed-once');
    assert.equal((await (await fb).json() as any).outcome, 'rejected');
  } finally { await s.daemon.close(); }
});

test('DSH protocol timeout does not override quiet hours; pending approval stays actionable without urgent', async () => {
  const quiet = FRAME.replace('priorityRules: []', 'priorityRules: []\nquiet:\n  - { start: "00:00", end: "23:59", days: [all] }')
    .replace('interruptionsPerHour: 50', 'interruptionsPerHour: 0');
  const s = await setup(true, quiet);
  try {
    const fa = fetch(s.approvalUrl, { method: 'POST', headers: { authorization: 'Bearer hook-token', 'content-type': 'application/json' }, body: JSON.stringify(approvalPayload('quiet-1')) });
    const id = 'dsh:approval:quiet-1';
    const item = await waitFor(async () => { const j: any = await (await fetch(s.ui + 'api/inbox')).json(); return j.surface.groups.find((g: any) => g.id === 'focus').items.find((x: any) => x.id === id); }, 'quiet-approval in focus');
    assert.notEqual(item.deliveryState.kind, 'urgent', 'transport timeout is not attention urgency');
    assert.equal(item.allocation.reason, 'quiet hours');
    assert.deepEqual(item.pendingAction.options.map((o: any) => o.verb), ['allow_once', 'reject']);
    const r = await fetch(s.ui + 'api/resolution', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': s.token }, body: JSON.stringify({ requestId: id, verb: 'allow_once' }) });
    assert.equal(r.status, 200);
    assert.equal((await (await fa).json() as any).outcome, 'allowed-once');
  } finally { await s.daemon.close(); }
});

test('concurrent double resolution only succeeds once', async () => {
  const s = await setup();
  try {
    const fa = fetch(s.approvalUrl, { method: 'POST', headers: { authorization: 'Bearer hook-token', 'content-type': 'application/json' }, body: JSON.stringify(approvalPayload('double-1')) });
    const id = 'dsh:approval:double-1';
    await waitFor(async () => { const j: any = await (await fetch(s.ui + 'api/inbox')).json(); return j.items.find((x: any) => x.id === id); }, 'approval item');
    const h = { 'content-type': 'application/json', 'x-hozo-token': s.token };
    const [r1, r2] = await Promise.all([
      fetch(s.ui + 'api/resolution', { method: 'POST', headers: h, body: JSON.stringify({ requestId: id, verb: 'allow_once' }) }),
      fetch(s.ui + 'api/resolution', { method: 'POST', headers: h, body: JSON.stringify({ requestId: id, verb: 'reject' }) }),
    ]);
    assert.deepEqual([r1.status, r2.status].sort(), [200, 404]);
    assert.equal((await (await fa).json() as any).outcome, 'allowed-once');
  } finally { await s.daemon.close(); }
});

test('plugin lease deadline makes Hozo return the approval to the native flow before the deadline; no decision is recorded', async () => {
  // @ts-expect-error plain JS plugin has no declaration file
  const plugin: any = await import('../../../integrations/dsh-plugin/index.js');
  const s = await setup();
  try {
    const req = { agent: { id: 'a1', session: { id: 's1', header: { cwd: 'F:/proj' } } }, toolName: 'bash', callId: 'c1', reason: 'need to run' };
    const out = await plugin.answerApproval(req, async () => 'next-called', { pluginConfig: { approvals: true, excludeCwd: [], excludeSessionIds: [] }, hookConfig: { token: 'hook-token', dsh_approval_url: s.approvalUrl }, timeoutMs: 80 });
    assert.equal(out, 'next-called', 'early fallback passes the decision back to the native source flow');
    const ev = await waitFor(async () => {
      const all = new Ledger(s.ledgerPath).all();
      const reqEv = all.find((e): e is Extract<LedgerEvent, { kind: 'request_received' }> => e.kind === 'request_received' && e.request.source === 'dsh');
      if (!reqEv) return undefined;
      return all.find((e): e is Extract<LedgerEvent, { kind: 'resolution' }> => e.kind === 'resolution' && e.resolution.requestId === reqEv.request.id && e.resolution.status === 'returned_to_source');
    }, 'returned_to_source resolution');
    assert.equal(ev.resolution.receipt, undefined);
    assert.equal(ev.resolution.verb, undefined);
    assert.equal(ev.resolution.by, undefined);
    assert.equal(ev.resolution.m10Feedback, undefined);
    assert.equal(ev.resolution.error, 'Hozo returned the source approval before its deadline');
    assert.equal(new Ledger(s.ledgerPath).all().some(e => e.kind === 'resolution' && (e.resolution.status === 'timeout' || e.resolution.status === 'succeeded' || e.resolution.status === 'submitted')), false, 'early fallback records no timeout or decision');
  } finally { await s.daemon.close(); }
});

test('plugin registers approval/request with prepend; offline Hozo falls back to next', async () => {
  // @ts-expect-error plain JS plugin has no declaration file
  const plugin: any = await import('../../../integrations/dsh-plugin/index.js');
  const calls: any[] = [];
  plugin.apply({ on: (name: string, fn: any, options: any) => calls.push({ name, fn, options }) });
  const h = calls.find(x => x.name === 'approval/request');
  assert.ok(h);
  assert.deepEqual(h.options, { prepend: true });
  const req = { agent: { id: 'a1', session: { id: 's1', header: { cwd: 'F:/proj' } } }, toolName: 'bash', callId: 'c1', reason: 'need to run' };
  const out = await plugin.answerApproval(req, async () => 'next-called', { pluginConfig: { approvals: true, excludeCwd: [], excludeSessionIds: [] }, hookConfig: { token: 'hook-token', dsh_approval_url: 'http://127.0.0.1:1/nope' }, timeoutMs: 2000 });
  assert.equal(out, 'next-called');
});

test('plugin passes through when Hozo handles:false (source disabled) or HTTP is non-200', async () => {
  // @ts-expect-error plain JS plugin has no declaration file
  const plugin: any = await import('../../../integrations/dsh-plugin/index.js');
  const off = await setup(false);
  try {
    const req = { agent: { id: 'a1', session: { id: 's1', header: { cwd: 'F:/proj' } } }, toolName: 'bash', callId: 'c1', reason: 'need to run' };
    const cfg = { approvals: true, excludeCwd: [], excludeSessionIds: [] };
    const out = await plugin.answerApproval(req, async () => 'next-called', { pluginConfig: cfg, hookConfig: { token: 'hook-token', dsh_approval_url: off.approvalUrl }, timeoutMs: 5000 });
    assert.equal(out, 'next-called');
    assert.equal(new Ledger(off.ledgerPath).all().length, 0);
  } finally { await off.daemon.close(); }
  const on = await setup(true);
  try {
    const req = { agent: { id: 'a1', session: { id: 's1', header: { cwd: 'F:/proj' } } }, toolName: 'bash', callId: 'c1', reason: 'need to run' };
    const out = await plugin.answerApproval(req, async () => 'next-called', { pluginConfig: { approvals: true, excludeCwd: [], excludeSessionIds: [] }, hookConfig: { token: 'wrong-token', dsh_approval_url: on.approvalUrl }, timeoutMs: 5000 });
    assert.equal(out, 'next-called');
    assert.equal(new Ledger(on.ledgerPath).all().length, 0);
  } finally { await on.daemon.close(); }
});

test('daemon close cancels a pending approval and does not hang', async () => {
  const s = await setup();
  let closed = false;
  try {
    const fa = fetch(s.approvalUrl, { method: 'POST', headers: { authorization: 'Bearer hook-token', 'content-type': 'application/json' }, body: JSON.stringify(approvalPayload('close-1')) }).catch(() => null);
    const id = 'dsh:approval:close-1';
    await waitFor(async () => { const j: any = await (await fetch(s.ui + 'api/inbox')).json(); return j.items.find((x: any) => x.id === id); }, 'approval item');
    let tid: any;
    const timeout = new Promise<never>((_, reject) => { tid = setTimeout(() => reject(new Error('daemon close hung')), 10000); });
    try { await Promise.race([s.daemon.close(), timeout]); } finally { clearTimeout(tid); }
    closed = true;
    const ev = new Ledger(s.ledgerPath).all().find((e): e is Extract<LedgerEvent, { kind: 'resolution' }> => e.kind === 'resolution' && e.resolution.requestId === id);
    assert.ok(ev);
    assert.equal(ev.resolution.status, 'cancelled');
    await fa;
  } finally { if (!closed) await s.daemon.close(); }
});
test('long-reason approval under autonomy level2 is not turned into an analysis escape/autoHandled', async () => {
  const frame2 = FRAME.replace('priorityRules: []', 'priorityRules: []\nautonomy: { level: 2 }');
  const s = await setup(true, frame2);
  try {
    const reason = 'x'.repeat(240);
    const fa = fetch(s.approvalUrl, { method: 'POST', headers: { authorization: 'Bearer hook-token', 'content-type': 'application/json' }, body: JSON.stringify(approvalPayload('long-1', 'bash', reason)) });
    const id = 'dsh:approval:long-1';
    const item = await waitFor(async () => { const j: any = await (await fetch(s.ui + 'api/inbox')).json(); return j.surface.groups.find((g: any) => g.id === 'focus').items.find((x: any) => x.id === id); }, 'long-reason approval in focus');
    assert.ok(item.pendingAction);
    const ev = new Ledger(s.ledgerPath).all();
    assert.equal(ev.filter(e => e.kind === 'escapes').length, 0);
    const alloc = [...ev].reverse().find((e): e is Extract<LedgerEvent, { kind: 'allocation' }> => e.kind === 'allocation' && e.allocation.requestIds.includes(id))!.allocation;
    assert.equal(alloc.disposition, 'accept');
    const r = await fetch(s.ui + 'api/resolution', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': s.token }, body: JSON.stringify({ requestId: id, verb: 'allow_once' }) });
    assert.equal(r.status, 200);
    assert.equal((await (await fa).json() as any).outcome, 'allowed-once');
  } finally { await s.daemon.close(); }
});

test('never-matched approval keeps pending buttons: promoted to focus, not falsely autoHandled', async () => {
  const f = FRAME.replace('never: ["never-match"]', 'never: ["bash"]');
  const s = await setup(true, f);
  try {
    const fa = fetch(s.approvalUrl, { method: 'POST', headers: { authorization: 'Bearer hook-token', 'content-type': 'application/json' }, body: JSON.stringify(approvalPayload('never-1')) });
    const id = 'dsh:approval:never-1';
    const item = await waitFor(async () => { const j: any = await (await fetch(s.ui + 'api/inbox')).json(); const g = j.surface.groups.find((x: any) => x.id === 'focus'); return g && g.items.find((x: any) => x.id === id); }, 'never approval item in focus');
    assert.equal(item.allocation.disposition, 'reject');
    assert.deepEqual(item.pendingAction.options.map((o: any) => o.verb), ['allow_once', 'reject']);
    const j: any = await (await fetch(s.ui + 'api/inbox')).json();
    assert.equal(j.surface.groups.find((x: any) => x.id === 'handled').items.some((x: any) => x.id === id), false);
    const status = await fetch(s.ui + 'api/status');
    assert.equal(status.status, 200, 'promoted pending orphan must not break /api/status');
    const r = await fetch(s.ui + 'api/resolution', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': s.token }, body: JSON.stringify({ requestId: id, verb: 'reject' }) });
    assert.equal(r.status, 200);
    assert.equal((await (await fa).json() as any).outcome, 'rejected');
  } finally { await s.daemon.close(); }
});
test('request.signal abort near the deadline is cancelled, not timeout', async () => {
  // @ts-expect-error plain JS plugin has no declaration file
  const plugin: any = await import('../../../integrations/dsh-plugin/index.js');
  const s = await setup();
  try {
    const ac = new AbortController();
    const req = { agent: { id: 'a1', session: { id: 's1', header: { cwd: 'F:/proj' } } }, toolName: 'bash', callId: 'near-deadline', reason: 'abort close to deadline', signal: ac.signal };
    const started = Date.now();
    const pending = plugin.answerApproval(req, async () => 'next-called', { pluginConfig: { approvals: true, excludeCwd: [], excludeSessionIds: [] }, hookConfig: { token: 'hook-token', dsh_approval_url: s.approvalUrl }, timeoutMs: 3000 });
    await waitFor(async () => { const j: any = await (await fetch(s.ui + 'api/inbox')).json(); return j.items.find((x: any) => x.request?.sourceRef?.callId === 'near-deadline'); }, 'near-deadline approval item');
    const wait = 2000 - (Date.now() - started);
    if (wait > 0) await delay(wait);
    ac.abort();
    const out = await pending;
    const elapsed = Date.now() - started;
    assert.equal(out, 'cancelled');
    assert.ok(elapsed < 3000, 'abort must happen before deadline: ' + elapsed);
    const ev = await waitFor(async () => {
      const all = new Ledger(s.ledgerPath).all();
      const reqEv = all.find((e): e is Extract<LedgerEvent, { kind: 'request_received' }> => e.kind === 'request_received' && e.request.sourceRef?.callId === 'near-deadline');
      if (!reqEv) return undefined;
      return all.find((e): e is Extract<LedgerEvent, { kind: 'resolution' }> => e.kind === 'resolution' && e.resolution.status === 'cancelled' && e.resolution.requestId === reqEv.request.id);
    }, 'cancelled resolution near deadline');
    assert.equal(ev.resolution.receipt?.outcome, 'cancelled');
    assert.equal(ev.resolution.by, undefined);
  } finally { await s.daemon.close(); }
});

function withAutonomyGrant(verb: 'allow_once' | 'reject', tool = 'bash') {
  return FRAME.replace('priorityRules: []', [
    'priorityRules: []',
    'autonomy:',
    '  level: 3',
    '  actionGrants:',
    '    - { capability: dsh.approval, verb: ' + verb + ', toolNames: [' + tool + '] }',
  ].join('\n'));
}

test('level3 exact actionGrant auto-resolves DSH allow_once as by:a_attn with authorization evidence', async () => {
  const s = await setup(true, withAutonomyGrant('allow_once', 'bash'), { config: { ...config, judgeLlm: true }, judgeFn: async () => m10SufficientJudge });
  try {
    const res = await fetch(s.approvalUrl, { method: 'POST', headers: { authorization: 'Bearer hook-token', 'content-type': 'application/json' }, body: JSON.stringify(approvalPayload('auto-1')) });
    assert.equal(res.status, 200);
    const body: any = await res.json();
    assert.equal(body.handled, true);
    assert.equal(body.outcome, 'allowed-once');
    await ackDsh(s, body);
    const id = 'dsh:approval:auto-1';
    const r = new Ledger(s.ledgerPath).all().filter((e): e is Extract<LedgerEvent, { kind: 'resolution' }> => e.kind === 'resolution' && e.resolution.requestId === id).map(e => e.resolution);
    assert.equal(r.length, 2);
    assert.equal(r[0].status, 'submitted');
    assert.equal(r[0].by, 'a_attn');
    assert.equal(r[1].status, 'succeeded');
    assert.equal(r[1].by, 'a_attn');
    assert.equal(r[1].verb, 'allow_once');
    assert.equal(r[1].authorization?.level, 3);
    assert.equal(r[1].authorization?.capability, 'bounded_act');
    assert.equal(r[1].authorization?.allowed, true);
    assert.equal(r[1].authorization?.grantCapability, 'dsh.approval');
    assert.equal(r[1].authorization?.grantVerb, 'allow_once');
    const st: any = await (await fetch(s.ui + 'api/autonomy')).json();
    assert.equal(st.capabilityStatus.find((x: any) => x.id === 'bounded_act')?.uses, 1);
  } finally { await s.daemon.close(); }
});

test('revoking autonomy/actionGrants stops A_attn acting: next approval requires the user', async () => {
  const s = await setup(true, withAutonomyGrant('allow_once', 'bash'), { config: { ...config, judgeLlm: true }, judgeFn: async () => m10SufficientJudge });
  try {
    const first = await fetch(s.approvalUrl, { method: 'POST', headers: { authorization: 'Bearer hook-token', 'content-type': 'application/json' }, body: JSON.stringify(approvalPayload('auto-revoke-1')) });
    assert.equal((await first.json() as any).outcome, 'allowed-once');
    const rv = await fetch(s.ui + 'api/autonomy', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': s.token }, body: JSON.stringify({ level: 0 }) });
    assert.equal(rv.status, 200);
    const pending = fetch(s.approvalUrl, { method: 'POST', headers: { authorization: 'Bearer hook-token', 'content-type': 'application/json' }, body: JSON.stringify(approvalPayload('auto-revoke-2')) });
    const id = 'dsh:approval:auto-revoke-2';
    const item = await waitFor(async () => { const j: any = await (await fetch(s.ui + 'api/inbox')).json(); return j.items.find((x: any) => x.id === id); }, 'revoked approval pending for user');
    assert.ok(item.pendingAction);
    const rr = await fetch(s.ui + 'api/resolution', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': s.token }, body: JSON.stringify({ requestId: id, verb: 'reject' }) });
    assert.equal(rr.status, 200);
    assert.equal((await (await pending).json() as any).outcome, 'rejected');
    const last = new Ledger(s.ledgerPath).all().filter((e): e is Extract<LedgerEvent, { kind: 'resolution' }> => e.kind === 'resolution' && e.resolution.requestId === id).at(-1)?.resolution;
    assert.equal(last?.by, 'user');
    assert.equal(last?.authorization, undefined);
  } finally { await s.daemon.close(); }
});

test('P3 quick-grant from a pending approval: explicit 24h tool grant then automatic allow_once with receipts, exact tool scope, and revoke', async () => {
  const s = await setup(true, FRAME, { config: { ...config, judgeLlm: true }, judgeFn: async () => m10SufficientJudge });
  try {
    const headers = { 'content-type': 'application/json', 'x-hozo-token': s.token };
    const first = fetch(s.approvalUrl, { method: 'POST', headers: { authorization: 'Bearer hook-token', 'content-type': 'application/json' }, body: JSON.stringify(approvalPayload('quick-1')) });
    const id1 = 'dsh:approval:quick-1';
    const item1 = await waitFor(async () => { const j: any = await (await fetch(s.ui + 'api/inbox')).json(); return j.items.find((x: any) => x.id === id1); }, 'quick-grant approval pending for user');
    assert.ok(item1.pendingAction, 'default frame has no grants so the approval waits for the user');
    assert.equal(item1.pendingAction.capability, 'dsh.approval');
    assert.equal(item1.request.sourceRef.toolName, 'bash');
    const before: any = await (await fetch(s.ui + 'api/autonomy')).json();
    assert.equal(before.capabilityStatus.find((x: any) => x.id === 'bounded_act')?.granted, false);
    assert.equal(before.configuredLevel, 3);
    const auditCount = () => new Ledger(s.ledgerPath).all().filter(e => e.kind === 'autonomy' || (e.kind === 'frame_changed' && e.reason === 'quick action grant')).length;
    const beforeAudit = auditCount();
    const mismatch = await fetch(s.ui + 'api/autonomy/quick-grant', { method: 'POST', headers, body: JSON.stringify({ capability: 'dsh.approval', toolName: 'edit', requestId: id1 }) });
    assert.equal(mismatch.status, 409);
    assert.equal((await mismatch.json() as any).code, 'quick-grant-tool-mismatch');
    const notPending = await fetch(s.ui + 'api/autonomy/quick-grant', { method: 'POST', headers, body: JSON.stringify({ capability: 'dsh.approval', toolName: 'bash', requestId: 'dsh:approval:missing' }) });
    assert.equal(notPending.status, 409);
    assert.equal((await notPending.json() as any).code, 'quick-grant-not-pending');
    assert.equal(auditCount(), beforeAudit, 'failed quick-grant calls write no audit');
    const grantRes = await fetch(s.ui + 'api/autonomy/quick-grant', { method: 'POST', headers, body: JSON.stringify({ capability: 'dsh.approval', toolName: 'bash', requestId: id1 }) });
    assert.equal(grantRes.status, 200);
    const grantJson: any = await grantRes.json();
    assert.equal(grantJson.actionGrant.capability, 'dsh.approval');
    assert.equal(grantJson.actionGrant.verb, 'allow_once');
    assert.deepEqual(grantJson.actionGrant.toolNames, ['bash']);
    const exp = Date.parse(grantJson.actionGrant.expiresAt);
    assert.ok(exp > Date.now() + 23.5 * 3600_000 && exp <= Date.now() + 24 * 3600_000, '24h grant expiry');
    const frameAfter: any = loadFrame(join(s.dir, 'frame.md'));
    assert.equal(frameAfter.autonomy?.actionGrants?.length, 1);
    assert.deepEqual(frameAfter.autonomy?.actionGrants?.[0]?.toolNames, ['bash']);
    const grantEvents = new Ledger(s.ledgerPath).all();
    assert.ok(grantEvents.some(e => e.kind === 'frame_changed' && e.reason === 'quick action grant'));
    const autonomyEv = grantEvents.filter((e): e is Extract<LedgerEvent, { kind: 'autonomy' }> => e.kind === 'autonomy').at(-1);
    assert.equal(autonomyEv?.by, 'user');
    assert.equal(autonomyEv?.action, 'grant');
    assert.equal(autonomyEv?.actionGrants?.length, 1);

    const resolveRes = await fetch(s.ui + 'api/resolution', { method: 'POST', headers, body: JSON.stringify({ requestId: id1, verb: 'allow_once' }) });
    assert.equal(resolveRes.status, 200);
    const firstRes = await first;
    assert.equal(firstRes.status, 200);
    const firstBody: any = await firstRes.json();
    assert.equal(firstBody.handled, true);
    assert.equal(firstBody.outcome, 'allowed-once');
    const beforeAck = new Ledger(s.ledgerPath).all().filter((e): e is Extract<LedgerEvent, { kind: 'resolution' }> => e.kind === 'resolution' && e.resolution.requestId === id1).map(e => e.resolution);
    assert.equal(beforeAck.length, 1);
    assert.equal(beforeAck[0].status, 'submitted', 'user allow_once is not receipt-confirmed as succeeded until the DSH source acks');
    assert.equal(beforeAck[0].settledAt, undefined, 'the submitted event is not settled yet');
    await ackDsh(s, firstBody);
    const afterAck = new Ledger(s.ledgerPath).all().filter((e): e is Extract<LedgerEvent, { kind: 'resolution' }> => e.kind === 'resolution' && e.resolution.requestId === id1).map(e => e.resolution);
    assert.equal(afterAck.at(-1)?.status, 'succeeded');
    assert.equal(afterAck.at(-1)?.receipt?.outcome, 'allowed-once');

    const editPending = fetch(s.approvalUrl, { method: 'POST', headers: { authorization: 'Bearer hook-token', 'content-type': 'application/json' }, body: JSON.stringify(approvalPayload('quick-edit', 'edit')) });
    const editId = 'dsh:approval:quick-edit';
    const editItem = await waitFor(async () => { const j: any = await (await fetch(s.ui + 'api/inbox')).json(); return j.items.find((x: any) => x.id === editId); }, 'uncovered tool stays pending');
    assert.ok(editItem.pendingAction, 'grant is exact to bash; edit remains a user decision');
    const editResolve = await fetch(s.ui + 'api/resolution', { method: 'POST', headers, body: JSON.stringify({ requestId: editId, verb: 'reject' }) });
    assert.equal(editResolve.status, 200);
    const editRes = await editPending;
    assert.equal(editRes.status, 200);
    const editBody: any = await editRes.json();
    assert.equal(editBody.outcome, 'rejected');
    const editLast = new Ledger(s.ledgerPath).all().filter((e): e is Extract<LedgerEvent, { kind: 'resolution' }> => e.kind === 'resolution' && e.resolution.requestId === editId).at(-1)?.resolution;
    assert.equal(editLast?.by, 'user');
    assert.equal(editLast?.authorization, undefined);

    const second = await fetch(s.approvalUrl, { method: 'POST', headers: { authorization: 'Bearer hook-token', 'content-type': 'application/json' }, body: JSON.stringify(approvalPayload('quick-2')) });
    assert.equal(second.status, 200);
    const secondBody: any = await second.json();
    assert.equal(secondBody.handled, true);
    assert.equal(secondBody.outcome, 'allowed-once');
    await ackDsh(s, secondBody);
    const id2 = 'dsh:approval:quick-2';
    const r2 = new Ledger(s.ledgerPath).all().filter((e): e is Extract<LedgerEvent, { kind: 'resolution' }> => e.kind === 'resolution' && e.resolution.requestId === id2).map(e => e.resolution);
    assert.equal(r2.length, 2);
    assert.equal(r2[0].status, 'submitted');
    assert.equal(r2[0].by, 'a_attn');
    assert.equal(r2[1].status, 'succeeded');
    assert.equal(r2[1].by, 'a_attn');
    assert.equal(r2[1].authorization?.level, 3);
    assert.equal(r2[1].authorization?.capability, 'bounded_act');
    assert.equal(r2[1].authorization?.allowed, true);
    assert.equal(r2[1].authorization?.grantCapability, 'dsh.approval');
    assert.equal(r2[1].authorization?.grantVerb, 'allow_once');
    assert.equal(r2[1].receipt?.outcome, 'allowed-once');
    const afterAuto: any = await (await fetch(s.ui + 'api/autonomy')).json();
    assert.equal(afterAuto.capabilityStatus.find((x: any) => x.id === 'bounded_act')?.uses, 1);

    const rv = await fetch(s.ui + 'api/autonomy', { method: 'POST', headers, body: JSON.stringify({ level: 3, actionGrants: [] }) });
    assert.equal(rv.status, 200);
    assert.equal(loadFrame(join(s.dir, 'frame.md')).autonomy?.actionGrants?.length, 0);
    const third = fetch(s.approvalUrl, { method: 'POST', headers: { authorization: 'Bearer hook-token', 'content-type': 'application/json' }, body: JSON.stringify(approvalPayload('quick-3')) });
    const id3 = 'dsh:approval:quick-3';
    const item3 = await waitFor(async () => { const j: any = await (await fetch(s.ui + 'api/inbox')).json(); return j.items.find((x: any) => x.id === id3); }, 'approval pending again after revoke');
    assert.ok(item3.pendingAction, 'revoked grant stops automatic action');
    const rr = await fetch(s.ui + 'api/resolution', { method: 'POST', headers, body: JSON.stringify({ requestId: id3, verb: 'reject' }) });
    assert.equal(rr.status, 200);
    const thirdRes = await third;
    assert.equal(thirdRes.status, 200);
    assert.equal((await thirdRes.json() as any).outcome, 'rejected');
    const last3 = new Ledger(s.ledgerPath).all().filter((e): e is Extract<LedgerEvent, { kind: 'resolution' }> => e.kind === 'resolution' && e.resolution.requestId === id3).at(-1)?.resolution;
    assert.equal(last3?.by, 'user');
    assert.equal(last3?.authorization, undefined);
  } finally { await s.daemon.close(); }
});

test('actionGrant verb is exact: reject grant auto-resolves rejected, not allowed-once', async () => {
  const s = await setup(true, withAutonomyGrant('reject', 'bash'), { config: { ...config, judgeLlm: true }, judgeFn: async () => m10SufficientJudge });
  try {
    const res = await fetch(s.approvalUrl, { method: 'POST', headers: { authorization: 'Bearer hook-token', 'content-type': 'application/json' }, body: JSON.stringify(approvalPayload('auto-reject-1')) });
    const body: any = await res.json();
    assert.equal(body.outcome, 'rejected');
    const last = new Ledger(s.ledgerPath).all().filter((e): e is Extract<LedgerEvent, { kind: 'resolution' }> => e.kind === 'resolution' && e.resolution.requestId === 'dsh:approval:auto-reject-1').at(-1)?.resolution;
    assert.equal(last?.by, 'a_attn');
    assert.equal(last?.authorization?.grantVerb, 'reject');
  } finally { await s.daemon.close(); }
});

test('a delayed judge upgrade to no-attention blocks early bounded_act auto decision', async () => {
  const grantFrame = withAutonomyGrant('allow_once', 'bash').replace('outOfScope: []', 'outOfScope: []\npolicies: [P-ATTN-02]');
  const s = await setup(true, grantFrame, {
    config: { ...config, judgeLlm: true },
    judgeFn: async () => { await delay(80); return { class: 'outcome', priority: 1, kind: 'status', intent: 'outcome_report', v: { disagreement: 0.5, monitor: 0.2, option: 0.2, risk: 0.2 }, form: 'defer', rationale: 'late outcome' }; },
  });
  try {
    const pending = fetch(s.approvalUrl, { method: 'POST', headers: { authorization: 'Bearer hook-token', 'content-type': 'application/json' }, body: JSON.stringify(approvalPayload('late-judge-1')) });
    const id = 'dsh:approval:late-judge-1';
    const final = await waitFor(async () => {
      const all = new Ledger(s.ledgerPath).all();
      const a = all.find((e): e is Extract<LedgerEvent, { kind: 'allocation' }> => e.kind === 'allocation' && e.allocation.revision === 2);
      return a?.allocation;
    }, 'judge revision 2 allocation');
    assert.equal(final.disposition, 'accept');
    assert.equal(final.visibility, 'absorbed');
    assert.equal(final.autonomy?.capability, 'low_risk_decide');
    assert.equal(final.autonomy?.allowed, true);
    const before = new Ledger(s.ledgerPath).all().filter(e => e.kind === 'resolution' && e.resolution.requestId === id);
    assert.equal(before.length, 0, 'must not auto-act before the judge reallocation settles');
    const rr = await fetch(s.ui + 'api/resolution', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': s.token }, body: JSON.stringify({ requestId: id, verb: 'reject' }) });
    assert.equal(rr.status, 200);
    const pendingBody: any = await (await pending).json();
    assert.equal(pendingBody.outcome, 'rejected');
    await ackDsh(s, pendingBody);
    const after = new Ledger(s.ledgerPath).all().filter((e): e is Extract<LedgerEvent, { kind: 'resolution' }> => e.kind === 'resolution' && e.resolution.requestId === id);
    assert.ok(after.length >= 2);
    assert.equal(after.at(-1)?.resolution.by, 'user');
    assert.equal(after.at(-1)?.resolution.authorization, undefined);
  } finally { await s.daemon.close(); }
});

test('a judge failure/settling error fails closed: no bounded_act auto and user decides', async () => {
  const grantFrame = withAutonomyGrant('allow_once', 'bash').replace('outOfScope: []', 'outOfScope: []\npolicies: [P-ATTN-02]');
  const s = await setup(true, grantFrame, {
    config: { ...config, judgeLlm: true },
    judgeFn: async () => { await delay(30); throw new Error('judge network failure'); },
  });
  try {
    const pending = fetch(s.approvalUrl, { method: 'POST', headers: { authorization: 'Bearer hook-token', 'content-type': 'application/json' }, body: JSON.stringify(approvalPayload('judge-fail-1')) });
    const id = 'dsh:approval:judge-fail-1';
    await waitFor(async () => new Ledger(s.ledgerPath).all().some(e => e.kind === 'request_received' && e.request.id === id), 'request received before judge failure');
    await delay(200);
    const before = new Ledger(s.ledgerPath).all().filter(e => e.kind === 'resolution' && e.resolution.requestId === id);
    assert.equal(before.length, 0, 'judge failure must not fall back to the pre-judge accept for auto');
    const rr = await fetch(s.ui + 'api/resolution', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': s.token }, body: JSON.stringify({ requestId: id, verb: 'reject' }) });
    assert.equal(rr.status, 200);
    assert.equal((await (await pending).json() as any).outcome, 'rejected');
    const after = new Ledger(s.ledgerPath).all().filter((e): e is Extract<LedgerEvent, { kind: 'resolution' }> => e.kind === 'resolution' && e.resolution.requestId === id);
    assert.equal(after.at(-1)?.resolution.by, 'user');
    assert.equal(after.at(-1)?.resolution.authorization, undefined);
  } finally { await s.daemon.close(); }
});

test('revoking autonomy while judge is pending prevents a stale auto absorb', async () => {
  const frame2 = FRAME.replace('outOfScope: []', 'outOfScope: []\npolicies: [P-ATTN-02]').replace('priorityRules: []', 'priorityRules: []\nautonomy: { level: 2 }');
  let release!: (j: any) => void;
  let started!: () => void;
  const startedP = new Promise<void>(r => { started = r; });
  const judgeP = new Promise<any>(r => { release = r; });
  const s = await setup(true, frame2, { config: { ...config, judgeLlm: true }, judgeFn: async () => { started(); return await judgeP; } });
  try {
    const pending = fetch(s.approvalUrl, { method: 'POST', headers: { authorization: 'Bearer hook-token', 'content-type': 'application/json' }, body: JSON.stringify(approvalPayload('revoke-judge-1')) });
    const id = 'dsh:approval:revoke-judge-1';
    await startedP;
    const rv = await fetch(s.ui + 'api/autonomy', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': s.token }, body: JSON.stringify({ level: 0 }) });
    assert.equal(rv.status, 200);
    release({ class: 'outcome', priority: 1, kind: 'status', intent: 'outcome_report', v: { disagreement: 0.5, monitor: 0.2, option: 0.2, risk: 0.2 }, form: 'defer', rationale: 'late outcome after revoke' });
    const final = await waitFor(async () => { const a = new Ledger(s.ledgerPath).all().find((e): e is Extract<LedgerEvent, { kind: 'allocation' }> => e.kind === 'allocation' && e.allocation.revision === 2); return a?.allocation; }, 'post-revoke judge allocation');
    assert.equal(final.disposition, 'accept');
    assert.equal(final.autonomy?.allowed, false);
    const before = new Ledger(s.ledgerPath).all().filter(e => e.kind === 'resolution' && e.resolution.requestId === id);
    assert.equal(before.length, 0);
    const rr = await fetch(s.ui + 'api/resolution', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': s.token }, body: JSON.stringify({ requestId: id, verb: 'reject' }) });
    assert.equal(rr.status, 200);
    assert.equal((await (await pending).json() as any).outcome, 'rejected');
  } finally { await s.daemon.close(); }
});

test('blocking approval defers Prepare LLM until the source is claimed, then persists it', async () => {
  const level1 = FRAME.replace('priorityRules: []', 'priorityRules: []\nautonomy: { level: 1 }');
  let prepareCalls = 0;
  const prepareModel = {
    specificationVersion: 'v2', provider: 'fake', modelId: 'fake-prepare', supportedUrls: {},
    doGenerate: async () => { throw new Error('direct generateText should not be used'); },
    doStream: async () => { prepareCalls++; return streamResult('【结论】LLM prepared'); },
  } as any;
  const s = await setup(true, level1, {
    config: { ...config, judgeLlm: true, prepareLlm: true },
    judgeFn: async () => ({ class: 'decide', priority: 2, kind: 'decision', v: { disagreement: 0.5, monitor: 0.2, option: 0.2, risk: 0.2 }, form: 'now', rationale: 'fake' }),
    prepareModel, prepareModelId: 'fake-prepare',
  });
  try {
    const pending = fetch(s.approvalUrl, { method: 'POST', headers: { authorization: 'Bearer hook-token', 'content-type': 'application/json' }, body: JSON.stringify(approvalPayload('llm-prep-1')) });
    const id = 'dsh:approval:llm-prep-1';
    await waitFor(async () => new Ledger(s.ledgerPath).all().some(e => e.kind === 'allocation' && e.allocation.revision === 2), 'judge revision 2');
    assert.equal(prepareCalls, 0, 'blocking claim must not await Prepare LLM before the source is claimed');
    const beforeClaim = new Ledger(s.ledgerPath).all().filter((e): e is Extract<LedgerEvent, { kind: 'prepared' }> => e.kind === 'prepared' && e.requestId === id).at(-1)?.prepared;
    assert.equal(beforeClaim?.engine, 'template', 'the provisional draft is the synchronous template');
    const rr = await fetch(s.ui + 'api/resolution', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': s.token }, body: JSON.stringify({ requestId: id, verb: 'allow_once' }) });
    assert.equal(rr.status, 200);
    assert.equal((await (await pending).json() as any).outcome, 'allowed-once');
    await waitFor(async () => {
      const latest = new Ledger(s.ledgerPath).all().filter((e): e is Extract<LedgerEvent, { kind: 'prepared' }> => e.kind === 'prepared' && e.requestId === id).at(-1)?.prepared;
      return latest?.engine === 'llm';
    }, 'post-claim LLM prepare');
    assert.equal(prepareCalls, 1);
    const prepared = new Ledger(s.ledgerPath).all().filter((e): e is Extract<LedgerEvent, { kind: 'prepared' }> => e.kind === 'prepared' && e.requestId === id).at(-1)?.prepared;
    assert.match(prepared?.content ?? '', /LLM prepared/);
  } finally { await s.daemon.close(); }
});

test('post-claim Prepare is discarded when Frame context changes during its await', async () => {
  const level1 = FRAME.replace('priorityRules: []', 'priorityRules: []\nautonomy: { level: 1 }');
  let release!: () => void;
  let started!: () => void;
  const startedP = new Promise<void>(r => { started = r; });
  const gate = new Promise<void>(r => { release = r; });
  const prepareModel = {
    specificationVersion: 'v2', provider: 'fake', modelId: 'fake-prepare', supportedUrls: {},
    doGenerate: async () => { throw new Error('direct generateText should not be used'); },
    doStream: async () => { started(); await gate; return streamResult('【结论】LLM OLD GOAL'); },
  } as any;
  const s = await setup(true, level1, {
    config: { ...config, judgeLlm: true, prepareLlm: true },
    judgeFn: async () => ({ class: 'decide', priority: 2, kind: 'decision', v: { disagreement: 0.5, monitor: 0.2, option: 0.2, risk: 0.2 }, form: 'now', rationale: 'fake' }),
    prepareModel, prepareModelId: 'fake-prepare',
  });
  try {
    const pending = fetch(s.approvalUrl, { method: 'POST', headers: { authorization: 'Bearer hook-token', 'content-type': 'application/json' }, body: JSON.stringify(approvalPayload('llm-stale-1')) });
    const id = 'dsh:approval:llm-stale-1';
    await waitFor(async () => new Ledger(s.ledgerPath).all().some(e => e.kind === 'allocation' && e.allocation.revision === 2), 'judge revision 2');
    const rr = await fetch(s.ui + 'api/resolution', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': s.token }, body: JSON.stringify({ requestId: id, verb: 'allow_once' }) });
    assert.equal(rr.status, 200);
    assert.equal((await (await pending).json() as any).outcome, 'allowed-once');
    await startedP; // the post-claim Prepare await is now in flight
    const fp = join(s.dir, 'frame.md');
    const version = loadFrame(fp).version;
    const upd = await fetch(s.ui + 'api/frame/update', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': s.token }, body: JSON.stringify({ confirm: true, version, goal: 'NEW GOAL', doneWhen: 'still done' }) });
    assert.equal(upd.status, 200);
    release();
    await delay(150);
    const prepared = new Ledger(s.ledgerPath).all().filter((e): e is Extract<LedgerEvent, { kind: 'prepared' }> => e.kind === 'prepared' && e.requestId === id).at(-1)?.prepared;
    assert.equal(prepared?.engine, 'template');
    assert.doesNotMatch(prepared?.content ?? '', /LLM OLD GOAL/);
  } finally { await s.daemon.close(); }
});

test('deferred pending approval stays one focus item with deliveryState and /api/status is 200', async () => {
  const s = await setup();
  try {
    const fa = fetch(s.approvalUrl, { method: 'POST', headers: { authorization: 'Bearer hook-token', 'content-type': 'application/json' }, body: JSON.stringify(approvalPayload('defer-pending-1')) });
    const id = 'dsh:approval:defer-pending-1';
    await waitFor(async () => { const j: any = await (await fetch(s.ui + 'api/inbox')).json(); return j.surface.groups.some((g: any) => g.items.some((x: any) => x.id === id)); }, 'pending approval before defer');
    const df = await fetch(s.ui + 'api/defer', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': s.token }, body: JSON.stringify({ id, reason: 'defer pending for status regression' }) });
    assert.equal(df.status, 200);
    const st = await fetch(s.ui + 'api/status');
    assert.equal(st.status, 200, 'deferred pending approval must not break /api/status');
    const j: any = await (await fetch(s.ui + 'api/inbox')).json();
    const focus = j.surface.groups.find((g: any) => g.id === 'focus');
    assert.equal(focus.items.filter((x: any) => x.id === id).length, 1);
    assert.equal(typeof focus.items.find((x: any) => x.id === id).deliveryState?.kind, 'string');
    const rr = await fetch(s.ui + 'api/resolution', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': s.token }, body: JSON.stringify({ requestId: id, verb: 'reject' }) });
    assert.equal(rr.status, 200);
    assert.equal((await (await fa).json() as any).outcome, 'rejected');
  } finally { await s.daemon.close(); }
});

test('DSH source ack after pending-map loss settles the durable submitted resolution from the ledger', async () => {
  const s = await setup();
  try {
    const at = new Date().toISOString();
    new Ledger(s.ledgerPath).append({ kind: 'resolution', at, resolution: {
      id: 'res-durable-ack', requestId: 'dsh:approval:durable', verb: 'allow_once', by: 'user', capability: 'dsh.approval',
      status: 'submitted', attempt: 1, idempotencyKey: 'dsh:approval:durable:allow_once:1', at,
      receipt: { at, source: 'dsh', outcome: 'allowed-once', detail: 'durable ack test' },
    } });
    const ackUrl = new URL('/hook/dsh/approval/ack', s.approvalUrl);
    const headers = { authorization: 'Bearer hook-token', 'content-type': 'application/json' };
    const bad = await fetch(ackUrl, { method: 'POST', headers, body: JSON.stringify({ resolutionId: 'res-durable-ack', outcome: 'rejected' }) });
    assert.equal(bad.status, 409, 'mismatched outcome is rejected even without the live pending map');
    const ack = await fetch(ackUrl, { method: 'POST', headers, body: JSON.stringify({ resolutionId: 'res-durable-ack', outcome: 'allowed-once' }) });
    assert.equal(ack.status, 200);
    const latest = [...new Ledger(s.ledgerPath).all()].reverse().find((e: any) => e.kind === 'resolution' && e.resolution.id === 'res-durable-ack') as any;
    assert.equal(latest?.resolution.status, 'succeeded');
    assert.equal(latest?.resolution.receipt?.outcome, 'allowed-once');
    assert.ok(latest?.resolution.settledAt);
    const replay = await fetch(ackUrl, { method: 'POST', headers, body: JSON.stringify({ resolutionId: 'res-durable-ack', outcome: 'allowed-once' }) });
    assert.equal(replay.status, 200, 'same ack replay is idempotent');
    new Ledger(s.ledgerPath).append({ kind: 'resolution', at, resolution: {
      id: 'res-durable-question', requestId: 'dsh:question:durable', by: 'user', capability: 'dsh.question',
      status: 'submitted', attempt: 1, idempotencyKey: 'dsh:question:durable:answer:1', at,
      receipt: { at, source: 'dsh', outcome: 'answered', detail: 'durable question ack test' },
    } });
    const qack = await fetch(new URL('/hook/dsh/question/ack', s.approvalUrl), { method: 'POST', headers, body: JSON.stringify({ resolutionId: 'res-durable-question' }) });
    assert.equal(qack.status, 200, 'question ack without an outcome defaults to answered from the ledger');
    const qlatest = [...new Ledger(s.ledgerPath).all()].reverse().find((e: any) => e.kind === 'resolution' && e.resolution.id === 'res-durable-question') as any;
    assert.equal(qlatest?.resolution.status, 'succeeded');
    assert.equal(qlatest?.resolution.receipt?.outcome, 'answered');
  } finally { await s.daemon.close(); }
});

test('daemon startup sweep times out a stale submitted resolution that has no live ack timer', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-dsh-approval-sweep-'));
  const framePath = join(dir, 'frame.md');
  const ledgerPath = join(dir, 'ledger.jsonl');
  const sourcesPath = join(dir, 'sources.yaml');
  writeFileSync(framePath, FRAME);
  writeFileSync(sourcesPath, 'version: 1\nsources:\n  dsh:\n    enabled: false\n');
  const oldAt = new Date(Date.now() - 60_000).toISOString();
  new Ledger(ledgerPath).append({ kind: 'resolution', at: oldAt, resolution: {
    id: 'res-stale-sweep', requestId: 'dsh:approval:stale', verb: 'allow_once', by: 'user', capability: 'dsh.approval',
    status: 'submitted', attempt: 1, idempotencyKey: 'dsh:approval:stale:allow_once:1', at: oldAt,
    receipt: { at: oldAt, source: 'dsh', outcome: 'allowed-once' },
  } });
  const daemon = await startAttentionDaemon({
    token: 'hook-token', port: 0, framePath, ledgerPath, sourcesPath,
    heartbeatPath: join(dir, 'daemon.json'), spoolPath: join(dir, 'retry.jsonl'), config,
  });
  try {
    const latest = await waitFor(async () => {
      const event = [...new Ledger(ledgerPath).all()].reverse().find((e: any) => e.kind === 'resolution' && e.resolution.id === 'res-stale-sweep') as any;
      return event?.resolution.status === 'timeout' ? event : undefined;
    }, 'startup sweep timeout');
    assert.equal(latest.resolution.error, 'source acknowledgement timeout');
    assert.equal(latest.resolution.receipt?.outcome, 'allowed-once');
  } finally { await daemon.close(); }
});


test('notManaged approval is not claimed before ingestion and writes no ledger record', async () => {
  const s = await setup(true, FRAME, {
    config: { ...config, judgeLlm: true },
    judgeFn: async () => ({ class: 'decide', priority: 2, kind: 'decision', v: { disagreement: 0.5, monitor: 0.2, option: 0.2, risk: 0.2 }, form: 'defer', rationale: 'private approval', boundary: 'notManaged', boundaryItem: '家人 / 朋友私聊' }),
  });
  try {
    const res = await fetch(s.approvalUrl, { method: 'POST', headers: { authorization: 'Bearer hook-token', 'content-type': 'application/json' }, body: JSON.stringify(approvalPayload('notmanaged-1')) });
    assert.equal(res.status, 200);
    const body: any = await res.json();
    assert.equal(body.handled, false, 'notManaged falls back to the source instead of claiming approval');
    assert.equal(new Ledger(s.ledgerPath).all().length, 0, 'no request/allocation/judge/prepared is written');
  } finally { await s.daemon.close(); }
});


test('Hozo not ready: DSH approval and question are not claimed; native DSH stays in charge and no ledger record is written', async () => {
  const prevConfig = process.env.HOZO_CONFIG;
  const cfgDir = mkdtempSync(join(tmpdir(), 'hozo-dsh-unready-config-'));
  const cfg = join(cfgDir, 'hozo.config.json');
  writeFileSync(cfg, JSON.stringify({ model: { provider: 'mock', name: 'mock-model' } }));
  process.env.HOZO_CONFIG = cfg;
  const s = await setup();
  try {
    const approval = await fetch(s.approvalUrl, { method: 'POST', headers: { authorization: 'Bearer hook-token', 'content-type': 'application/json' }, body: JSON.stringify(approvalPayload('unready-approval')) });
    assert.equal(approval.status, 200);
    assert.equal(((await approval.json()) as any).handled, false, 'approval is not claimed while Hozo is not ready');
    const questionUrl = s.daemon.handle.url.replace('/hook/claude', '/hook/dsh/question');
    const question = await fetch(questionUrl, { method: 'POST', headers: { authorization: 'Bearer hook-token', 'content-type': 'application/json' }, body: JSON.stringify({ kind: 'question_request', request_id: 'unready-question', session_id: 's1', cwd: 'F:/proj', agent_id: 'a1', timeout_ms: 20000, questions: [{ id: 'choice', header: 'Pick one', question: 'Which mode?', options: [{ label: 'Fast' }, { label: 'Safe' }] }] }) });
    assert.equal(question.status, 200);
    assert.equal(((await question.json()) as any).handled, false, 'question is not claimed while Hozo is not ready');
    assert.equal(new Ledger(s.ledgerPath).all().length, 0, 'no request/allocation/resolution records are written');
  } finally {
    await s.daemon.close();
    if (prevConfig === undefined) delete process.env.HOZO_CONFIG; else process.env.HOZO_CONFIG = prevConfig;
  }
});

test('readiness race during the approval judge await: Hozo returns handled:false and writes no ledger record', async () => {
  const prevConfig = process.env.HOZO_CONFIG;
  const dir = mkdtempSync(join(tmpdir(), 'hozo-dsh-approval-race-'));
  const mockCfg = join(dir, 'mock.config.json');
  writeFileSync(mockCfg, JSON.stringify({ model: { provider: 'mock', name: 'mock-model' } }));
  let flipped = false;
  const s = await setup(true, undefined, {
    config: { ...config, judgeLlm: true, prepareLlm: false },
    judgeFn: async () => { process.env.HOZO_CONFIG = mockCfg; flipped = true; return { class: 'decide', priority: 2, kind: 'decision', v: { disagreement: .5, monitor: .2, option: .2, risk: .2 }, form: 'now', rationale: 'race judge' }; },
  });
  try {
    const res = await fetch(s.approvalUrl, { method: 'POST', headers: { authorization: 'Bearer hook-token', 'content-type': 'application/json' }, body: JSON.stringify(approvalPayload('race-readiness')) });
    assert.equal(res.status, 200);
    const body: any = await res.json();
    assert.equal(flipped, true, 'the judge await observed the readiness flip');
    assert.equal(body.handled, false, 'a blocking approval is not claimed when readiness vanished');
    assert.equal(new Ledger(s.ledgerPath).all().length, 0, 'no request_received/held/resolution is written for the unclaimed block');
  } finally {
    if (prevConfig === undefined) delete process.env.HOZO_CONFIG; else process.env.HOZO_CONFIG = prevConfig;
    await s.daemon.close();
  }
});

function seedMemoryEvidence(ledgerPath: string): number {
  const ledger = new Ledger(ledgerPath);
  const now = new Date();
  for (const id of ['mem-seed-1', 'mem-seed-2']) {
    const at = new Date(now.getTime() - 3600_000).toISOString();
    const req = { id, source: 'test', summary: '同类请求 ' + id, class: 'signal' as const, priority: 1, kind: 'task' as const };
    ledger.append({ kind: 'request_received', at, request: req });
    ledger.append({ kind: 'allocation', at, allocation: { requestIds: [id], disposition: 'accept', release: 'wait', execution: 'n/a', form: 'now', priority: 1, visibility: 'surfaced', mergedFrom: [], priorRefs: [], reason: 'x', decidedAt: at } });
    ledger.append({ kind: 'ignore', at, requestId: id });
  }
  const memories = deriveMemories(ledger.all(), now);
  assert.ok(memories.length > 0, 'memory evidence exists for the exposure test');
  return ledger.all().length;
}

test('blocking approval does not run Prepare LLM before claim when judgeLlm:false', async () => {
  let prepareCalls = 0;
  const prepareModel = { specificationVersion: 'v2', provider: 'fake', modelId: 'fake-prepare', supportedUrls: {}, doGenerate: async () => { throw new Error('direct generateText should not be used'); }, doStream: async () => { prepareCalls++; return streamResult('【结论】LLM prepared after claim'); } } as any;
  const s = await setup(true, undefined, { config: { ...config, judgeLlm: false, prepareLlm: true }, prepareModel, prepareModelId: 'fake-prepare' });
  try {
    const pending = fetch(s.approvalUrl, { method: 'POST', headers: { authorization: 'Bearer hook-token', 'content-type': 'application/json' }, body: JSON.stringify(approvalPayload('no-judge-prepare-1')) });
    const id = 'dsh:approval:no-judge-prepare-1';
    await waitFor(async () => new Ledger(s.ledgerPath).all().some(e => e.kind === 'request_received' && e.request.id === id), 'request received');
    assert.equal(prepareCalls, 0, 'Prepare LLM must not run before the blocking source is claimed');
    const rr = await fetch(s.ui + 'api/resolution', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': s.token }, body: JSON.stringify({ requestId: id, verb: 'allow_once' }) });
    assert.equal(rr.status, 200);
    assert.equal((await (await pending).json() as any).outcome, 'allowed-once');
    await waitFor(async () => prepareCalls === 1, 'post-claim Prepare LLM with judge off');
  } finally { await s.daemon.close(); }
});

test('blocking approval defers Prepare LLM after a Judge failure until the source is claimed', async () => {
  let prepareCalls = 0;
  const prepareModel = { specificationVersion: 'v2', provider: 'fake', modelId: 'fake-prepare', supportedUrls: {}, doGenerate: async () => { throw new Error('direct generateText should not be used'); }, doStream: async () => { prepareCalls++; return streamResult('【结论】LLM post-claim'); } } as any;
  const s = await setup(true, undefined, { config: { ...config, judgeLlm: true, prepareLlm: true }, judgeFn: async () => { throw new Error('judge failure'); }, prepareModel, prepareModelId: 'fake-prepare' });
  try {
    const pending = fetch(s.approvalUrl, { method: 'POST', headers: { authorization: 'Bearer hook-token', 'content-type': 'application/json' }, body: JSON.stringify(approvalPayload('judge-fail-prepare-1')) });
    const id = 'dsh:approval:judge-fail-prepare-1';
    await waitFor(async () => new Ledger(s.ledgerPath).all().some(e => e.kind === 'request_received' && e.request.id === id), 'request received after judge failure');
    await delay(100);
    assert.equal(prepareCalls, 0, 'a Judge failure must not trigger pre-claim Prepare LLM');
    const rr = await fetch(s.ui + 'api/resolution', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': s.token }, body: JSON.stringify({ requestId: id, verb: 'reject' }) });
    assert.equal(rr.status, 200);
    assert.equal((await (await pending).json() as any).outcome, 'rejected');
    await waitFor(async () => prepareCalls === 1, 'post-claim Prepare after judge failure');
  } finally { await s.daemon.close(); }
});

test('blocking approval leaves no memory_exposure record when readiness vanishes during a real judge model await', async () => {
  const prevConfig = process.env.HOZO_CONFIG;
  const prevRuntime = process.env.HOZO_ATTENTION_RUNTIME;
  const dir = mkdtempSync(join(tmpdir(), 'hozo-dsh-approval-memory-race-'));
  const mockCfg = join(dir, 'mock.config.json');
  writeFileSync(mockCfg, JSON.stringify({ model: { provider: 'mock', name: 'mock-model' } }));
  process.env.HOZO_ATTENTION_RUNTIME = '0';
  let seedCount = 0;
  const fakeJudge = { specificationVersion: 'v2', provider: 'fake', modelId: 'fake-judge', supportedUrls: {}, doGenerate: async () => { process.env.HOZO_CONFIG = mockCfg; return { content: [{ type: 'text', text: JSON.stringify({ class: 'decide', priority: 2, kind: 'decision', v: { disagreement: .5, monitor: .2, option: .2, risk: .2 }, form: 'now', rationale: 'race with memory', intent: 'decision', m10: { sufficiency: 'sufficient', grounds: { analyzed: ['known path'], impacts: ['impact'], missing: [] }, rationale: 'grounds sufficient' } }) }], finishReason: 'stop', usage: { inputTokens: 5, outputTokens: 4, totalTokens: 9 }, warnings: [] }; } } as any;
  const s = await setup(true, undefined, {
    beforeStart: ({ ledgerPath }: { ledgerPath: string }) => { seedCount = seedMemoryEvidence(ledgerPath); },
    config: { ...config, judgeLlm: true, prepareLlm: false },
    judgeModel: fakeJudge, judgeModelId: 'fake-judge',
  });
  try {
    const res = await fetch(s.approvalUrl, { method: 'POST', headers: { authorization: 'Bearer hook-token', 'content-type': 'application/json' }, body: JSON.stringify(approvalPayload('memory-race-1')) });
    assert.equal(res.status, 200);
    const body: any = await res.json();
    assert.equal(body.handled, false);
    const events = new Ledger(s.ledgerPath).all();
    assert.equal(events.length, seedCount, 'no memory_exposure/request/held record is appended for the unclaimed approval');
    assert.equal(events.some(e => e.kind === 'memory_exposure' && e.requestId === 'dsh:approval:memory-race-1'), false);
  } finally {
    if (prevConfig === undefined) delete process.env.HOZO_CONFIG; else process.env.HOZO_CONFIG = prevConfig;
    if (prevRuntime === undefined) delete process.env.HOZO_ATTENTION_RUNTIME; else process.env.HOZO_ATTENTION_RUNTIME = prevRuntime;
    await s.daemon.close();
  }
});

test('blocking approval notManaged verdict leaves no memory_exposure record despite seeded memory', async () => {
  const prevConfig = process.env.HOZO_CONFIG;
  const prevRuntime = process.env.HOZO_ATTENTION_RUNTIME;
  process.env.HOZO_ATTENTION_RUNTIME = '0';
  let seedCount = 0;
  const fakeJudge = { specificationVersion: 'v2', provider: 'fake', modelId: 'fake-judge', supportedUrls: {}, doGenerate: async () => ({ content: [{ type: 'text', text: JSON.stringify({ class: 'decide', priority: 2, kind: 'decision', v: { disagreement: .5, monitor: .2, option: .2, risk: .2 }, form: 'defer', rationale: 'private', intent: 'decision', m10: { sufficiency: 'sufficient', grounds: { analyzed: ['known path'], impacts: ['impact'], missing: [] }, rationale: 'grounds sufficient' }, boundary: 'notManaged', boundaryItem: 'private' }) }], finishReason: 'stop', usage: { inputTokens: 5, outputTokens: 4, totalTokens: 9 }, warnings: [] }) } as any;
  const s = await setup(true, undefined, {
    beforeStart: ({ ledgerPath }: { ledgerPath: string }) => { seedCount = seedMemoryEvidence(ledgerPath); },
    config: { ...config, judgeLlm: true, prepareLlm: false },
    judgeModel: fakeJudge, judgeModelId: 'fake-judge',
  });
  try {
    const res = await fetch(s.approvalUrl, { method: 'POST', headers: { authorization: 'Bearer hook-token', 'content-type': 'application/json' }, body: JSON.stringify(approvalPayload('notmanaged-memory-1')) });
    assert.equal(res.status, 200);
    const body: any = await res.json();
    assert.equal(body.handled, false);
    const events = new Ledger(s.ledgerPath).all();
    assert.equal(events.length, seedCount, 'notManaged must not leave a judge memory_exposure record');
    assert.equal(events.some(e => e.kind === 'memory_exposure' && e.requestId === 'dsh:approval:notmanaged-memory-1'), false);
  } finally {
    if (prevConfig === undefined) delete process.env.HOZO_CONFIG; else process.env.HOZO_CONFIG = prevConfig;
    if (prevRuntime === undefined) delete process.env.HOZO_ATTENTION_RUNTIME; else process.env.HOZO_ATTENTION_RUNTIME = prevRuntime;
    await s.daemon.close();
  }
});

const M10_GENERAL_FRAME = FRAME.replace('priorityRules: []', 'priorityRules: []\npreset: general\npolicies: [P-ATTN-02]');
const M10_GRANTED_WORK_FRAME = FRAME.replace('priorityRules: []', 'priorityRules: []\ncapabilityGrants:\n  - { id: m10.source_return, grantedBy: owner }');
const m10SufficientJudge = { class: 'decide' as const, priority: 2, kind: 'decision' as const, v: { disagreement: 0.5, monitor: 0.2, option: 0.2, risk: 0.2 }, form: 'now' as const, rationale: 'grounds sufficient', origin: 'llm' as const, intent: 'decision' as const, m10: { sufficiency: 'sufficient' as const, grounds: { analyzed: ['path'], impacts: ['impact'], missing: [] }, rationale: 'enough grounds' }, urgency: { immediate: false, evidence: [] } };
const m10ApprovalJudge = { class: 'decide' as const, priority: 2, kind: 'decision' as const, v: { disagreement: 0.5, monitor: 0.2, option: 0.2, risk: 0.2 }, form: 'now' as const, rationale: 'needs source analysis', origin: 'llm' as const, intent: 'decision' as const, m10: { sufficiency: 'source_analysis_required' as const, grounds: { analyzed: ['known path'], impacts: ['known impact'], missing: ['missing source analysis'] }, rationale: 'source-only grounds' }, urgency: { immediate: false, evidence: [] } };

test('DSH approval: general Frame M10 return rejects with injected feedback only after the plugin advertises and acks injection', async () => {
  const s = await setup(true, M10_GENERAL_FRAME, { config: { ...config, judgeLlm: true }, judgeFn: async () => m10ApprovalJudge });
  try {
    const headers = { authorization: 'Bearer hook-token', 'content-type': 'application/json' };
    const res = await fetch(s.approvalUrl, { method: 'POST', headers, body: JSON.stringify({ ...approvalPayload('m10-approval-1'), m10_feedback: true }) });
    assert.equal(res.status, 200);
    const body: any = await res.json();
    assert.equal(body.handled, true);
    assert.equal(body.outcome, 'rejected');
    assert.ok(body.resolutionId);
    assert.match(body.m10Feedback, /M10 decision-sufficiency check/);
    assert.match(body.m10Feedback, /missing source analysis/);
    assert.equal(/allowed-once|allow_once/.test(String(body.m10Feedback)), false);
    const resolutions = () => (new Ledger(s.ledgerPath).all() as any[]).filter(e => e.kind === 'resolution').map(e => e.resolution);
    let list = resolutions();
    let last = list[list.length - 1];
    assert.equal(last.status, 'submitted');
    assert.equal(last.authorization?.capability, 'm10.source_return');
    assert.equal(last.m10Feedback?.state, 'pending');
    assert.equal(last.m10Feedback?.channel, 'dsh.agent_inject');
    const ackUrl = new URL('/hook/dsh/approval/ack', s.approvalUrl);
    const noFeedback = await fetch(ackUrl, { method: 'POST', headers, body: JSON.stringify({ resolutionId: body.resolutionId, outcome: 'rejected' }) });
    assert.notEqual(noFeedback.status, 200, 'outcome ack without injected feedback does not settle an M10 return');
    assert.equal(resolutions().some(r => r.status === 'succeeded'), false);
    const ack = await fetch(ackUrl, { method: 'POST', headers, body: JSON.stringify({ resolutionId: body.resolutionId, outcome: 'rejected', feedbackInjected: true }) });
    assert.equal(ack.status, 200);
    await waitFor(async () => resolutions().some(r => r.status === 'succeeded'), 'M10 DSH succeeded resolution');
    list = resolutions(); last = list[list.length - 1];
    assert.equal(last.status, 'succeeded');
    assert.equal(last.receipt?.outcome, 'rejected');
    assert.equal(last.m10Feedback?.state, 'delivered');
    assert.equal(last.m10Feedback?.sourceAck, true);
    const status: any = await (await fetch(s.ui + 'api/status')).json();
    const all = status.surface.groups.flatMap((g: any) => g.items);
    const item = all.find((i: any) => i.id === 'dsh:approval:m10-approval-1');
    assert.ok(item);
    assert.equal(item.hozoHandle, '打回（M10 依据不足）');
    assert.notEqual(item.hozoHandle, '有界代行');
  } finally { await s.daemon.close(); }
});

test('DSH approval: old plugin without M10 capability is never auto-returned or given feedback', async () => {
  const s = await setup(true, M10_GENERAL_FRAME, { config: { ...config, judgeLlm: true }, judgeFn: async () => m10ApprovalJudge });
  try {
    const headers = { authorization: 'Bearer hook-token', 'content-type': 'application/json' };
    const pending = fetch(s.approvalUrl, { method: 'POST', headers, body: JSON.stringify(approvalPayload('m10-old-plugin')) });
    const id = 'dsh:approval:m10-old-plugin';
    await waitFor(async () => { const j: any = await (await fetch(s.ui + 'api/inbox')).json(); return (j.surface.groups.flatMap((g: any) => g.items)).some((x: any) => x.id === id && x.pendingAction); }, 'pending user approval without M10 capability');
    const r = await fetch(s.ui + 'api/resolution', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': s.token }, body: JSON.stringify({ requestId: id, verb: 'reject' }) });
    assert.equal(r.status, 200);
    const body: any = await (await pending).json();
    assert.equal(body.handled, true);
    assert.equal(body.outcome, 'rejected');
    assert.equal(body.m10Feedback, undefined);
    const list = (new Ledger(s.ledgerPath).all() as any[]).filter(e => e.kind === 'resolution').map(e => e.resolution);
    assert.equal(list.some((x: any) => x.authorization?.capability === 'm10.source_return'), false);
    assert.equal(list.some((x: any) => x.m10Feedback), false);
    assert.equal(list.some((x: any) => x.by === 'user'), true);
  } finally { await s.daemon.close(); }
});

test('DSH approval: hand-authored Frame with explicit m10.source_return grant auto-returns with injected feedback and ack receipt', async () => {
  const s = await setup(true, M10_GRANTED_WORK_FRAME, { config: { ...config, judgeLlm: true }, judgeFn: async () => m10ApprovalJudge });
  try {
    const headers = { authorization: 'Bearer hook-token', 'content-type': 'application/json' };
    const res = await fetch(s.approvalUrl, { method: 'POST', headers, body: JSON.stringify({ ...approvalPayload('m10-granted-work-1'), m10_feedback: true }) });
    assert.equal(res.status, 200);
    const body: any = await res.json();
    assert.equal(body.handled, true);
    assert.equal(body.outcome, 'rejected');
    assert.match(body.m10Feedback, /M10 decision-sufficiency check/);
    assert.match(body.m10Feedback, /missing source analysis/);
    assert.equal(/allowed-once|allow_once/.test(String(body.m10Feedback)), false);
    const resolutions = () => (new Ledger(s.ledgerPath).all() as any[]).filter(e => e.kind === 'resolution').map(e => e.resolution);
    let last = resolutions().at(-1);
    assert.equal(last.status, 'submitted');
    assert.equal(last.authorization?.capability, 'm10.source_return');
    assert.equal(last.m10Feedback?.state, 'pending');
    const ack = await fetch(new URL('/hook/dsh/approval/ack', s.approvalUrl), { method: 'POST', headers, body: JSON.stringify({ resolutionId: body.resolutionId, outcome: 'rejected', feedbackInjected: true }) });
    assert.equal(ack.status, 200);
    await waitFor(async () => resolutions().some((r: any) => r.status === 'succeeded'), 'granted M10 DSH succeeded resolution');
    last = resolutions().at(-1);
    assert.equal(last.status, 'succeeded');
    assert.equal(last.receipt?.outcome, 'rejected');
    assert.equal(last.m10Feedback?.state, 'delivered');
    assert.equal(last.m10Feedback?.sourceAck, true);
  } finally { await s.daemon.close(); }
});

test('DSH plugin M10: advertises injection capability, injects model-facing feedback, and acks feedbackInjected only after host decision', async () => {
  // @ts-expect-error plain JS plugin
  const plugin: any = await import('../../../integrations/dsh-plugin/index.js');
  const s = await setup(true, M10_GENERAL_FRAME, { config: { ...config, judgeLlm: true }, judgeFn: async () => m10ApprovalJudge });
  try {
    const injected: any[] = [];
    const session = { id: 's-m10-plugin', header: { cwd: 'F:/proj' } };
    const req = { agent: { id: 'a1', session, inject: async (message: any) => { injected.push(message); } }, toolName: 'bash', callId: 'm10-call', reason: 'm10 plugin test' };
    plugin.noteApprovalSessionEvent({ type: 'approval/asked', data: { id: 'appr-m10-plugin', toolName: 'bash', callId: 'm10-call' } });
    const pending = plugin.answerApproval(req, async () => 'next-called', { pluginConfig: { approvals: true, excludeCwd: [], excludeSessionIds: [] }, hookConfig: { token: 'hook-token', dsh_approval_url: s.approvalUrl }, timeoutMs: 20000 });
    assert.equal(await pending, 'rejected', 'plugin returns rejected, never allowed-once');
    assert.equal(injected.length, 1, 'plugin injected the M10 feedback into the waiting agent');
    const message = injected[0];
    assert.equal(typeof message.id, 'string');
    assert.ok(message.id.length > 0, 'DSH Agent.inject needs an identified user message (id)');
    assert.equal(message.role, 'user', 'the injected DSH message must be a user message');
    assert.equal(message.source?.kind, 'hozo-attention-m10');
    assert.ok(Array.isArray(message.content) && message.content[0]?.type === 'text', 'content must be DSH text blocks');
    const text = JSON.stringify(injected[0]);
    assert.match(text, /M10 decision-sufficiency check/);
    assert.match(text, /missing source analysis/);
    plugin.noteApprovalSessionEvent({ type: 'approval/decided', data: { id: 'appr-m10-plugin', outcome: 'rejected' } });
    await waitFor(async () => { const r = (new Ledger(s.ledgerPath).all() as any[]).filter(e => e.kind === 'resolution').map(e => e.resolution); return r.some((x: any) => x.status === 'succeeded' && x.m10Feedback?.state === 'delivered') ? true : undefined; }, 'M10 plugin ack delivered');
    const resolutions = (new Ledger(s.ledgerPath).all() as any[]).filter(e => e.kind === 'resolution').map(e => e.resolution);
    const settled = resolutions.find((x: any) => x.status === 'succeeded');
    assert.equal(settled.authorization?.capability, 'm10.source_return');
    assert.equal(settled.m10Feedback?.channel, 'dsh.agent_inject');
    assert.equal(settled.m10Feedback?.sourceAck, true);
    assert.equal(settled.receipt?.outcome, 'rejected');
  } finally { await s.daemon.close(); }
});

test('DSH approval: a slow Judge still returns to the native flow before the source deadline', async () => {
  const slowJudge = { class: 'decide', priority: 2, kind: 'decision', intent: 'decision', v: { disagreement: 0.5, monitor: 0.2, option: 0.2, risk: 0.2 }, form: 'now', rationale: 'slow judge', m10: { sufficiency: 'sufficient', grounds: { analyzed: ['a'], impacts: ['b'], missing: [] }, rationale: 'ok' } };
  const s = await setup(true, undefined, { config: { ...config, judgeLlm: true }, judgeFn: async () => { await delay(1500); return slowJudge; } });
  try {
    const started = Date.now();
    const res = await fetch(s.approvalUrl, { method: 'POST', headers: { authorization: 'Bearer hook-token', 'content-type': 'application/json' }, body: JSON.stringify({ ...approvalPayload('slow-approval-1'), timeout_ms: 800 }) });
    const elapsed = Date.now() - started;
    assert.equal(res.status, 200);
    const body: any = await res.json();
    assert.equal(body.handled, false, 'the slow judge must not hold the HTTP response past the lease');
    assert.ok(elapsed < 1400, 'response returns before the source can time out (got ' + elapsed + 'ms; judge runs 1500ms)');
    const rs = (new Ledger(s.ledgerPath).all() as any[]).filter(e => e.kind === 'resolution' && e.resolution.requestId === 'dsh:approval:slow-approval-1').map(e => e.resolution);
    assert.ok(rs.some(r => r.status === 'returned_to_source'), 'early fallback is recorded honestly as returned_to_source');
    assert.equal(rs.some(r => r.status === 'submitted' || r.status === 'succeeded' || r.status === 'timeout'), false, 'no decision, receipt, or timeout is fabricated');
    await delay(1100);
    const all = new Ledger(s.ledgerPath).all();
    assert.equal(all.some(e => e.kind === 'request_received' && e.request.id === 'dsh:approval:slow-approval-1'), false, 'an abandoned ingest must not claim the returned source blocker');
    assert.equal(all.some(e => e.kind === 'allocation' && e.allocation.requestIds.includes('dsh:approval:slow-approval-1')), false);
  } finally { await s.daemon.close(); }
});
