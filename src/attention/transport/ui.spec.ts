import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Ledger } from '../infrastructure/ledger.js';
import { inboxItems, listedItems, startUiServer, statusPayload, surfacePayload } from './ui.js';
import { DshApprovalBroker } from '../adapters/approval-bridge.js';
import { computeSpend } from '../core/budget.js';
import { findBoundedActGrant, hasUsableBoundedActGrant } from '../core/bounded-act.js';
import { applyDshReplyAck, applyDshReplyTurnEnd } from '../adapters/replies/dsh-reply.js';
import { finishClaudeReply, markClaudeReplyRunning } from '../adapters/replies/claude-reply.js';
import { traceRequest } from '../core/trace.js';
import { debtItems, frameGoalViews, invalidateModelStatusCache, nextFrameWindow, nextWindowStartAfter } from './ui-read-model.js';
import { frameReference, loadFrame, updateFrameContent } from '../application/frame.js';
import { ATTN_UNAVAILABLE_REASON } from '../core/model-readiness.js';
import { GENERAL_FRAME_PRESET, ensureFrame, writeFrame } from '../application/bootstrap.js';
import { attachDistinction, buildDistinction } from '../core/distinction.js';
import { ingestRequest } from '../application/ingest.js';
import { evaluateHeldRequests } from '../application/held-runtime.js';
import type { AttentionRequest, Allocation, Frame, JudgeSnapshot, LedgerEvent, PreparedAction } from '../core/types.js';
import { parseDocument } from 'yaml';
import { REASON_LABELS, REASON_LABELS_EN } from '../application/reason-label.js';
import { saveSources, type SourceConfig } from '../infrastructure/sources.js';

// ui.spec uses the default frame path in many tests: keep a global frame with an all-day window so non-urgent now is due.
const uiRoot = mkdtempSync(join(tmpdir(), 'hozo-ui-root-'));
process.env.HOZO_ATTENTION_DIR = uiRoot;
// Hermetic UI tests: never inherit a developer config from cwd or the user home. Tests override this explicitly.
process.env.HOZO_CONFIG = join(uiRoot, 'absent.hozo.config.json');
{
  const fpath = join(uiRoot, 'frames', 'work.md');
  writeFrame(fpath, { goal: '测试目标', doneWhen: '测试完成', never: ['noise'] });
  const txt = readFileSync(fpath, 'utf8');
  const m = txt.match(/```yaml\n([\s\S]*?)\n```/);
  if (m) {
    const doc = parseDocument(m[1]);
    doc.set('windows', [{ id: 'always', start: '00:00', end: '23:59', depth: 'deep', days: ['all'] }]);
    writeFileSync(fpath, txt.replace(m[0], '```yaml\n' + doc.toString() + '```'));
  }
}

const request: AttentionRequest = { id: 'u1', source: 'test', summary: '选择方案 A', class: 'decide', priority: 2 };
const allocation: Allocation = {
  requestIds: ['u1'], disposition: 'accept', release: 'wait', execution: 'n/a', form: 'now',
  priority: 2, visibility: 'surfaced', mergedFrom: [], priorRefs: [], reason: 'decide', decidedAt: '2026-12-13T00:00:00Z',
};
const prepared: PreparedAction = { requestId: 'u1', kind: 'decision_brief', content: 'draft', createdAt: '2026-12-13T00:00:00Z' };

const uiTestFrame: Frame = { domain: 'work', version: 1, status: 'active', todo: [], goal: [], inScope: [], outOfScope: [], never: [], notManaged: [], windows: [], priorityRules: [], raw: {} };
function appendTestAllocation(ledger: Ledger, req: AttentionRequest, partial: Partial<Allocation> = {}): Allocation {
  const a: Allocation = { ...allocation, ...partial };
  const d = attachDistinction(req, uiTestFrame, a);
  ledger.append({ kind: 'allocation', at: a.decidedAt, allocation: a });
  ledger.append({ kind: 'distinction', at: a.decidedAt, distinction: d });
  return a;
}

function seedEvidenceRequests(ledger: Ledger, count: number, prefix = 'ev'): string[] {
  const ids: string[] = [];
  for (let i = 0; i < count; i++) {
    const id = prefix + '-' + i;
    ids.push(id);
    ledger.append({ kind: 'request_received', at: '2026-12-16T00:00:00.000Z', request: { id, source: 'test', summary: 'evidence sample ' + i, class: 'signal', priority: 1 } });
  }
  return ids;
}

async function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-ui-'));
  const ledger = new Ledger(join(dir, 'l.jsonl'));
  ledger.append({ kind: 'request_received', at: 't', request });
  appendTestAllocation(ledger, request);
  ledger.append({ kind: 'prepared', at: 't', requestId: 'u1', prepared });
  const ui = await startUiServer({ port: 0, ledgerPath: ledger.filePath, workspace: join(dir, 'ws'), token: 'test-token' });
  return { dir, ledger, ui };
}

test('inbox returns bridge and act writes delivery', async () => {
  const { ledger, ui } = await setup();
  try {
    const res = await fetch(ui.url + 'api/inbox');
    const data = await res.json() as { items: Array<{ bridge: string }> };
    assert.equal(data.items.length, 1);
    assert.match(data.items[0].bridge, /【实现层】/);

    const act = await fetch(ui.url + 'api/act', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': 'test-token' }, body: JSON.stringify({ id: 'u1' }),
    });
    assert.equal(act.status, 200);
    assert.ok(ledger.all().some(e => e.kind === 'delivery'));
  } finally {
    await ui.close();
  }
});


test('GET inbox is read-only; POST window-arrivals writes delivery idempotently; act writes acted', async () => {
  const { ledger, ui } = await setup();
  try {
    const before = ledger.all().length;
    const inbox = await fetch(ui.url + 'api/inbox');
    assert.equal(inbox.status, 200);
    assert.equal(ledger.all().length, before, 'GET /api/inbox must not append ledger events');
    assert.equal(ledger.all().filter(e => e.kind === 'delivery').length, 0);
    const unauthorized = await fetch(ui.url + 'api/window-arrivals', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.equal(unauthorized.status, 401);
    assert.equal(ledger.all().length, before, 'unauthorized POST writes nothing');
    const headers = { 'content-type': 'application/json', 'x-hozo-token': 'test-token' };
    const arrivals = await fetch(ui.url + 'api/window-arrivals', { method: 'POST', headers, body: '{}' });
    assert.equal(arrivals.status, 200);
    const deliveries = ledger.all().filter(e => e.kind === 'delivery');
    assert.equal(deliveries.length, 1);
    assert.equal((deliveries[0] as any).windowArrival, true);
    const second = await fetch(ui.url + 'api/window-arrivals', { method: 'POST', headers, body: '{}' });
    assert.equal(second.status, 200);
    assert.equal(ledger.all().filter(e => e.kind === 'delivery').length, 1, 'repeat materialization is idempotent');
    assert.equal(ledger.all().filter(e => e.kind === 'surfaced').length, 1, 'repeat materialization is idempotent');
    const act = await fetch(ui.url + 'api/act', { method: 'POST', headers, body: JSON.stringify({ id: 'u1' }) });
    assert.equal(act.status, 200);
    assert.equal(ledger.all().filter(e => e.kind === 'acted').length, 1);
    const after = await (await fetch(ui.url + 'api/inbox')).json() as { items: any[] };
    assert.equal(after.items.length, 0);
  } finally {
    await ui.close();
  }
});


test('technical machine errors are excluded from legacy inbox metrics.pending and counts.open', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-ui-tech-inbox-'));
  const ledger = new Ledger(join(dir, 'l.jsonl'));
  const fp = join(dir, 'frame.md');
  writeFrame(fp, { goal: 'g', doneWhen: 'd', never: [] });
  const errReq: AttentionRequest = { id: 'tech-inbox-1', source: 'dsh', summary: 'DSH 回合结束：error', class: 'signal', priority: 2, kind: 'error' };
  ledger.append({ kind: 'request_received', at: 't', request: errReq });
  appendTestAllocation(ledger, errReq, { requestIds: ['tech-inbox-1'], form: 'now', visibility: 'surfaced', reason: 'judge now' });
  const ui = await startUiServer({ port: 0, ledgerPath: ledger.filePath, framePath: fp, workspace: join(dir, 'ws'), token: 'test-token' });
  try {
    const inbox = await (await fetch(ui.url + 'api/inbox')).json() as any;
    const status = await (await fetch(ui.url + 'api/status')).json() as any;
    assert.equal(inbox.counts.technical, 1);
    assert.equal(inbox.counts.open, 0);
    assert.equal(inbox.metrics.pending, 0, 'legacy inbox pending uses classifier-aware counts');
    assert.equal(status.metrics.pending, 0);
    assert.equal(status.counts.technical, 1);
    assert.equal(inbox.items.some((i: any) => i.id === 'tech-inbox-1'), false, 'technical item is not in legacy due items');
  } finally { await ui.close(); }
});

test('POST /api/defer refuses already handled or closed requests without writing a defer', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-ui-defer-guard-'));
  const ledger = new Ledger(join(dir, 'l.jsonl'));
  const fp = join(dir, 'frame.md');
  writeFrame(fp, { goal: 'g', doneWhen: 'd', never: [] });
  const handledReq: AttentionRequest = { id: 'guard-handled', source: 'test', summary: 'handled', class: 'outcome', priority: 1 };
  ledger.append({ kind: 'request_received', at: 't', request: handledReq });
  appendTestAllocation(ledger, handledReq, { requestIds: ['guard-handled'], form: 'now', visibility: 'surfaced', reason: 'judge now' });
  ledger.append({ kind: 'resolution', at: 't2', resolution: { id: 'guard-res', requestId: 'guard-handled', verb: 'allow_once', by: 'a_attn', capability: 'dsh.approval', status: 'succeeded', attempt: 1, idempotencyKey: 'guard-res', at: 't2', settledAt: 't3', receipt: { at: 't3', source: 'dsh', outcome: 'allowed-once' }, authorization: { level: 3, capability: 'dsh.approval', allowed: true } } as any });
  ledger.append({ kind: 'defer', at: 't5', requestId: 'guard-handled', reason: 'stale tab', until: new Date(Date.now() + 3_600_000).toISOString() });
  const closedReq: AttentionRequest = { id: 'guard-closed', source: 'test', summary: 'closed', class: 'signal', priority: 1 };
  ledger.append({ kind: 'request_received', at: 't', request: closedReq });
  appendTestAllocation(ledger, closedReq, { requestIds: ['guard-closed'], form: 'now', visibility: 'surfaced', reason: 'judge now' });
  ledger.append({ kind: 'ignore', at: 't4', requestId: 'guard-closed' });
  const beforeDeferCount = ledger.all().filter(e => e.kind === 'defer').length;
  const ui = await startUiServer({ port: 0, ledgerPath: ledger.filePath, framePath: fp, workspace: join(dir, 'ws'), token: 'defer-guard-token' });
  try {
    const headers = { 'content-type': 'application/json', 'x-hozo-token': 'defer-guard-token' };
    for (const id of ['guard-handled', 'guard-closed']) {
      const r = await fetch(ui.url + 'api/defer', { method: 'POST', headers, body: JSON.stringify({ id, reason: 'stale defer' }) });
      assert.equal(r.status, 409, id + ' defer must be refused');
      assert.match(((await r.json()) as any).error, /already handled or closed/);
    }
    assert.equal(ledger.all().filter(e => e.kind === 'defer').length, beforeDeferCount, 'refused defers write nothing');
  } finally { await ui.close(); }
});

test('POST /api/defer is allowed after an unauthorized a_attn resolution', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-ui-defer-invalid-aattn-'));
  const ledger = new Ledger(join(dir, 'l.jsonl'));
  const fp = join(dir, 'frame.md');
  writeFrame(fp, { goal: 'g', doneWhen: 'd', never: [] });
  const req: AttentionRequest = { id: 'invalid-aattn', source: 'test', summary: 'unauthorized action', class: 'outcome', priority: 1 };
  ledger.append({ kind: 'request_received', at: 't', request: req });
  appendTestAllocation(ledger, req, { requestIds: ['invalid-aattn'], form: 'now', visibility: 'surfaced', reason: 'judge now' });
  ledger.append({ kind: 'resolution', at: 't2', resolution: { id: 'invalid-res', requestId: 'invalid-aattn', verb: 'allow_once', by: 'a_attn', capability: 'dsh.approval', status: 'succeeded', attempt: 1, idempotencyKey: 'invalid-res', at: 't2', settledAt: 't3', receipt: { at: 't3', source: 'dsh', outcome: 'allowed-once' }, authorization: { level: 3, capability: 'dsh.approval', allowed: false } } as any });
  const ui = await startUiServer({ port: 0, ledgerPath: ledger.filePath, framePath: fp, workspace: join(dir, 'ws'), token: 'defer-invalid-token' });
  try {
    const until = new Date(Date.now() + 3_600_000).toISOString();
    const r = await fetch(ui.url + 'api/defer', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': 'defer-invalid-token' }, body: JSON.stringify({ id: 'invalid-aattn', reason: 'later', until }) });
    assert.equal(r.status, 200, 'an unauthorized a_attn success does not block Defer');
    const defers = ledger.all().filter((e: any) => e.kind === 'defer' && e.requestId === 'invalid-aattn');
    assert.equal(defers.length, 1);
    assert.equal((defers[0] as any).until, until);
  } finally { await ui.close(); }
});

test('POST /api/defer records a new decision after a promised return is due', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-ui-defer-return-due-'));
  const ledger = new Ledger(join(dir, 'l.jsonl'));
  const fp = join(dir, 'frame.md');
  writeFrame(fp, { goal: 'g', doneWhen: 'd', never: [] });
  const req: AttentionRequest = { id: 'due-redefer', source: 'test', summary: 'due redefer', class: 'signal', priority: 1 };
  ledger.append({ kind: 'request_received', at: 't', request: req });
  appendTestAllocation(ledger, req, { requestIds: ['due-redefer'], form: 'now', visibility: 'surfaced', reason: 'judge now' });
  const past = new Date(Date.now() - 60_000).toISOString();
  ledger.append({ kind: 'defer', at: 't1', requestId: 'due-redefer', reason: 'first', until: past });
  const ui = await startUiServer({ port: 0, ledgerPath: ledger.filePath, framePath: fp, workspace: join(dir, 'ws'), token: 'defer-due-token' });
  try {
    const before = await (await fetch(ui.url + 'api/status')).json() as any;
    assert.ok(before.surface.groups.find((g: any) => g.id === 'focus').items.some((i: any) => i.id === 'due-redefer'), 'due promised return is back in focus');
    const until = new Date(Date.now() + 3_600_000).toISOString();
    const r = await fetch(ui.url + 'api/defer', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': 'defer-due-token' }, body: JSON.stringify({ id: 'due-redefer', reason: 'again', until }) });
    assert.equal(r.status, 200);
    const j = await r.json() as any;
    assert.equal(j.idempotent, undefined, 'a due promise allows a new Defer decision');
    const defers = ledger.all().filter((e: any) => e.kind === 'defer' && e.requestId === 'due-redefer');
    assert.equal(defers.length, 2);
    assert.equal((defers[1] as any).until, until);
    const after = await (await fetch(ui.url + 'api/status')).json() as any;
    assert.ok(after.surface.groups.find((g: any) => g.id === 'deferredByUser').items.some((i: any) => i.id === 'due-redefer'), 'new future until moves it back to deferredByUser');
  } finally { await ui.close(); }
});

test('act defaults delivery form to allocation form', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-ui-'));
  const ledger = new Ledger(join(dir, 'l.jsonl'));
  ledger.append({ kind: 'request_received', at: 't', request });
  appendTestAllocation(ledger, request, { form: 'batch', visibility: 'listed', windowId: 'w1' });
  const fp = join(dir, 'frame.md');
  writeFrame(fp, { goal: 'g', doneWhen: 'd', never: [] });
  const ui = await startUiServer({ port: 0, ledgerPath: ledger.filePath, workspace: join(dir, 'ws'), token: 'test-token', framePath: fp });
  try {
    const res = await fetch(ui.url + 'api/act', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': 'test-token' }, body: JSON.stringify({ id: 'u1' }) });
    assert.equal(res.status, 200);
    const acted = [...ledger.all()].reverse().find(e => e.kind === 'acted');
    assert.ok(acted && acted.kind === 'acted');
    assert.equal(acted.form, 'batch');
  } finally {
    await ui.close();
  }
});






test('inbox uses the latest allocation revision', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-ui-'));
  const ledger = new Ledger(join(dir, 'l.jsonl'));
  ledger.append({ kind: 'request_received', at: 't', request });
  appendTestAllocation(ledger, request, { revision: 1, form: 'now' });
  appendTestAllocation(ledger, request, { revision: 2, form: 'batch', visibility: 'listed' });
  const items = inboxItems(ledger);
  assert.equal(items.length, 1);
  assert.equal(items[0].allocation.form, 'batch');
});

test('inbox exposes validated cuts and trace shows all four', async () => {
  const { ledger, ui } = await setup();
  try {
    const items = inboxItems(ledger);
    assert.equal(items.length, 1);
    assert.ok(items[0].distinction?.cutR && items[0].distinction?.cutI && items[0].distinction?.cutJ && items[0].distinction?.cutH);
    assert.match(items[0].cutNote, /【cut】/);
    assert.match(items[0].cutNote, /disposition=accept/);
    const lines = traceRequest(ledger.all(), 'u1').map(l => l.text).join('\n');
    assert.match(lines, /cut_R/);
    assert.match(lines, /cut_H/);
  } finally {
    await ui.close();
  }
});

test('invalid cutRef is filtered from inbox and counts as cut error', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-ui-'));
  const ledger = new Ledger(join(dir, 'l.jsonl'));
  ledger.append({ kind: 'request_received', at: 't', request });
  ledger.append({ kind: 'allocation', at: 't', allocation });
  assert.equal(inboxItems(ledger).length, 0);
  const framePath = join(dir, 'frame.md');
  writeFrame(framePath, { goal: 'g', doneWhen: 'd', never: ['noise'] });
  const st = statusPayload(ledger, framePath);
  assert.ok(st.cutErrors >= 1);
});

test('mutations require the ui token', async () => {
  const { ui } = await setup();
  try {
    const res = await fetch(ui.url + 'api/act', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: 'u1' }),
    });
    assert.equal(res.status, 401);
  } finally {
    await ui.close();
  }
});


const liveSecretUiSkip = process.platform !== 'win32'
  ? 'Live secret-storage UI tests run on Windows DPAPI; macOS Keychain is covered by injected unit tests and not live-tested in CI'
  : false;
test('model config can be read and saved per stage', { skip: liveSecretUiSkip }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-ui-'));
  const cfg = join(dir, 'hozo.config.json');
  writeFileSync(cfg, '{}');
  const prev = process.env.HOZO_CONFIG;
  process.env.HOZO_CONFIG = cfg;
  const ui = await startUiServer({ port: 0, ledgerPath: join(dir, 'l.jsonl'), workspace: join(dir, 'ws'), token: 'test-token' });
  try {
    const get = await fetch(ui.url + 'api/model', { headers: { 'x-hozo-token': 'test-token' } });
    assert.equal(get.status, 200);
    const post = await fetch(ui.url + 'api/model', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-hozo-token': 'test-token' },
      body: JSON.stringify({ stage: 'judge', provider: 'deepseek', name: 'deepseek-flash', baseURL: 'https://api.deepseek.com', apiKey: 'sk-test-1234' }),
    });
    assert.equal(post.status, 200);
    const raw = JSON.parse(readFileSync(cfg, 'utf8')) as any;
    assert.equal(raw.attention.judge.provider, 'deepseek');
    assert.equal(raw.attention.judge.name, 'deepseek-flash');
    assert.match(raw.attention.judge.apiKey, /^dpapi:/);
    assert.ok(!String(raw.attention.judge.apiKey).includes('sk-test-1234'));
    const after = await fetch(ui.url + 'api/model', { headers: { 'x-hozo-token': 'test-token' } });
    const data = await after.json() as any;
    assert.equal(data.judge.key, true, 'model API exposes key presence only, never a key fragment');
    assert.equal(JSON.stringify(data.judge).includes('sk-test-1234'), false);
    assert.equal(JSON.stringify(data.judge).includes('1234'), false, 'even the last four characters are not returned');
  } finally {
    await ui.close();
    if (prev === undefined) delete process.env.HOZO_CONFIG; else process.env.HOZO_CONFIG = prev;
    rmSync(dir, { recursive: true, force: true });
  }
});


test('migrate encrypts plaintext keys in config', { skip: liveSecretUiSkip }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-ui-'));
  const cfg = join(dir, 'hozo.config.json');
  writeFileSync(cfg, JSON.stringify({ model: { provider: 'deepseek', name: 'deepseek-flash', apiKey: 'sk-plain-1234' }, attention: { judge: { provider: 'deepseek', name: 'deepseek-flash', apiKey: 'sk-judge-5678' } } }));
  const prev = process.env.HOZO_CONFIG;
  process.env.HOZO_CONFIG = cfg;
  const ui = await startUiServer({ port: 0, ledgerPath: join(dir, 'l.jsonl'), workspace: join(dir, 'ws'), token: 'test-token' });
  try {
    const res = await fetch(ui.url + 'api/model/migrate', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': 'test-token' }, body: '{}' });
    assert.equal(res.status, 200);
    const data = await res.json() as any;
    assert.equal(data.migrated, 2);
    const raw = JSON.parse(readFileSync(cfg, 'utf8')) as any;
    assert.match(raw.model.apiKey, /^dpapi:/);
    assert.match(raw.attention.judge.apiKey, /^dpapi:/);
    assert.ok(!JSON.stringify(raw).includes('sk-plain-1234'));
  } finally {
    await ui.close();
    if (prev === undefined) delete process.env.HOZO_CONFIG; else process.env.HOZO_CONFIG = prev;
    rmSync(dir, { recursive: true, force: true });
  }
});
test('model key save/migrate fail closed without secret storage on unsupported platforms', { skip: process.platform === 'win32' || process.platform === 'darwin' ? 'Secret storage is available on Windows DPAPI and macOS Keychain' : false }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-ui-nosecret-'));
  const cfg = join(dir, 'hozo.config.json');
  const initial = { model: { provider: 'deepseek', name: 'deepseek-flash', apiKey: 'sk-plain-mac-1234' } };
  writeFileSync(cfg, JSON.stringify(initial));
  const prev = process.env.HOZO_CONFIG;
  process.env.HOZO_CONFIG = cfg;
  const ui = await startUiServer({ port: 0, ledgerPath: join(dir, 'l.jsonl'), workspace: join(dir, 'ws'), token: 'test-token' });
  try {
    const post = await fetch(ui.url + 'api/model', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-hozo-token': 'test-token' },
      body: JSON.stringify({ stage: 'judge', provider: 'deepseek', name: 'deepseek-flash', apiKey: 'sk-new-mac-5678' }),
    });
    assert.equal(post.status, 400);
    const err = await post.json() as any;
    assert.match(err.error, /Secret storage is not available/);
    assert.match(err.error, /DEEPSEEK_API_KEY/);
    assert.deepEqual(JSON.parse(readFileSync(cfg, 'utf8')), initial, 'failed save must not change the config');
    assert.equal(readFileSync(cfg, 'utf8').includes('sk-new-mac-5678'), false, 'failed save must not store the new plaintext key');
    const migrate = await fetch(ui.url + 'api/model/migrate', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': 'test-token' }, body: '{}',
    });
    assert.equal(migrate.status, 400);
    const merr = await migrate.json() as any;
    assert.match(merr.error, /Secret storage is not available/);
    assert.deepEqual(JSON.parse(readFileSync(cfg, 'utf8')), initial, 'failed migration must not rewrite or lose the existing config');
    const get = await fetch(ui.url + 'api/model', { headers: { 'x-hozo-token': 'test-token' } });
    assert.equal(get.status, 200);
    const data = await get.json() as any;
    assert.equal(JSON.stringify(data).includes('sk-plain-mac-1234'), false, 'model API never returns a key');
  } finally {
    await ui.close();
    if (prev === undefined) delete process.env.HOZO_CONFIG; else process.env.HOZO_CONFIG = prev;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('model test endpoint works with a mock provider', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-ui-'));
  const cfg = join(dir, 'hozo.config.json');
  writeFileSync(cfg, JSON.stringify({ model: { provider: 'mock', name: 'mock-model' } }));
  const prev = process.env.HOZO_CONFIG;
  process.env.HOZO_CONFIG = cfg;
  const ui = await startUiServer({ port: 0, ledgerPath: join(dir, 'l.jsonl'), workspace: join(dir, 'ws'), token: 'test-token' });
  try {
    const res = await fetch(ui.url + 'api/model/test', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-hozo-token': 'test-token' },
      body: JSON.stringify({ stage: 'judge' }),
    });
    assert.equal(res.status, 200);
    const data = await res.json() as any;
    assert.equal(data.ok, true);
    assert.equal(data.stage, 'judge');
  } finally {
    await ui.close();
    if (prev === undefined) delete process.env.HOZO_CONFIG; else process.env.HOZO_CONFIG = prev;
  }
});

test('disclose appends a summary prepared event', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-ui-'));
  const ledger = new Ledger(join(dir, 'l.jsonl'));
  const signal: AttentionRequest = { id: 's1', source: 'ci', summary: 'CI 红了', class: 'signal', priority: 1 };
  const signalAlloc: Allocation = { ...allocation, requestIds: ['s1'], disposition: 'accept', form: 'batch', visibility: 'listed', priority: 1, bucket: 'investment', reason: 'signal batched' };
  const signalPrepared: PreparedAction = { requestId: 's1', kind: 'signal_line', content: '【信号】CI 红了', createdAt: 't', transform: { kind: 'progressive', reason: 'signal', withheld: ['摘要', '细节', '依据'], disclosure: { level: 'signal', withheld: ['摘要', '细节', '依据'], next: 'summary' } } };
  ledger.append({ kind: 'request_received', at: 't', request: signal });
  ledger.append({ kind: 'allocation', at: 't', allocation: signalAlloc });
  ledger.append({ kind: 'prepared', at: 't', requestId: 's1', prepared: signalPrepared });
  const prevConfig = process.env.HOZO_CONFIG;
  const readyCfg = join(dir, 'ready-config.json');
  writeFileSync(readyCfg, JSON.stringify({ model: { provider: 'deepseek', name: 'deepseek-flash', apiKey: 'sk-test-ready' } }));
  process.env.HOZO_CONFIG = readyCfg;
  const ui = await startUiServer({ port: 0, ledgerPath: ledger.filePath, workspace: join(dir, 'ws'), token: 'test-token' });
  try {
    const res = await fetch(ui.url + 'api/disclose', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-hozo-token': 'test-token' },
      body: JSON.stringify({ id: 's1', level: 'summary' }),
    });
    assert.equal(res.status, 200);
    const latest = [...ledger.all()].reverse().find((e): e is Extract<typeof e, { kind: 'prepared' }> => e.kind === 'prepared');
    assert.equal(latest?.prepared.kind, 'decision_brief');
    assert.equal(latest?.prepared.transform?.disclosure?.level, 'summary');
  } finally {
    await ui.close();
    if (prevConfig === undefined) delete process.env.HOZO_CONFIG; else process.env.HOZO_CONFIG = prevConfig;
  }
});
test('status reports fresh heartbeat only', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-ui-'));
  const ledger = new Ledger(join(dir, 'l.jsonl'));
  const hb = join(dir, 'daemon.json');
  writeFileSync(hb, JSON.stringify({ running: true, lastTickAt: new Date().toISOString() }));
  assert.equal(statusPayload(ledger, join(dir, 'missing.md'), hb).health.healthy, true);
  writeFileSync(hb, JSON.stringify({ running: true, lastTickAt: new Date(Date.now() - 120_000).toISOString() }));
  assert.equal(statusPayload(ledger, join(dir, 'missing.md'), hb).health.healthy, false);
});


test('source errors are surfaced in status', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-ui-'));
  mkdirSync(join(dir, 'workspace', 'state'), { recursive: true });
  writeFileSync(join(dir, 'workspace', 'state', 'sources-status.json'), JSON.stringify({ codex: { at: 't', error: 'bad json' } }));
  const previous = process.env.HOZO_ATTENTION_DIR;
  process.env.HOZO_ATTENTION_DIR = dir;
  try {
    const status = statusPayload(new Ledger(join(dir, 'l.jsonl')), join(dir, 'missing.md'), join(dir, 'missing-hb'));
    const codex = status.sources.find(s => s.id === 'codex');
    assert.equal(codex?.error, 'bad json');
  } finally {
    if (previous === undefined) delete process.env.HOZO_ATTENTION_DIR;
    else process.env.HOZO_ATTENTION_DIR = previous;
  }
});
test('root page includes delivery brief and debt sections', async () => {
  const { ui } = await setup();
  try {
    const html = await (await fetch(ui.url)).text();
    assert.match(html, /Delivery Brief/);
    assert.match(html, /Other windows/);
    assert.match(html, /Pending/);
    assert.match(html, /Nothing to handle/);
    assert.match(html, /Sources/);
    assert.match(html, /Report/);
  } finally {
    await ui.close();
  }
});


test('ui client script parses', async () => {
  const { ui } = await setup();
  try {
    const html = await (await fetch(ui.url)).text();
    const match = html.match(/<script>([\s\S]*?)<\/script>/);
    assert.ok(match);
    new Function(match[1]);
  } finally {
    await ui.close();
  }
});
test('deferred item is listed and can be resurfaced', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-ui-'));
  const ledger = new Ledger(join(dir, 'l.jsonl'));
  ledger.append({ kind: 'request_received', at: 't', request });
  appendTestAllocation(ledger, request, { form: 'defer', visibility: 'listed', reason: 'quiet hours' });
  const ui = await startUiServer({ port: 0, ledgerPath: ledger.filePath, workspace: join(dir, 'ws'), token: 'test-token' });
  try {
    const deferred = await (await fetch(ui.url + 'api/deferred')).json() as { items: unknown[] };
    assert.equal(deferred.items.length, 1);
    const before = await (await fetch(ui.url + 'api/inbox')).json() as { items: unknown[] };
    assert.equal(before.items.length, 0);
    const resurface = await fetch(ui.url + 'api/resurface', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': 'test-token' }, body: JSON.stringify({ id: 'u1' }),
    });
    assert.equal(resurface.status, 200);
    const inbox = await (await fetch(ui.url + 'api/inbox')).json() as { items: Array<{ bridge: string }> };
    assert.equal(inbox.items.length, 1);
    assert.match(inbox.items[0].bridge, /【再入】/);
  } finally {
    await ui.close();
  }
});

test('execute writes L1 draft inside workspace', async () => {
  const { dir, ui } = await setup();
  try {
    const res = await fetch(ui.url + 'api/execute', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': 'test-token' }, body: JSON.stringify({ id: 'u1' }),
    });
    assert.equal(res.status, 200);
    assert.ok(existsSync(join(dir, 'ws', 'outbox', 'u1.md')));
  } finally {
    await ui.close();
  }
});
test('source can be enabled from the ui', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-ui-'));
  const sourcesPath = join(dir, 'sources.yaml');
  const ledger = new Ledger(join(dir, 'l.jsonl'));
  const ui = await startUiServer({
    port: 0, ledgerPath: ledger.filePath, workspace: join(dir, 'ws'), sourcesPath, token: 'test-token',
  });
  try {
    const before = await (await fetch(ui.url + 'api/status')).json() as { sources: Array<{ id: string; enabled: boolean }> };
    assert.equal(before.sources.find(s => s.id === 'claude')?.enabled, false);
    const res = await fetch(ui.url + 'api/sources', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-hozo-token': 'test-token' },
      body: JSON.stringify({ id: 'claude', enabled: true }),
    });
    assert.equal(res.status, 200);
    const after = await (await fetch(ui.url + 'api/status')).json() as { sources: Array<{ id: string; enabled: boolean }> };
    assert.equal(after.sources.find(s => s.id === 'claude')?.enabled, true);
    assert.ok(existsSync(sourcesPath));
    const off = await fetch(ui.url + 'api/sources', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-hozo-token': 'test-token' },
      body: JSON.stringify({ id: 'claude', enabled: false }),
    });
    assert.equal(off.status, 200);
    const disabled = await (await fetch(ui.url + 'api/status')).json() as { sources: Array<{ id: string; enabled: boolean }> };
    assert.equal(disabled.sources.find(s => s.id === 'claude')?.enabled, false);
    const removeBuiltIn = await fetch(ui.url + 'api/sources/remove', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-hozo-token': 'test-token' },
      body: JSON.stringify({ id: 'claude', confirm: true }),
    });
    assert.equal(removeBuiltIn.status, 400);
  } finally {
    await ui.close();
  }
});
test('custom source can be added from the ui', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-ui-'));
  const sourcesPath = join(dir, 'sources.yaml');
  const ledger = new Ledger(join(dir, 'l.jsonl'));
  const ui = await startUiServer({
    port: 0, ledgerPath: ledger.filePath, workspace: join(dir, 'ws'), sourcesPath, token: 'test-token',
  });
  try {
    const res = await fetch(ui.url + 'api/sources/add', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-hozo-token': 'test-token' },
      body: JSON.stringify({ id: 'agentos', path: join(dir, 'inbox.json'), adapter: 'json_array', key: 'dispatchId', summary: 'objective', status: 'status', backfill: true }),
    });
    assert.equal(res.status, 200);
    const status = await (await fetch(ui.url + 'api/status')).json() as { sources: Array<{ id: string; enabled: boolean; detected: boolean }> };
    const s = status.sources.find(x => x.id === 'agentos');
    assert.equal(s?.enabled, true);
    assert.equal(s?.detected, false);
    assert.ok(existsSync(sourcesPath));
    const removed = await fetch(ui.url + 'api/sources/remove', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-hozo-token': 'test-token' },
      body: JSON.stringify({ id: 'agentos', confirm: true }),
    });
    assert.equal(removed.status, 200);
    const after = await (await fetch(ui.url + 'api/status')).json() as { sources: Array<{ id: string }> };
    assert.equal(after.sources.find(x => x.id === 'agentos'), undefined);
  } finally {
    await ui.close();
  }
});
test('window-arrivals records one delivery and surfaced event per request; repeat POST is idempotent', async () => {
  const { ledger, ui } = await setup();
  try {
    const headers = { 'content-type': 'application/json', 'x-hozo-token': 'test-token' };
    const p1 = await fetch(ui.url + 'api/window-arrivals', { method: 'POST', headers, body: '{}' });
    const p2 = await fetch(ui.url + 'api/window-arrivals', { method: 'POST', headers, body: '{}' });
    assert.equal(p1.status, 200);
    assert.equal(p2.status, 200);
    const surfaced = ledger.all().filter(e => e.kind === 'surfaced');
    assert.equal(surfaced.length, 1);
    assert.equal(ledger.all().filter(e => e.kind === 'delivery' && (e as any).windowArrival === true).length, 1);
    const status = await (await fetch(ui.url + 'api/status')).json() as { metrics: { surfaced: number; unacted: number } };
    assert.equal(status.metrics.surfaced, 1);
    assert.equal(status.metrics.unacted, 1);
  } finally {
    await ui.close();
  }
});

test('window-arrivals records a dated glance deferral with batch budget form', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-ui-glance-'));
  const fpath = join(dir, 'frames', 'work.md');
  writeFrame(fpath, { goal: 'glance test', doneWhen: 'test done', never: ['noise'] });
  const txt = readFileSync(fpath, 'utf8');
  const m = txt.match(/```yaml\n([\s\S]*?)\n```/);
  assert.ok(m);
  const doc = parseDocument(m[1]);
  doc.set('windows', [{ id: 'g', start: '00:00', end: '23:59', depth: 'glance', days: ['all'] }]);
  doc.set('quiet', []);
  writeFileSync(fpath, txt.replace(m[0], '```yaml\n' + doc.toString() + '```'));
  const ledger = new Ledger(join(dir, 'l.jsonl'));
  const req: AttentionRequest = { ...request, id: 'glance-defer', summary: 'dated glance deferral' };
  ledger.append({ kind: 'request_received', at: 't', request: req });
  const now = new Date();
  const ymd = now.getFullYear() + '-' + String(now.getMonth() + 1).padStart(2, '0') + '-' + String(now.getDate()).padStart(2, '0');
  appendTestAllocation(ledger, req, { requestIds: ['glance-defer'], form: 'defer', disposition: 'accept', visibility: 'listed', windowId: 'g', windowDate: ymd, reason: 'quiet hours' });
  const ui = await startUiServer({ port: 0, ledgerPath: ledger.filePath, workspace: join(dir, 'ws'), token: 'test-token', framePath: fpath });
  try {
    const headers = { 'content-type': 'application/json', 'x-hozo-token': 'test-token' };
    const res = await fetch(ui.url + 'api/window-arrivals', { method: 'POST', headers, body: '{}' });
    assert.equal(res.status, 200);
    const delivery = ledger.all().find((e): e is Extract<LedgerEvent, { kind: 'delivery' }> => e.kind === 'delivery');
    assert.equal(delivery?.form, 'batch', 'a due glance deferral must consume glance, not deep, budget');
    assert.equal(delivery?.windowArrival, true);
    const customFrame = loadFrame(fpath);
    const spend = computeSpend(ledger.all(), customFrame, new Date());
    assert.equal(spend.glanceUsed, 1);
    assert.equal(spend.deepUsed, 0);
    assert.equal(spend.interruptionsLastHour, 0);
    const actRes = await fetch(ui.url + 'api/act', { method: 'POST', headers, body: JSON.stringify({ id: 'glance-defer' }) });
    assert.equal(actRes.status, 200);
    const acted = ledger.all().find((e): e is Extract<LedgerEvent, { kind: 'acted' }> => e.kind === 'acted');
    assert.equal(acted?.form, 'batch', 'local act provenance must match the glance delivery, not default to now');
    const legacyReq: AttentionRequest = { ...request, id: 'windowless-batch', summary: 'windowless batch', class: 'signal', priority: 1 };
    ledger.append({ kind: 'request_received', at: 't', request: legacyReq });
    appendTestAllocation(ledger, legacyReq, { requestIds: ['windowless-batch'], form: 'batch', disposition: 'accept', visibility: 'listed', windowId: undefined });
    const inboxRes = await fetch(ui.url + 'api/inbox');
    assert.equal(inboxRes.status, 200);
    const inbox = await inboxRes.json() as { deep: Array<{ id: string }>; glance: Array<{ id: string }> };
    assert.ok(inbox.glance.some(i => i.id === 'windowless-batch'), 'legacy inbox must classify unscheduled batch as glance');
    assert.ok(!inbox.deep.some(i => i.id === 'windowless-batch'));
    const closedReq: AttentionRequest = { ...request, id: 'glance-closed', summary: 'closed glance deferral' };
    ledger.append({ kind: 'request_received', at: 't', request: closedReq });
    const yesterday = new Date(now);
    yesterday.setDate(yesterday.getDate() - 1);
    const yesterdayYmd = yesterday.getFullYear() + '-' + String(yesterday.getMonth() + 1).padStart(2, '0') + '-' + String(yesterday.getDate()).padStart(2, '0');
    appendTestAllocation(ledger, closedReq, { requestIds: ['glance-closed'], form: 'defer', disposition: 'accept', visibility: 'listed', windowId: 'g', windowDate: yesterdayYmd, reason: 'quiet hours' });
    ledger.append({ kind: 'delivery', at: now.toISOString(), requestId: 'glance-closed', form: 'batch', windowArrival: true });
    const closedAct = await fetch(ui.url + 'api/act', { method: 'POST', headers, body: JSON.stringify({ id: 'glance-closed' }) });
    assert.equal(closedAct.status, 200);
    const closedActed = ledger.all().find((e): e is Extract<LedgerEvent, { kind: 'acted' }> => e.kind === 'acted' && e.requestId === 'glance-closed');
    assert.equal(closedActed?.form, 'batch', 'an already-delivered item keeps its recorded form after the window becomes missed');
  } finally {
    await ui.close();
  }
});

test('act is blocked when the deep budget is exhausted', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-ui-'));
  const ledger = new Ledger(join(dir, 'l.jsonl'));
  const now = new Date().toISOString();
  for (let i = 0; i < 6; i++) {
    ledger.append({ kind: 'delivery', at: now, requestId: 'old' + i, form: 'now' });
  }
  ledger.append({ kind: 'request_received', at: 't', request: { ...request, id: 'u2' } });
  ledger.append({ kind: 'allocation', at: 't', allocation: { ...allocation, requestIds: ['u2'], form: 'now' } });
  const ui = await startUiServer({ port: 0, ledgerPath: ledger.filePath, workspace: join(dir, 'ws'), token: 'test-token' });
  try {
    const blocked = await fetch(ui.url + 'api/act', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': 'test-token' }, body: JSON.stringify({ id: 'u2' }),
    });
    assert.equal(blocked.status, 409);
    assert.ok(ledger.all().some(e => e.kind === 'delivery_blocked'));
    const override = await fetch(ui.url + 'api/act', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': 'test-token' }, body: JSON.stringify({ id: 'u2', override: true }),
    });
    assert.equal(override.status, 200);
    const acted = ledger.all().find((e): e is Extract<LedgerEvent, { kind: 'acted' }> => e.kind === 'acted' && e.requestId === 'u2');
    assert.equal(acted?.override, true);
  } finally {
    await ui.close();
  }
});

test('act rejects an invalid form without writing a delivery', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-ui-'));
  const ledger = new Ledger(join(dir, 'l.jsonl'));
  ledger.append({ kind: 'request_received', at: 't', request: { ...request, id: 'bad-form' } });
  ledger.append({ kind: 'allocation', at: 't', allocation: { ...allocation, requestIds: ['bad-form'], form: 'now' } });
  const ui = await startUiServer({ port: 0, ledgerPath: ledger.filePath, workspace: join(dir, 'ws'), token: 'test-token' });
  try {
    const r = await fetch(ui.url + 'api/act', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': 'test-token' }, body: JSON.stringify({ id: 'bad-form', form: 'bogus' }),
    });
    assert.equal(r.status, 400);
    assert.equal(ledger.all().filter(e => e.kind === 'delivery').length, 0);
  } finally {
    await ui.close();
  }
});

test('frame setup writes a real frame', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-ui-'));
  const framePath = join(dir, 'frames', 'work.md');
  const ledger = new Ledger(join(dir, 'l.jsonl'));
  const ui = await startUiServer({
    port: 0, ledgerPath: ledger.filePath, workspace: join(dir, 'ws'), framePath, token: 'test-token',
  });
  try {
    const before = await (await fetch(ui.url + 'api/status')).json() as { frame: { bootstrap: boolean } };
    assert.equal(before.frame.bootstrap, true);
    const save = await fetch(ui.url + 'api/frame/init', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-hozo-token': 'test-token' },
      body: JSON.stringify({ goal: 'Ship Hozo', doneWhen: 'install and act', never: ['noise'], outOfScope: ['pure notice'] }),
    });
    assert.equal(save.status, 200);
    const after = await (await fetch(ui.url + 'api/status')).json() as { frame: { bootstrap: boolean } };
    assert.equal(after.frame.bootstrap, false);
    const frame = loadFrame(framePath);
    assert.match(JSON.stringify(frame.goal), /Ship Hozo/);
    assert.deepEqual(frame.never, ['noise']);
    assert.deepEqual(frame.outOfScope, ['pure notice']);
    const again = await fetch(ui.url + 'api/frame/init', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-hozo-token': 'test-token' },
      body: JSON.stringify({ goal: 'Again', doneWhen: 'x' }),
    });
    assert.equal(again.status, 409);
  } finally {
    await ui.close();
  }
});
test('diagnostics requires token and includes version', async () => {
  const { ui } = await setup();
  try {
    const denied = await fetch(ui.url + 'api/diagnostics');
    assert.equal(denied.status, 401);
    const res = await fetch(ui.url + 'api/diagnostics', { headers: { 'x-hozo-token': 'test-token' } });
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.match(text, /hozo diagnostics/);
    assert.match(text, /version: /);
  } finally {
    await ui.close();
  }
});




test('self-use API remains available without a Settings entry', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-ui-'));
  const selfUsePath = join(dir, 'selfuse.json');
  const ui = await startUiServer({ port: 0, ledgerPath: join(dir, 'l.jsonl'), workspace: join(dir, 'ws'), selfUsePath, token: 'test-token' });
  try {
    const html = await (await fetch(ui.url)).text();
    assert.equal(/self-use|selfuse|start self-use|7 天自用验收|自用验收|7-day self-use|A 7-day check|Failed to start self-use check:|\/20 · acts|· requests|· COMPLETE| · in progress/i.test(html), false, 'retired Self-use Settings and i18n strings are not shipped in the page');
    for (const retired of ['["day ","第 "]', '[" · requests "," · 请求 "]', '["/20 · acts ","/20 · 处理 "]', '["started ","开始于 "]', '[" · COMPLETE"," · 已完成"]', '[" · in progress"," · 进行中"]']) {
      assert.equal(html.includes(retired), false, 'retired Self-use i18n pair absent: ' + retired);
    }
    const before = await (await fetch(ui.url + 'api/status')).json() as { selfuse: unknown };
    assert.equal(before.selfuse, null);
    const res = await fetch(ui.url + 'api/selfuse/start', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': 'test-token' }, body: '{}',
    });
    assert.equal(res.status, 200);
    const after = await (await fetch(ui.url + 'api/status')).json() as { selfuse: { startedAt: string; elapsedDays: number } };
    assert.equal(typeof after.selfuse.startedAt, 'string');
    assert.equal(after.selfuse.elapsedDays, 1);
  } finally {
    await ui.close();
  }
});
test('dsh integration can be installed from the ui', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-ui-'));
  const dshHomeDir = join(dir, 'dsh');
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = dshHomeDir;
  const ui = await startUiServer({ port: 0, ledgerPath: join(dir, 'l.jsonl'), workspace: join(dir, 'ws'), token: 'test-token' });
  try {
    const before = await (await fetch(ui.url + 'api/status')).json() as { integrations: { dsh: { installed: boolean } } };
    assert.equal(before.integrations.dsh.installed, false);
    const installed = await fetch(ui.url + 'api/integrations/dsh', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-hozo-token': 'test-token' },
      body: JSON.stringify({ action: 'install', confirm: true }),
    });
    assert.equal(installed.status, 200);
    const data = await installed.json() as { installed: boolean; target: string; command: string };
    assert.equal(data.installed, true);
    assert.match(data.command, /dsh plugin --profile/);
    assert.ok(existsSync(join(data.target, 'package.json')));
    const after = await (await fetch(ui.url + 'api/status')).json() as { integrations: { dsh: { installed: boolean } } };
    assert.equal(after.integrations.dsh.installed, true);
    const removed = await fetch(ui.url + 'api/integrations/dsh', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-hozo-token': 'test-token' },
      body: JSON.stringify({ action: 'uninstall', confirm: true }),
    });
    assert.equal(removed.status, 200);
  } finally {
    await ui.close();
    if (previous === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previous;
  }
});
test('frame can be edited from the ui', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-ui-'));
  const framePath = join(dir, 'frame.md');
  writeFrame(framePath, { goal: 'old', doneWhen: 'old', never: ['noise'] });
  const ui = await startUiServer({ port: 0, ledgerPath: join(dir, 'l.jsonl'), workspace: join(dir, 'ws'), framePath, token: 'test-token' });
  try {
    const pre = await (await fetch(ui.url + 'api/status')).json() as { frame: { version: number } };
    const res = await fetch(ui.url + 'api/frame/update', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-hozo-token': 'test-token' },
      body: JSON.stringify({ goal: 'new', doneWhen: 'done', never: ['noise', 'more'], confirm: true, version: pre.frame.version }),
    });
    assert.equal(res.status, 200);
    const frame = loadFrame(framePath);
    const goal = frame.goal[0] as { text: string; doneWhen: string };
    assert.equal(goal.text, 'new');
    assert.equal(goal.doneWhen, 'done');
    assert.deepEqual(frame.never, ['noise', 'more']);
    assert.equal(frame.version, 2);
    assert.ok(new Ledger(join(dir, 'l.jsonl')).all().some(e => e.kind === 'frame_changed'));
    const noConfirm = await fetch(ui.url + 'api/frame/update', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': 'test-token' }, body: JSON.stringify({ goal: 'x', doneWhen: 'y', version: 2 }),
    });
    assert.notEqual(noConfirm.status, 200);
  } finally {
    await ui.close();
  }
});
test('report requires token and includes period', async () => {
  const { ui } = await setup();
  try {
    const denied = await fetch(ui.url + 'api/report?days=7');
    assert.equal(denied.status, 401);
    const res = await fetch(ui.url + 'api/report?days=7', { headers: { 'x-hozo-token': 'test-token' } });
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.match(text, /hozo report/);
    assert.match(text, /period /);
  } finally {
    await ui.close();
  }
});
test('trace requires token and includes allocation', async () => {
  const { ui } = await setup();
  try {
    const denied = await fetch(ui.url + 'api/trace?id=u1');
    assert.equal(denied.status, 401);
    const res = await fetch(ui.url + 'api/trace?id=u1', { headers: { 'x-hozo-token': 'test-token' } });
    assert.equal(res.status, 200);
    const data = await res.json() as { text: string };
    assert.match(data.text, /trace u1/);
    assert.match(data.text, /allocation/);
  } finally {
    await ui.close();
  }
});

test('domain can be switched from the ui', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-ui-'));
  writeFrame(join(dir, 'frames', 'work.md'), { domain: 'work', goal: 'Work', doneWhen: 'w', never: ['noise'] });
  writeFrame(join(dir, 'frames', 'personal.md'), { domain: 'personal', goal: 'Personal', doneWhen: 'p', never: ['noise'] });
  const previous = process.env.HOZO_ATTENTION_DIR;
  process.env.HOZO_ATTENTION_DIR = dir;
  const ledger = new Ledger(join(dir, 'l.jsonl'));
  const ui = await startUiServer({
    port: 0, ledgerPath: ledger.filePath, workspace: join(dir, 'ws'), token: 'test-token',
  });
  try {
    const before = await (await fetch(ui.url + 'api/domains')).json() as { active: string; domains: string[] };
    assert.equal(before.active, 'work');
    assert.deepEqual(before.domains, ['personal', 'work']);
    const res = await fetch(ui.url + 'api/domain', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-hozo-token': 'test-token' },
      body: JSON.stringify({ domain: 'personal' }),
    });
    assert.equal(res.status, 200);
    const status = await (await fetch(ui.url + 'api/status')).json() as { frame: { domain: string } };
    assert.equal(status.frame.domain, 'personal');
  } finally {
    await ui.close();
    if (previous === undefined) delete process.env.HOZO_ATTENTION_DIR;
    else process.env.HOZO_ATTENTION_DIR = previous;
  }
});


test('Defer on a now item enters Debt instead of disappearing', async () => {
  const { ledger, ui } = await setup();
  try {
    const before = await (await fetch(ui.url + 'api/inbox')).json() as { items: any[] };
    assert.equal(before.items.length, 1);
    const res = await fetch(ui.url + 'api/defer', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': 'test-token' }, body: JSON.stringify({ id: 'u1', reason: 'not now' }) });
    assert.equal(res.status, 200);
    const after = await (await fetch(ui.url + 'api/inbox')).json() as { items: any[] };
    const status = await (await fetch(ui.url + 'api/status')).json() as { debt: any[]; funnel: any };
    const deferred = await (await fetch(ui.url + 'api/deferred')).json() as { items: any[] };
    assert.equal(after.items.length, 0);
    assert.ok(status.debt.some(x => x.id === 'u1'));
    assert.equal(status.funnel.deferred, 1);
    assert.equal(status.funnel.pending, 0);
    assert.equal(status.funnel.due, 0);
    assert.ok(deferred.items.some(x => x.id === 'u1'));
  } finally {
    await ui.close();
  }
});


test('N6: Pull now then Defer, and Defer then Pull now, follow ledger order through the real API', async () => {
  const { ledger, ui } = await setup();
  const post = (path: string, body: any) => fetch(ui.url + path, { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': 'test-token' }, body: JSON.stringify(body) });
  const status = async () => await (await fetch(ui.url + 'api/status')).json() as any;
  try {
    // defer -> pull-now -> focus -> a later defer must append a new event and leave focus
    assert.equal((await post('api/defer', { id: 'u1', reason: 'first' })).status, 200);
    let st = await status();
    assert.ok(st.surface.groups.find((g: any) => g.id === 'deferredByUser').items.some((i: any) => i.id === 'u1'));
    assert.equal((await post('api/pull-now', { id: 'u1' })).status, 200);
    st = await status();
    assert.ok(st.surface.groups.find((g: any) => g.id === 'focus').items.some((i: any) => i.id === 'u1'), 'pull-now after defer is focus');
    assert.equal(st.surface.counts.deferredByUser, 0);
    const defer2 = await post('api/defer', { id: 'u1', reason: 'after pull' });
    const defer2Body = await defer2.json() as any;
    assert.equal(defer2.status, 200);
    assert.notEqual(defer2Body.idempotent, true, 'a defer after pull-now is a new decision, not idempotent no-op');
    st = await status();
    assert.equal(st.surface.groups.find((g: any) => g.id === 'focus').items.some((i: any) => i.id === 'u1'), false, 'later defer removes the card from focus');
    assert.ok(st.surface.groups.find((g: any) => g.id === 'deferredByUser').items.some((i: any) => i.id === 'u1'), 'later defer wins by ledger order');
    assert.equal(st.surface.counts.deferredByUser, 1);
    assert.equal(ledger.all().filter((e: any) => e.kind === 'defer' && e.requestId === 'u1').length, 2, 'new defer event appended');
    // A second defer on an already-deferred item stays idempotent.
    const defer3 = await post('api/defer', { id: 'u1', reason: 'again' });
    assert.equal((await defer3.json() as any).idempotent, true);
    // Pull now again after that defer must create a new revision and return it to focus.
    const repull = await post('api/pull-now', { id: 'u1' });
    assert.equal(repull.status, 200);
    st = await status();
    assert.equal(st.surface.groups.find((g: any) => g.id === 'focus').items.some((i: any) => i.id === 'u1'), true, 'pull-now after a later defer wins again');
    assert.equal(st.surface.groups.find((g: any) => g.id === 'deferredByUser').items.some((i: any) => i.id === 'u1'), false);
  } finally {
    await ui.close();
  }
});


test('visibility listed absorb is exposed read-only, not pending', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-ui-'));
  const ledger = new Ledger(join(dir, 'l.jsonl'));
  ledger.append({ kind: 'request_received', at: 't', request });
  appendTestAllocation(ledger, request, { disposition: 'absorb', visibility: 'listed', form: 'batch', reason: 'matches outOfScope' });
  assert.equal(inboxItems(ledger, uiTestFrame).length, 0);
  const listed = listedItems(ledger);
  assert.equal(listed.length, 1);
  assert.equal(listed[0].allocation.disposition, 'absorb');
});


test('pull-now brings a listed absorb item into current due as a human accept', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-ui-'));
  const ledger = new Ledger(join(dir, 'l.jsonl'));
  ledger.append({ kind: 'request_received', at: 't', request });
  appendTestAllocation(ledger, request, { disposition: 'absorb', visibility: 'listed', form: 'batch', reason: 'matches outOfScope' });
  const fp = join(dir, 'frame.md');
  writeFrame(fp, { goal: 'g', doneWhen: 'd', never: [] });
  const ui = await startUiServer({ port: 0, ledgerPath: ledger.filePath, workspace: join(dir, 'ws'), token: 'test-token', framePath: fp });
  try {
    const before = await (await fetch(ui.url + 'api/inbox')).json() as { items: any[]; listed: any[] };
    assert.equal(before.items.length, 0);
    assert.equal(before.listed.length, 1);
    const res = await fetch(ui.url + 'api/pull-now', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': 'test-token' }, body: JSON.stringify({ id: 'u1' }) });
    assert.equal(res.status, 200);
    const after = await (await fetch(ui.url + 'api/inbox')).json() as { items: any[]; listed: any[] };
    assert.ok(after.items.some(x => x.id === 'u1'));
    assert.equal(after.listed.length, 0);
    const latest = [...ledger.all()].reverse().find((e): e is Extract<LedgerEvent, { kind: 'allocation' }> => e.kind === 'allocation');
    assert.ok(latest);
    assert.equal(latest.allocation.disposition, 'accept');
    assert.equal(latest.allocation.form, 'now');
    assert.equal(latest.allocation.revision, 2);
    assert.equal(latest.allocation.pulledNow, true);
    const undo = await fetch(ui.url + 'api/unpull', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': 'test-token' }, body: JSON.stringify({ id: 'u1' }) });
    assert.equal(undo.status, 200);
    const restored = await (await fetch(ui.url + 'api/inbox')).json() as { items: any[]; listed: any[] };
    assert.equal(restored.items.length, 0);
    assert.equal(restored.listed.length, 1);
    const latest2 = [...ledger.all()].reverse().find((e): e is Extract<LedgerEvent, { kind: 'allocation' }> => e.kind === 'allocation');
    assert.ok(latest2);
    assert.equal(latest2.allocation.disposition, 'absorb');
    assert.equal(latest2.allocation.pulledNow, undefined);
    assert.equal(latest2.allocation.revision, 3);
  } finally {
    await ui.close();
  }
});


test('frame update accepts advanced contract fields with confirmation', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-ui-'));
  const fp = join(dir, 'frame.md');
  writeFrame(fp, { goal: 'g', doneWhen: 'd', never: ['noise'] });
  const before = loadFrame(fp).version;
  const ui = await startUiServer({ port: 0, ledgerPath: join(dir, 'l.jsonl'), workspace: join(dir, 'ws'), token: 'test-token', framePath: fp });
  try {
    const res = await fetch(ui.url + 'api/frame/update', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': 'test-token' }, body: JSON.stringify({ goal: 'g', doneWhen: 'd', never: ['noise'], confirm: true, version: before, windows: [{ id: 'focus', start: '09:00', end: '10:00', depth: 'deep', days: ['all'] }], budget: { deepPerDay: 2, glancePerDay: 5, interruptionsPerHour: 1 }, priorityRules: [{ class: 'decide', minPriority: 2 }], quiet: [{ start: '12:00', end: '13:00', days: ['all'] }], allocation: { reserve: { investment: 0.2 }, borrow: true }, autonomy: null }) });
    assert.equal(res.status, 200);
    const f = loadFrame(fp);
    assert.equal(f.windows.length, 1);
    assert.equal(f.windows[0].id, 'focus');
    assert.equal(f.budget?.deepPerDay, 2);
    assert.equal(f.priorityRules.length, 1);
    assert.equal(f.priorityRules[0].class, 'decide');
    assert.equal(f.quiet?.length, 1);
    assert.equal(f.quiet?.[0].start, '12:00');
    assert.equal(f.allocation?.reserve?.investment, 0.2);
    assert.equal(f.allocation?.borrow, true);
  } finally {
    await ui.close();
  }
});


test('frame init with invalid advanced payload is atomic', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-ui-'));
  const fp = join(dir, 'frame.md');
  const ui = await startUiServer({ port: 0, ledgerPath: join(dir, 'l.jsonl'), workspace: join(dir, 'ws'), token: 'test-token', framePath: fp });
  try {
    const before = loadFrame(fp);
    assert.match(JSON.stringify(before.goal), /待填/);
    const bad = await fetch(ui.url + 'api/frame/init', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': 'test-token' }, body: JSON.stringify({ goal: 'Ship', doneWhen: 'done', never: ['noise'], windows: [{ id: 'bad', start: '11:00', end: '10:00', depth: 'deep' }] }) });
    assert.notEqual(bad.status, 200);
    const after = loadFrame(fp);
    assert.match(JSON.stringify(after.goal), /待填/);
    const good = await fetch(ui.url + 'api/frame/init', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': 'test-token' }, body: JSON.stringify({ goal: 'Ship', doneWhen: 'done', never: ['noise'] }) });
    assert.equal(good.status, 200);
  } finally {
    await ui.close();
  }
});


test('frame init accepts autonomy null from Draft JSON and keeps the default level 3', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-ui-'));
  const fp = join(dir, 'frame.md');
  const ledger = new Ledger(join(dir, 'l.jsonl'));
  const ui = await startUiServer({ port: 0, ledgerPath: ledger.filePath, workspace: join(dir, 'ws'), token: 'test-token', framePath: fp });
  try {
    const r = await fetch(ui.url + 'api/frame/init', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': 'test-token' }, body: JSON.stringify({ goal: 'Ship', doneWhen: 'done', never: ['noise'], outOfScope: ['pure notice'], autonomy: null }) });
    assert.equal(r.status, 200);
    assert.equal(loadFrame(fp).autonomy?.level, 3, 'null draft autonomy falls back to the first-run default level 3');
    assert.deepEqual(loadFrame(fp).autonomy?.actionGrants ?? [], []);
    assert.equal(ledger.all().filter(e => e.kind === 'autonomy').length, 0);
  } finally {
    await ui.close();
  }
});



test('nextWindowStartAfter finds a weekly window 7 days ahead, treats empty days as unrestricted, and skips glance-only windows', () => {
  const weekly: Frame = { ...uiTestFrame, windows: [{ id: 'wed', start: '09:30', end: '11:00', depth: 'deep', days: ['wed'] }] as any };
  assert.equal(nextWindowStartAfter(weekly, new Date(2026, 11, 16, 10, 0)), new Date(2026, 11, 23, 9, 30).toISOString(), 'the next same-weekday window is found after the start time has passed');
  const unrestricted: Frame = { ...uiTestFrame, windows: [{ id: 'daily', start: '10:00', end: '11:00', depth: 'deep', days: [] }] as any };
  assert.equal(nextWindowStartAfter(unrestricted, new Date(2026, 11, 16, 9, 0)), new Date(2026, 11, 16, 10, 0).toISOString(), 'days: [] means every day');
  const glanceOnly: Frame = { ...uiTestFrame, windows: [{ id: 'g', start: '10:00', end: '11:00', depth: 'glance', days: [] }] as any };
  assert.equal(nextWindowStartAfter(glanceOnly, new Date(2026, 11, 16, 9, 0)), undefined, 'glance is not a return promise');
  const afterEnd = nextFrameWindow(weekly, new Date(2026, 11, 16, 12, 0));
  assert.ok(afterEnd, 'nextFrameWindow also finds next week after a weekly-only window ended');
  assert.equal(afterEnd.offsetDays, 7);
  assert.equal(afterEnd.date, '2026-12-23');
});

test('surface payload groups all delivery states from one state model', () => {
  const ledger = new Ledger(join(mkdtempSync(join(tmpdir(), 'hozo-surface-')), 'l.jsonl'));
  const frame: Frame = { ...uiTestFrame, windows: [{ id: 'w', start: '00:00', end: '23:59', depth: 'deep', days: ['all'] }], budget: { deepPerDay: 20, glancePerDay: 20, interruptionsPerHour: 20 } };
  const ids = ['focus-item', 'glance-item', 'scheduled-item', 'listed-item', 'debt-item', 'handled-item', 'legacy-absorbed', 'missed-item', 'ignored-item', 'deferred-user', 'repair-item'];
  for (const id of ids) ledger.append({ kind: 'request_received', at: 't', request: { ...request, id } });
  appendTestAllocation(ledger, { ...request, id: 'focus-item' }, { requestIds: ['focus-item'], form: 'now' });
  appendTestAllocation(ledger, { ...request, id: 'glance-item' }, { requestIds: ['glance-item'], form: 'batch', windowId: 'w' });
  appendTestAllocation(ledger, { ...request, id: 'scheduled-item' }, { requestIds: ['scheduled-item'], form: 'batch', windowId: 'w', windowDate: '2099-01-01' });
  appendTestAllocation(ledger, { ...request, id: 'missed-item' }, { requestIds: ['missed-item'], form: 'now', windowId: 'w', windowDate: '2020-01-01' });
  appendTestAllocation(ledger, { ...request, id: 'listed-item' }, { requestIds: ['listed-item'], form: 'batch', disposition: 'absorb', visibility: 'listed', windowId: 'w' });
  appendTestAllocation(ledger, { ...request, id: 'debt-item' }, { requestIds: ['debt-item'], form: 'defer' });
  appendTestAllocation(ledger, { ...request, id: 'deferred-user' }, { requestIds: ['deferred-user'], form: 'defer' });
  ledger.append({ kind: 'defer', at: '2026-12-14T09:00:00.000Z', requestId: 'deferred-user', reason: 'later' });
  appendTestAllocation(ledger, { ...request, id: 'handled-item' }, { requestIds: ['handled-item'], form: 'defer', disposition: 'absorb', visibility: 'absorbed', autonomy: { level: 2, capability: 'low_risk_decide', allowed: true } });
  appendTestAllocation(ledger, { ...request, id: 'legacy-absorbed' }, { requestIds: ['legacy-absorbed'], form: 'defer', disposition: 'absorb', visibility: 'absorbed' });
  appendTestAllocation(ledger, { ...request, id: 'ignored-item' }, { requestIds: ['ignored-item'], form: 'now' });
  ledger.append({ kind: 'ignore', at: '2026-12-14T09:01:00.000Z', requestId: 'ignored-item' });
  ledger.append({ kind: 'allocation', at: 't', allocation: { ...allocation, requestIds: ['repair-item'], decidedAt: 't' } });
  const now = new Date(2026, 11, 14, 10, 0);
  const surface = surfacePayload(ledger, frame, now);
  const groups: Record<string, any[]> = {};
  for (const g of surface.groups) groups[g.id] = g.items;
  assert.deepEqual(groups.focus.map(i => i.id), ['focus-item']);
  assert.deepEqual(groups.glance.map(i => i.id), ['glance-item']);
  assert.deepEqual(groups.upcoming.map(i => i.id), ['scheduled-item']);
  assert.deepEqual(groups.missed.map(i => i.id), ['missed-item']);
  assert.deepEqual(groups.pausedByHozo.map(i => i.id), ['debt-item']);
  assert.deepEqual(groups.deferredByUser.map(i => i.id), ['deferred-user']);
  assert.deepEqual(groups.digest.map(i => i.id), ['listed-item']);
  assert.deepEqual(groups.handled.map(i => i.id), ['handled-item']);
  assert.equal(groups.scheduled, undefined, 'old residual scheduled group is gone');
  assert.equal(groups.autoHandled, undefined, 'old autoHandled group is gone');
  assert.equal(groups.missedDelivered, undefined, 'old missedDelivered group is gone');
  assert.equal(groups.handled.some(i => i.id === 'legacy-absorbed'), false);
  assert.equal(groups.closed.some(i => i.id === 'legacy-absorbed'), true, 'legacy absorption without authority is visible as closed history, not handled');
  assert.equal(groups.closed.some(i => i.id === 'ignored-item' && i.closedKind === 'ignored'), true);
  assert.equal(groups.handled[0].resultLabel, '本地记录（历史）', 'low_risk_decide authority capability does not rename the legacy local record result');
  assert.equal(groups.handled[0].authorityLabelEn, 'Authorized by autonomy (low_risk_decide)');
  assert.equal(groups.needsRepair.some(i => i.id === 'repair-item' && i.repairReason === 'invalid-cut'), true);
  // Invariant: a total, exactly-once partition whose counts equal group lengths.
  const allIds = surface.groups.flatMap(g => g.items.map(i => i.id));
  assert.equal(allIds.length, ids.length);
  assert.equal(new Set(allIds).size, ids.length);
  const c = surface.counts;
  assert.equal(c.focus, 1); assert.equal(c.glance, 1); assert.equal(c.upcoming, 1); assert.equal(c.missed, 1);
  assert.equal(c.pausedByHozo, 1); assert.equal(c.deferredByUser, 1); assert.equal(c.digest, 1); assert.equal(c.handled, 1);
  assert.equal(c.closed, 2); assert.equal(c.needsRepair, 1);
  assert.equal(c.dueNow, 2); assert.equal(c.open, 6); assert.equal(c.noAction, 5, 'noAction = digest + technical + needsRepair + handled + closed'); assert.equal(c.totalRequests, 11);
  assert.equal(surface.groups.reduce((n, g) => n + g.items.length, 0), c.totalRequests);
});

test('deferReason labels apply only to the API default code; arbitrary user text stays verbatim', () => {
  const ledger = new Ledger(join(mkdtempSync(join(tmpdir(), 'hozo-defer-text-')), 'l.jsonl'));
  const frame: Frame = { ...uiTestFrame, windows: [{ id: 'w', start: '00:00', end: '23:59', depth: 'deep', days: ['all'] }] };
  const reasons: Record<string, string> = {
    'defer-default': 'deferred from UI',
    'defer-pipe': 'later | after standup',
    'defer-code': 'judge now',
    'defer-spaced': '  keep spaces  ',
    'defer-blank': '',
  };
  for (const [id, reason] of Object.entries(reasons)) {
    ledger.append({ kind: 'request_received', at: '2026-12-16T00:00:00Z', request: { ...request, id } });
    appendTestAllocation(ledger, { ...request, id }, { requestIds: [id], form: 'now', disposition: 'accept', visibility: 'surfaced', reason: 'judge now' });
    ledger.append({ kind: 'defer', at: '2026-12-16T00:01:00Z', requestId: id, reason });
  }
  const surface = surfacePayload(ledger, frame, new Date(2026, 11, 16, 10, 0));
  const items = surface.groups.flatMap(g => g.items);
  const byId = (id: string) => items.find((i: any) => i.id === id)!;
  const def = byId('defer-default');
  assert.equal(def.deferReason, 'deferred from UI');
  assert.equal(def.deferReasonLabel, '你在界面上延后');
  assert.equal(def.deferReasonLabelEn, 'Deferred from UI');
  for (const [id, reason] of Object.entries(reasons)) {
    if (id === 'defer-default') continue;
    const item = byId(id);
    assert.equal(item.deferReason, reason, 'raw defer reason stays verbatim: ' + id);
    assert.equal(item.deferReasonLabel, undefined, 'no Chinese label rewrite for user text: ' + id);
    assert.equal(item.deferReasonLabelEn, undefined, 'no English label rewrite for user text: ' + id);
  }
});

test('legacy debtItems exposes the defer age for user-deferred rows', () => {
  const ledger = new Ledger(join(mkdtempSync(join(tmpdir(), 'hozo-debt-age-')), 'l.jsonl'));
  const now = new Date('2026-12-16T12:00:00.000Z');
  const req: AttentionRequest = { id: 'debt-age-1', source: 'test', summary: 'deferred age', class: 'signal', priority: 1 };
  ledger.append({ kind: 'request_received', at: '2026-12-10T00:00:00.000Z', request: req });
  appendTestAllocation(ledger, req, { requestIds: ['debt-age-1'], decidedAt: '2026-12-10T00:00:00.000Z', form: 'now', visibility: 'surfaced', reason: 'judge now' });
  ledger.append({ kind: 'defer', at: '2026-12-16T08:00:00.000Z', requestId: 'debt-age-1', reason: 'later' });
  const items = debtItems(ledger, uiTestFrame, now);
  assert.equal(items.length, 1);
  assert.equal(items[0].ageHours, 4, 'legacy debt age is time since the latest defer, not allocation age');
});

test('E4: 范围外 flag comes from the allocation reason, not from visibility=listed', () => {
  const ledger = new Ledger(join(mkdtempSync(join(tmpdir(), 'hozo-scope-')), 'l.jsonl'));
  const frame: Frame = { ...uiTestFrame, outOfScope: ['广告'] };
  for (const id of ['ad-item', 'plain-listed']) ledger.append({ kind: 'request_received', at: 't', request: { ...request, id, summary: id === 'ad-item' ? '广告推广预算' : '正常讨论' } });
  appendTestAllocation(ledger, { ...request, id: 'ad-item', summary: '广告推广预算' }, { requestIds: ['ad-item'], form: 'batch', disposition: 'absorb', visibility: 'listed', reason: 'matches outOfScope' });
  appendTestAllocation(ledger, { ...request, id: 'plain-listed', summary: '正常讨论' }, { requestIds: ['plain-listed'], form: 'batch', disposition: 'absorb', visibility: 'listed', reason: 'outcome absorbed' });
  const items = listedItems(ledger, frame);
  assert.equal(items.find(i => i.id === 'ad-item')?.outOfScope, true);
  assert.equal(items.find(i => i.id === 'plain-listed')?.outOfScope, false, 'summary text alone must not label an item outOfScope');
  assert.equal(items.every(i => i.bucket === 'digest'), true);
  // Accept items that also carry visibility=listed are not digests: they stay in their accept bucket.
  const acceptLedger = new Ledger(join(mkdtempSync(join(tmpdir(), 'hozo-scope-accept-')), 'l.jsonl'));
  const acceptReq = { ...request, id: 'accept-listed', summary: '广告投放确认' };
  acceptLedger.append({ kind: 'request_received', at: 't', request: acceptReq });
  appendTestAllocation(acceptLedger, acceptReq, { requestIds: ['accept-listed'], form: 'batch', disposition: 'accept', visibility: 'listed', windowId: 'w', windowDate: '2099-01-01' });
  assert.equal(listedItems(acceptLedger, frame).length, 0, 'visibility=listed on an accept is not a digest');
  const acceptFrame: Frame = { ...frame, windows: [{ id: 'w', start: '00:00', end: '23:59', depth: 'deep', days: ['all'] }] };
  const s = surfacePayload(acceptLedger, acceptFrame, new Date(2026, 11, 14, 10, 0));
  assert.deepEqual(s.groups.find(g => g.id === 'upcoming')?.items.map((i: any) => i.id), ['accept-listed']);
});

test('window-arrival delivery respects deep budget; over-cap act stays blocked', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-ui-'));
  const fp = join(dir, 'frame.md');
  writeFrame(fp, { goal: 'g', doneWhen: 'd', never: [] });
  writeFileSync(fp, updateFrameContent(readFileSync(fp, 'utf8'), { windows: [{ id: 'all', start: '00:00', end: '23:59', depth: 'deep', days: ['all'] }], budget: { deepPerDay: 1, glancePerDay: 20, interruptionsPerHour: 3 } }));
  const ledger = new Ledger(join(dir, 'l.jsonl'));
  for (const id of ['r1', 'r2']) {
    const req = { ...request, id };
    ledger.append({ kind: 'request_received', at: 't', request: req });
    appendTestAllocation(ledger, req, { requestIds: [id], form: 'now', windowId: undefined });
  }
  const ui = await startUiServer({ port: 0, ledgerPath: ledger.filePath, workspace: join(dir, 'ws'), token: 'test-token', framePath: fp });
  try {
    await fetch(ui.url + 'api/window-arrivals', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': 'test-token' }, body: '{}' });
    const deliveries = ledger.all().filter(e => e.kind === 'delivery');
    assert.equal(deliveries.length, 1);
    const deliveredId = (deliveries[0] as any).requestId;
    const otherId = deliveredId === 'r1' ? 'r2' : 'r1';
    const blocked = await fetch(ui.url + 'api/act', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': 'test-token' }, body: JSON.stringify({ id: otherId }) });
    assert.equal(blocked.status, 409);
    const allowed = await fetch(ui.url + 'api/act', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': 'test-token' }, body: JSON.stringify({ id: deliveredId }) });
    assert.equal(allowed.status, 200);
    const st = await (await fetch(ui.url + 'api/status')).json() as any;
    assert.equal(st.spend?.deepUsed, 1);
  } finally {
    await ui.close();
  }
});


test('direct non-arrival act charges delivery and second act is blocked', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-ui-'));
  const fp = join(dir, 'frame.md');
  writeFrame(fp, { goal: 'g', doneWhen: 'd', never: [] });
  writeFileSync(fp, updateFrameContent(readFileSync(fp, 'utf8'), { windows: [{ id: 'all', start: '00:00', end: '23:59', depth: 'deep', days: ['all'] }], budget: { deepPerDay: 1, glancePerDay: 20, interruptionsPerHour: 3 } }));
  const ledger = new Ledger(join(dir, 'l.jsonl'));
  for (const id of ['r1', 'r2']) {
    const req = { ...request, id };
    ledger.append({ kind: 'request_received', at: 't', request: req });
    appendTestAllocation(ledger, req, { requestIds: [id], form: 'now', windowId: undefined });
  }
  const ui = await startUiServer({ port: 0, ledgerPath: ledger.filePath, workspace: join(dir, 'ws'), token: 'test-token', framePath: fp });
  try {
    const a1 = await fetch(ui.url + 'api/act', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': 'test-token' }, body: JSON.stringify({ id: 'r1' }) });
    assert.equal(a1.status, 200);
    assert.equal(ledger.all().filter(e => e.kind === 'delivery').length, 1);
    assert.equal(ledger.all().filter(e => e.kind === 'acted').length, 1);
    const a2 = await fetch(ui.url + 'api/act', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': 'test-token' }, body: JSON.stringify({ id: 'r2' }) });
    assert.equal(a2.status, 409);
    const st = await (await fetch(ui.url + 'api/status')).json() as any;
    assert.equal(st.spend?.deepUsed, 1);
  } finally {
    await ui.close();
  }
});

test('resurfaced defer arrives as now for budget gate', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-ui-'));
  const fp = join(dir, 'frame.md');
  writeFrame(fp, { goal: 'g', doneWhen: 'd', never: [] });
  writeFileSync(fp, updateFrameContent(readFileSync(fp, 'utf8'), { windows: [{ id: 'all', start: '00:00', end: '23:59', depth: 'deep', days: ['all'] }], budget: { deepPerDay: 1, glancePerDay: 20, interruptionsPerHour: 3 } }));
  const ledger = new Ledger(join(dir, 'l.jsonl'));
  ledger.append({ kind: 'delivery', at: new Date().toISOString(), requestId: 'old', form: 'now' });
  const req = { ...request, id: 'rd' };
  ledger.append({ kind: 'request_received', at: 't', request: req });
  appendTestAllocation(ledger, req, { requestIds: ['rd'], form: 'defer', windowId: undefined });
  ledger.append({ kind: 'resurface', at: 't', requestId: 'rd' });
  const ui = await startUiServer({ port: 0, ledgerPath: ledger.filePath, workspace: join(dir, 'ws'), token: 'test-token', framePath: fp });
  try {
    await fetch(ui.url + 'api/window-arrivals', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': 'test-token' }, body: '{}' });
    const arrivals = ledger.all().filter(e => e.kind === 'delivery' && e.requestId === 'rd');
    assert.equal(arrivals.length, 0);
    const res = await fetch(ui.url + 'api/act', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': 'test-token' }, body: JSON.stringify({ id: 'rd' }) });
    assert.equal(res.status, 409);
  } finally {
    await ui.close();
  }
});


test('accent color API defaults blue and persists teal/violet', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-accent-'));
  const fp = join(dir, 'frame.md');
  writeFrame(fp, { goal: 'g', doneWhen: 'd', never: [] });
  const ui = await startUiServer({ port: 0, ledgerPath: join(dir, 'l.jsonl'), workspace: join(dir, 'ws'), token: 'test-token', framePath: fp });
  try {
    const first = await (await fetch(ui.url + 'api/accent')).json() as any;
    assert.equal(first.accent, 'blue');
    const changed = await fetch(ui.url + 'api/accent', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': 'test-token' }, body: JSON.stringify({ accent: 'teal' }) });
    assert.equal(changed.status, 200);
    const later = await (await fetch(ui.url + 'api/accent')).json() as any;
    assert.equal(later.accent, 'teal');
    const st = await (await fetch(ui.url + 'api/status')).json() as any;
    assert.equal(st.accentColor, 'teal');
    const html = await (await fetch(ui.url)).text();
    assert.match(html, /data-accent="blue"/);
    assert.match(html, /id="accent"/);
    assert.match(html, /function sourceDetails/);
  } finally { await ui.close(); }
});

test('autonomy API: default level 3 is effective; any direction jump allowed; evidence ledger-derived; grant/revoke audited', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-ui-'));
  const fp = join(dir, 'frame.md');
  writeFrame(fp, { goal: 'g', doneWhen: 'd', never: [] });
  const ledger = new Ledger(join(dir, 'l.jsonl'));
  const prevConfig = process.env.HOZO_CONFIG;
  const readyCfg = join(dir, 'ready-config.json');
  writeFileSync(readyCfg, JSON.stringify({ model: { provider: 'deepseek', name: 'deepseek-flash', apiKey: 'sk-test-ready' } }));
  process.env.HOZO_CONFIG = readyCfg;
  const ui = await startUiServer({ port: 0, ledgerPath: ledger.filePath, workspace: join(dir, 'ws'), token: 'test-token', framePath: fp });
  const post = (b: any) => fetch(ui.url + 'api/autonomy', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': 'test-token' }, body: JSON.stringify(b) });
  try {
    const st = await (await fetch(ui.url + 'api/autonomy')).json() as any;
    assert.equal(st.level, 3, 'fresh writeFrame default autonomy is level 3');
    assert.equal(st.attnReady, true, 'both test models are configured');
    assert.equal(st.modelReadiness.ready, true);
    assert.equal(st.legacyDefault, false);
  assert.deepEqual(st.capabilityStatus.filter((x: any) => x.granted).map((x: any) => x.id).sort(), ['low_risk_decide', 'prepare_context', 'self_heal']);
    assert.equal(st.capabilityStatus.find((x: any) => x.id === 'bounded_act').granted, false, 'no default actionGrants -> bounded_act not granted');
    assert.deepEqual(st.autoEvidence.samples, 0);
    assert.equal(st.autoEvidence.regretRate, 0);
    assert.deepEqual(st.autoEvidence.regretSignals, {});
    assert.equal(st.nextLevel, null);
    assert.equal(st.evidenceGate, null);
    assert.deepEqual(st.calibration, { mode: 'hold', holds: [], brief: [] });
    // Any level can be chosen directly in either direction (no adjacent-only step restriction).
    const zero = await post({ level: 0 });
    assert.equal(zero.status, 200, '3 -> 0 allowed');
    const zeroBody: any = await zero.json();
    assert.equal(zeroBody.level, 0);
    assert.equal(loadFrame(fp).autonomy?.level, 0);
    assert.equal(loadFrame(fp).autonomy?.evidence, undefined, 'level 0 revoke omits evidence');
    assert.equal(ledger.all().filter(e => e.kind === 'autonomy' && e.level === 0 && e.action === 'revoke').length, 1);
    // 0 -> 3 jump allowed. Client evidence numbers are ignored; ledger-derived values and user note are kept.
    const jump = await post({ level: 3, evidence: { samples: 999, regretRate: 0.99 }, note: 'owner note' });
    assert.equal(jump.status, 200, '0 -> 3 jump is allowed');
    const jumpBody: any = await jump.json();
    assert.equal(jumpBody.level, 3);
    assert.equal(jumpBody.grant.evidence.samples, 0, 'client numbers are ignored; ledger has no samples yet');
    assert.equal(jumpBody.grant.evidence.regretRate, 0);
    assert.equal(jumpBody.grant.evidence.note, 'owner note');
    assert.equal(jumpBody.evidenceGate, null);
    seedEvidenceRequests(ledger, 3, 'auto-a');
    const one = await post({ level: 1 });
    assert.equal(one.status, 200, '3 -> 1 allowed');
    const oneBody: any = await one.json();
    assert.equal(oneBody.level, 1);
    assert.equal(oneBody.nextLevel, 2);
    assert.equal(oneBody.grant.evidence.samples, 3);
    assert.equal(oneBody.grant.evidence.regretRate, 0);
    const two = await post({ level: 2, evidence: { samples: 999, regretRate: 0.99 }, note: 'owner note' });
    assert.equal(two.status, 200);
    const twoBody: any = await two.json();
    assert.equal(twoBody.level, 2);
    assert.equal(twoBody.grant.evidence.samples, 3, 'client numbers ignored; ledger-derived 3 samples');
    assert.equal(twoBody.grant.evidence.regretRate, 0);
    assert.equal(twoBody.grant.evidence.note, 'owner note');
    assert.equal(twoBody.evidenceGate, null);
    const three = await post({ level: 3, evidence: { samples: 1, regretRate: 1 } });
    assert.equal(three.status, 200, 'explicit 2 -> 3 grant allowed');
    const threeBody: any = await three.json();
    assert.equal(threeBody.level, 3);
    assert.equal(threeBody.grant.evidence.samples, 3);
    assert.equal(threeBody.grant.evidence.regretRate, 0);
    assert.equal(threeBody.evidenceGate, null);
    assert.equal(threeBody.nextLevel, null);
    assert.equal(loadFrame(fp).autonomy?.level, 3);
    assert.equal(ledger.all().filter(e => e.kind === 'autonomy' && e.level === 3 && e.action === 'grant').length, 2, '0 -> 3 and 2 -> 3 both audited as grants');
    const evGrant = ledger.all().filter((e): e is Extract<LedgerEvent, { kind: 'autonomy' }> => e.kind === 'autonomy').at(-1);
    assert.equal(evGrant?.evidence?.samples, 3, 'ledger audit stores server-derived evidence');
    assert.equal(evGrant?.evidence?.regretRate, 0);
    const revoked = await post({ level: 0 });
    assert.equal(revoked.status, 200);
    assert.equal(loadFrame(fp).autonomy?.level, 0);
    assert.equal(loadFrame(fp).autonomy?.evidence, undefined, 'level 0 revoke omits evidence');
    assert.equal(ledger.all().filter(e => e.kind === 'autonomy' && e.level === 0 && e.action === 'revoke').length, 2);
    const jumped = await post({ level: 3 });
    assert.equal(jumped.status, 200, '0 -> 3 after revoke allowed');
    assert.equal((await jumped.json() as any).level, 3);
  } finally {
    await ui.close();
    if (prevConfig === undefined) delete process.env.HOZO_CONFIG; else process.env.HOZO_CONFIG = prevConfig;
  }
});

test('autonomy auto evidence counts distinct requests and inferred regret signals from the ledger', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-ui-evidence-'));
  const fp = join(dir, 'frame.md');
  writeFrame(fp, { goal: 'g', doneWhen: 'd', never: [] });
  const ledger = new Ledger(join(dir, 'l.jsonl'));
  seedEvidenceRequests(ledger, 5, 'gap');
  const prevConfig = process.env.HOZO_CONFIG;
  const readyCfg = join(dir, 'ready-config.json');
  writeFileSync(readyCfg, JSON.stringify({ model: { provider: 'deepseek', name: 'deepseek-flash', apiKey: 'sk-test-ready' } }));
  process.env.HOZO_CONFIG = readyCfg;
  // duplicate request_received must not inflate samples
  ledger.append({ kind: 'request_received', at: '2026-12-16T00:00:00.000Z', request: { id: 'gap-0', source: 'test', summary: 'duplicate', class: 'signal', priority: 1 } });
  ledger.append({ kind: 'defer', at: '2026-12-16T00:01:00.000Z', requestId: 'gap-0', reason: 'later' });
  ledger.append({ kind: 'ignore', at: '2026-12-16T00:02:00.000Z', requestId: 'gap-1' });
  const ui = await startUiServer({ port: 0, ledgerPath: ledger.filePath, workspace: join(dir, 'ws'), token: 'test-token', framePath: fp });
  const post = (b: any) => fetch(ui.url + 'api/autonomy', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': 'test-token' }, body: JSON.stringify(b) });
  try {
    const st: any = await (await fetch(ui.url + 'api/autonomy')).json();
    assert.equal(st.autoEvidence.samples, 5, 'distinct request_received requests only');
    assert.equal(st.autoEvidence.regretRequests, 2);
    assert.equal(st.autoEvidence.regretRate, 0.4);
    assert.deepEqual(st.autoEvidence.regretSignals, { defer: 1, ignore: 1 });
    assert.equal(st.evidenceGate, null);
    const one: any = await (await post({ level: 1 })).json();
    assert.equal(one.nextLevel, 2);
    assert.equal(one.evidenceGate, null);
    const two: any = await (await post({ level: 2 })).json();
    assert.equal(two.level, 2);
    assert.equal(two.grant.evidence.samples, 5);
    assert.equal(two.grant.evidence.regretRequests, 2);
    assert.equal(two.grant.evidence.regretRate, 0.4);
    assert.deepEqual(two.grant.evidence.regretSignals, { defer: 1, ignore: 1 });
    assert.equal(two.evidenceGate, null);
    const three: any = await (await post({ level: 3 })).json();
    assert.equal(three.level, 3, 'same 5 samples are enough for explicit level 3: no static evidence gate');
    assert.equal(three.grant.evidence.samples, 5);
    assert.equal(three.evidenceGate, null);
  } finally {
    await ui.close();
    if (prevConfig === undefined) delete process.env.HOZO_CONFIG; else process.env.HOZO_CONFIG = prevConfig;
  }
});

test('policies API: Frame-confirmed flags and ledger-derived hitCount', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-ui-pol-'));
  const fp = join(dir, 'frame.md');
  writeFrame(fp, { goal: 'g', doneWhen: 'd', never: [] });
  const raw = readFileSync(fp, 'utf8');
  const m = raw.match(/```yaml\n([\s\S]*?)\n```/);
  assert.ok(m);
  const doc = parseDocument(m![1]);
  doc.set('policies', ['P-ATTN-02']);
  writeFileSync(fp, raw.replace(m![0], '```yaml\n' + doc.toString() + '```'));
  const pfile = join(dir, 'policies.yaml');
  writeFileSync(pfile, 'version: 1\nasOf: 2026-12-15\nstatus: active\npolicies:\n  - { id: P-ATTN-02, rule: "outcome -> absorb", status: active }\n  - { id: P-ATTN-06, rule: "missing grounds -> return", status: active }\ninvariants: []\nconstitutional: []\n');
  const ledger = new Ledger(join(dir, 'l.jsonl'));
  ledger.append({ kind: 'policy_hit', at: '2026-12-15T01:00:00.000Z', policyId: 'P-ATTN-02', requestId: 'u1' });
  ledger.append({ kind: 'policy_hit', at: '2026-12-15T02:00:00.000Z', policyId: 'P-ATTN-02', requestId: 'u2' });
  const ui = await startUiServer({ port: 0, ledgerPath: ledger.filePath, token: 'test-token', framePath: fp, policiesPath: pfile });
  try {
    const j: any = await (await fetch(ui.url + 'api/policies')).json();
    const p2 = j.policies.find((p: any) => p.id === 'P-ATTN-02');
    assert.equal(p2.confirmed, true);
    assert.equal(p2.implemented, true);
    assert.equal(p2.effective, true);
    assert.equal(p2.hitCount, 2);
    assert.equal(p2.lastHit, '2026-12-15T02:00:00.000Z');
    assert.equal(p2.outcome.hits, 2);
    assert.equal(p2.outcome.requests, 2);
    assert.equal(p2.outcome.outcomeRequests, 2);
    assert.equal(p2.outcome.states.unknown, 2, 'policy hits without a matching request stay visibly unknown');
    assert.equal(p2.outcome.resolutions.none, 2);
    const p6 = j.policies.find((p: any) => p.id === 'P-ATTN-06');
    assert.equal(p6.confirmed, false);
    assert.equal(p6.implemented, false);
    assert.equal(p6.effective, false);
    assert.equal(p6.hitCount, 0);
    assert.equal(p6.lastHit, null);
    assert.equal(p6.outcome, null, 'policies without hits have no outcome summary');
    assert.deepEqual(j.health.effective, ['P-ATTN-02']);
    assert.ok(j.health.issues.some((i: any) => i.policyId === 'P-ATTN-06' && i.kind === 'unimplemented'));
  } finally { await ui.close(); }
});

test('autonomy API GET and POST responses enforce the selected policy library status', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-ui-policy-post-'));
  const fp = join(dir, 'frame.md');
  writeFrame(fp, { goal: 'g', doneWhen: 'd', never: [] });
  const pfile = join(dir, 'policies.yaml');
  writeFileSync(pfile, 'version: 1\nasOf: 2026-12-30\nstatus: active\npolicies:\n  - { id: P-ATTN-02, rule: absorb, status: retired }\n  - { id: P-ATTN-04, rule: merge, status: active, reviewAt: "2099-01-01" }\ninvariants: []\nconstitutional: []\n');
  const prevConfig = process.env.HOZO_CONFIG;
  const readyCfg = join(dir, 'ready-config.json');
  writeFileSync(readyCfg, JSON.stringify({ model: { provider: 'deepseek', name: 'deepseek-flash', apiKey: 'sk-test-ready' } }));
  process.env.HOZO_CONFIG = readyCfg;
  const ui = await startUiServer({ port: 0, ledgerPath: join(dir, 'l.jsonl'), framePath: fp, policiesPath: pfile, token: 'policy-post-token' });
  try {
    const before: any = await (await fetch(ui.url + 'api/autonomy')).json();
    assert.deepEqual(before.capabilities, ['prepare_context'], 'GET uses the selected policy library');
    assert.equal(before.capabilityStatus.find((c: any) => c.id === 'self_heal').granted, false);
    const res = await fetch(ui.url + 'api/autonomy', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': 'policy-post-token' }, body: JSON.stringify({ level: 3 }) });
    assert.equal(res.status, 200);
    const after: any = await res.json();
    assert.deepEqual(after.capabilities, ['prepare_context'], 'POST response also enforces library-active and must not overclaim authority');
    assert.equal(after.capabilityStatus.find((c: any) => c.id === 'self_heal').granted, false);
    assert.equal(after.configuredLevel, 3);
  } finally {
    await ui.close();
    if (prevConfig === undefined) delete process.env.HOZO_CONFIG; else process.env.HOZO_CONFIG = prevConfig;
  }
});

test('autonomy API grants and revokes per-capability actionGrants with audit', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-ui-actgrant-'));
  const fp = join(dir, 'frame.md');
  writeFrame(fp, { goal: 'g', doneWhen: 'd', never: [] });
  const ledger = new Ledger(join(dir, 'l.jsonl'));
  seedEvidenceRequests(ledger, 10, 'actgrant');
  const ui = await startUiServer({ port: 0, ledgerPath: ledger.filePath, token: 'test-token', framePath: fp });
  const post = (b: any) => fetch(ui.url + 'api/autonomy', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': 'test-token' }, body: JSON.stringify(b) });
  try {
    assert.equal((await post({ level: 1 })).status, 200);
    assert.equal((await post({ level: 2, evidence: { samples: 3, regretRate: 0.1 } })).status, 200);
    assert.equal((await post({ level: 3, evidence: { samples: 10, regretRate: 0.05 } })).status, 200);
    const granted = await post({ level: 3, evidence: { samples: 10, regretRate: 0.05 }, actionGrants: [{ capability: 'dsh.approval', verb: 'allow_once', toolNames: ['bash'] }] });
    assert.equal(granted.status, 200);
    assert.equal(loadFrame(fp).autonomy?.actionGrants?.[0]?.verb, 'allow_once');
    const evGrant = ledger.all().filter((e): e is Extract<LedgerEvent, { kind: 'autonomy' }> => e.kind === 'autonomy').at(-1);
    assert.equal(evGrant?.action, 'grant');
    assert.equal(evGrant?.actionGrants?.[0]?.capability, 'dsh.approval');
    const revoked = await post({ level: 3, actionGrants: [] });
    assert.equal(revoked.status, 200);
    assert.equal(loadFrame(fp).autonomy?.actionGrants?.length, 0);
    const evRevoke = ledger.all().filter((e): e is Extract<LedgerEvent, { kind: 'autonomy' }> => e.kind === 'autonomy').at(-1);
    assert.equal(evRevoke?.action, 'revoke');
    assert.equal(evRevoke?.actionGrants?.length, 0);
  } finally { await ui.close(); }
});

test('frame/update path records actionGrants and correct revoke audit when editing autonomy', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-ui-frameupdate-grant-'));
  const fp = join(dir, 'frame.md');
  writeFrame(fp, { goal: 'g', doneWhen: 'd', never: [] });
  const ledger = new Ledger(join(dir, 'l.jsonl'));
  seedEvidenceRequests(ledger, 10, 'frameupd');
  const ui = await startUiServer({ port: 0, ledgerPath: ledger.filePath, token: 'test-token', framePath: fp });
  const auth = { 'content-type': 'application/json', 'x-hozo-token': 'test-token' };
  const post = (path: string, body: any) => fetch(ui.url + path, { method: 'POST', headers: auth, body: JSON.stringify(body) });
  try {
    assert.equal((await post('api/autonomy', { level: 1 })).status, 200);
    assert.equal((await post('api/autonomy', { level: 2, evidence: { samples: 3, regretRate: 0.1 } })).status, 200);
    const grant = await post('api/frame/update', { confirm: true, version: loadFrame(fp).version, autonomy: { level: 3, evidence: { samples: 10, regretRate: 0.05 }, actionGrants: [{ capability: 'dsh.approval', verb: 'allow_once', toolNames: ['bash'] }] } });
    assert.equal(grant.status, 200);
    let ev = ledger.all().filter((e): e is Extract<LedgerEvent, { kind: 'autonomy' }> => e.kind === 'autonomy').at(-1);
    assert.equal(ev?.action, 'grant');
    assert.equal(ev?.actionGrants?.[0]?.capability, 'dsh.approval');
    assert.equal(ev?.actionGrants?.[0]?.toolNames?.[0], 'bash');
    assert.equal(loadFrame(fp).autonomy?.actionGrants?.[0]?.verb, 'allow_once');
    const narrow = await post('api/frame/update', { confirm: true, version: loadFrame(fp).version, autonomy: { level: 3, evidence: { samples: 10, regretRate: 0.05 }, actionGrants: [{ capability: 'dsh.approval', verb: 'allow_once', toolNames: ['bash', 'edit'] }] } });
    assert.equal(narrow.status, 200);
    ev = ledger.all().filter((e): e is Extract<LedgerEvent, { kind: 'autonomy' }> => e.kind === 'autonomy').at(-1);
    assert.equal(ev?.action, 'change');
    assert.equal(ev?.addedActionGrants?.length, 1);
    assert.equal(ev?.removedActionGrants?.length, 1);
    assert.deepEqual(ev?.addedActionGrants?.[0]?.toolNames, ['bash', 'edit']);
    assert.deepEqual(ev?.removedActionGrants?.[0]?.toolNames, ['bash']);
    const revoke = await post('api/frame/update', { confirm: true, version: loadFrame(fp).version, autonomy: { level: 3, actionGrants: [] } });
    assert.equal(revoke.status, 200);
    ev = ledger.all().filter((e): e is Extract<LedgerEvent, { kind: 'autonomy' }> => e.kind === 'autonomy').at(-1);
    assert.equal(ev?.action, 'revoke');
    assert.equal(ev?.actionGrants?.length, 0);
    assert.equal(loadFrame(fp).autonomy?.actionGrants?.length, 0);
  } finally { await ui.close(); }
});

test('P3 quick-grant mints a narrow 24h allow_once grant from a live pending approval with audit, idempotency, conflicts and revoke', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-ui-quickgrant-'));
  const fp = join(dir, 'frame.md');
  writeFrame(fp, { goal: 'g', doneWhen: 'd', never: [] });
  const ledger = new Ledger(join(dir, 'l.jsonl'));
  const mkReq = (id: string, tool: string, allocation: Partial<Allocation> | null = { form: 'now' }) => {
    const req: AttentionRequest = { id, source: 'dsh', summary: 'approval ' + id, class: 'decide', priority: 2, sourceRef: { toolName: tool } };
    ledger.append({ kind: 'request_received', at: '2026-12-16T00:00:00.000Z', request: req });
    if (allocation) appendTestAllocation(ledger, req, { requestIds: [id], revision: 1, decidedAt: '2026-12-16T00:00:01.000Z', ...allocation });
    return req;
  };
  mkReq('quick-a', 'bash');
  mkReq('quick-b', 'edit');
  mkReq('quick-nodeliver', 'write', null);
  mkReq('quick-noattention', 'write', { form: 'defer', disposition: 'accept', visibility: 'absorbed' });
  const broker = new DshApprovalBroker();
  broker.open('quick-a');
  broker.open('quick-b');
  broker.open('quick-nodeliver');
  broker.open('quick-noattention');
  const readyCfg = join(dir, 'ready-config.json');
  writeFileSync(readyCfg, JSON.stringify({ model: { provider: 'deepseek', name: 'deepseek-flash', apiKey: 'sk-test-ready' } }));
  const prevConfig = process.env.HOZO_CONFIG;
  process.env.HOZO_CONFIG = readyCfg;
  invalidateModelStatusCache();
  const ui = await startUiServer({ port: 0, ledgerPath: ledger.filePath, framePath: fp, workspace: join(dir, 'ws'), token: 'test-token', dshApprovalBroker: broker });
  const post = (body: any, token: string | null = 'test-token') => fetch(ui.url + 'api/autonomy/quick-grant', { method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { 'x-hozo-token': token } : {}) }, body: JSON.stringify(body) });
  const autonomyPost = (body: any) => fetch(ui.url + 'api/autonomy', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': 'test-token' }, body: JSON.stringify(body) });
  try {
    assert.equal((await post({ capability: 'dsh.approval', toolName: 'bash', requestId: 'quick-a' }, null)).status, 401);
    for (const bad of [
      { capability: 'agentos.decision', toolName: 'bash', requestId: 'quick-a' },
      { capability: 'dsh.approval', toolName: '   ', requestId: 'quick-a' },
      { capability: 'dsh.approval', toolName: 'x'.repeat(121), requestId: 'quick-a' },
      { capability: 'dsh.approval', toolName: 'bash\u0001', requestId: 'quick-a' },
      { capability: 'dsh.approval', toolName: 'bash' },
    ]) {
      const badRes = await post(bad);
      assert.equal(badRes.status, 400, 'invalid quick-grant input rejected: ' + JSON.stringify(bad).slice(0, 80));
    }
    let r = await post({ capability: 'dsh.approval', toolName: 'bash', requestId: 'missing' });
    assert.equal(r.status, 409);
    assert.equal((await r.json() as any).code, 'quick-grant-not-pending');
    r = await post({ capability: 'claude.permission', toolName: 'bash', requestId: 'quick-a' });
    assert.equal(r.status, 409);
    assert.equal((await r.json() as any).code, 'quick-grant-not-pending');
    r = await post({ capability: 'dsh.approval', toolName: 'edit', requestId: 'quick-a' });
    assert.equal(r.status, 409);
    assert.equal((await r.json() as any).code, 'quick-grant-tool-mismatch');
    r = await post({ capability: 'dsh.approval', toolName: 'write', requestId: 'quick-nodeliver' });
    assert.equal(r.status, 409);
    assert.equal((await r.json() as any).code, 'quick-grant-not-deliverable', 'a pending approval without a latest allocation is not deliverable');
    r = await post({ capability: 'dsh.approval', toolName: 'write', requestId: 'quick-noattention' });
    assert.equal(r.status, 409);
    assert.equal((await r.json() as any).code, 'quick-grant-not-deliverable', 'a no-attention record is not a deliverable accept');
    assert.equal(loadFrame(fp).autonomy?.actionGrants?.length ?? 0, 0, 'rejected quick-grant calls write no grant');
    assert.equal(ledger.all().filter(e => e.kind === 'frame_changed' || e.kind === 'autonomy').length, 0, 'rejected calls write no audit');

    const resNote = await autonomyPost({ level: 3, note: 'keep my note' });
    assert.equal(resNote.status, 200);
    assert.equal(loadFrame(fp).autonomy?.evidence?.note, 'keep my note');
    r = await post({ capability: 'dsh.approval', toolName: ' bash ', requestId: 'quick-a' });
    assert.equal(r.status, 200);
    const ok: any = await r.json();
    assert.equal(ok.ok, true);
    assert.equal(ok.alreadyCovered, undefined);
    assert.equal(ok.actionGrant.capability, 'dsh.approval');
    assert.equal(ok.actionGrant.verb, 'allow_once');
    assert.deepEqual(ok.actionGrant.toolNames, ['bash']);
    const expMs = Date.parse(ok.actionGrant.expiresAt);
    assert.ok(Number.isFinite(expMs));
    const delta = expMs - Date.now();
    assert.ok(delta > 23.9 * 3600_000 && delta <= 24 * 3600_000, 'grant expiry is about 24h: ' + delta);
    assert.equal(ok.expiresAt, ok.actionGrant.expiresAt);
    const frame1 = loadFrame(fp);
    assert.equal(frame1.autonomy?.level, 3);
    assert.equal(frame1.autonomy?.evidence?.note, 'keep my note', 'quick-grant preserves the user autonomy note');
    assert.equal(frame1.autonomy?.actionGrants?.length, 1);
    assert.deepEqual(frame1.autonomy?.actionGrants?.[0]?.toolNames, ['bash']);
    assert.equal(findBoundedActGrant(frame1, 'dsh.approval', 'bash')?.verb, 'allow_once');
    assert.equal(findBoundedActGrant(frame1, 'claude.permission', 'bash'), undefined);
    assert.equal(findBoundedActGrant(frame1, 'dsh.approval', 'edit'), undefined);
    assert.equal(hasUsableBoundedActGrant(frame1), true);
    const audit = ledger.all();
    const fc = audit.filter((e): e is Extract<LedgerEvent, { kind: 'frame_changed' }> => e.kind === 'frame_changed').at(-1);
    assert.equal(fc?.reason, 'quick action grant');
    assert.equal(fc?.version, frame1.version);
    const au = audit.filter((e): e is Extract<LedgerEvent, { kind: 'autonomy' }> => e.kind === 'autonomy').at(-1);
    assert.equal(au?.action, 'grant');
    assert.equal(au?.level, 3);
    assert.equal(au?.by, 'user');
    assert.equal(au?.actionGrants?.length, 1);
    assert.equal(au?.addedActionGrants?.length, 1);
    assert.ok((au?.evidence?.samples ?? 0) >= 2);
    assert.ok(au?.evidence?.derivedAt);
    assert.equal(ok.capabilityStatus.find((x: any) => x.id === 'bounded_act')?.granted, true);
    const described: any = await (await fetch(ui.url + 'api/autonomy')).json();
    assert.equal(described.capabilityStatus.find((x: any) => x.id === 'bounded_act')?.granted, true);

    const beforeRepeat = ledger.all().length;
    r = await post({ capability: 'dsh.approval', toolName: 'bash', requestId: 'quick-a' });
    assert.equal(r.status, 200);
    const again: any = await r.json();
    assert.equal(again.alreadyCovered, true);
    assert.deepEqual(again.actionGrant.toolNames, ['bash']);
    assert.equal(loadFrame(fp).autonomy?.actionGrants?.length, 1, 'repeat does not duplicate the grant');
    assert.equal(ledger.all().length, beforeRepeat, 'repeat writes no audit events');

    let resMixed = await autonomyPost({ level: 3, actionGrants: [...(loadFrame(fp).autonomy?.actionGrants ?? []), { capability: 'dsh.approval', verb: 'reject', toolNames: ['bash'] }] });
    assert.equal(resMixed.status, 200);
    const beforeMixed = ledger.all().length;
    r = await post({ capability: 'dsh.approval', toolName: 'bash', requestId: 'quick-a' });
    assert.equal(r.status, 409, 'allow_once plus live reject is ambiguous and must not be reported as already covered');
    assert.equal((await r.json() as any).code, 'action-grant-conflict');
    assert.equal(loadFrame(fp).autonomy?.actionGrants?.length, 2, 'ambiguous state is left untouched for the user to resolve');
    assert.equal(ledger.all().length, beforeMixed, 'ambiguous refusal writes no audit');
    let res = await autonomyPost({ level: 3, actionGrants: [...(loadFrame(fp).autonomy?.actionGrants ?? []).filter(g => !(g.capability === 'dsh.approval' && g.verb === 'reject')), { capability: 'dsh.approval', verb: 'reject', toolNames: ['edit'] }] });
    assert.equal(res.status, 200);
    const beforeConflict = ledger.all().length;
    r = await post({ capability: 'dsh.approval', toolName: 'edit', requestId: 'quick-b' });
    assert.equal(r.status, 409);
    assert.equal((await r.json() as any).code, 'action-grant-conflict');
    assert.equal(loadFrame(fp).autonomy?.actionGrants?.length, 2, 'conflict leaves grants untouched');
    assert.equal(ledger.all().length, beforeConflict, 'conflict writes no audit');

    res = await autonomyPost({ level: 3, actionGrants: [...(loadFrame(fp).autonomy?.actionGrants ?? []).filter(g => !(g.capability === 'dsh.approval' && g.verb === 'reject')), { capability: 'dsh.approval', verb: 'reject', toolNames: ['edit'], expiresAt: new Date(Date.now() - 60000).toISOString() }] });
    assert.equal(res.status, 200);
    r = await post({ capability: 'dsh.approval', toolName: 'edit', requestId: 'quick-b' });
    assert.equal(r.status, 200);
    const editGrant: any = await r.json();
    assert.equal(editGrant.actionGrant.toolNames[0], 'edit');
    const frame2 = loadFrame(fp);
    assert.equal(findBoundedActGrant(frame2, 'dsh.approval', 'edit')?.verb, 'allow_once');
    assert.equal(findBoundedActGrant(frame2, 'dsh.approval', 'bash')?.verb, 'allow_once');

    res = await autonomyPost({ level: 3, actionGrants: [{ capability: 'dsh.approval', verb: 'allow_once', toolNames: ['bash'], policyId: 'P-ATTN-99' }] });
    assert.equal(res.status, 200);
    assert.equal(findBoundedActGrant(loadFrame(fp), 'dsh.approval', 'bash'), undefined, 'an unknown policy makes the existing allow_once grant inert');
    r = await post({ capability: 'dsh.approval', toolName: 'bash', requestId: 'quick-a' });
    assert.equal(r.status, 200);
    const fixedGrant: any = await r.json();
    assert.equal(fixedGrant.alreadyCovered, undefined, 'an inert grant must not be reported as coverage');
    assert.equal(fixedGrant.actionGrant.policyId, undefined);
    assert.equal(loadFrame(fp).autonomy?.actionGrants?.length, 2, 'an effective narrow grant is added alongside the inert one');
    assert.equal(findBoundedActGrant(loadFrame(fp), 'dsh.approval', 'bash')?.verb, 'allow_once');

    res = await autonomyPost({ level: 3, note: 'keep my note', actionGrants: [...(loadFrame(fp).autonomy?.actionGrants ?? []), { capability: 'dsh.approval', verb: 'allow_once', toolNames: ['write'], policyId: 'P-ATTN-98' }] });
    assert.equal(res.status, 200);
    assert.equal(loadFrame(fp).autonomy?.actionGrants?.length, 3);
    const revokeHeaders = { 'content-type': 'application/json', 'x-hozo-token': 'test-token' };
    assert.equal((await fetch(ui.url + 'api/autonomy/revoke-grant', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ grant: fixedGrant.actionGrant }) })).status, 401);
    const badRevoke = await fetch(ui.url + 'api/autonomy/revoke-grant', { method: 'POST', headers: revokeHeaders, body: JSON.stringify({ grant: { capability: '' } }) });
    assert.equal(badRevoke.status, 400);
    const beforeTargeted = ledger.all().length;
    const targeted = await fetch(ui.url + 'api/autonomy/revoke-grant', { method: 'POST', headers: revokeHeaders, body: JSON.stringify({ grant: fixedGrant.actionGrant }) });
    assert.equal(targeted.status, 200);
    const targetedJson: any = await targeted.json();
    assert.equal(targetedJson.ok, true);
    assert.equal(targetedJson.alreadyRemoved, undefined);
    const afterTarget = loadFrame(fp);
    assert.equal(afterTarget.autonomy?.actionGrants?.length, 2, 'targeted revoke removes only the selected grant');
    assert.equal(afterTarget.autonomy?.actionGrants?.[0]?.policyId, 'P-ATTN-99');
    assert.equal(afterTarget.autonomy?.actionGrants?.[1]?.toolNames?.[0], 'write', 'a grant added after the rendered view survives the targeted revoke');
    assert.equal(afterTarget.autonomy?.evidence?.note, 'keep my note', 'targeted revoke preserves the user note');
    const targetAudit = ledger.all();
    assert.equal(targetAudit.filter((e): e is Extract<LedgerEvent, { kind: 'frame_changed' }> => e.kind === 'frame_changed').at(-1)?.reason, 'revoke action grant');
    const targetAut = targetAudit.filter((e): e is Extract<LedgerEvent, { kind: 'autonomy' }> => e.kind === 'autonomy').at(-1);
    assert.equal(targetAut?.by, 'user');
    assert.equal(targetAut?.action, 'revoke');
    assert.deepEqual(targetAut?.removedActionGrants?.map(g => g.toolNames?.[0]), ['bash']);
    assert.equal(targetAut?.evidence?.note, 'keep my note');
    const beforeAlready = ledger.all().length;
    const repeatRevoke = await fetch(ui.url + 'api/autonomy/revoke-grant', { method: 'POST', headers: revokeHeaders, body: JSON.stringify({ grant: fixedGrant.actionGrant }) });
    assert.equal(repeatRevoke.status, 200);
    assert.equal((await repeatRevoke.json() as any).alreadyRemoved, true);
    assert.equal(ledger.all().length, beforeAlready, 'repeating a targeted revoke writes no audit');

    const dupA = { capability: 'dsh.approval', verb: 'allow_once', toolNames: ['bash'], grantedAt: '2026-01-01T00:00:00.000Z' };
    const dupB = { capability: 'dsh.approval', verb: 'allow_once', toolNames: ['bash'], grantedAt: '2026-02-01T00:00:00.000Z' };
    res = await autonomyPost({ level: 3, note: 'keep my note', actionGrants: [dupA, dupB] });
    assert.equal(res.status, 200);
    assert.equal(loadFrame(fp).autonomy?.actionGrants?.length, 2);
    const dupRevoke = await fetch(ui.url + 'api/autonomy/revoke-grant', { method: 'POST', headers: revokeHeaders, body: JSON.stringify({ grant: dupB }) });
    assert.equal(dupRevoke.status, 200);
    const dupFrame = loadFrame(fp);
    assert.equal(dupFrame.autonomy?.actionGrants?.length, 1, 'only the grant with the exact grantedAt is removed');
    assert.equal(dupFrame.autonomy?.actionGrants?.[0]?.grantedAt, dupA.grantedAt);
    const dupAudit = ledger.all().filter((e): e is Extract<LedgerEvent, { kind: 'autonomy' }> => e.kind === 'autonomy').at(-1);
    assert.equal(dupAudit?.action, 'revoke', 'duplicate-key grants still produce a revoke audit when one exact grant is removed');
    assert.equal(dupAudit?.removedActionGrants?.length, 1);
    assert.equal(dupAudit?.removedActionGrants?.[0]?.grantedAt, dupB.grantedAt);
    assert.equal(dupAudit?.addedActionGrants?.length, 0);

    const dupExact = { capability: 'dsh.approval', verb: 'allow_once', toolNames: ['bash'], grantedAt: '2026-03-01T00:00:00.000Z' };
    res = await autonomyPost({ level: 3, note: 'keep my note', actionGrants: [dupExact, dupExact] });
    assert.equal(res.status, 200);
    assert.equal(loadFrame(fp).autonomy?.actionGrants?.length, 2);
    const exactRevoke = await fetch(ui.url + 'api/autonomy/revoke-grant', { method: 'POST', headers: revokeHeaders, body: JSON.stringify({ grant: dupExact }) });
    assert.equal(exactRevoke.status, 200);
    assert.equal(loadFrame(fp).autonomy?.actionGrants?.length, 1, 'one exact duplicate is removed, the other remains');
    const exactAudit = ledger.all().filter((e): e is Extract<LedgerEvent, { kind: 'autonomy' }> => e.kind === 'autonomy').at(-1);
    assert.equal(exactAudit?.action, 'revoke', 'multiplicity is preserved in the audit diff');
    assert.equal(exactAudit?.removedActionGrants?.length, 1, 'the removed duplicate is recorded');
    assert.equal(exactAudit?.addedActionGrants?.length, 0);
    assert.equal(exactAudit?.evidence?.note, 'keep my note');

    res = await autonomyPost({ level: 3, note: 'keep my note', actionGrants: [] });
    assert.equal(res.status, 200);
    assert.equal(loadFrame(fp).autonomy?.actionGrants?.length, 0);
    assert.equal(loadFrame(fp).autonomy?.evidence?.note, 'keep my note', 'revoke-all payload with note preserves the autonomy note');
    assert.equal(hasUsableBoundedActGrant(loadFrame(fp)), false);
    assert.equal(ledger.all().filter((e): e is Extract<LedgerEvent, { kind: 'autonomy' }> => e.kind === 'autonomy').at(-1)?.action, 'revoke');

    process.env.HOZO_CONFIG = join(dir, 'absent-config.json');
    r = await post({ capability: 'dsh.approval', toolName: 'edit', requestId: 'quick-b' });
    assert.equal(r.status, 409);
    assert.equal((await r.json() as any).code, 'quick-grant-not-ready');
    process.env.HOZO_CONFIG = readyCfg;
    invalidateModelStatusCache();

    res = await autonomyPost({ level: 2 });
    assert.equal(res.status, 200);
    r = await post({ capability: 'dsh.approval', toolName: 'edit', requestId: 'quick-b' });
    assert.equal(r.status, 409);
    assert.equal((await r.json() as any).code, 'autonomy-level-required');
    assert.equal(loadFrame(fp).autonomy?.actionGrants?.length ?? 0, 0);
  } finally {
    await ui.close();
    try { broker.cancel('quick-a'); broker.cancel('quick-b'); broker.cancel('quick-nodeliver'); broker.cancel('quick-noattention'); } catch {}
    if (prevConfig === undefined) delete process.env.HOZO_CONFIG; else process.env.HOZO_CONFIG = prevConfig;
    invalidateModelStatusCache();
  }
});

test('failed autonomy frame write rolls ledger back instead of claiming an uncommitted grant', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-ui-rollback-'));
  const fp = join(dir, 'frame.md');
  writeFrame(fp, { goal: 'g', doneWhen: 'd', never: [] });
  const ledger = new Ledger(join(dir, 'l.jsonl'));
  seedEvidenceRequests(ledger, 3, 'rollback');
  const ui = await startUiServer({ port: 0, ledgerPath: ledger.filePath, token: 'test-token', framePath: fp });
  const post = (b: any) => fetch(ui.url + 'api/autonomy', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': 'test-token' }, body: JSON.stringify(b) });
  try {
    assert.equal((await post({ level: 1 })).status, 200);
    const versionBefore = loadFrame(fp).version;
    const ledgerBefore = ledger.all().length;
    chmodSync(fp, 0o444);
    let failedStatus = 0;
    try { failedStatus = (await post({ level: 2, evidence: { samples: 3, regretRate: 0.1 } })).status; }
    finally { chmodSync(fp, 0o666); }
    assert.equal(failedStatus, 400);
    assert.equal(loadFrame(fp).autonomy?.level, 1);
    assert.equal(loadFrame(fp).version, versionBefore);
    assert.equal(ledger.all().length, ledgerBefore);
    assert.equal((await post({ level: 2, evidence: { samples: 3, regretRate: 0.1 } })).status, 200);
  } finally { try { chmodSync(fp, 0o666); } catch {} await ui.close(); }
});

test('manual regret enum is retired: POST /api/regret is 410 and the UI has no Regret buttons', async () => {
  const { ledger, ui } = await setup();
  try {
    const before = readFileSync(ledger.filePath, 'utf8');
    const res = await fetch(ui.url + 'api/regret', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': 'test-token' }, body: JSON.stringify({ id: 'u1', type: 'wrong_form', note: 'x' }) });
    assert.equal(res.status, 410);
    assert.equal(readFileSync(ledger.filePath, 'utf8'), before);
    const html = await (await fetch(ui.url)).text();
    assert.equal(html.includes('/api/regret'), false);
    assert.equal(html.includes('Regret type:'), false);
    assert.equal(html.includes('Execute L1'), false);
    assert.equal(html.includes('收下（仅本地）'), true); // W4 Act producer relabelled as a local-only acknowledgement
    assert.equal(html.includes('Acknowledge (local only)'), true);
    assert.ok(html.includes('actItem(item.id,actBtn'), 'Act producer stays wired');
    assert.equal(html.includes('改选'), false);
    assert.equal(html.includes('learningList'), true);
    assert.equal(html.includes('learningVerifyId'), true);
  } finally { await ui.close(); }
});

test('ignore action is recorded and usable by the learning read model', async () => {
  const { ledger, ui } = await setup();
  try {
    const res = await fetch(ui.url + 'api/ignore', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': 'test-token' }, body: JSON.stringify({ id: 'u1' }) });
    assert.equal(res.status, 200);
    assert.ok(ledger.all().some(e => e.kind === 'ignore' && e.requestId === 'u1'));
    const learn = await (await fetch(ui.url + 'api/learning')).json() as { inferred: Array<{ signal: string }> };
    assert.ok(learn.inferred.some(x => x.signal === 'ignore'));
  } finally { await ui.close(); }
});

test('E3 v2: /api/learning exposes useSummary and optimize stores expiresAt; revoke is explicit', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-ui-learning-v2-'));
  const ledger = new Ledger(join(dir, 'l.jsonl'));
  const oldReq: AttentionRequest = { id: 'lv-old', source: 'lv-src', summary: '旧信号', class: 'signal', priority: 1 };
  ledger.append({ kind: 'request_received', at: '2026-12-13T00:00:00Z', request: oldReq });
  ledger.append({ kind: 'allocation', at: '2026-12-13T00:00:00Z', allocation: { ...allocation, requestIds: ['lv-old'], decidedAt: '2026-12-13T00:00:00Z', form: 'batch', visibility: 'listed' } });
  ledger.append({ kind: 'ignore', at: '2026-12-13T00:01:00Z', requestId: 'lv-old' });
  const ui = await startUiServer({ port: 0, ledgerPath: ledger.filePath, workspace: join(dir, 'ws'), token: 'test-token' });
  try {
    const learn = await (await fetch(ui.url + 'api/learning')).json() as any;
    assert.ok(Array.isArray(learn.inferred));
    assert.ok(Array.isArray(learn.proposals));
    assert.ok(learn.summary);
    assert.deepEqual(learn.useSummary, []);
    const proposal = learn.proposals.find((p: any) => p.target === 'cutJ' && p.type === 'should_not_show');
    assert.ok(proposal);
    const opt = await fetch(ui.url + 'api/learning/optimize', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': 'test-token' }, body: JSON.stringify({ proposalId: proposal.id, confirm: true }) });
    assert.equal(opt.status, 200);
    const rec = await opt.json() as any;
    const applied = ledger.all().find((e): e is Extract<LedgerEvent, { kind: 'learning_applied' }> => e.kind === 'learning_applied' && e.optimizationId === rec.id);
    assert.ok(applied);
    assert.equal(applied.expiresAt, JSON.parse(rec.note).evaluation.endAt);
    assert.ok(applied.expiresAt && Date.parse(applied.expiresAt) > Date.now());
    ledger.append({ kind: 'request_received', at: '2026-12-13T00:04:00Z', request: { id: 'lv-use', source: 'lv-src', summary: 'use', class: 'decide', priority: 2 } });
    ledger.append({ kind: 'allocation', at: '2026-12-13T00:05:00Z', allocation: { ...allocation, requestIds: ['lv-use'], decidedAt: '2026-12-13T00:05:00Z', form: 'batch', visibility: 'surfaced', learningOptimizationId: rec.id } });
    const pulled = await fetch(ui.url + 'api/pull-now', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': 'test-token' }, body: JSON.stringify({ id: 'lv-use' }) });
    assert.equal(pulled.status, 200);
    const pulledAlloc = [...ledger.all()].reverse().find((e): e is Extract<LedgerEvent, { kind: 'allocation' }> => e.kind === 'allocation' && e.allocation.requestIds.includes('lv-use'))!.allocation;
    assert.equal(pulledAlloc.pulledNow, true); assert.equal(pulledAlloc.learningOptimizationId, undefined, 'user pull-now is not another learning use');
    const after = await (await fetch(ui.url + 'api/learning')).json() as any;
    const entry = after.useSummary.find((x: any) => x.optimizationId === rec.id);
    assert.ok(entry);
    assert.equal(entry.uses, 1);
    assert.deepEqual(entry.requestIds, ['lv-use']);
    assert.deepEqual(entry.counterEvidence.map((c: any) => c.classification), ['counterEvidence:should_not_show_demotion_followed_by_pull_now']);
    const unpulled = await fetch(ui.url + 'api/unpull', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': 'test-token' }, body: JSON.stringify({ id: 'lv-use' }) });
    assert.equal(unpulled.status, 200);
    const afterUnpull = await (await fetch(ui.url + 'api/learning')).json() as any;
    assert.equal(afterUnpull.useSummary.find((x: any) => x.optimizationId === rec.id).uses, 1, 'unpull restore must not add another learning use');
    const offline = await fetch(ui.url + 'api/learning/revoke', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: rec.id }) });
    assert.notEqual(offline.status, 200);
    const revoke = await fetch(ui.url + 'api/learning/revoke', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': 'test-token' }, body: JSON.stringify({ id: rec.id, confirm: true }) });
    assert.equal(revoke.status, 200);
    assert.ok(ledger.all().some(e => e.kind === 'learning_revoked' && e.optimizationId === rec.id));
    const revokedView = await (await fetch(ui.url + 'api/learning')).json() as any;
    assert.ok(revokedView.useSummary.find((x: any) => x.optimizationId === rec.id).revokedAt);
  } finally { await ui.close(); }
});

test('E4: a due batch without a window is glance (depth/form), not focus', () => {
  const ledger = new Ledger(join(mkdtempSync(join(tmpdir(), 'hozo-batch-glance-')), 'l.jsonl'));
  const req = { ...request, id: 'b-glance' };
  ledger.append({ kind: 'request_received', at: 't', request: req });
  appendTestAllocation(ledger, req, { requestIds: ['b-glance'], form: 'batch', windowId: undefined });
  const surface = surfacePayload(ledger, uiTestFrame, new Date(2026, 11, 14, 10, 0));
  const groups: Record<string, any[]> = {};
  for (const g of surface.groups) groups[g.id] = g.items;
  assert.deepEqual(groups.glance.map(i => i.id), ['b-glance']);
  assert.equal(groups.focus.some(i => i.id === 'b-glance'), false);
});

test('E4: delivery evidence joins missed; only a user defer event makes it deferredByUser', () => {
  const ledger = new Ledger(join(mkdtempSync(join(tmpdir(), 'hozo-delivered-guard-')), 'l.jsonl'));
  const mk = (id: string, partial: any) => { const r = { ...request, id, summary: id }; ledger.append({ kind: 'request_received', at: 't', request: r }); appendTestAllocation(ledger, r, { requestIds: [id], ...partial }); };
  mk('missed-after-delivery', { form: 'now', windowId: 'w', windowDate: '2020-01-01' });
  ledger.append({ kind: 'delivery', at: 't', requestId: 'missed-after-delivery', form: 'now', windowArrival: true });
  mk('missed-without-delivery', { form: 'now', windowId: 'w', windowDate: '2020-01-01' });
  mk('deferred-after-delivery', { form: 'defer' });
  ledger.append({ kind: 'delivery', at: 't', requestId: 'deferred-after-delivery', form: 'now', windowArrival: true });
  mk('deferred-auto', { form: 'defer' });
  mk('deferred-by-user', { form: 'defer' });
  ledger.append({ kind: 'defer', at: '2026-12-14T09:00:00.000Z', requestId: 'deferred-by-user', reason: 'later' });
  const surface = surfacePayload(ledger, uiTestFrame, new Date(2026, 11, 14, 10, 0));
  const groups: Record<string, any[]> = {};
  for (const g of surface.groups) groups[g.id] = g.items;
  assert.equal(groups.scheduled, undefined);
  assert.equal(groups.missedDelivered, undefined);
  assert.deepEqual(groups.missed.map(i => i.id).sort(), ['missed-after-delivery', 'missed-without-delivery']);
  assert.equal(groups.missed.find(i => i.id === 'missed-after-delivery').wasShown, true);
  assert.equal(groups.missed.find(i => i.id === 'missed-without-delivery').wasShown, false);
  assert.equal(groups.missed.every(i => i.bucket === 'missed'), true);
  assert.deepEqual(groups.pausedByHozo.map(i => i.id).sort(), ['deferred-after-delivery', 'deferred-auto']);
  assert.deepEqual(groups.deferredByUser.map(i => i.id), ['deferred-by-user']);
  assert.equal(groups.deferredByUser[0].deferReason, 'later');
  assert.equal(surface.counts.open, 5);
});

test('E4: Pull now on a batch item returns it to focus with its action buttons, not glance', () => {
  const ledger = new Ledger(join(mkdtempSync(join(tmpdir(), 'hozo-batch-pull-')), 'l.jsonl'));
  const req = { ...request, id: 'b-pulled' };
  ledger.append({ kind: 'request_received', at: 't', request: req });
  appendTestAllocation(ledger, req, { requestIds: ['b-pulled'], form: 'batch', disposition: 'accept', visibility: 'listed', pulledNow: true });
  const surface = surfacePayload(ledger, uiTestFrame, new Date(2026, 11, 14, 10, 0));
  const groups: Record<string, any[]> = {};
  for (const g of surface.groups) groups[g.id] = g.items;
  assert.ok(groups.focus.some(i => i.id === 'b-pulled'));
  assert.equal(groups.glance.some(i => i.id === 'b-pulled'), false);
});

test('E3 v2: re-apply same scope supersedes older hypothesis; revoking latest does not fall back to older', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-ui-learning-supersede-'));
  const ledger = new Ledger(join(dir, 'l.jsonl'));
  ledger.append({ kind: 'request_received', at: '2026-12-13T00:00:00Z', request: { id: 'sup-old', source: 'sup-src', summary: '旧信号', class: 'signal', priority: 1 } });
  ledger.append({ kind: 'allocation', at: '2026-12-13T00:00:00Z', allocation: { ...allocation, requestIds: ['sup-old'], decidedAt: '2026-12-13T00:00:00Z', form: 'batch', visibility: 'listed' } });
  ledger.append({ kind: 'ignore', at: '2026-12-13T00:01:00Z', requestId: 'sup-old' });
  const ui = await startUiServer({ port: 0, ledgerPath: ledger.filePath, workspace: join(dir, 'ws'), token: 'test-token' });
  try {
    const learn = await (await fetch(ui.url + 'api/learning')).json() as any;
    const proposal = learn.proposals.find((p: any) => p.target === 'cutJ' && p.type === 'should_not_show');
    const optimize = () => fetch(ui.url + 'api/learning/optimize', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': 'test-token' }, body: JSON.stringify({ proposalId: proposal.id, confirm: true }) });
    const r1 = await optimize(); assert.equal(r1.status, 200); const o1 = await r1.json() as any;
    const r2 = await optimize(); assert.equal(r2.status, 200); const o2 = await r2.json() as any;
    const view = await (await fetch(ui.url + 'api/learning')).json() as any;
    assert.ok(view.useSummary.find((x: any) => x.optimizationId === o1.id).revokedAt, 'older same-scope hypothesis is superseded on second confirmation');
    assert.equal(view.useSummary.find((x: any) => x.optimizationId === o2.id).revokedAt, undefined);
    const revoke = await fetch(ui.url + 'api/learning/revoke', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': 'test-token' }, body: JSON.stringify({ id: o2.id, confirm: true }) });
    assert.equal(revoke.status, 200);
    const frame: Frame = { domain: 'work', version: 1, status: 'active', todo: [], goal: [], inScope: [], outOfScope: [], never: [], notManaged: [], windows: [], priorityRules: [], raw: {} };
    const r = await ingestRequest({ id: 'sup-after', source: 'sup-src', summary: 'after', class: 'decide', priority: 2 }, frame, ledger, { modelReady: true });
    assert.equal(r.kind, 'ingested'); if (r.kind === 'ingested') assert.equal(r.allocation.learningOptimizationId, undefined, 'revoking latest must not fall back to superseded older hypothesis');
  } finally { await ui.close(); }
});

test('E4 pending counters include live pending overlay after promotion', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-ui-pending-overlay-'));
  const fp = join(dir, 'frame.md');
  writeFrame(fp, { goal: 'g', doneWhen: 'd', never: [] });
  const ledger = new Ledger(join(dir, 'l.jsonl'));
  const req: AttentionRequest = { ...request, id: 'overlay-q', summary: 'DSH 提问：继续吗？', source: 'dsh' };
  ledger.append({ kind: 'request_received', at: 't', request: req });
  appendTestAllocation(ledger, req, { requestIds: ['overlay-q'], form: 'defer', disposition: 'accept', visibility: 'surfaced' });
  const broker = new DshApprovalBroker();
  const lease = broker.open('overlay-q', 'dsh.approval');
  assert.ok(lease);
  const ui = await startUiServer({ port: 0, ledgerPath: ledger.filePath, framePath: fp, workspace: join(dir, 'ws'), token: 'test-token', dshApprovalBroker: broker });
  try {
    const st = await (await fetch(ui.url + 'api/status')).json() as any;
    const focus = st.surface.groups.find((g: any) => g.id === 'focus');
    assert.ok(focus.items.some((x: any) => x.id === 'overlay-q' && x.pendingAction), 'pending item promoted into focus / Up next');
    assert.equal(st.surface.counts.focus, 1, 'counts are recomputed after live pending promotion');
    assert.equal(st.surface.counts.pausedByHozo, 0, 'promoted item leaves pausedByHozo');
    assert.equal(st.surface.counts.open, 1);
    assert.equal(st.surface.counts.totalRequests, 1);
    assert.equal(st.funnel.pending, 1, 'funnel.pending must include the promoted live pending item');
    assert.equal(st.metrics.pending, 1, 'header metrics.pending must agree with Up next');
    assert.equal(st.funnel.deferred, 0, 'promoted item is no longer counted as deferred');
    assert.equal(st.debt.some((x: any) => x.id === 'overlay-q'), false, 'promoted item is not duplicated in Debt');
  } finally { lease.cancel(); await ui.close(); }
});

test('E4 AgentOS channel is always unavailable (no public writeback API): handoff note and no fake buttons', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-ui-agentos-unavailable-'));
  const fp = join(dir, 'frame.md');
  writeFrame(fp, { goal: 'g', doneWhen: 'd', never: [] });
  const rawFrame = readFileSync(fp, 'utf8');
  const fm = rawFrame.match(/```yaml\n([\s\S]*?)\n```/);
  assert.ok(fm);
  const fdoc = parseDocument(fm![1]);
  fdoc.set('windows', [{ id: 'always', start: '00:00', end: '23:59', depth: 'deep', days: ['all'] }]);
  writeFileSync(fp, rawFrame.replace(fm![0], '```yaml\n' + fdoc.toString() + '```'));
  const sourcesPath = join(dir, 'sources.yaml');
  writeFileSync(sourcesPath, 'version: 1\nsources:\n  agentos:\n    enabled: true\n    consentAt: null\n    mode: read_only\n    paths: []\n');
  const ledger = new Ledger(join(dir, 'l.jsonl'));
  const req: AttentionRequest = { id: 'agentos:d1:interrupted', source: 'agentos', summary: 'Resume interrupted dispatch d1', class: 'decide', priority: 2, sourceRef: { dispatchId: 'd1', status: 'interrupted' } };
  ledger.append({ kind: 'request_received', at: 't', request: req });
  appendTestAllocation(ledger, req, { requestIds: [req.id], disposition: 'accept', form: 'now', visibility: 'surfaced' });
  const ui = await startUiServer({ port: 0, ledgerPath: ledger.filePath, framePath: fp, sourcesPath, workspace: join(dir, 'ws'), token: 'test-token' });
  try {
    const st = await (await fetch(ui.url + 'api/status')).json() as any;
    assert.equal(st.channels.agentos.enabled, true);
    assert.equal(st.channels.agentos.available, false);
    assert.match(st.channels.agentos.reason, /没有公开的决策回写接口/);
    assert.match(st.channels.agentos.handoff, /飞书/);
    const focus = st.surface.groups.find((g: any) => g.id === 'focus');
    const item = focus.items.find((x: any) => x.id === req.id);
    assert.ok(item, 'interrupted dispatch stays visible');
    assert.equal(item.pendingAction, undefined, 'no fake resume/terminate buttons when the channel is unavailable');
    assert.equal(item.pendingUnavailable?.capability, 'agentos.decision');
    assert.match(item.pendingUnavailable.reason, /没有公开的决策回写接口/);
    assert.match(item.pendingUnavailable.handoff, /飞书/);
    assert.equal(item.pendingUnavailable.dispatchId, 'd1');
    const inbox = await (await fetch(ui.url + 'api/inbox')).json() as any;
    assert.equal(inbox.channels.agentos.available, false);
    assert.equal(inbox.items.find((x: any) => x.id === req.id).pendingAction, undefined);
    assert.ok(inbox.items.find((x: any) => x.id === req.id).pendingUnavailable);
    const html = await (await fetch(ui.url)).text();
    assert.match(html, /pendingUnavailable/, 'UI renders a visible unavailable note from pendingUnavailable');
    assert.match(html, /AgentOS 决策通道不可用/);
    assert.match(html, /channelWarnings/);
    assert.equal(html.includes('HOZO_AGENTOS_ATTENTION_PORT'), false, 'no dead env-config instructions in the UI');
  } finally { await ui.close(); }
});

test('E4 UI client exposes learning v2, autonomy, undo and readable meta controls', async () => {
  const { ui } = await setup();
  try {
    const html = await (await fetch(ui.url)).text();
    for (const needle of ['learningUsage', 'learningError', '/api/learning/revoke', 'revokedAt', 'expiresAt', 'counterEvidence', 'uiOutcomeSummary', '/api/autonomy', 'autonomyCapabilities', 'autonomyRevoke', 'autonomySave', 'undoPullButton', 'pendingUnavailable', 'prefers-reduced-motion', 'min-height:44px', 'aria-busy', 'saveUrgentPrefs', '/api/urgent-prefs', 'uiLearningStatus', 'uiLearningAppliedType', 'uiLearningAppliedTarget', '已过期', '已显示 ', 'data-i18n-title', 'showing ', ' / 共 ', 'Showing ', '条焦点：待决全部显示']) {
      assert.ok(html.includes(needle), 'client HTML should include ' + needle);
    }
    assert.equal(html.includes('"source "+(item.request.source'), false, 'raw source/class/priority meta template removed');
    assert.equal(html.includes('renderQueueRow'), false, 'dead queue renderer removed; Undo pull is wired through the live row renderers');
    // Magpie-style restyle: one sans type scale, labelled search, compact neutral shell.
    assert.match(html, /<h1 class="brand">Hozo<\/h1>/);
    assert.match(html, /id="nowSearch"[^>]*aria-label="搜索未处理项"/);
    assert.equal(html.includes('--serif'), false, 'single sans type system: no serif heading stack');
    assert.match(html, /\.panel h2\{font-size:16px/);
    assert.match(html, /\.card-title\{font-family:var\(--sans\);font-size:15px/);
    assert.match(html, /#view-today\{grid-template-columns:minmax\(0,1fr\) 320px/);
    assert.match(html, /@media\(max-width:900px\)/);
    assert.match(html, /--bg:#f5f5f8/);
  } finally { await ui.close(); }
});

function findChromeExecutable(): string | undefined {
  const candidates = [
    process.env.HOZO_CHROME_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ];
  return candidates.find(p => !!p && existsSync(p!));
}

async function withRealDom<T>(url: string, run: (ev: (expr: string) => Promise<any>) => Promise<T>): Promise<T> {
  const exe = findChromeExecutable();
  if (!exe) throw new Error('no Chrome or Edge executable available');
  const WebSocketCtor = (globalThis as any).WebSocket;
  if (typeof WebSocketCtor !== 'function') throw new Error('Node WebSocket unavailable');
  const profile = mkdtempSync(join(tmpdir(), 'hozo-ui-dom-'));
  const child = spawn(exe, ['--headless=new', '--disable-gpu', '--no-sandbox', '--disable-dev-shm-usage', '--remote-debugging-port=0', '--user-data-dir=' + profile, '--no-first-run', '--no-default-browser-check', '--window-size=1280,900', 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'], detached: process.platform !== 'win32' });
  let stderr = '';
  let ws: any;
  let seq = 0;
  const pending = new Map<number, { resolve: (v: any) => void; reject: (e: any) => void }>();
  try {
    const wsUrl = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Chrome DevTools startup timeout: ' + stderr.slice(0, 300))), 15000);
      child.stderr.on('data', (d: Buffer) => {
        stderr += d.toString();
        const m = stderr.match(/DevTools listening on (ws:\/\/\S+)/);
        if (m) { clearTimeout(timer); resolve(m[1]); }
      });
      child.once('exit', (code) => { clearTimeout(timer); reject(new Error('Chrome exited ' + code + ': ' + stderr.slice(0, 300))); });
    });
    ws = new WebSocketCtor(wsUrl);
    await new Promise<void>((resolve, reject) => { ws.addEventListener('open', () => resolve(), { once: true }); ws.addEventListener('error', () => reject(new Error('CDP websocket error')), { once: true }); });
    ws.addEventListener('message', (event: any) => {
      let msg: any; try { msg = JSON.parse(String(event.data)); } catch { return; }
      if (msg.id && pending.has(msg.id)) { const p = pending.get(msg.id)!; pending.delete(msg.id); if (msg.error) p.reject(new Error(JSON.stringify(msg.error))); else p.resolve(msg.result); }
    });
    const send = (method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<any> => new Promise((resolve, reject) => {
      const id = ++seq; pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
    const target = await send('Target.createTarget', { url: 'about:blank' });
    const attached = await send('Target.attachToTarget', { targetId: target.targetId, flatten: true });
    const sessionId: string = attached.sessionId;
    await send('Runtime.enable', {}, sessionId);
    await send('Page.enable', {}, sessionId);
    await send('Page.navigate', { url }, sessionId);
    const ev = async (expression: string): Promise<any> => {
      const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, sessionId);
      if (r.exceptionDetails) throw new Error('DOM eval failed: ' + JSON.stringify(r.exceptionDetails).slice(0, 500));
      return r.result?.value;
    };
    return await run(ev);
  } finally {
    try { ws && ws.close(); } catch {}
    // Chrome leaves crashpad/utility children behind; they inherit the stderr pipe and keep
    // Node's test process alive even after every test finished. Kill the process tree first.
    try {
      if (process.platform === 'win32' && child.pid) {
        spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', timeout: 5000 });
      } else if (child.pid) {
        try { process.kill(-child.pid, 'SIGKILL'); } catch {}
        try { child.kill('SIGKILL'); } catch {}
      }
    } catch {}
    try { child.kill(); } catch {}
    try { child.stderr.destroy(); } catch {}
    try { rmSync(profile, { recursive: true, force: true }); } catch {}
  }
}

async function domWait(ev: (expr: string) => Promise<any>, expr: string, what: string, timeoutMs = 12000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await ev(expr)) return;
    if (Date.now() > deadline) throw new Error('timeout waiting for DOM: ' + what);
    await new Promise(r => setTimeout(r, 100));
  }
}

const domChrome = findChromeExecutable();
test('P3 real DOM: generic source options render as explicit choice buttons only with a reply file, write the local answer, and close with unconfirmed wording', { skip: domChrome ? false : 'Chrome/Edge not installed' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-ui-bridge-choice-dom-'));
  const fp = join(dir, 'frame.md');
  writeFrame(fp, { goal: 'g', doneWhen: 'd', never: [] });
  const rawFrame = readFileSync(fp, 'utf8');
  const fm = rawFrame.match(/```yaml\n([\s\S]*?)\n```/);
  assert.ok(fm);
  const fdoc = parseDocument(fm![1]);
  fdoc.set('windows', [{ id: 'always', start: '00:00', end: '23:59', depth: 'deep', days: ['all'] }]);
  fdoc.set('quiet', []);
  writeFileSync(fp, rawFrame.replace(fm![0], '```yaml\n' + fdoc.toString() + '\n```'));
  const ledger = new Ledger(join(dir, 'l.jsonl'));
  const bridgeFile = join(dir, 'bridge.jsonl');
  const answersFile = join(dir, 'answers.jsonl');
  writeFileSync(bridgeFile, '');
  writeFileSync(answersFile, '');
  const sourcesPath = join(dir, 'sources.yaml');
  saveSources({
    version: 1,
    sources: {
      'agent-bridge': {
        enabled: true, consentAt: '2027-01-02T00:00:00.000Z', mode: 'read_only', paths: [bridgeFile],
        adapter: 'jsonl', key: 'attentionId', fields: { summary: 'summary', status: 'status' }, reply: { path: answersFile },
      },
    },
  }, sourcesPath);
  const req: AttentionRequest = {
    id: 'agent-bridge:dom-choice:pending', source: 'agent-bridge', summary: 'Bridge choice DOM 请求',
    class: 'decide', priority: 2, kind: 'decision', noMerge: true,
    options: [{ id: 'adopt', label: '采纳方案 1' }, { id: 'hold', label: '暂缓' }],
    sourceRef: { dispatchId: 'dom-choice', status: 'pending' },
  };
  ledger.append({ kind: 'request_received', at: '2027-01-02T00:00:00Z', request: req });
  appendTestAllocation(ledger, req, { requestIds: [req.id], revision: 1, form: 'now', decidedAt: '2027-01-02T00:00:01Z' });
  const readyCfg = join(dir, 'ready-config.json');
  writeFileSync(readyCfg, JSON.stringify({ model: { provider: 'deepseek', name: 'deepseek-flash', apiKey: 'sk-test-ready' } }));
  const prevConfig = process.env.HOZO_CONFIG;
  const prevDir = process.env.HOZO_ATTENTION_DIR;
  process.env.HOZO_CONFIG = readyCfg;
  process.env.HOZO_ATTENTION_DIR = dir;
  invalidateModelStatusCache();
  const ui = await startUiServer({ port: 0, ledgerPath: ledger.filePath, framePath: fp, sourcesPath, workspace: join(dir, 'ws'), token: 'bridge-choice-token' });
  const cardExpr = 'Array.from(document.querySelectorAll("#todayList .card")).find(function(c){return c.textContent.indexOf("Bridge choice DOM 请求")>=0})';
  try {
    await withRealDom(ui.url, async (ev) => {
      await domWait(ev, '!!' + cardExpr, 'bridge choice card');
      const info = await ev('(() => { var c=' + cardExpr + '; return { buttons: Array.from(c.querySelectorAll(".actions button")).map(function(b){return b.textContent}), note: c.querySelector(".bridge-choice-source") ? c.querySelector(".bridge-choice-source").textContent : "" }; })()');
      assert.ok(info.buttons.includes('采纳方案 1'), 'source-provided option label rendered: ' + info.buttons.join(','));
      assert.ok(info.buttons.includes('暂缓'));
      assert.match(info.note, /本地回复文件/);
      assert.match(info.note, /发起方确认前不视为已读/);
      await ev('(function(){ var c=' + cardExpr + '; var b=Array.from(c.querySelectorAll(".actions button")).find(function(x){return x.textContent.indexOf("采纳方案 1")>=0}); b.click(); return true; })()');
      await domWait(ev, '!!document.getElementById("notice") && !document.getElementById("notice").hidden && document.getElementById("notice").innerText.indexOf("已写入本地回复文件")>=0 && document.getElementById("notice").innerText.indexOf("发起方未确认")>=0', 'bridge choice local-written notice', 15000);
      await domWait(ev, 'window.__hozoLoadBusy === false && !Array.from(document.querySelectorAll("#todayList .card")).some(function(c){return c.textContent.indexOf("Bridge choice DOM 请求")>=0})', 'bridge choice removed from today', 15000);
      await domWait(ev, '(function(){var r=Array.from(document.querySelectorAll("#closedList .qrow")).find(function(x){return x.textContent.indexOf("Bridge choice DOM 请求")>=0}); return !!r && r.textContent.indexOf("已选择")>=0 && r.textContent.indexOf("采纳方案 1")>=0 && r.textContent.indexOf("已写入本地回复文件（发起方未确认）")>=0;})()', 'closed bridge choice row with unconfirmed wording', 15000);
    });
    const answerLines = readFileSync(answersFile, 'utf8').trim().split(/\r?\n/).map((line) => JSON.parse(line));
    assert.equal(answerLines.length, 1);
    assert.equal(answerLines[0].requestId, req.id);
    assert.equal(answerLines[0].optionId, 'adopt');
    assert.equal(answerLines[0].sourceKey, 'dom-choice');
    assert.equal(answerLines[0].label, '采纳方案 1');
    const resolution = ledger.all().find((e): e is Extract<LedgerEvent, { kind: 'resolution' }> => e.kind === 'resolution' && e.resolution.requestId === req.id);
    assert.equal(resolution?.resolution.capability, 'bridge.choice');
    assert.equal(resolution?.resolution.status, 'submitted');
    assert.equal(resolution?.resolution.receipt, undefined);
    assert.equal(ledger.all().filter(e => e.kind === 'acted' && e.requestId === req.id).length, 1);
    assert.equal(ledger.all().filter(e => e.kind === 'delivery' && e.requestId === req.id).length, 1, 'choice handling consumes exactly one delivery');
    assert.equal(readFileSync(bridgeFile, 'utf8'), '', 'source read file unchanged by the choice');
  } finally {
    await ui.close();
    if (prevConfig === undefined) delete process.env.HOZO_CONFIG; else process.env.HOZO_CONFIG = prevConfig;
    if (prevDir === undefined) delete process.env.HOZO_ATTENTION_DIR; else process.env.HOZO_ATTENTION_DIR = prevDir;
    invalidateModelStatusCache();
    rmSync(dir, { recursive: true, force: true });
  }
});
test('P3 real DOM: a choice on an undelivered card respects the budget gate, asks for explicit override, and records the override delivery', { skip: domChrome ? false : 'Chrome/Edge not installed' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-ui-bridge-choice-budget-'));
  const fp = join(dir, 'frame.md');
  writeFrame(fp, { goal: 'g', doneWhen: 'd', never: [] });
  const rawFrame = readFileSync(fp, 'utf8');
  const fm = rawFrame.match(/```yaml\n([\s\S]*?)\n```/);
  assert.ok(fm);
  const fdoc = parseDocument(fm![1]);
  fdoc.set('windows', [{ id: 'always', start: '00:00', end: '23:59', depth: 'deep', days: ['all'] }]);
  fdoc.set('quiet', []);
  fdoc.set('budget', { deepPerDay: 0, glancePerDay: 20, interruptionsPerHour: 3 });
  writeFileSync(fp, rawFrame.replace(fm![0], '```yaml\n' + fdoc.toString() + '\n```'));
  const ledger = new Ledger(join(dir, 'l.jsonl'));
  const bridgeFile = join(dir, 'bridge.jsonl');
  const answersFile = join(dir, 'answers.jsonl');
  writeFileSync(bridgeFile, '');
  writeFileSync(answersFile, '');
  const sourcesPath = join(dir, 'sources.yaml');
  saveSources({
    version: 1,
    sources: {
      'agent-bridge': {
        enabled: true, consentAt: '2027-01-02T00:00:00.000Z', mode: 'read_only', paths: [bridgeFile],
        adapter: 'jsonl', key: 'attentionId', fields: { summary: 'summary', status: 'status' }, reply: { path: answersFile },
      },
    },
  }, sourcesPath);
  const req: AttentionRequest = {
    id: 'agent-bridge:dom-budget:pending', source: 'agent-bridge', summary: 'Bridge choice budget DOM',
    class: 'decide', priority: 2, kind: 'decision', noMerge: true,
    options: [{ id: 'adopt', label: '采纳方案 1' }, { id: 'hold', label: '暂缓' }],
    sourceRef: { dispatchId: 'dom-budget', status: 'pending' },
  };
  ledger.append({ kind: 'request_received', at: '2027-01-02T00:00:00Z', request: req });
  appendTestAllocation(ledger, req, { requestIds: [req.id], revision: 1, form: 'now', decidedAt: '2027-01-02T00:00:01Z' });
  const readyCfg = join(dir, 'ready-config.json');
  writeFileSync(readyCfg, JSON.stringify({ model: { provider: 'deepseek', name: 'deepseek-flash', apiKey: 'sk-test-ready' } }));
  const prevConfig = process.env.HOZO_CONFIG;
  const prevDir = process.env.HOZO_ATTENTION_DIR;
  process.env.HOZO_CONFIG = readyCfg;
  process.env.HOZO_ATTENTION_DIR = dir;
  invalidateModelStatusCache();
  const ui = await startUiServer({ port: 0, ledgerPath: ledger.filePath, framePath: fp, sourcesPath, workspace: join(dir, 'ws'), token: 'bridge-budget-token' });
  const cardExpr = 'Array.from(document.querySelectorAll("#todayList .card")).find(function(c){return c.textContent.indexOf("Bridge choice budget DOM")>=0})';
  try {
    await withRealDom(ui.url, async (ev) => {
      await domWait(ev, '!!' + cardExpr, 'bridge choice budget card');
      await ev('window.__bcConfirm=""; window.confirm=function(m){window.__bcConfirm=String(m); return true}; true');
      await ev('(function(){ var c=' + cardExpr + '; var b=Array.from(c.querySelectorAll(".actions button")).find(function(x){return x.textContent.indexOf("采纳方案 1")>=0}); b.click(); return true; })()');
      await domWait(ev, '!!document.getElementById("notice") && !document.getElementById("notice").hidden && document.getElementById("notice").innerText.indexOf("已写入本地回复文件")>=0 && document.getElementById("notice").innerText.indexOf("发起方未确认")>=0', 'budget override bridge choice notice', 15000);
      const confirmText = await ev('window.__bcConfirm || ""');
      assert.match(confirmText, /预算已满/);
      assert.match(confirmText, /budget exhausted/);
      await domWait(ev, 'window.__hozoLoadBusy === false && !Array.from(document.querySelectorAll("#todayList .card")).some(function(c){return c.textContent.indexOf("Bridge choice budget DOM")>=0})', 'budget choice removed from today', 15000);
      await domWait(ev, '(function(){var r=Array.from(document.querySelectorAll("#closedList .qrow")).find(function(x){return x.textContent.indexOf("Bridge choice budget DOM")>=0}); return !!r && r.textContent.indexOf("已写入本地回复文件（发起方未确认）")>=0;})()', 'budget choice closed row', 15000);
    });
    const answerLines = readFileSync(answersFile, 'utf8').trim().split(/\r?\n/).map((line) => JSON.parse(line));
    assert.equal(answerLines.length, 1);
    assert.equal(answerLines[0].optionId, 'adopt');
    const events = ledger.all();
    const delivery = events.find((e): e is Extract<LedgerEvent, { kind: 'delivery' }> => e.kind === 'delivery' && e.requestId === req.id);
    assert.equal(delivery?.override, true, 'the retry records an explicit budget override delivery');
    const acted = events.find((e): e is Extract<LedgerEvent, { kind: 'acted' }> => e.kind === 'acted' && e.requestId === req.id);
    assert.equal(acted?.override, true);
    assert.equal(events.filter(e => e.kind === 'delivery' && e.requestId === req.id).length, 1, 'exactly one delivery is recorded');
    assert.equal(events.filter(e => e.kind === 'resolution' && e.resolution.requestId === req.id).length, 1);
  } finally {
    await ui.close();
    if (prevConfig === undefined) delete process.env.HOZO_CONFIG; else process.env.HOZO_CONFIG = prevConfig;
    if (prevDir === undefined) delete process.env.HOZO_ATTENTION_DIR; else process.env.HOZO_ATTENTION_DIR = prevDir;
    invalidateModelStatusCache();
    rmSync(dir, { recursive: true, force: true });
  }
});
test('P3 real DOM: A_hozo M10 paths without source options render as Hozo-suggested choices and return the explicit label', { skip: domChrome ? false : 'Chrome/Edge not installed' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-ui-m10-choice-dom-'));
  const fp = join(dir, 'frame.md');
  writeFrame(fp, { goal: 'g', doneWhen: 'd', never: [] });
  const rawFrame = readFileSync(fp, 'utf8');
  const fm = rawFrame.match(/```yaml\n([\s\S]*?)\n```/);
  assert.ok(fm);
  const fdoc = parseDocument(fm![1]);
  fdoc.set('windows', [{ id: 'always', start: '00:00', end: '23:59', depth: 'deep', days: ['all'] }]);
  fdoc.set('quiet', []);
  writeFileSync(fp, rawFrame.replace(fm![0], '```yaml\n' + fdoc.toString() + '\n```'));
  const ledger = new Ledger(join(dir, 'l.jsonl'));
  const bridgeFile = join(dir, 'bridge.jsonl');
  const answersFile = join(dir, 'answers.jsonl');
  writeFileSync(bridgeFile, '');
  writeFileSync(answersFile, '');
  const sourcesPath = join(dir, 'sources.yaml');
  saveSources({
    version: 1,
    sources: {
      'agent-bridge': {
        enabled: true, consentAt: '2027-01-02T00:00:00.000Z', mode: 'read_only', paths: [bridgeFile],
        adapter: 'jsonl', key: 'attentionId', fields: { summary: 'summary', status: 'status' }, reply: { path: answersFile },
      },
    },
  }, sourcesPath);
  const req: AttentionRequest = {
    id: 'agent-bridge:m10-dom:pending', source: 'agent-bridge', summary: 'Hozo M10 choice DOM',
    class: 'decide', priority: 2, kind: 'decision', sourceRef: { dispatchId: 'm10-dom', status: 'pending' },
  };
  const m10 = {
    sufficiency: 'value_tradeoff' as const,
    grounds: { analyzed: ['A and B analyzed'], impacts: ['impact assessed'], missing: [] },
    paths: [
      { label: 'Hozo 方案 A', impact: 'Impact A', grounds: ['Ground A'], recommended: true },
      { label: 'Hozo 方案 B', impact: 'Impact B', grounds: ['Ground B'] },
    ],
    recommendation: '方案 A 被推荐，但由你决定。',
    rationale: 'two reasonable paths',
  };
  const judge: JudgeSnapshot = {
    class: 'decide', priority: 2, kind: 'decision',
    v: { disagreement: 0.5, monitor: 0.2, option: 0.2, risk: 0.2 },
    form: 'now', rationale: 'm10 DOM judge', intent: 'decision', m10,
  };
  ledger.append({ kind: 'request_received', at: '2027-01-02T00:00:00Z', request: req });
  ledger.append({ kind: 'judge', at: '2027-01-02T00:00:01Z', requestId: req.id, judged: judge });
  appendTestAllocation(ledger, req, {
    requestIds: [req.id], revision: 1, form: 'now', decidedAt: '2027-01-02T00:00:01Z',
    decision: { intent: 'decision', m10Mode: 'value_tradeoff', assessment: m10 },
  });
  ledger.append({ kind: 'prepared', at: '2027-01-02T00:00:01.500Z', requestId: req.id, prepared: { requestId: req.id, kind: 'decision_brief', content: '【结论】Hozo M10 choice DOM\n【关键依据】A and B analyzed\n【选项与取舍】A or B\n【风险 / 不可逆】none\n【建议】A\n【不回复默认】wait', createdAt: '2027-01-02T00:00:01.500Z' } });
  const readyCfg = join(dir, 'ready-config.json');
  writeFileSync(readyCfg, JSON.stringify({ model: { provider: 'deepseek', name: 'deepseek-flash', apiKey: 'sk-test-ready' } }));
  const prevConfig = process.env.HOZO_CONFIG;
  const prevDir = process.env.HOZO_ATTENTION_DIR;
  process.env.HOZO_CONFIG = readyCfg;
  process.env.HOZO_ATTENTION_DIR = dir;
  invalidateModelStatusCache();
  const ui = await startUiServer({ port: 0, ledgerPath: ledger.filePath, framePath: fp, sourcesPath, workspace: join(dir, 'ws'), token: 'm10-choice-token' });
  const cardExpr = 'Array.from(document.querySelectorAll("#todayList .card")).find(function(c){return c.textContent.indexOf("Hozo M10 choice DOM")>=0})';
  try {
    await withRealDom(ui.url, async (ev) => {
      await domWait(ev, '!!' + cardExpr, 'M10 choice card');
      const info = await ev('(() => { var c=' + cardExpr + '; var pb=c.querySelector(".prepared-block"); var ac=c.querySelector(".actions"); return { buttons: Array.from(c.querySelectorAll(".actions button")).map(function(b){return b.textContent}), note: c.querySelector(".bridge-choice-source") ? c.querySelector(".bridge-choice-source").textContent : "", actionsAfterContext: !!(pb && ac && (pb.compareDocumentPosition(ac) & Node.DOCUMENT_POSITION_FOLLOWING)), hasEditBox: !!c.querySelector(".prepared-edit-box") }; })()');
      assert.ok(info.buttons.includes('Hozo 方案 A'), 'A_hozo path label rendered: ' + info.buttons.join(','));
      assert.ok(info.buttons.includes('Hozo 方案 B'));
      assert.match(info.note, /Hozo 根据判断给出的路径/);
      assert.match(info.note, /发起方确认前不视为已读/);
      assert.equal(info.actionsAfterContext, true, 'choice actions render after the prepared decision context');
      assert.equal(info.hasEditBox, false, 'no dead local-edit box on a card with pending return choices');
      await ev('(function(){ var c=' + cardExpr + '; var b=Array.from(c.querySelectorAll(".actions button")).find(function(x){return x.textContent.indexOf("Hozo 方案 A")>=0}); b.click(); return true; })()');
      await domWait(ev, '!!document.getElementById("notice") && !document.getElementById("notice").hidden && document.getElementById("notice").innerText.indexOf("已写入本地回复文件")>=0', 'M10 choice local-written notice', 15000);
      await domWait(ev, '(function(){var r=Array.from(document.querySelectorAll("#closedList .qrow")).find(function(x){return x.textContent.indexOf("Hozo M10 choice DOM")>=0}); return !!r && r.textContent.indexOf("已选择")>=0 && r.textContent.indexOf("Hozo 方案 A")>=0 && r.textContent.indexOf("已写入本地回复文件（发起方未确认）")>=0;})()', 'closed M10 choice row with selected label', 15000);
    });
    const answers = readFileSync(answersFile, 'utf8').trim().split(/\r?\n/).map((line) => JSON.parse(line));
    assert.equal(answers.length, 1);
    assert.equal(answers[0].requestId, req.id);
    assert.equal(answers[0].label, 'Hozo 方案 A');
    assert.equal(answers[0].optionSource, 'hozo.m10');
    assert.equal(answers[0].recommended, true);
    const resolution = ledger.all().find((e): e is Extract<LedgerEvent, { kind: 'resolution' }> => e.kind === 'resolution' && e.resolution.requestId === req.id);
    assert.equal(resolution?.resolution.verbLabel, 'Hozo 方案 A');
    assert.equal(resolution?.resolution.status, 'submitted');
  } finally {
    await ui.close();
    if (prevConfig === undefined) delete process.env.HOZO_CONFIG; else process.env.HOZO_CONFIG = prevConfig;
    if (prevDir === undefined) delete process.env.HOZO_ATTENTION_DIR; else process.env.HOZO_ATTENTION_DIR = prevDir;
    invalidateModelStatusCache();
    rmSync(dir, { recursive: true, force: true });
  }
});
test('P3 real DOM: pending approval quick-grant needs explicit confirmation, is bilingual, writes one narrow grant and revokes per item under Autonomy', { skip: domChrome ? false : 'Chrome/Edge not installed' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-ui-quickgrant-dom-'));
  const fp = join(dir, 'frame.md');
  writeFrame(fp, { goal: 'g', doneWhen: 'd', never: [] });
  const rawFrame = readFileSync(fp, 'utf8');
  const fm = rawFrame.match(/```yaml\n([\s\S]*?)\n```/);
  assert.ok(fm);
  const fdoc = parseDocument(fm![1]);
  fdoc.set('windows', [{ id: 'always', start: '00:00', end: '23:59', depth: 'deep', days: ['all'] }]);
  fdoc.set('quiet', []);
  writeFileSync(fp, rawFrame.replace(fm![0], '```yaml\n' + fdoc.toString() + '\n```'));
  const ledger = new Ledger(join(dir, 'l.jsonl'));
  const req: AttentionRequest = { id: 'quick-dom', source: 'dsh', summary: 'Approval for quick grant DOM', class: 'decide', priority: 2, sourceRef: { toolName: 'bash' } };
  ledger.append({ kind: 'request_received', at: '2026-12-16T00:00:00Z', request: req });
  appendTestAllocation(ledger, req, { requestIds: ['quick-dom'], revision: 1, form: 'now', decidedAt: '2026-12-16T00:00:01Z' });
  const ndReq: AttentionRequest = { id: 'quick-dom-nodeliver', source: 'dsh', summary: 'Non-deliverable approval', class: 'decide', priority: 2, sourceRef: { toolName: 'edit' } };
  ledger.append({ kind: 'request_received', at: '2026-12-16T00:00:00Z', request: ndReq });
  appendTestAllocation(ledger, ndReq, { requestIds: ['quick-dom-nodeliver'], revision: 1, form: 'defer', disposition: 'accept', visibility: 'absorbed', decidedAt: '2026-12-16T00:00:01Z' });
  const rejReq: AttentionRequest = { id: 'quick-dom-reject', source: 'dsh', summary: 'Rejected approval', class: 'decide', priority: 2, sourceRef: { toolName: 'edit' } };
  ledger.append({ kind: 'request_received', at: '2026-12-16T00:00:00Z', request: rejReq });
  appendTestAllocation(ledger, rejReq, { requestIds: ['quick-dom-reject'], revision: 1, form: 'now', disposition: 'reject', visibility: 'surfaced', decidedAt: '2026-12-16T00:00:01Z' });
  const broker = new DshApprovalBroker();
  broker.open('quick-dom');
  broker.open('quick-dom-nodeliver');
  broker.open('quick-dom-reject');
  const readyCfg = join(dir, 'ready-config.json');
  writeFileSync(readyCfg, JSON.stringify({ model: { provider: 'deepseek', name: 'deepseek-flash', apiKey: 'sk-test-ready' } }));
  const prevConfig = process.env.HOZO_CONFIG;
  const prevDir = process.env.HOZO_ATTENTION_DIR;
  process.env.HOZO_CONFIG = readyCfg;
  process.env.HOZO_ATTENTION_DIR = dir;
  invalidateModelStatusCache();
  const ui = await startUiServer({ port: 0, ledgerPath: ledger.filePath, framePath: fp, workspace: join(dir, 'ws'), token: 'quick-dom-token', dshApprovalBroker: broker });
  const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
  const uiHeaders = { 'content-type': 'application/json', 'x-hozo-token': 'quick-dom-token' };
  const noteSeed = await fetch(ui.url + 'api/autonomy', { method: 'POST', headers: uiHeaders, body: JSON.stringify({ level: 3, note: 'keep my note' }) });
  assert.equal(noteSeed.status, 200);
  assert.equal(loadFrame(fp).autonomy?.evidence?.note, 'keep my note');
  try {
    await withRealDom(ui.url, async (ev) => {
      await domWait(ev, '!!document.querySelector("#todayList .card [data-quick-grant=bash]") && Array.from(document.querySelectorAll("#todayList .card")).some(function(c){return c.textContent.indexOf("Non-deliverable approval")>=0}) && Array.from(document.querySelectorAll("#todayList .card")).some(function(c){return c.textContent.indexOf("Rejected approval")>=0})', 'quick grant button and non-deliverable pending cards');
      const quickGrantVisibility = await ev('(() => { function card(frag){return Array.from(document.querySelectorAll("#todayList .card")).find(function(c){return c.textContent.indexOf(frag)>=0})} var nd=card("Non-deliverable approval"), rj=card("Rejected approval"), grant=card("Approval for quick grant DOM"); return { nd: !!nd, ndGrant: !!(nd&&nd.querySelector("[data-quick-grant]")), rj: !!rj, rjGrant: !!(rj&&rj.querySelector("[data-quick-grant]")), deliverableGrant: !!(grant&&grant.querySelector("[data-quick-grant=bash]")) }; })()');
      assert.equal(quickGrantVisibility.nd, true, 'non-deliverable/no-attention pending card is rendered');
      assert.equal(quickGrantVisibility.ndGrant, false, 'no-attention pending item must not show a quick-grant button');
      assert.equal(quickGrantVisibility.rj, true, 'rejected pending card is rendered');
      assert.equal(quickGrantVisibility.rjGrant, false, 'non-deliverable pending item must not show a quick-grant button');
      assert.equal(quickGrantVisibility.deliverableGrant, true, 'deliverable pending approval still shows quick-grant');
      await ev('(function(){ window.__qgOrigFetch=window.fetch; window.__qgCode="quick-grant-not-deliverable"; window.fetch=function(u,o){ if(String(u).indexOf("/api/autonomy/quick-grant")>=0) return Promise.resolve({ok:false,status:409,json:function(){return Promise.resolve({code:window.__qgCode,error:"RAW_SERVER_TEXT"})}}); return window.__qgOrigFetch(u,o); }; window.confirm=function(){return true}; document.querySelector("[data-quick-grant=bash]").click(); return true; })()');
      await domWait(ev, '!!document.getElementById("notice") && !document.getElementById("notice").hidden && document.getElementById("notice").innerText.indexOf("未启用自动放行") >= 0', 'localized zh quick-grant not-deliverable notice', 15000);
      const zhErr1 = await ev('document.getElementById("notice").innerText');
      assert.match(zhErr1, /不是可交付的待决项/);
      assert.equal(zhErr1.includes('RAW_SERVER_TEXT'), false, 'zh not-deliverable error does not leak raw server text');
      assert.equal(zhErr1.includes('not awaiting a human decision'), false, 'zh not-deliverable error is localized');
      await domWait(ev, '!document.querySelector("[data-quick-grant=bash]").disabled', 'quick-grant button re-enabled after localized error');
      await ev('window.__qgCode="quick-grant-tool-mismatch"; var nt=document.getElementById("notice"); nt.hidden=true; nt.textContent=""; window.confirm=function(){return true}; document.querySelector("[data-quick-grant=bash]").click(); true');
      await domWait(ev, '!!document.getElementById("notice") && !document.getElementById("notice").hidden && document.getElementById("notice").innerText.indexOf("不匹配") >= 0', 'localized zh quick-grant tool-mismatch notice', 15000);
      const zhErr2 = await ev('document.getElementById("notice").innerText');
      assert.match(zhErr2, /待决审批与这个工具不匹配/);
      assert.equal(zhErr2.includes('RAW_SERVER_TEXT'), false, 'zh tool-mismatch error does not leak raw server text');
      await ev('window.fetch=window.__qgOrigFetch; window.__qgOrigFetch=null; true');
      await ev('load(true); true');
      await domWait(ev, 'window.__hozoLoadBusy === false && !!document.querySelector("#todayList .card [data-quick-grant=bash]")', 'restored after localized zh quick-grant errors', 15000);
      const zh = await ev('(() => { var btn=document.querySelector("#todayList .card [data-quick-grant=bash]"); var card=btn.closest(".card"); return { label:btn.textContent, title:btn.title, cap:btn.getAttribute("data-quick-grant-capability"), buttons:Array.from(card.querySelectorAll(".actions button")).map(function(b){return b.textContent}) }; })()');
      assert.match(zh.label, /未来 24 小时自动放行此工具/);
      assert.equal(zh.cap, 'dsh.approval');
      assert.match(zh.title, /Settings → Autonomy/);
      assert.ok(zh.buttons.includes('允许一次'), 'existing allow once remains: ' + zh.buttons.join(','));
      assert.ok(zh.buttons.includes('拒绝'), 'existing reject remains');

      await ev('window.__confirmed=null; window.confirm=function(m){window.__confirmed=m; return false}; document.querySelector("[data-quick-grant=bash]").click(); true');
      await sleep(80);
      const zhConfirm = await ev('window.__confirmed || ""');
      assert.match(zhConfirm, /来源类型：DSH 审批/);
      assert.match(zhConfirm, /工具：bash/);
      assert.match(zhConfirm, /24 小时/);
      assert.match(zhConfirm, /同一次确认也会立即提交本次请求的「允许一次」/);
      assert.match(zhConfirm, /来源确认回执前只显示为已提交/);
      assert.match(zhConfirm, /无法撤回/);
      assert.equal(loadFrame(fp).autonomy?.actionGrants?.length ?? 0, 0, 'cancelled confirmation writes no grant');
      assert.equal(broker.has('quick-dom'), true, 'cancelled confirmation leaves the approval pending');

      await ev('localStorage.setItem("hozo-lang","en"); load(true); true');
      await domWait(ev, '!!document.querySelector("#todayList .card [data-quick-grant=bash]") && document.querySelector("#todayList .card [data-quick-grant=bash]").textContent.indexOf("Auto-allow this tool (24h)") >= 0 && window.__hozoLoadBusy === false', 'english quick grant label', 15000);
      await ev('(function(){ window.__qgOrigFetchEn=window.fetch; window.__qgCode="quick-grant-not-deliverable"; window.fetch=function(u,o){ if(String(u).indexOf("/api/autonomy/quick-grant")>=0) return Promise.resolve({ok:false,status:409,json:function(){return Promise.resolve({code:window.__qgCode,error:"RAW_SERVER_TEXT"})}}); return window.__qgOrigFetchEn(u,o); }; window.confirm=function(){return true}; document.querySelector("[data-quick-grant=bash]").click(); return true; })()');
      await domWait(ev, '!!document.getElementById("notice") && !document.getElementById("notice").hidden && document.getElementById("notice").innerText.indexOf("Could not enable auto-allow") >= 0', 'localized en quick-grant not-deliverable notice', 15000);
      const enErr1 = await ev('document.getElementById("notice").innerText');
      assert.match(enErr1, /not awaiting a human decision/);
      assert.equal(enErr1.includes('RAW_SERVER_TEXT'), false, 'en not-deliverable error does not leak raw server text');
      assert.equal(/[\u4e00-\u9fff]/.test(enErr1), false, 'en not-deliverable error has no Chinese UI');
      await domWait(ev, '!document.querySelector("[data-quick-grant=bash]").disabled', 'quick-grant button re-enabled after localized en error');
      await ev('window.__qgCode="quick-grant-tool-mismatch"; var nt=document.getElementById("notice"); nt.hidden=true; nt.textContent=""; window.confirm=function(){return true}; document.querySelector("[data-quick-grant=bash]").click(); true');
      await domWait(ev, '!!document.getElementById("notice") && !document.getElementById("notice").hidden && document.getElementById("notice").innerText.indexOf("does not match this tool") >= 0', 'localized en quick-grant tool-mismatch notice', 15000);
      const enErr2 = await ev('document.getElementById("notice").innerText');
      assert.match(enErr2, /does not match this tool/);
      assert.equal(enErr2.includes('RAW_SERVER_TEXT'), false, 'en tool-mismatch error does not leak raw server text');
      assert.equal(/[\u4e00-\u9fff]/.test(enErr2), false, 'en tool-mismatch error has no Chinese UI');
      await ev('window.fetch=window.__qgOrigFetchEn; window.__qgOrigFetchEn=null; true');
      await ev('load(true); true');
      await domWait(ev, 'window.__hozoLoadBusy === false && !!document.querySelector("#todayList .card [data-quick-grant=bash]") && document.querySelector("#todayList .card [data-quick-grant=bash]").textContent.indexOf("Auto-allow this tool (24h)") >= 0', 'restored after localized en quick-grant errors', 15000);
      await ev('window.confirm=function(m){window.__confirmed=m; return false}; document.querySelector("[data-quick-grant=bash]").click(); true');
      await sleep(80);
      const enConfirm = await ev('window.__confirmed || ""');
      assert.match(enConfirm, /Source: DSH approval/);
      assert.match(enConfirm, /Tool: bash/);
      assert.match(enConfirm, /submits allow-once for this request now/);
      assert.match(enConfirm, /shows as submitted until the source receipt is confirmed/);
      assert.match(enConfirm, /cannot be recalled/);
      assert.equal(/[\u4e00-\u9fff]/.test(enConfirm), false, 'english confirmation has no Chinese UI');
      assert.equal(loadFrame(fp).autonomy?.actionGrants?.length ?? 0, 0, 'english cancelled confirmation writes no grant');

      await ev('localStorage.setItem("hozo-lang","zh"); load(true); true');
      await domWait(ev, '!!document.querySelector("#todayList .card [data-quick-grant=bash]") && document.querySelector("#todayList .card [data-quick-grant=bash]").textContent.indexOf("未来 24 小时自动放行此工具") >= 0 && window.__hozoLoadBusy === false', 'chinese quick grant label restored', 15000);
      await ev('window.__origFetch=window.fetch; window.fetch=function(u,o){ if(String(u).indexOf("/api/resolution")>=0) return Promise.reject(new Error("network down")); return window.__origFetch(u,o); }; window.confirm=function(){return true}; document.querySelector("[data-quick-grant=bash]").click(); true');
      await domWait(ev, '!!document.getElementById("notice") && !document.getElementById("notice").hidden && document.getElementById("notice").innerText.indexOf("24 小时自动放行已启用") >= 0 && document.getElementById("notice").innerText.indexOf("本次允许结果未确认") >= 0', 'grant active but approval outcome unconfirmed notice', 15000);
      await domWait(ev, 'window.__hozoLoadBusy === false', 'reload after unconfirmed approval step');
      const failedNotice = await ev('document.getElementById("notice").innerText');
      assert.match(failedNotice, /24 小时自动放行已启用/);
      assert.match(failedNotice, /本次允许结果未确认/);
      assert.match(failedNotice, /请求失败/);
      assert.equal(failedNotice.includes('本次允许失败'), false, 'a lost response must not be asserted as a failed approval');
      const frameAfterFail = loadFrame(fp);
      assert.equal(frameAfterFail.autonomy?.actionGrants?.length, 1, 'grant written even though resolution transport failed');
      assert.equal(frameAfterFail.autonomy?.evidence?.note, 'keep my note');
      assert.equal(broker.has('quick-dom'), true, 'the resolution fetch never reached the server in this control');
      await ev('window.fetch=window.__origFetch; window.__origFetch=null; true');
      await domWait(ev, '!!document.querySelector("#todayList .card [data-quick-grant=bash]")', 'pending approval still present after unconfirmed approval');
      await ev('window.__origFetch2=window.fetch; window.fetch=function(u,o){ if(String(u).indexOf("/api/status")>=0) return Promise.reject(new Error("status down")); return window.__origFetch2(u,o); }; window.confirm=function(){return true}; document.querySelector("[data-quick-grant=bash]").click(); true');
      await domWait(ev, '!!document.getElementById("notice") && !document.getElementById("notice").hidden && document.getElementById("notice").innerText.indexOf("此工具已在自动放行范围内") >= 0', 'success notice even when the reload fails', 15000);
      const grantNotice = await ev('document.getElementById("notice").innerText');
      assert.match(grantNotice, /已提交本次「允许一次」/);
      assert.match(grantNotice, /来源回执确认前只显示为已提交/);
      assert.equal(grantNotice.includes('已允许本次'), false, 'the UI must not claim source success before a receipt');
      assert.equal(grantNotice.includes('已允许一次'), false, 'the UI must not claim the source allowed the request before a receipt');
      assert.match(grantNotice, /界面未能刷新/, 'reload failure is reported separately from the successful outcomes');
      assert.equal(grantNotice.includes('未确认'), false, 'a reload failure must not replace the successful grant or approval outcome');
      const frame1 = loadFrame(fp);
      assert.equal(frame1.autonomy?.level, 3);
      assert.equal(frame1.autonomy?.evidence?.note, 'keep my note', 'quick-grant preserves the autonomy note');
      assert.equal(frame1.autonomy?.actionGrants?.length, 1);
      assert.deepEqual(frame1.autonomy?.actionGrants?.[0]?.toolNames, ['bash']);
      assert.equal(frame1.autonomy?.actionGrants?.[0]?.verb, 'allow_once');
      assert.equal(broker.has('quick-dom'), false, 'this pending approval was allowed once even though the reload failed');
      await ev('window.fetch=window.__origFetch2; window.__origFetch2=null; true');
      await ev('load(true); true');
      await domWait(ev, 'window.__hozoLoadBusy === false && !document.querySelector("#todayList .card [data-quick-grant=bash]")', 'reload after successful approval', 15000);
      const resAfter: any = await (await fetch(ui.url + 'api/autonomy')).json();
      assert.equal(resAfter.capabilityStatus.find((x: any) => x.id === 'bounded_act')?.granted, true);

      await ev('notice(""); setView("settings"); setSettingsTab("autonomy"); true');
      await domWait(ev, '!!document.querySelector("#autonomy [data-revoke-grant]")', 'grant row with expiry and revoke');
      const grantRow = await ev('(() => { var b=document.querySelector("#autonomy [data-revoke-grant]"); var r=b.closest(".autonomy-row"); return { text:r.innerText, label:b.textContent, n:document.querySelectorAll("#autonomy [data-revoke-grant]").length }; })()');
      assert.match(grantRow.text, /动作 dsh\.approval \/ allow_once/);
      assert.match(grantRow.text, /工具 bash/);
      assert.match(grantRow.text, /到期 \d{4}-\d{2}-\d{2}T\d{2}:\d{2}/);
      assert.equal(grantRow.label, '撤销');
      assert.equal(grantRow.n, 1);

      await ev('window.__origFetch3=window.fetch; window.fetch=function(u,o){ if(String(u).indexOf("/api/status")>=0) return Promise.reject(new Error("status down")); return window.__origFetch3(u,o); }; window.confirm=function(){return true}; document.querySelector("#autonomy [data-revoke-grant]").click(); true');
      await domWait(ev, '!!document.getElementById("notice") && !document.getElementById("notice").hidden && document.getElementById("notice").innerText.indexOf("逐项动作授权已更新") >= 0', 'revoke notice despite reload failure', 15000);
      const revokedNotice = await ev('document.getElementById("notice").innerText');
      assert.match(revokedNotice, /逐项动作授权已更新/);
      assert.match(revokedNotice, /界面未能刷新/, 'reload failure is reported separately from the completed revoke');
      assert.equal(revokedNotice.includes('无法更新自主设置'), false, 'reload failure must not be reported as a revoke failure');
      const frame2 = loadFrame(fp);
      assert.equal(frame2.autonomy?.actionGrants?.length, 0, 'per-grant revoke removed the grant');
      assert.equal(frame2.autonomy?.evidence?.note, 'keep my note', 'per-grant revoke preserves the autonomy note');
      const resRevoked: any = await (await fetch(ui.url + 'api/autonomy')).json();
      assert.equal(resRevoked.capabilityStatus.find((x: any) => x.id === 'bounded_act')?.granted, false);
      await ev('window.fetch=window.__origFetch3; window.__origFetch3=null; true');
      await ev('load(true); true');
      await domWait(ev, 'document.querySelectorAll("#autonomy [data-revoke-grant]").length === 0 && window.__hozoLoadBusy === false', 'reload after revoke', 15000);

      const req2: AttentionRequest = { id: 'quick-dom-2', source: 'dsh', summary: 'Second approval', class: 'decide', priority: 2, sourceRef: { toolName: 'edit' } };
      ledger.append({ kind: 'request_received', at: new Date().toISOString(), request: req2 });
      appendTestAllocation(ledger, req2, { requestIds: ['quick-dom-2'], revision: 1, form: 'now', decidedAt: new Date().toISOString() });
      broker.open('quick-dom-2');
      const grant2Res = await fetch(ui.url + 'api/autonomy/quick-grant', { method: 'POST', headers: uiHeaders, body: JSON.stringify({ capability: 'dsh.approval', toolName: 'edit', requestId: 'quick-dom-2' }) });
      assert.equal(grant2Res.status, 200);
      await ev('load(true); true');
      await domWait(ev, 'document.querySelectorAll("#autonomy [data-revoke-grant]").length === 1 && window.__hozoLoadBusy === false', 'reloaded grant for revoke all', 15000);
      await ev('notice(""); window.__origFetch4=window.fetch; window.fetch=function(u,o){ if(String(u).indexOf("/api/status")>=0) return Promise.reject(new Error("status down")); return window.__origFetch4(u,o); }; window.confirm=function(){return true}; var rbuttons=Array.from(document.querySelectorAll("#autonomy button")); var rbtn=rbuttons.find(function(b){return b.textContent.indexOf("撤销逐项授权")>=0}); if(rbtn)rbtn.click(); true');
      await domWait(ev, '!!document.getElementById("notice") && !document.getElementById("notice").hidden && document.getElementById("notice").innerText.indexOf("逐项动作授权已更新") >= 0', 'revoke all notice despite reload failure', 15000);
      const allNotice = await ev('document.getElementById("notice").innerText');
      assert.match(allNotice, /逐项动作授权已更新/);
      assert.match(allNotice, /界面未能刷新/);
      const frame3 = loadFrame(fp);
      assert.equal(frame3.autonomy?.actionGrants?.length, 0, 'revoke all cleared the remaining grant');
      assert.equal(frame3.autonomy?.evidence?.note, 'keep my note', 'revoke all preserves the autonomy note');
      await ev('window.fetch=window.__origFetch4; window.__origFetch4=null; true');
      await ev('load(true); true');
      await domWait(ev, 'document.querySelectorAll("#autonomy [data-revoke-grant]").length === 0 && window.__hozoLoadBusy === false', 'reload after revoke all', 15000);
      const busyReload = await ev('(async function(){ var __f=window.fetch; window.fetch=function(u,o){ if(String(u).indexOf("/api/status")>=0) return Promise.reject(new Error("status down")); return __f(u,o); }; var p1=load(true); p1.catch(function(){}); var ok=await uiSafeReload(); window.fetch=__f; try{await load(true)}catch(e){} return ok; })()');
      assert.equal(busyReload, false, 'uiSafeReload waits for a busy load and reports the failing refresh');

      const req3: AttentionRequest = { id: 'quick-dom-3', source: 'dsh', summary: 'Third approval', class: 'decide', priority: 2, sourceRef: { toolName: 'bash' } };
      ledger.append({ kind: 'request_received', at: '2026-12-16T00:00:00Z', request: req3 });
      appendTestAllocation(ledger, req3, { requestIds: ['quick-dom-3'], revision: 1, form: 'now', decidedAt: '2026-12-16T00:00:01Z' });
      broker.open('quick-dom-3');
      await ev('notice(""); setView("today"); load(true); true');
      await domWait(ev, '!!document.querySelector("#todayList .card [data-quick-grant=bash]") && window.__hozoLoadBusy === false', 'third pending approval shown', 15000);
      await ev('window.confirm=function(){return true}; document.querySelector("#todayList .card [data-quick-grant=bash]").click(); true');
      await domWait(ev, '!!document.getElementById("notice") && !document.getElementById("notice").hidden && document.getElementById("notice").innerText.indexOf("已提交本次「允许一次」") >= 0', 'new grant success notice', 15000);
      const finalNotice = await ev('document.getElementById("notice").innerText');
      assert.match(finalNotice, /来源回执确认前只显示为已提交/);
      assert.equal(finalNotice.includes('已允许本次'), false, 'new grant success notice must not claim source success before a receipt');
      assert.equal(finalNotice.includes('已允许一次'), false, 'new grant success notice must not claim the source allowed the request before a receipt');
      const frame4 = loadFrame(fp);
      assert.equal(frame4.autonomy?.actionGrants?.length, 1);
      assert.equal(frame4.autonomy?.evidence?.note, 'keep my note');
      assert.equal(broker.has('quick-dom-3'), false, 'the third approval was submitted once');

      await ev('notice(""); setView("settings"); setSettingsTab("autonomy"); true');
      await domWait(ev, '!!document.querySelector("#autonomy [data-revoke-grant]")', 'grant row after new-grant success', 15000);
      await ev('window.__origFetch5=window.fetch; window.fetch=function(u,o){ if(String(u).indexOf("/api/status")>=0) return Promise.resolve({ok:false,status:400,json:function(){return Promise.resolve({error:"status json failure"})}}); return window.__origFetch5(u,o); }; window.confirm=function(){return true}; document.querySelector("#autonomy [data-revoke-grant]").click(); true');
      await domWait(ev, '!!document.getElementById("notice") && !document.getElementById("notice").hidden && document.getElementById("notice").innerText.indexOf("逐项动作授权已更新") >= 0', 'revoke notice for non-OK status JSON', 15000);
      const jsonFailNotice = await ev('document.getElementById("notice").innerText');
      assert.match(jsonFailNotice, /界面未能刷新/, 'a non-OK JSON status response is reported as a reload failure');
      assert.equal(jsonFailNotice.includes('无法更新自主设置'), false, 'a failed refresh is not a failed revoke');
      assert.equal(loadFrame(fp).autonomy?.actionGrants?.length, 0);
      await ev('window.fetch=window.__origFetch5; window.__origFetch5=null; true');
      await ev('load(true); true');
      await domWait(ev, 'window.__hozoLoadBusy === false', 'reload after status-JSON-failure revoke', 15000);
      const req4: AttentionRequest = { id: 'quick-dom-4', source: 'dsh', summary: 'Fourth approval', class: 'decide', priority: 2, sourceRef: { toolName: 'write' } };
      ledger.append({ kind: 'request_received', at: '2026-12-16T00:00:00Z', request: req4 });
      appendTestAllocation(ledger, req4, { requestIds: ['quick-dom-4'], revision: 1, form: 'now', decidedAt: '2026-12-16T00:00:01Z' });
      broker.open('quick-dom-4');
      const grant4Res = await fetch(ui.url + 'api/autonomy/quick-grant', { method: 'POST', headers: uiHeaders, body: JSON.stringify({ capability: 'dsh.approval', toolName: 'write', requestId: 'quick-dom-4' }) });
      assert.equal(grant4Res.status, 200);
      await ev('load(true); true');
      await domWait(ev, 'document.querySelectorAll("#autonomy [data-revoke-grant]").length === 1 && window.__hozoLoadBusy === false', 'grant row for autonomy-read failure control', 15000);
      await ev('window.__origFetch6=window.fetch; window.fetch=function(u,o){ var m=String((o&&o.method)||"GET").toUpperCase(); if(String(u).indexOf("/api/autonomy")>=0 && m==="GET") return Promise.resolve({ok:false,status:500,json:function(){return Promise.resolve({error:"autonomy json failure"})}}); return window.__origFetch6(u,o); }; window.confirm=function(){return true}; document.querySelector("#autonomy [data-revoke-grant]").click(); true');
      await domWait(ev, '!!document.getElementById("notice") && !document.getElementById("notice").hidden && document.getElementById("notice").innerText.indexOf("逐项动作授权已更新") >= 0', 'revoke notice for autonomy read failure', 15000);
      const autonomyFailNotice = await ev('document.getElementById("notice").innerText');
      assert.match(autonomyFailNotice, /界面未能刷新/, 'an autonomy read failure is reported as a reload failure');
      assert.equal(autonomyFailNotice.includes('无法更新自主设置'), false, 'a failed refresh is not a failed revoke');
      const frame5 = loadFrame(fp);
      assert.equal(frame5.autonomy?.actionGrants?.length, 0);
      assert.equal(frame5.autonomy?.evidence?.note, 'keep my note');
      await ev('window.fetch=window.__origFetch6; window.__origFetch6=null; true');
      await ev('load(true); true');
      await domWait(ev, 'window.__hozoLoadBusy === false', 'reload after autonomy-read-failure revoke', 15000);
    });
  } finally {
    await ui.close();
    try { broker.cancel('quick-dom'); broker.cancel('quick-dom-nodeliver'); broker.cancel('quick-dom-reject'); broker.cancel('quick-dom-2'); broker.cancel('quick-dom-3'); broker.cancel('quick-dom-4'); } catch {}
    if (prevConfig === undefined) delete process.env.HOZO_CONFIG; else process.env.HOZO_CONFIG = prevConfig;
    if (prevDir === undefined) delete process.env.HOZO_ATTENTION_DIR; else process.env.HOZO_ATTENTION_DIR = prevDir;
    invalidateModelStatusCache();
  }
});

test('E4 real browser DOM renders readable meta, learning usage, autonomy and unavailable state', { skip: domChrome ? false : 'Chrome/Edge not installed' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-ui-realdom-'));
  const fp = join(dir, 'frame.md');
  writeFrame(fp, { goal: 'g', doneWhen: 'd', never: [] });
  const rawFrame = readFileSync(fp, 'utf8');
  const fm = rawFrame.match(/```yaml\n([\s\S]*?)\n```/);
  assert.ok(fm);
  const fdoc = parseDocument(fm![1]);
  fdoc.set('windows', [{ id: 'always', start: '00:00', end: '23:59', depth: 'deep', days: ['all'] }]);
  writeFileSync(fp, rawFrame.replace(fm![0], '```yaml\n' + fdoc.toString() + '```'));
  const sourcesPath = join(dir, 'sources.yaml');
  writeFileSync(sourcesPath, 'version: 1\nsources:\n  agentos:\n    enabled: true\n    consentAt: null\n    mode: read_only\n    paths: []\n');
  const ledger = new Ledger(join(dir, 'l.jsonl'));
  const focusReq: AttentionRequest = { id: 'focus-e4', source: 'dsh', summary: 'E4 pulled focus item', class: 'decide', priority: 2 };
  ledger.append({ kind: 'request_received', at: 't', request: focusReq });
  appendTestAllocation(ledger, focusReq, { requestIds: ['focus-e4'], revision: 1, form: 'now', decidedAt: '2026-12-13T00:00:00Z' });
  appendTestAllocation(ledger, focusReq, { requestIds: ['focus-e4'], revision: 2, form: 'now', pulledNow: true, decidedAt: '2026-12-13T00:00:01Z' });
  const useReq: AttentionRequest = { id: 'lv-use', source: 'lv-src', summary: 'E4 learning use', class: 'decide', priority: 2 };
  ledger.append({ kind: 'request_received', at: '2026-12-13T00:00:00Z', request: useReq });
  ledger.append({ kind: 'learning_applied', at: '2026-12-13T00:00:10Z', optimizationId: 'opt-e4-dom', proposalId: 'proposal:dom', target: 'cutJ', cutType: 'should_not_show', source: 'lv-src', expiresAt: '2030-01-01T00:00:00.000Z' });
  appendTestAllocation(ledger, useReq, { requestIds: ['lv-use'], revision: 1, form: 'batch', visibility: 'surfaced', learningOptimizationId: 'opt-e4-dom', decidedAt: '2026-12-13T00:01:00Z' });
  appendTestAllocation(ledger, useReq, { requestIds: ['lv-use'], revision: 2, form: 'batch', visibility: 'surfaced', pulledNow: true, decidedAt: '2026-12-13T00:02:00Z' });
  const agoReq: AttentionRequest = { id: 'agentos:d1:interrupted', source: 'agentos', summary: 'Resume interrupted dispatch d1', class: 'decide', priority: 2, sourceRef: { dispatchId: 'd1', status: 'interrupted' } };
  ledger.append({ kind: 'request_received', at: 't', request: agoReq });
  appendTestAllocation(ledger, agoReq, { requestIds: [agoReq.id], disposition: 'accept', form: 'now', visibility: 'surfaced' });
  const prevConfig = process.env.HOZO_CONFIG;
  const readyCfg = join(dir, 'ready-config.json');
  writeFileSync(readyCfg, JSON.stringify({ model: { provider: 'deepseek', name: 'deepseek-flash', apiKey: 'sk-test-ready' } }));
  process.env.HOZO_CONFIG = readyCfg;
  const ui = await startUiServer({ port: 0, ledgerPath: ledger.filePath, framePath: fp, sourcesPath, workspace: join(dir, 'ws'), token: 'dom-token' });
  try {
    await withRealDom(ui.url, async (ev) => {
      await domWait(ev, "!!(document.querySelector('#focusTitle') && document.querySelector('#learningUsage') && document.querySelector('#learningUsage').innerText.indexOf('opt-e4-dom') >= 0 && document.querySelector('#autonomy') && document.querySelector('#autonomy').innerText.indexOf('级别') >= 0)", 'initial render');
      const info = await ev("(() => { const meta = document.querySelector('#todayList .card .meta'); const warn = document.querySelector('#channelWarnings'); return { meta: meta ? meta.textContent : '', focus: (document.querySelector('#focusTitle') || {}).textContent || '', pendingMetric: (document.querySelector('#metrics') || {}).textContent || '', learning: (document.querySelector('#learningUsage') || { innerText: '' }).innerText, learningButtons: Array.from(document.querySelectorAll('#learningUsage button')).map(b => b.textContent), autonomy: (document.querySelector('#autonomy') || { innerText: '' }).innerText, warning: warn ? warn.innerText : '', warningCount: document.querySelectorAll('.channel-unavailable').length, undoButtons: Array.from(document.querySelectorAll('#todayList .card .actions button')).filter(b => b.textContent.indexOf('撤销拉取') >= 0).length }; })()");
      assert.match(info.meta, /来源 DSH/);
      assert.match(info.meta, /类型 决定/);
      assert.match(info.meta, /优先级 2/);
      assert.match(info.meta, /接受/);
      assert.match(info.meta, /现在/);
      assert.match(info.meta, /年龄 \d+[hm]/, 'focus meta includes age');
      assert.equal(/source|decide|p2|accept|defer/.test(String(info.meta).toLowerCase()), false, 'main card meta has no raw internal tokens: ' + info.meta);
      assert.match(info.focus, /接下来 · 3/);
      assert.match(info.pendingMetric, /当前窗 3/);
      assert.equal(info.pendingMetric.includes('Hozo 已办'), false, 'top metrics no longer show a Hozo handled count');
      assert.match(info.learning, /opt-e4-dom/);
      assert.match(info.learning, /使用 1 次/);
      assert.match(info.learning, /到期/);
      assert.match(info.learning, /2030-01-01/);
      assert.match(info.learning, /反证/);
      assert.ok(info.learningButtons.includes('Verify'), 'Verify button visible without transient input');
      assert.ok(info.learningButtons.includes('撤销授权'), 'Revoke button visible');
      assert.match(info.autonomy, /级别 0/);
      assert.match(info.warning, /没有公开的决策回写接口/);
      const agoCard = await ev("(() => { const c = Array.from(document.querySelectorAll('#todayList .card')).find(x => x.querySelector('.card-title') && x.querySelector('.card-title').textContent.indexOf('Resume interrupted dispatch d1') >= 0); return c ? { text: c.innerText, buttons: Array.from(c.querySelectorAll('button')).map(b => b.innerText.trim()) } : null; })()");
      assert.ok(agoCard, 'read-only AgentOS card is visible');
      assert.equal(agoCard.buttons.some((t: string) => /恢复|终止/.test(t)), false, 'no fake resume/terminate buttons for AgentOS');
      assert.match(agoCard.text, /AgentOS 决策通道不可用/);
      assert.match(agoCard.text, /飞书/);
      assert.ok(info.warningCount >= 2, 'unavailable note visible in page plus a second host');
      assert.ok(info.undoButtons >= 2, 'pulledNow focus cards expose Undo pull');

      await ev("window.confirm=()=>true; var s=document.querySelector('#autonomyLevel'); s.value='1'; document.querySelector('#autonomySave').click();");
      await domWait(ev, "!!document.querySelector('#autonomy .brief-frame') && document.querySelector('#autonomy .brief-frame').textContent.indexOf('级别 1') >= 0 && !!document.querySelector('#autonomyRevoke')", 'autonomy level 1 grant');
      const afterGrant = await (await fetch(ui.url + 'api/autonomy')).json() as any;
      assert.equal(afterGrant.level, 1, 'semantic autonomy form grants through /api/autonomy');
      await ev("document.querySelector('#autonomyRevoke').click();");
      await domWait(ev, "!!document.querySelector('#autonomy .brief-frame') && document.querySelector('#autonomy .brief-frame').textContent.indexOf('级别 0') >= 0 && !document.querySelector('#autonomyRevoke')", 'autonomy revoke');
      const afterRevoke = await (await fetch(ui.url + 'api/autonomy')).json() as any;
      assert.equal(afterRevoke.level, 0, 'semantic autonomy revoke downgrades through /api/autonomy');

      await ev("(() => { var c = Array.from(document.querySelectorAll('#todayList .card')).find(c => c.querySelector('.card-title') && c.querySelector('.card-title').textContent.indexOf('E4 pulled focus item') >= 0); if (!c) throw new Error('pulled focus card missing'); var b = Array.from(c.querySelectorAll('.actions button')).find(b => b.textContent.indexOf('撤销拉取') >= 0); if (!b) throw new Error('undo button missing'); b.click(); return true; })()");
      await domWait(ev, "!Array.from(document.querySelectorAll('#todayList .card')).some(c => c.querySelector('.card-title') && c.querySelector('.card-title').textContent.indexOf('E4 pulled focus item') >= 0 && Array.from(c.querySelectorAll('.actions button')).some(b => b.textContent.indexOf('撤销拉取') >= 0))", 'focus-card undo pull removes the button');
      const afterUndo = await (await fetch(ui.url + 'api/inbox')).json() as any;
      const undone = [...(afterUndo.items || []), ...(afterUndo.scheduled || [])].find((x: any) => x.id === 'focus-e4');
      assert.ok(undone ? undone.allocation.pulledNow !== true : true, 'Undo pull restored the previous allocation');

      // N6: other-window headings and pendingBreakdown follow the language toggle (i18n).
      await ev("localStorage.setItem('hozo-lang','en'); applyLang(); true");
      const enN6 = await ev("({ breakdown: (document.getElementById('pendingBreakdown')||{}).innerText||'', upcoming: (document.getElementById('upcomingTitle')||{}).innerText||'', deferred: (document.getElementById('deferredTitle')||{}).innerText||'', missed: (document.getElementById('missedTitle')||{}).innerText||'', digest: (document.getElementById('digestTitle')||{}).innerText||'', anomaly: (document.getElementById('anomalyTitle')||{}).innerText||'', closed: (document.getElementById('closedTitle')||{}).innerText||'' })");
      assert.match(enN6.breakdown, /Other windows: Pending/);
      assert.match(enN6.breakdown, /Scheduled/);
      assert.match(enN6.breakdown, /Deferred/);
      assert.match(enN6.breakdown, /Expired/);
      assert.match(enN6.breakdown, /Nothing to handle/);
      assert.match(enN6.breakdown, /No attention needed/);
      assert.match(enN6.breakdown, /Anomaly records/);
      assert.match(enN6.breakdown, /Closed/);
      assert.match(enN6.upcoming, /Scheduled/);
      assert.match(enN6.deferred, /Deferred/);
      assert.match(enN6.missed, /Expired/);
      assert.match(enN6.digest, /No attention needed/);
      assert.match(enN6.anomaly, /Anomaly records/);
      assert.match(enN6.closed, /Closed/);
      await ev("localStorage.setItem('hozo-lang','zh'); applyLang(); true");
      const zhN6 = await ev("({ breakdown: (document.getElementById('pendingBreakdown')||{}).innerText||'' })");
      assert.match(zhN6.breakdown, /其他窗：待处理/);
      assert.match(zhN6.breakdown, /已排期/);
      assert.match(zhN6.breakdown, /已延后/);
      assert.match(zhN6.breakdown, /已过期/);
      assert.match(zhN6.breakdown, /无需关注/);
      assert.match(zhN6.breakdown, /异常记录/);
      assert.match(zhN6.breakdown, /已结束/);
    });
  } finally { await ui.close(); if (prevConfig === undefined) delete process.env.HOZO_CONFIG; else process.env.HOZO_CONFIG = prevConfig; }
});

test('E4 gallery gaps: urgent prefs load/save, truthful Up next count, learning labels and expiry', { skip: domChrome ? false : 'Chrome/Edge not installed' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-ui-gallery-gaps-'));
  const fp = join(dir, 'frame.md');
  writeFrame(fp, { goal: 'g', doneWhen: 'd', never: [] });
  const rawFrame = readFileSync(fp, 'utf8');
  const fm = rawFrame.match(/```yaml\n([\s\S]*?)\n```/);
  assert.ok(fm);
  const fdoc = parseDocument(fm![1]);
  fdoc.set('windows', [{ id: 'always', start: '00:00', end: '23:59', depth: 'deep', days: ['all'] }]);
  writeFileSync(fp, rawFrame.replace(fm![0], '```yaml\n' + fdoc.toString() + '```'));
  const ledger = new Ledger(join(dir, 'l.jsonl'));
  const broker = new DshApprovalBroker();
  const leases: Array<{ cancel: () => void }> = [];
  for (let i = 0; i < 5; i++) {
    const req: AttentionRequest = { id: 'gap-normal-' + i, source: 'test', summary: 'normal focus ' + i, class: 'decide', priority: 2 };
    ledger.append({ kind: 'request_received', at: 't', request: req });
    appendTestAllocation(ledger, req, { requestIds: [req.id], revision: 1, form: 'now', visibility: 'surfaced', decidedAt: '2026-12-13T00:00:0' + i + 'Z' });
  }
  for (let i = 0; i < 4; i++) {
    const req: AttentionRequest = { id: 'gap-pending-' + i, source: 'dsh', summary: 'pending focus ' + i, class: 'decide', priority: 2 };
    ledger.append({ kind: 'request_received', at: 't', request: req });
    appendTestAllocation(ledger, req, { requestIds: [req.id], revision: 1, form: 'now', visibility: 'surfaced', decidedAt: '2026-12-13T00:00:1' + i + 'Z' });
    const lease = broker.open(req.id, 'dsh.approval');
    assert.ok(lease, 'broker pending lease for ' + req.id);
    leases.push(lease!);
  }
  ledger.append({ kind: 'learning_applied', at: '2026-12-13T00:00:20Z', optimizationId: 'opt-gap-window', proposalId: 'proposal:window:wrong_time::lv-src', target: 'window', source: 'lv-src', expiresAt: '2099-01-01T00:00:00.000Z' });
  ledger.append({ kind: 'learning_applied', at: '2026-12-13T00:00:21Z', optimizationId: 'opt-gap-expired', proposalId: 'proposal:cutJ:should_show::lv-src', target: 'cutJ', cutType: 'should_show', source: 'lv-src', expiresAt: '2020-01-01T00:00:00.000Z' });
  ledger.append({ kind: 'learning_applied', at: '2026-12-13T00:00:22Z', optimizationId: 'opt-gap-no-expiry', proposalId: 'proposal:window:other::lv-src', target: 'window', source: 'lv-src' });
  const ui = await startUiServer({ port: 0, ledgerPath: ledger.filePath, framePath: fp, workspace: join(dir, 'ws'), token: 'gap-token', dshApprovalBroker: broker });
  const api = (path: string) => fetch(ui.url + path).then(r => r.json()) as Promise<any>;
  const setPrefs = (body: any) => fetch(ui.url + 'api/urgent-prefs', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': 'gap-token' }, body: JSON.stringify(body) });
  async function waitForPrefs(check: (p: any) => boolean, what: string): Promise<any> {
    const deadline = Date.now() + 10000;
    for (;;) {
      const p = await api('api/urgent-prefs');
      if (check(p)) return p;
      if (Date.now() > deadline) throw new Error('timeout waiting for urgent prefs: ' + what + ' got ' + JSON.stringify(p));
      await new Promise(r => setTimeout(r, 100));
    }
  }
  try {
    const defaults = await api('api/urgent-prefs');
    assert.deepEqual(defaults, { enabled: true, granularity: 'count' }, 'fresh UI prefs default to urgent enabled=true / count');
    await withRealDom(ui.url, async (ev) => {
      await domWait(ev, "!!(document.querySelector('#focusTitle') && document.querySelector('#focusTitle').textContent.indexOf('/') >= 0 && document.querySelectorAll('#todayList .card').length === 4 && document.querySelector('#learningUsage') && document.querySelector('#learningUsage').innerText.indexOf('opt-gap-expired') >= 0 && document.getElementById('urgentEnabled').checked === true)", 'gallery gaps initial render', 15000);
      const initial = await ev("(() => { const rows = Array.from(document.querySelectorAll('#learningUsage .learning-row')).map(r => r.innerText); const c = document.getElementById('urgentEnabled'), g = document.getElementById('urgentGranularity'); return { focus: document.querySelector('#focusTitle').textContent, focusTitle: document.querySelector('#focusTitle').title, cards: document.querySelectorAll('#todayList .card').length, pendingButtons: Array.from(document.querySelectorAll('#todayList .card .actions button')).filter(b => b.textContent === '允许一次').length, learning: document.querySelector('#learningUsage').innerText, rows, checked: c.checked, granularity: g.value, hasCheckboxHandler: typeof c.onchange === 'function', hasGranularityHandler: typeof g.onchange === 'function' }; })()");
      assert.match(initial.focus, /接下来 · 已显示 4 \/ 共 9/, 'Up next label reports displayed and total counts: ' + initial.focus);
      assert.equal(initial.cards, 4, 'only pending cards render when pending count exhausts the display cap');
      assert.equal(initial.pendingButtons, 4, 'all four pending decisions render with their action buttons');
      assert.match(initial.focusTitle, /4 \/ 共 9/, 'tooltip explains the display cap');
      assert.equal(initial.checked, true, 'urgent enabled checkbox loads API default true from status.urgentNotifications');
      assert.equal(initial.granularity, 'count');
      assert.equal(initial.hasCheckboxHandler, true);
      assert.equal(initial.hasGranularityHandler, true);
      assert.equal(initial.learning.includes('未标注'), false, 'no unlabeled learning usage type: ' + initial.learning);
      const winRow = initial.rows.find((r: string) => r.includes('opt-gap-window')) || '';
      assert.match(winRow, /目标：窗口/);
      assert.match(winRow, /类型：时机不合适/, 'window hypothesis type derives from real use data (proposalId), not 未标注');
      assert.match(winRow, /生效中/);
      const expRow = initial.rows.find((r: string) => r.includes('opt-gap-expired')) || '';
      assert.match(expRow, /已过期/, 'expired hypothesis reports 已过期, not 生效中');
      assert.equal(/生效中/.test(expRow), false, 'expired hypothesis must not claim to be active');
      const noExpiryRow = initial.rows.find((r: string) => r.includes('opt-gap-no-expiry')) || '';
      assert.match(noExpiryRow, /未设到期/, 'legacy hypothesis without expiresAt does not claim to be active');
      assert.equal(/生效中|已过期/.test(noExpiryRow), false);
      const usageButtons = await ev("Array.from(document.querySelectorAll('#learningUsage .learning-row button')).map(b => b.textContent)") as string[];
      assert.ok(usageButtons.includes('Verify'), 'expired manual verify input keeps its Verify button');

      await ev("(() => { const c = document.getElementById('urgentEnabled'); c.checked = false; c.dispatchEvent(new Event('change', { bubbles: true })); return true; })()");
      await waitForPrefs(p => p.enabled === false && p.granularity === 'count', 'enabled=false persisted');
      await domWait(ev, "document.getElementById('urgentEnabled').checked === false && typeof document.getElementById('urgentEnabled').onchange === 'function'", 'checkbox stays false after reload from server');
      await ev("(() => { const g = document.getElementById('urgentGranularity'); g.value = 'detail'; g.dispatchEvent(new Event('change', { bubbles: true })); return true; })()");
      await waitForPrefs(p => p.enabled === false && p.granularity === 'detail', 'granularity=detail persisted');
      await domWait(ev, "document.getElementById('urgentGranularity').value === 'detail'", 'granularity stays detail after reload from server');
      await ev("setTimeout(function(){ location.reload(); }, 0); true").catch(() => {});
      const deadline = Date.now() + 15000;
      let reloaded: any = null;
      while (Date.now() < deadline) {
        try {
          const state = await ev("(document.readyState === 'complete' && document.getElementById('urgentEnabled') && document.querySelector('#focusTitle').textContent.indexOf(' / ') >= 0) ? { checked: document.getElementById('urgentEnabled').checked, granularity: document.getElementById('urgentGranularity').value, handler: typeof document.getElementById('urgentEnabled').onchange } : null");
          if (state) { reloaded = state; break; }
        } catch {}
        await new Promise(r => setTimeout(r, 100));
      }
      assert.ok(reloaded, 'full page reload rehydrates urgent prefs');
      assert.equal(reloaded.checked, false, 'after full reload, urgent enabled remains false');
      assert.equal(reloaded.granularity, 'detail', 'after full reload, urgency granularity remains detail');
      assert.equal(reloaded.handler, 'function', 'urgent change handler still wired after full reload');
    });
  } finally {
    for (const l of leases) { try { l.cancel(); } catch {} }
    try { await setPrefs({ enabled: true, granularity: 'count' }); } catch {}
    await ui.close();
  }
});


test('E4 Settings UX: grouped pages, Hozo copy, Model stage explanations and collapsible advanced frame JSON', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-settings-ux-'));
  const previous = process.env.HOZO_ATTENTION_DIR;
  const previousConfig = process.env.HOZO_CONFIG;
  process.env.HOZO_ATTENTION_DIR = dir;
  const fixtureConfig = join(dir, 'hozo.config.json');
  writeFileSync(fixtureConfig, JSON.stringify({ version: '1.0', model: { provider: 'deepseek', name: 'deepseek-flash', apiKey: '' } }));
  process.env.HOZO_CONFIG = fixtureConfig;
  const fp = join(dir, 'frame.md');
  writeFrame(fp, { goal: '旧目标', doneWhen: '旧判据', never: ['群聊噪音'] });
  const raw = readFileSync(fp, 'utf8');
  const fm = raw.match(/```yaml\n([\s\S]*?)\n```/);
  assert.ok(fm);
  const doc = parseDocument(fm![1]);
  doc.set('windows', [{ id: 'always', start: '00:00', end: '23:59', depth: 'deep', days: ['all'] }]);
  writeFileSync(fp, raw.replace(fm![0], '```yaml\n' + doc.toString() + '```'));
  const ledger = new Ledger(join(dir, 'l.jsonl'));
  const ui = await startUiServer({ port: 0, ledgerPath: ledger.filePath, framePath: fp, workspace: join(dir, 'ws'), token: 'settings-ux-token' });
  try {
    const html = await (await fetch(ui.url)).text();
    assert.equal(html.includes('让 A_attn 起草'), false, 'old internal draft button copy is gone');
    assert.equal(html.includes('Draft with A_attn'), false, 'old internal draft button copy is gone in EN too');
    assert.equal(html.includes('Draft with Hozo'), true, 'the public draft button uses Hozo branding');
    for (const pair of [
      '["Draft with Hozo","让 Hozo 起草"]',
      '["Autonomy","自主"]',
      '["Accent color","强调色"]',
      '["Urgent notifications","紧急通知"]',
      '["Save judge","保存判断"]',
      '["Test saved judge","测试已保存判断"]',
      '["Save prepare","保存预备"]',
      '["Test saved prepare","测试已保存预备"]',
      '["Protect existing keys","保护现有密钥"]',
      '["Prepare","预备"]',
    ]) assert.ok(html.includes(pair), 'i18n pairing present: ' + pair);
    assert.ok(html.includes('逐条判断进来的请求：值不值得占用注意力'), 'Judge purpose explanation exists');
    assert.ok(html.includes('在交付前把请求预备成可决策的草稿'), 'Prepare purpose explanation exists');
    assert.ok(html.includes('Advanced contract') && html.includes('frameAdvanced'), 'advanced contract is a named collapsible block');
    assert.ok(html.includes('plain text or Markdown is parsed into JSON by the configured judge/prepare model'), 'helper copy says plain text/markdown is parsed by the configured model');
    assert.match(html, /\.settings-group\{/);
    assert.match(html, /\.set-row\{display:grid/);
    assert.match(html, /aria-current="page"/, 'settings tabs carry aria-current in the active state');

    await withRealDom(ui.url, async (ev) => {
      await domWait(ev, "document.readyState === 'complete' && !!document.querySelector('#brief .brief-frame') && document.querySelectorAll('#tabs button').length === 4", 'initial render', 15000);
      await ev("document.querySelector('#tabs button[data-view=settings]').click(); document.querySelector('#settingsTabs button[data-settings=frame]').click(); true");
      await domWait(ev, "!document.querySelector('[data-sec=frame]').hidden && !!document.getElementById('frameGoal')", 'frame settings shown');

      const frameView = await ev(`(() => {
        const f = document.getElementById('frameForm');
        const adv = document.getElementById('frameAdvanced');
        return {
          subtabs: Array.from(document.querySelectorAll('#settingsTabs button')).map(b => b.innerText),
          active: (document.querySelector('#settingsTabs button[aria-current=page]') || {}).innerText || null,
          intro: (document.getElementById('frameIntro') || {}).innerText || '',
          groups: Array.from(f.querySelectorAll('.settings-group-head h3')).map(h => h.innerText),
          textareas: Array.from(f.querySelectorAll('textarea')).map(t => t.id),
          goal: document.getElementById('frameGoal').value,
          detailsTag: adv ? adv.tagName : null,
          open: adv ? adv.open : null,
          summary: adv ? adv.querySelector('summary').innerText : null,
          actions: Array.from(f.querySelectorAll('.settings-actions button')).map(b => b.innerText),
          hint: (f.querySelector('.action-hint') || {}).innerText || '',
          advancedHelp: (document.getElementById('frameAdvancedHelp') || {}).textContent || '',
          advancedLabel: document.getElementById('frameAdvancedJson') ? document.getElementById('frameAdvancedJson').getAttribute('aria-label') : '',
          text: f.innerText,
          pagePanels: Array.from(document.querySelectorAll('#view-settings>section.settings-page')).map(s => s.getAttribute('data-sec')),
          generalPanels: document.querySelectorAll('#view-settings [data-sec=general]').length,
          domainHidden: document.getElementById('domainGroup').hidden,
        };
      })()`);
      assert.deepEqual(frameView.subtabs, ['帧', '来源', '连接', '自主', '模型', '通用'], 'settings subtabs are localized (Autonomy included)');
      assert.equal(frameView.active, '帧');
      assert.match(frameView.intro, /帧是人的契约/, 'frame intro remains a human contract');
      assert.deepEqual(frameView.groups, ['目标与完成判据', '不被打扰的边界'], 'frame fields are grouped instead of one raw stack');
      assert.deepEqual(frameView.textareas, ['frameGoal', 'frameDoneWhen', 'frameNever', 'frameOutOfScope', 'frameAdvancedJson']);
      assert.equal(frameView.goal, '旧目标');
      assert.equal(frameView.detailsTag, 'DETAILS', 'advanced JSON sits in a collapsible details block');
      assert.equal(frameView.open, false, 'advanced JSON is collapsed by default');
      assert.match(frameView.summary, /高级契约/);
      assert.equal(frameView.summary.includes('JSON'), false, 'advanced contract accepts more than JSON');
      assert.match(frameView.advancedHelp, /纯文本或 md 由已配置的 judge\/prepare 模型解析为 JSON/);
      assert.match(frameView.advancedLabel, /JSON 或纯文本 \/ md/);
      assert.deepEqual(frameView.actions, ['让 Hozo 起草', '保存帧'], 'draft and save live in one inline action row');
      assert.match(frameView.hint, /保存帧/, 'action row explains that a draft is not saved yet');
      assert.equal(frameView.text.includes('A_attn'), false, 'no internal name in the user-facing frame form');
      assert.deepEqual(frameView.pagePanels, ['frame', 'general', 'sources', 'connections', 'autonomy', 'model']);
      assert.equal(frameView.generalPanels, 1, 'General is one grouped page, not many loose panels');
      assert.equal(frameView.domainHidden, true, 'empty Domain group is hidden instead of showing a bare heading');

      // advanced JSON validation opens the collapsed block and stays local to the form.
      await ev(`(() => { const t = document.getElementById('frameAdvancedJson'); t.value = '{ broken'; t.dispatchEvent(new Event('input', { bubbles: true })); Array.from(document.querySelectorAll('#frameForm button')).find(b => b.innerText === '保存帧').click(); return true; })()`);
      await domWait(ev, "document.getElementById('frameAdvanced') && document.getElementById('frameAdvanced').open === true && document.querySelector('#frameForm .form-error').style.display === 'block'", 'invalid advanced JSON error');
      const jsonErr = await ev("(() => ({ text: document.querySelector('#frameForm .form-error').innerText, invalid: document.getElementById('frameAdvancedJson').getAttribute('aria-invalid') }))()");
      assert.match(jsonErr.text, /高级契约 JSON 无效/);
      assert.equal(jsonErr.invalid, 'true');

      // Saving still works with the advanced block collapsed and keeps the API payload fields intact.
      await ev(`(() => { const g = document.getElementById('frameGoal'); window.__preSaveGoal = g; g.value = '新的设置页目标'; g.dispatchEvent(new Event('input', { bubbles: true })); const t = document.getElementById('frameAdvancedJson'); t.value = JSON.stringify({ windows: [{ id: 'always', start: '00:00', end: '23:59', depth: 'deep', days: ['all'] }] }); t.dispatchEvent(new Event('input', { bubbles: true })); document.getElementById('frameAdvanced').open = false; Array.from(document.querySelectorAll('#frameForm button')).find(b => b.innerText === '保存帧').click(); return true; })()`);
      await domWait(ev, "window.__preSaveGoal && !window.__preSaveGoal.isConnected && document.getElementById('frameGoal') && document.getElementById('frameGoal').value === '新的设置页目标'", 'saved frame rendered after reload');
      const savedStatus = await (await fetch(ui.url + 'api/status')).json() as any;
      assert.equal(savedStatus.frame.goalText, '新的设置页目标');
      assert.ok(savedStatus.frame.version >= 2);
      assert.deepEqual(savedStatus.frame.never, ['群聊噪音'], 'never field still round-trips through /api/frame/update');
      assert.equal(savedStatus.frame.windows[0]?.id, 'always', 'advanced contract JSON fields still round-trip through /api/frame/update');

      // Draft still fills the form and surfaces its rationale as a visible note; old internal name is not shown.
      await ev(`(() => { Array.from(document.querySelectorAll('#frameForm button')).find(b => /起草|Draft with/.test(b.innerText)).click(); return true; })()`);
      await domWait(ev, "Array.from(document.querySelectorAll('#frameForm .note')).some(n => n.hidden === false)", 'frame draft note shown');
      const draftText = await ev("Array.from(document.querySelectorAll('#frameForm .note')).map(n => n.innerText).join(' | ')");
      assert.ok(draftText.length > 0, 'draft rationale is shown');
      assert.equal(/A_attn/.test(draftText), false, 'draft rationale uses Hozo branding');

      await ev("setSettingsTab('model'); true");
      await domWait(ev, "document.querySelectorAll('#modelCfg .model-stage').length === 2", 'model stages rendered');
      const model = await ev(`(() => {
        const box = document.getElementById('modelCfg');
        return {
          heads: Array.from(box.querySelectorAll('.model-stage-head h3')).map(h => h.innerText),
          descs: Array.from(box.querySelectorAll('.model-stage-head .settings-desc')).map(h => h.innerText),
          buttons: Array.from(box.querySelectorAll('button')).map(b => b.innerText),
          inputIds: Array.from(box.querySelectorAll('input')).map(i => i.id).slice(0, 3),
          text: box.innerText,
          configSource: (document.getElementById('modelHeader') || {}).innerText || '',
          active: (document.querySelector('#settingsTabs button[aria-current=page]') || {}).innerText || null,
        };
      })()`);
      assert.deepEqual(model.heads, ['判断', '预备'], 'Model stages use human headings');
      assert.match(model.descs[0], /值不值得占用注意力/, 'Judge explanation says what it decides');
      assert.match(model.descs[0], /现在 \/ 批量 \/ 延后/, 'Judge explanation names the arrival forms');
      assert.match(model.descs[0], /决定 \/ 截止 \/ 信号 \/ 结果/, 'Judge explanation names the request classes');
      assert.match(model.descs[1], /精简上下文、关键依据、选项与取舍、风险和默认走向/, 'Prepare explanation says what it prepares');
      assert.match(model.descs[1], /只生成草稿，不发送、不执行动作/, 'Prepare is not misrepresented as delivery or action');
      assert.deepEqual(model.buttons, ['保存判断', '测试已保存判断', '保存预备', '测试已保存预备', '保护现有密钥']);
      assert.equal(/judge|prepare/i.test(model.text), false, 'no leftover English stage labels in Chinese UI');
      assert.deepEqual(model.inputIds, ['model-judge-name', 'model-judge-baseURL', 'model-judge-key'], 'judge model input remains first for existing UI scripts');
      assert.equal(model.active, '模型');
      assert.match(model.configSource, /配置来源：显式 HOZO_CONFIG/, 'Model page shows the effective config source');
      assert.equal(model.configSource.includes(fixtureConfig), true, 'Model page shows the config path but never a key');
      assert.equal(/sk-test/.test(model.configSource), false);

      await ev("setSettingsTab('general'); true");
      await domWait(ev, "document.getElementById('urgentEnabled') && document.getElementById('urgentEnabled').checked === true", 'general page ready');
      const general = await ev(`(() => {
        const sec = document.querySelector('#view-settings [data-sec=general]');
        const sw = document.getElementById('urgentEnabled');
        const cs = getComputedStyle(sw);
        return {
          head: (sec.querySelector('.settings-head h2') || {}).innerText || '',
          desc: (sec.querySelector('.settings-head .settings-desc') || {}).innerText || '',
          groups: Array.from(sec.querySelectorAll('.settings-group')).filter(g => !g.hidden).map(g => (g.querySelector('.settings-group-head h3') || {}).innerText || ''),
          text: sec.innerText,
          domainHidden: document.getElementById('domainGroup').hidden,
          accentOpts: Array.from(document.querySelectorAll('#accent option')).map(o => o.textContent),
          granularityOpts: Array.from(document.querySelectorAll('#urgentGranularity option')).map(o => o.textContent),
          swTag: sw.tagName, swType: sw.type, swRole: sw.getAttribute('role'), swOn: sw.checked,
          swWidth: Math.round(sw.getBoundingClientRect().width), swHeight: Math.round(sw.getBoundingClientRect().height),
          swHasTrack: !!sw.parentElement.querySelector('.switch-ui'),
          subLabel: (document.querySelector('label[for=accent]') || {}).innerText || '',
          active: (document.querySelector('#settingsTabs button[aria-current=page]') || {}).innerText || null,
        };
      })()`);
      assert.equal(general.head, '通用');
      assert.equal(general.desc, '界面语言与强调色、桌面提醒和维护工具。', 'Chinese General description is translated without retired self-use wording');
      assert.deepEqual(general.groups, ['外观', '紧急通知', '维护'], 'visible General groups are coherent; Self-use removed and empty Domain hidden');
      assert.equal(general.text.includes('自用验收'), false, 'General no longer contains the internal Self-use check');
      assert.equal(general.domainHidden, true);
      assert.equal(/\bAccent\b|\bTools\b|Urgent notifications|\bEnabled\b|\bGranularity\b|\bCount\b|\bDetail\b|Language, accent color|desktop alerts|maintenance tools|Self-use/.test(general.text), false, 'general page has no leftover English labels');
      assert.deepEqual(general.accentOpts, ['蓝', '青', '紫']);
      assert.deepEqual(general.granularityOpts, ['仅数量', '含摘要']);
      assert.equal(general.swTag, 'INPUT');
      assert.equal(general.swType, 'checkbox', 'urgentEnabled stays a real checkbox so existing handlers/tests work');
      assert.equal(general.swRole, 'switch');
      assert.equal(general.swOn, true);
      assert.equal(general.swWidth, 40, 'urgent toggle uses the same 40×24 switch track as source switches');
      assert.equal(general.swHeight, 24);
      assert.equal(general.swHasTrack, true, 'urgent checkbox is rendered through the shared switch track');
      assert.equal(general.subLabel, '强调色');
      assert.equal(general.active, '通用');
      assert.equal(general.text.includes('A_attn'), false, 'general page uses public Hozo wording only');

      // A real click on the switch label (not just a synthetic change event) toggles the same urgent pref.
      const waitUrgentPref = async (enabled: boolean) => {
        for (let i = 0; i < 100; i++) {
          const pref = await (await fetch(ui.url + 'api/urgent-prefs')).json() as any;
          if (pref.enabled === enabled) return;
          await new Promise(r => setTimeout(r, 25));
        }
        throw new Error('urgent pref did not persist as ' + enabled);
      };
      await ev("document.querySelector('.switch-ctl').click(); true");
      await domWait(ev, "document.getElementById('urgentEnabled').checked === false", 'urgent switch label click toggles off');
      await waitUrgentPref(false);
      await ev("document.querySelector('.switch-ctl').click(); true");
      await domWait(ev, "document.getElementById('urgentEnabled').checked === true", 'urgent switch label click toggles on');
      await waitUrgentPref(true);

      // English switch flips the same labels and select option copy through applyLang.
      await ev("localStorage.setItem('hozo-lang','en'); applyLang(); true");
      const en = await ev(`(() => ({
        lang: document.documentElement.lang,
        subtabs: Array.from(document.querySelectorAll('#settingsTabs button')).map(b => b.innerText),
        groups: Array.from(document.querySelectorAll('#view-settings [data-sec=general] .settings-group')).filter(g => !g.hidden).map(g => (g.querySelector('.settings-group-head h3') || {}).innerText || ''),
        accent: Array.from(document.querySelectorAll('#accent option')).map(o => o.textContent),
        granularity: Array.from(document.querySelectorAll('#urgentGranularity option')).map(o => o.textContent),
        heads: Array.from(document.querySelectorAll('#modelCfg .model-stage-head h3')).map(h => h.innerText),
        draft: (Array.from(document.querySelectorAll('#frameForm button')).find(b => /Draft/.test(b.innerText)) || {}).innerText || '',
        judgeDesc: (document.querySelector('#modelCfg .model-stage .settings-desc') || {}).innerText || '',
      }))()`);
      assert.equal(en.lang, 'en');
      assert.deepEqual(en.subtabs, ['Frame', 'Sources', 'Connections', 'Autonomy', 'Model', 'General']);
      assert.deepEqual(en.groups, ['Appearance', 'Urgent notifications', 'Maintenance'], 'ordinary Settings no longer exposes the internal Self-use check');
      assert.equal(await ev("!!document.getElementById('selfuse')"), false, 'no Self-use panel node');
      assert.equal(await ev("Array.from(document.querySelectorAll('#view-settings [data-sec=general] button')).some(b => /self-use|自用验收/i.test(b.innerText))"), false, 'no Start self-use button');
      assert.equal(await ev("!!document.getElementById('report')"), true, 'the 7-day report download remains available');
      assert.match(await ev("document.querySelector('#view-settings [data-sec=general]').innerText"), /maintenance tools for this machine/);
      assert.equal((await ev("document.querySelector('#view-settings [data-sec=general]').innerText")).includes('Self-use'), false);
      assert.deepEqual(en.accent, ['Blue', 'Teal', 'Violet']);
      assert.deepEqual(en.granularity, ['Count only', 'With summaries']);
      assert.deepEqual(en.heads, ['Judge', 'Prepare']);
      assert.match(en.draft, /Draft with Hozo/);
      assert.match(en.judgeDesc, /worth your attention/);
      await ev("localStorage.setItem('hozo-lang','zh'); applyLang(); true");

      // Once domain frames exist, the Domain group appears with a real current marker.
      writeFrame(join(dir, 'frames', 'work.md'), { domain: 'work', goal: '工作', doneWhen: '完成' });
      writeFrame(join(dir, 'frames', 'personal.md'), { domain: 'personal', goal: '个人', doneWhen: '完成' });
      await ev("load()");
      await domWait(ev, "!document.getElementById('domainGroup').hidden && document.querySelectorAll('#domains .chip').length === 2", 'domains appear when frames exist', 15000);
      const domains = await ev("(() => ({ hidden: document.getElementById('domainGroup').hidden, chips: Array.from(document.querySelectorAll('#domains .chip')).map(c => c.innerText) }))()");
      assert.equal(domains.hidden, false);
      assert.deepEqual(domains.chips, ['personal', 'work（当前）']);
    });
  } finally {
    await ui.close();
    if (previous === undefined) delete process.env.HOZO_ATTENTION_DIR;
    else process.env.HOZO_ATTENTION_DIR = previous;
    if (previousConfig === undefined) delete process.env.HOZO_CONFIG;
    else process.env.HOZO_CONFIG = previousConfig;
  }
});


function uiFrameModel(reply: (prompt: string) => string | Error | Promise<string | Error>, prompts: string[]) {
  return {
    specificationVersion: 'v2', provider: 'fake', modelId: 'fake-frame-ui', supportedUrls: {},
    doGenerate: async () => { throw new Error('direct generateText must not be used'); },
    doStream: async (call: any) => {
      const prompt = JSON.stringify(call.prompt ?? call);
      prompts.push(prompt);
      const text = await reply(prompt);
      if (text instanceof Error) throw text;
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
    },
  } as any;
}

test('frame/draft route sends current form values to the configured model, never saves, and rejects model failures', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-frame-draft-route-'));
  const previousDir = process.env.HOZO_ATTENTION_DIR;
  const previousConfig = process.env.HOZO_CONFIG;
  process.env.HOZO_ATTENTION_DIR = dir;
  const cfg = join(dir, 'hozo.config.json');
  writeFileSync(cfg, JSON.stringify({ model: { provider: 'deepseek', name: 'deepseek-flash' }, attention: { judge: { name: 'deepseek-flash' } } }));
  process.env.HOZO_CONFIG = cfg;
  const fp = join(dir, 'frame.md');
  writeFrame(fp, { goal: '旧目标', doneWhen: '旧判据', never: ['旧噪音'] });
  const ledger = new Ledger(join(dir, 'l.jsonl'));
  const prompts: string[] = [];
  const replies: Array<string | Error> = [
    JSON.stringify({ goal: '新目标', doneWhen: '新判据', never: ['新噪音'], outOfScope: ['新排除'], windows: [{ id: 'writing', start: '09:00', end: '12:00', depth: 'deep', days: ['mon'] }], rationale: ['按当前输入起草'], questions: [] }),
    'this is not a frame draft',
    new Error('fake provider down'),
  ];
  let call = 0;
  const judgeModel = uiFrameModel(() => replies[Math.min(call++, replies.length - 1)], prompts);
  const ui = await startUiServer({ port: 0, ledgerPath: ledger.filePath, framePath: fp, workspace: join(dir, 'ws'), token: 'draft-token', judgeModel, prepareModel: null });
  const post = (path: string, body: unknown, token = 'draft-token') => fetch(ui.url + path, { method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { 'x-hozo-token': token } : {}) }, body: JSON.stringify(body) });
  try {
    assert.equal((await post('api/frame/draft', { goal: 'x' }, '')).status, 401);
    const body = { goal: '用户当前目标：第 3 章', doneWhen: '第 3 章 5 节初稿', never: ['群聊里没有 @ 我的消息'], outOfScope: ['例行状态播报'], advanced: '- 工作日 09:00-12:00 深度写作\n- 每天最多 2 次打断' };
    const res = await post('api/frame/draft', body);
    assert.equal(res.status, 200);
    const draft = await res.json() as any;
    assert.equal(draft.source, 'llm');
    assert.equal(draft.goal, '新目标');
    assert.equal(draft.windows[0]?.id, 'writing');
    for (const needle of ['用户当前目标：第 3 章', '第 3 章 5 节初稿', '群聊里没有 @ 我的消息', '例行状态播报', '工作日 09:00-12:00 深度写作', '每天最多 2 次打断']) assert.ok(prompts[0].includes(needle), 'prompt includes current form field: ' + needle);
    const saved = loadFrame(fp);
    assert.equal(saved.version, 1, 'drafting must not save the frame');
    assert.equal((saved.goal[0] as any).text, '旧目标');
    const malformed = await post('api/frame/draft', { goal: '仍然是我的目标' });
    assert.equal(malformed.status, 502);
    const malformedBody = await malformed.json() as any;
    assert.equal(malformedBody.code, 'invalid-model-output');
    assert.match(malformedBody.error, /did not return a usable Frame draft/);
    assert.equal(malformedBody.goal, undefined, 'a failed model call never returns a fallback template');
    assert.equal(loadFrame(fp).version, 1);
    const failed = await post('api/frame/draft', { goal: '仍然是我的目标' });
    assert.equal(failed.status, 502);
    const failedBody = await failed.json() as any;
    assert.equal(failedBody.code, 'model-failed');
    assert.match(failedBody.error, /fake provider down/);
    assert.match(failedBody.error, /Nothing was changed/);
  } finally {
    await ui.close();
    if (previousDir === undefined) delete process.env.HOZO_ATTENTION_DIR; else process.env.HOZO_ATTENTION_DIR = previousDir;
    if (previousConfig === undefined) delete process.env.HOZO_CONFIG; else process.env.HOZO_CONFIG = previousConfig;
  }
});

test('frame/draft without a model keeps the rule fallback; parse-contract rejects prose clearly and accepts JSON', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-frame-rule-route-'));
  const previousDir = process.env.HOZO_ATTENTION_DIR;
  const previousConfig = process.env.HOZO_CONFIG;
  process.env.HOZO_ATTENTION_DIR = dir;
  const cfg = join(dir, 'hozo.config.json');
  writeFileSync(cfg, JSON.stringify({ model: { provider: 'deepseek', name: 'deepseek-flash', apiKey: '' } }));
  process.env.HOZO_CONFIG = cfg;
  const fp = join(dir, 'frame.md');
  writeFrame(fp, {});
  const ledger = new Ledger(join(dir, 'l.jsonl'));
  const ui = await startUiServer({ port: 0, ledgerPath: ledger.filePath, framePath: fp, workspace: join(dir, 'ws'), token: 'rule-token', judgeModel: null, prepareModel: null });
  const post = (path: string, body: unknown, token = 'rule-token') => fetch(ui.url + path, { method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { 'x-hozo-token': token } : {}) }, body: JSON.stringify(body) });
  try {
    const draftRes = await post('api/frame/draft', { goal: '我写的目标', doneWhen: '', never: ['我填的噪音'], outOfScope: [], advanced: '' });
    assert.equal(draftRes.status, 200);
    const draft = await draftRes.json() as any;
    assert.equal(draft.source, 'rule');
    assert.equal(draft.goal, '我写的目标');
    assert.match(draft.doneWhen, /注意力窗口/);
    assert.deepEqual(draft.never, ['我填的噪音']);
    assert.match(draft.rationale.join(' '), /未配置 judge\/prepare 模型/);
    const noModel = await post('api/frame/parse-contract', { text: '- 工作日 09:00 到 12:00 深度工作' });
    assert.equal(noModel.status, 400);
    const noModelBody = await noModel.json() as any;
    assert.equal(noModelBody.code, 'no-model');
    assert.match(noModelBody.error, /no judge\/prepare model is configured to parse plain text or Markdown/);
    assert.match(noModelBody.error, /Advanced contract JSON is invalid/);
    assert.equal(loadFrame(fp).version, 1);
    const jsonRes = await post('api/frame/parse-contract', { text: JSON.stringify({ budget: { deepPerDay: 2 } }) });
    assert.equal(jsonRes.status, 200);
    const jsonBody = await jsonRes.json() as any;
    assert.equal(jsonBody.ok, true);
    assert.equal(jsonBody.contract.budget.deepPerDay, 2);
    assert.equal(jsonBody.contract.budget.glancePerDay, 20);
    assert.equal(loadFrame(fp).version, 1, 'parsing a contract never saves the frame');
    assert.equal((await post('api/frame/parse-contract', { text: 'x' }, '')).status, 401);
  } finally {
    await ui.close();
    if (previousDir === undefined) delete process.env.HOZO_ATTENTION_DIR; else process.env.HOZO_ATTENTION_DIR = previousDir;
    if (previousConfig === undefined) delete process.env.HOZO_CONFIG; else process.env.HOZO_CONFIG = previousConfig;
  }
});

test('frame/parse-contract uses the configured model to turn Markdown into JSON and does not save', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-frame-parse-route-'));
  const previousDir = process.env.HOZO_ATTENTION_DIR;
  const previousConfig = process.env.HOZO_CONFIG;
  process.env.HOZO_ATTENTION_DIR = dir;
  const cfg = join(dir, 'hozo.config.json');
  writeFileSync(cfg, JSON.stringify({ model: { provider: 'deepseek', name: 'deepseek-flash' }, attention: { judge: { name: 'deepseek-flash' } } }));
  process.env.HOZO_CONFIG = cfg;
  const fp = join(dir, 'frame.md');
  writeFrame(fp, { goal: '旧目标', doneWhen: '旧判据', never: ['旧噪音'] });
  const ledger = new Ledger(join(dir, 'l.jsonl'));
  const prompts: string[] = [];
  const contractReply = JSON.stringify({ windows: [{ id: 'deep-writing', start: '09:00', end: '12:00', depth: 'deep', days: ['mon', 'tue', 'wed', 'thu', 'fri'] }], budget: { interruptionsPerHour: 2 }, priorityRules: [{ class: 'decide', minPriority: 3 }], quiet: [{ start: '22:00', end: '07:00', days: ['all'] }] });
  const judgeModel = uiFrameModel(() => contractReply, prompts);
  const ui = await startUiServer({ port: 0, ledgerPath: ledger.filePath, framePath: fp, workspace: join(dir, 'ws'), token: 'parse-token', judgeModel, prepareModel: null });
  try {
    const text = '## 我的节奏\n- 工作日 09:00-12:00 深度写作\n- 每天最多 2 次打断';
    const res = await fetch(ui.url + 'api/frame/parse-contract', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': 'parse-token' }, body: JSON.stringify({ text }) });
    assert.equal(res.status, 200);
    const body = await res.json() as any;
    assert.equal(body.ok, true);
    assert.equal(body.contract.windows[0]?.id, 'deep-writing');
    assert.equal(body.contract.budget.interruptionsPerHour, 2);
    assert.equal(body.contract.budget.deepPerDay, 6, 'unspecified budget stays at the current frame value');
    assert.equal(body.contract.priorityRules[0]?.class, 'decide');
    assert.equal(body.contract.quiet[0]?.start, '22:00');
    assert.equal(prompts.length, 1);
    assert.match(prompts[0], /工作日 09:00-12:00 深度写作/);
    assert.match(prompts[0], /「高级契约」原文解析为/);
    assert.equal(loadFrame(fp).version, 1, 'parse-contract returns JSON for confirmation and never writes the frame');
  } finally {
    await ui.close();
    if (previousDir === undefined) delete process.env.HOZO_ATTENTION_DIR; else process.env.HOZO_ATTENTION_DIR = previousDir;
    if (previousConfig === undefined) delete process.env.HOZO_CONFIG; else process.env.HOZO_CONFIG = previousConfig;
  }
});

test('Frame draft and advanced contract use current form input and model parsing in the real UI', { skip: domChrome ? false : 'Chrome/Edge not installed' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-frame-ux-dom-'));
  const previous = process.env.HOZO_ATTENTION_DIR;
  const previousConfig = process.env.HOZO_CONFIG;
  process.env.HOZO_ATTENTION_DIR = dir;
  const fixtureConfig = join(dir, 'hozo.config.json');
  writeFileSync(fixtureConfig, JSON.stringify({ version: '1.0', model: { provider: 'deepseek', name: 'deepseek-flash', apiKey: '' } }));
  process.env.HOZO_CONFIG = fixtureConfig;
  const fp = join(dir, 'frame.md');
  writeFrame(fp, { goal: '旧目标', doneWhen: '旧判据', never: ['旧噪音'] });
  const ledger = new Ledger(join(dir, 'l.jsonl'));
  const prompts: string[] = [];
  let mode: 'good' | 'malformed' = 'good';
  const draftReply = JSON.stringify({ goal: '模型起草的目标：第 3 章初稿', doneWhen: '第 3 章 5 节都有初稿并由你确认', never: ['群聊里没有 @ 我的消息'], outOfScope: ['例行状态播报'], windows: [{ id: 'writing', start: '09:00', end: '12:00', depth: 'deep', days: ['mon', 'tue', 'wed', 'thu', 'fri'] }], budget: { deepPerDay: 3, glancePerDay: 6, interruptionsPerHour: 2 }, priorityRules: [{ class: 'decide', minPriority: 2 }], quiet: [{ start: '22:00', end: '07:00', days: ['all'] }], allocation: { reserve: { deep: 1 }, borrow: false }, rationale: ['按你当前填写的目标与节奏起草'], questions: ['周末也这样吗？'] });
  const parseReply = JSON.stringify({ windows: [{ id: 'writing-2', start: '09:00', end: '12:00', depth: 'deep', days: ['mon', 'tue', 'wed', 'thu', 'fri'] }], budget: { interruptionsPerHour: 2 } });
  const judgeModel = uiFrameModel(prompt => {
    if (prompt.includes('「高级契约」原文解析为')) return parseReply;
    return mode === 'malformed' ? 'not a frame draft' : draftReply;
  }, prompts);
  const ui = await startUiServer({ port: 0, ledgerPath: ledger.filePath, framePath: fp, workspace: join(dir, 'ws'), token: 'frame-dom-token', judgeModel, prepareModel: null });
  try {
    await withRealDom(ui.url, async (ev) => {
      await domWait(ev, "document.readyState === 'complete' && !!document.querySelector('#brief .brief-frame')", 'initial render', 15000);
      await ev("document.querySelector('#tabs button[data-view=settings]').click(); document.querySelector('#settingsTabs button[data-settings=frame]').click(); true");
      await domWait(ev, "!document.querySelector('[data-sec=frame]').hidden && !!document.getElementById('frameGoal')", 'frame settings shown');
      const copy = await ev(`(() => ({ summary: document.querySelector('#frameAdvanced summary').innerText, help: document.getElementById('frameAdvancedHelp').textContent, label: document.getElementById('frameAdvancedJson').getAttribute('aria-label') }))()`);
      assert.match(copy.summary, /高级契约/);
      assert.match(copy.help, /纯文本或 md 由已配置的 judge\/prepare 模型解析为 JSON/);
      assert.match(copy.label, /纯文本/);

      await ev(`(() => {
        const set = (id, v) => { const t = document.getElementById(id); t.value = v; t.dispatchEvent(new Event('input', { bubbles: true })); };
        set('frameGoal', '把书写完：先完成第 3 章');
        set('frameDoneWhen', '第 3 章 5 节都有初稿');
        set('frameNever', '群聊里没有 @ 我的消息' + String.fromCharCode(10) + '旧噪音');
        set('frameOutOfScope', '例行状态播报');
        set('frameAdvancedJson', '## 写作节奏' + String.fromCharCode(10) + '- 工作日 09:00-12:00 深度写作' + String.fromCharCode(10) + '- 每天最多 2 次打断');
        return true;
      })()`);
      await ev("Array.from(document.querySelectorAll('#frameForm button')).find(b => /起草/.test(b.innerText)).click(); true");
      await domWait(ev, "document.getElementById('frameGoal').value === '模型起草的目标：第 3 章初稿'", 'model draft filled the form', 15000);
      assert.equal(prompts.length, 1);
      for (const needle of ['把书写完：先完成第 3 章', '第 3 章 5 节都有初稿', '群聊里没有 @ 我的消息', '旧噪音', '例行状态播报', '工作日 09:00-12:00 深度写作', '每天最多 2 次打断']) assert.ok(prompts[0].includes(needle), 'draft prompt includes the current form value: ' + needle);
      assert.match(prompts[0], /不要用通用模板替换用户已经表达的内容/);
      const afterDraft = await ev(`(() => ({ doneWhen: document.getElementById('frameDoneWhen').value, never: document.getElementById('frameNever').value, adv: document.getElementById('frameAdvancedJson').value, note: (document.querySelector('#frameForm .draft-note') || {}).innerText || '' }))()`);
      assert.equal(afterDraft.doneWhen, '第 3 章 5 节都有初稿并由你确认');
      assert.match(afterDraft.never, /群聊里没有 @ 我的消息/);
      assert.equal(JSON.parse(afterDraft.adv).windows[0].id, 'writing');
      assert.match(afterDraft.note, /按你当前填写的目标与节奏起草/);
      assert.match(afterDraft.note, /周末也这样吗/);
      const beforeSave = await (await fetch(ui.url + 'api/status')).json() as any;
      assert.equal(beforeSave.frame.goalText, '旧目标', 'drafting changes no saved frame');
      assert.equal(beforeSave.frame.version, 1);

      await ev(`(() => { const t = document.getElementById('frameAdvancedJson'); t.value = '## 写作节奏' + String.fromCharCode(10) + '- 工作日 09:00-12:00 深度写作' + String.fromCharCode(10) + '- 每天最多 2 次打断'; t.dispatchEvent(new Event('input', { bubbles: true })); window.__preSave = document.getElementById('frameGoal'); Array.from(document.querySelectorAll('#frameForm button')).find(b => b.innerText === '保存帧').click(); return true; })()`);
      await domWait(ev, "document.getElementById('frameAdvancedJson').value.trim().startsWith('{') && document.getElementById('frameAdvancedNote').hidden === false", 'advanced contract parsed into JSON', 15000);
      assert.equal(prompts.length, 2);
      assert.match(prompts[1], /「高级契约」原文解析为/);
      assert.match(prompts[1], /工作日 09:00-12:00 深度写作/);
      const parsed = await ev(`(() => ({ json: document.getElementById('frameAdvancedJson').value, note: document.getElementById('frameAdvancedNote').innerText }))()`);
      const parsedJson = JSON.parse(parsed.json);
      assert.equal(parsedJson.windows[0].id, 'writing-2');
      assert.equal(parsedJson.budget.interruptionsPerHour, 2);
      assert.equal(parsedJson.budget.deepPerDay, 6, 'fields the model did not mention keep the current frame values');
      assert.match(parsed.note, /已由已配置的模型解析为 JSON/);
      assert.match(parsed.note, /再次点击「保存帧」/);
      const beforeConfirm = await (await fetch(ui.url + 'api/status')).json() as any;
      assert.equal(beforeConfirm.frame.version, 1, 'parsed JSON waits for the user to confirm/save');

      await ev("Array.from(document.querySelectorAll('#frameForm button')).find(b => b.innerText === '保存帧').click(); true");
      await domWait(ev, "window.__preSave && !window.__preSave.isConnected && document.getElementById('frameGoal') && document.getElementById('frameGoal').value === '模型起草的目标：第 3 章初稿'", 'frame saved after parse confirmation', 15000);
      const afterSave = await (await fetch(ui.url + 'api/status')).json() as any;
      assert.equal(afterSave.frame.version, 2, 'second save after parsing persists the frame');
      assert.equal(afterSave.frame.goalText, '模型起草的目标：第 3 章初稿');
      assert.equal(afterSave.frame.windows[0]?.id, 'writing-2');
      assert.equal(afterSave.frame.budget.interruptionsPerHour, 2);

      mode = 'malformed';
      await ev(`(() => { const g = document.getElementById('frameGoal'); g.value = '我还没保存的目标'; g.dispatchEvent(new Event('input', { bubbles: true })); const a = document.getElementById('frameAdvancedJson'); a.value = '工作日早上深度写作'; a.dispatchEvent(new Event('input', { bubbles: true })); Array.from(document.querySelectorAll('#frameForm button')).find(b => /起草/.test(b.innerText)).click(); return true; })()`);
      await domWait(ev, "document.querySelector('#frameForm .form-error').style.display === 'block'", 'malformed draft shows an error', 15000);
      const errInfo = await ev(`(() => ({ error: document.querySelector('#frameForm .form-error').innerText, goal: document.getElementById('frameGoal').value, adv: document.getElementById('frameAdvancedJson').value }))()`);
      assert.match(errInfo.error, /未改动任何内容/);
      assert.match(errInfo.error, /帧草案/);
      assert.equal(errInfo.goal, '我还没保存的目标', 'a malformed model reply must not overwrite the current input');
      assert.equal(errInfo.adv, '工作日早上深度写作', 'advanced raw text stays untouched on draft failure');
      const afterFailure = await (await fetch(ui.url + 'api/status')).json() as any;
      assert.equal(afterFailure.frame.version, 2, 'failed drafting saves nothing');
    });
  } finally {
    await ui.close();
    if (previous === undefined) delete process.env.HOZO_ATTENTION_DIR; else process.env.HOZO_ATTENTION_DIR = previous;
    if (previousConfig === undefined) delete process.env.HOZO_CONFIG; else process.env.HOZO_CONFIG = previousConfig;
  }
});


test('Frame draft and save refuse overlapping requests and clear stale notes on input', { skip: domChrome ? false : 'Chrome/Edge not installed' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-frame-ux-busy-'));
  const previous = process.env.HOZO_ATTENTION_DIR;
  const previousConfig = process.env.HOZO_CONFIG;
  process.env.HOZO_ATTENTION_DIR = dir;
  const fixtureConfig = join(dir, 'hozo.config.json');
  writeFileSync(fixtureConfig, JSON.stringify({ version: '1.0', model: { provider: 'deepseek', name: 'deepseek-flash', apiKey: '' } }));
  process.env.HOZO_CONFIG = fixtureConfig;
  const fp = join(dir, 'frame.md');
  writeFrame(fp, { goal: '旧目标', doneWhen: '旧判据', never: ['旧噪音'] });
  const ledger = new Ledger(join(dir, 'l.jsonl'));
  const prompts: string[] = [];
  let hold = false;
  const waiters: Array<() => void> = [];
  const draftReply = JSON.stringify({ goal: '并发测试草案目标', doneWhen: '并发测试草案判据', rationale: ['按当前表单起草'] });
  const contractReply = JSON.stringify({ budget: { deepPerDay: 9 } });
  const judgeModel = uiFrameModel(async prompt => {
    if (hold) await new Promise<void>(resolve => waiters.push(resolve));
    return prompt.includes('「高级契约」原文解析为') ? contractReply : draftReply;
  }, prompts);
  const ui = await startUiServer({ port: 0, ledgerPath: ledger.filePath, framePath: fp, workspace: join(dir, 'ws'), token: 'frame-busy-token', judgeModel, prepareModel: null });
  try {
    await withRealDom(ui.url, async (ev) => {
      await domWait(ev, "document.readyState === 'complete' && !!document.querySelector('#brief .brief-frame')", 'initial render', 15000);
      await ev("document.querySelector('#tabs button[data-view=settings]').click(); document.querySelector('#settingsTabs button[data-settings=frame]').click(); true");
      await domWait(ev, "!document.querySelector('[data-sec=frame]').hidden && !!document.getElementById('frameGoal')", 'frame settings shown');
      await ev("(() => { const set=(id,v)=>{const t=document.getElementById(id);t.value=v;t.dispatchEvent(new Event('input',{bubbles:true}))}; set('frameGoal','忙碌测试目标'); set('frameDoneWhen','忙碌测试判据'); return true })()");
      hold = true;
      await ev("Array.from(document.querySelectorAll('#frameForm .action-buttons button')).find(b=>/起草/.test(b.innerText)).click(); true");
      await domWait(ev, "Array.from(document.querySelectorAll('#frameForm .action-buttons button')).every(b => b.disabled === true)", 'draft in flight disables draft and save', 5000);
      for (let waited = 0; prompts.length < 1 && waited < 5000; waited += 30) await new Promise(r => setTimeout(r, 30));
      assert.equal(prompts.length, 1);
      await ev("(() => { const btns=Array.from(document.querySelectorAll('#frameForm .action-buttons button')); btns.find(b=>/保存/.test(b.innerText)).dispatchEvent(new MouseEvent('click',{bubbles:true})); return true })()");
      await new Promise(r => setTimeout(r, 200));
      assert.equal(prompts.length, 1, 'save click while draft is in flight must be refused');
      waiters.splice(0).forEach(w => w());
      await domWait(ev, "document.getElementById('frameGoal').value === '并发测试草案目标'", 'held draft resolves and fills the form', 10000);
      await domWait(ev, "Array.from(document.querySelectorAll('#frameForm .action-buttons button')).every(b => b.disabled === false)", 'buttons re-enabled after draft');
      const shown = await ev("(() => { const n=document.querySelector('#frameForm .draft-note'); return { hidden: n.hidden, text: n.textContent } })()");
      assert.equal(shown.hidden, false);
      assert.match(shown.text, /按当前表单起草/);
      await ev("(() => { const g=document.getElementById('frameGoal'); g.value='修改后的目标'; g.dispatchEvent(new Event('input',{bubbles:true})); return true })()");
      const cleared = await ev("(() => { const n=document.querySelector('#frameForm .draft-note'); return { hidden: n.hidden, text: n.textContent } })()");
      assert.equal(cleared.hidden, true, 'editing a field hides the stale draft note');
      assert.equal(cleared.text, '', 'editing a field clears the stale draft note text');

      hold = true;
      await ev("(() => { const t=document.getElementById('frameAdvancedJson'); t.value='## 节奏'+String.fromCharCode(10)+'- 每天最多 2 次打断'; t.dispatchEvent(new Event('input',{bubbles:true})); Array.from(document.querySelectorAll('#frameForm .action-buttons button')).find(b=>/保存/.test(b.innerText)).click(); return true })()");
      await domWait(ev, "Array.from(document.querySelectorAll('#frameForm .action-buttons button')).every(b => b.disabled === true)", 'parse in flight disables draft and save', 5000);
      for (let waited = 0; prompts.length < 2 && waited < 5000; waited += 30) await new Promise(r => setTimeout(r, 30));
      assert.equal(prompts.length, 2);
      await ev("(() => { const btns=Array.from(document.querySelectorAll('#frameForm .action-buttons button')); btns.find(b=>/起草/.test(b.innerText)).dispatchEvent(new MouseEvent('click',{bubbles:true})); return true })()");
      await new Promise(r => setTimeout(r, 200));
      assert.equal(prompts.length, 2, 'draft click while save/parse is in flight must be refused');
      waiters.splice(0).forEach(w => w());
      await domWait(ev, "document.getElementById('frameAdvancedJson').value.trim().startsWith('{') && document.getElementById('frameAdvancedNote').hidden === false", 'parse finishes and shows JSON/note', 10000);
      await domWait(ev, "Array.from(document.querySelectorAll('#frameForm .action-buttons button')).every(b => b.disabled === false)", 'buttons re-enabled after parse');
      await ev("(() => { const t=document.getElementById('frameAdvancedJson'); t.value=t.value+' '; t.dispatchEvent(new Event('input',{bubbles:true})); return true })()");
      const parseCleared = await ev("(() => { const n=document.getElementById('frameAdvancedNote'); return { hidden: n.hidden, text: n.textContent } })()");
      assert.equal(parseCleared.hidden, true, 'editing the advanced contract clears the stale parse note');
      assert.equal(parseCleared.text, '');
    });
  } finally {
    await ui.close();
    if (previous === undefined) delete process.env.HOZO_ATTENTION_DIR; else process.env.HOZO_ATTENTION_DIR = previous;
    if (previousConfig === undefined) delete process.env.HOZO_CONFIG; else process.env.HOZO_CONFIG = previousConfig;
  }
});

test('UI client exposes read-only auto evidence, updated timestamp and judge provenance strings', async () => {
  const { ui } = await setup();
  try {
    const html = await (await fetch(ui.url)).text();
    assert.equal(html.includes('autonomySamples'), false, 'editable sample-count input removed');
    assert.equal(html.includes('autonomyRegretRate'), false, 'editable regret-rate input removed');
    for (const needle of ['autonomyEvidence', '自动证据', '只读', '当前校准暂缓', '没有静态证据门槛', 'hobsJudgeProvenance', 'judge-spans.jsonl（telemetry，非 ledger）', '当前未配置 judge 模型；历史 span 仍保留', '观测', 'hobsRanges', 'hobsTabs', 'id="updated"', 'setInterval', 'visibilitychange', 'autonomyError']) {
      assert.ok(html.includes(needle), 'client HTML should include ' + needle);
    }
    assert.ok(html.includes('id="updated"'), 'updated timestamp element exists');
    assert.equal(/samples\s*≥\s*3|samples\s*≥\s*10|regret\s*≤\s*0\.2|样本\s*≥\s*3|样本\s*≥\s*10|后悔率\s*≤\s*0\.2|下一等级|自动证据不足|evidence-insufficient/.test(html), false, 'full HTML has no static evidence threshold copy');
  } finally { await ui.close(); }
});

test('real DOM: autonomy evidence is read-only, errors stay inline and notices are cleared or ephemeral', { skip: domChrome ? false : 'Chrome/Edge not installed' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-ui-autonomy-dom-'));
  const fp = join(dir, 'frame.md');
  writeFrame(fp, { goal: 'g', doneWhen: 'd', never: [] });
  const raw = readFileSync(fp, 'utf8');
  const fm = raw.match(/```yaml\n([\s\S]*?)\n```/);
  assert.ok(fm);
  const fdoc = parseDocument(fm![1]);
  fdoc.set('windows', [{ id: 'always', start: '00:00', end: '23:59', depth: 'deep', days: ['all'] }]);
  writeFileSync(fp, raw.replace(fm![0], '```yaml\n' + fdoc.toString() + '```'));
  const ledger = new Ledger(join(dir, 'l.jsonl'));
  seedEvidenceRequests(ledger, 1, 'auto-dom');
  const prevConfig = process.env.HOZO_CONFIG;
  const readyCfg = join(dir, 'ready-config.json');
  writeFileSync(readyCfg, JSON.stringify({ model: { provider: 'deepseek', name: 'deepseek-flash', apiKey: 'sk-test-ready' } }));
  process.env.HOZO_CONFIG = readyCfg;
  const ui = await startUiServer({ port: 0, ledgerPath: ledger.filePath, framePath: fp, workspace: join(dir, 'ws'), token: 'autonomy-dom-token' });
  try {
    await withRealDom(ui.url, async (ev) => {
      const idle = () => ev("new Promise(function(res){(function chk(){if(!window.__hozoLoadBusy)res(true);else setTimeout(chk,50)})()})");
      await domWait(ev, "!!document.querySelector('#brief .brief-frame')", 'initial render', 15000);
      await ev("setView('settings'); setSettingsTab('autonomy'); true");
      await domWait(ev, "!!document.getElementById('autonomyEvidence') && !!document.getElementById('autonomyLevel')", 'autonomy rendered');
      const initial = await ev("({ ev: document.getElementById('autonomyEvidence').innerText, numberInputs: document.querySelectorAll('#autonomy input[type=number]').length, upd: (document.getElementById('updated') || {}).textContent || '' })");
      assert.match(initial.ev, /自动证据/);
      assert.match(initial.ev, /样本 1/);
      assert.equal(initial.numberInputs, 0, 'no editable evidence number inputs');
      assert.match(initial.upd, /^更新于 \d\d:\d\d:\d\d$/);
      await ev("localStorage.setItem('hozo-lang','en'); applyLang(); true");
      const heroEn = await ev("({ frame: (document.querySelector('#autonomy .brief-frame')||{}).textContent||'', note: (document.querySelector('#autonomy .brief-hero .brief-note')||{}).textContent||'' })");
      assert.match(heroEn.frame, /Level 3/);
      assert.equal(/[\u4e00-\u9fff]/.test(heroEn.note), false, 'ready autonomy description is English after language switch');
      assert.match(heroEn.note, /bounded actions|grant/i);
      await ev("localStorage.setItem('hozo-lang','zh'); applyLang(); true");
      // level 1 needs no evidence
      await ev("window.confirm=()=>true; var s=document.getElementById('autonomyLevel'); s.value='1'; document.getElementById('autonomySave').click(); true");
      await domWait(ev, "!!document.querySelector('#autonomy .brief-frame') && document.querySelector('#autonomy .brief-frame').textContent.indexOf('级别 1') >= 0", 'level 1 granted');
      await idle();
      const level1 = await ev("({ ev: document.getElementById('autonomyEvidence').innerText, notice: document.getElementById('notice').innerText, noticeHidden: document.getElementById('notice').hidden })");
      assert.match(level1.ev, /没有静态证据门槛/);
      assert.match(level1.ev, /当前没有校准暂缓/);
      assert.equal(/下一等级|自动证据不足/.test(level1.ev), false, 'old static gate copy is gone');
      assert.match(level1.notice, /自主等级已更新为 1/);
      assert.equal(level1.noticeHidden, false);
      // switching views clears the global notice
      await ev("document.querySelector('#tabs button[data-view=observability]').click(); true");
      await domWait(ev, "document.getElementById('notice').hidden === true", 'view switch clears global notice');
      await idle();
      await ev("setView('settings'); setSettingsTab('autonomy'); true");
      await domWait(ev, "!!document.getElementById('autonomyEvidence')", 'autonomy visible again');
      // 1 -> 3 jump is allowed now (no adjacent-only step restriction); it succeeds directly.
      await ev("window.confirm=()=>true; var s=document.getElementById('autonomyLevel'); s.value='3'; document.getElementById('autonomySave').click(); true");
      await domWait(ev, "!!document.querySelector('#autonomy .brief-frame') && document.querySelector('#autonomy .brief-frame').textContent.indexOf('级别 3') >= 0", 'level 3 granted via direct jump');
      await idle();
      const jumped = await ev("({ notice: document.getElementById('notice').innerText, errorHidden: document.getElementById('autonomyError').hidden })");
      assert.match(jumped.notice, /自主等级已更新为 3/);
      assert.equal(jumped.errorHidden, true);
      const afterJump: any = await (await fetch(ui.url + 'api/autonomy')).json();
      assert.equal(afterJump.level, 3, '1 -> 3 jump changed the granted level directly');
      // invalid level code (not reachable via the select) still reports inline, never via #notice.
      await ev("postAutonomyChange({level:9}, null).then(function(){ return true })");
      await domWait(ev, "!document.getElementById('autonomyError').hidden", 'inline autonomy error shown');
      const err = await ev("({ text: document.getElementById('autonomyError').innerText, noticeHidden: document.getElementById('notice').hidden, noticeText: document.getElementById('notice').innerText, level: (document.querySelector('#autonomy .brief-frame') || {}).innerText || '' })");
      assert.match(err.text, /等级无效（需 0–3）/);
      assert.equal(/level 2 requires evidence|regretRate|samples/.test(err.text), false, 'no raw English backend string in primary UI');
      assert.equal(err.noticeHidden, true, 'autonomy error must not leak into #notice');
      assert.equal(err.noticeText, '');
      assert.match(err.level, /级别 3/);
      // switching settings subtab also clears notice
      await ev("notice('temporary'); setSettingsTab('general'); true");
      await domWait(ev, "document.getElementById('notice').hidden === true", 'settings tab switch clears notice');
      // success notices are ephemeral
      await ev("notice('ephemeral', 30); true");
      await domWait(ev, "document.getElementById('notice').hidden === true", 'notice auto-hides', 2500);
    });
  } finally { await ui.close(); if (prevConfig === undefined) delete process.env.HOZO_CONFIG; else process.env.HOZO_CONFIG = prevConfig; }
});

test('real DOM: ready autonomy hero follows effective policy, not just the configured level', { skip: domChrome ? false : 'Chrome/Edge not installed' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-ui-policy-hero-dom-'));
  const fp = join(dir, 'frame.md');
  writeFrame(fp, { goal: 'g', doneWhen: 'd', never: [] });
  const raw = readFileSync(fp, 'utf8');
  const fm = raw.match(/```yaml\n([\s\S]*?)\n```/);
  assert.ok(fm);
  const fdoc = parseDocument(fm![1]);
  fdoc.set('policies', ['P-ATTN-03']);
  fdoc.set('autonomy', { level: 2 });
  writeFileSync(fp, raw.replace(fm![0], '```yaml\n' + fdoc.toString() + '```'));
  const prevConfig = process.env.HOZO_CONFIG;
  const readyCfg = join(dir, 'ready-config.json');
  writeFileSync(readyCfg, JSON.stringify({ model: { provider: 'deepseek', name: 'deepseek-flash', apiKey: 'sk-test-ready' } }));
  process.env.HOZO_CONFIG = readyCfg;
  const ui = await startUiServer({ port: 0, ledgerPath: join(dir, 'l.jsonl'), framePath: fp, workspace: join(dir, 'ws'), token: 'policy-hero-dom-token' });
  try {
    const api: any = await (await fetch(ui.url + 'api/autonomy')).json();
    assert.deepEqual(api.capabilities, ['prepare_context'], 'API capabilities are policy-filtered');
    assert.deepEqual(api.capabilityStatus.filter((c: any) => c.granted).map((c: any) => c.id), ['prepare_context']);
    await withRealDom(ui.url, async (ev) => {
      await domWait(ev, "typeof setView === 'function' && typeof setSettingsTab === 'function'", 'ui loaded');
      await ev("setView('settings'); setSettingsTab('autonomy'); true");
      await domWait(ev, "!!document.querySelector('#autonomy .brief-frame') && (document.querySelector('#autonomy .brief-frame').textContent||'').indexOf('级别 2') >= 0", 'policy-limited autonomy hero rendered');
      const zh = await ev("(document.querySelector('#autonomy .brief-hero .brief-note')||{}).textContent||''");
      assert.match(zh, /仅能准备上下文/);
      assert.match(zh, /P-ATTN-02/);
      assert.equal(/可自愈放行、低风险吸收，并准备上下文/.test(zh), false, 'hero must not claim policy-gated capabilities when P-ATTN-02 is missing');
      await ev("localStorage.setItem('hozo-lang','en'); applyLang(); true");
      const en = await ev("(document.querySelector('#autonomy .brief-hero .brief-note')||{}).textContent||''");
      assert.match(en, /Can prepare context only/);
      assert.equal(/Can self-heal, absorb low-risk outcomes/.test(en), false);
    });
  } finally {
    await ui.close();
    if (prevConfig === undefined) delete process.env.HOZO_CONFIG; else process.env.HOZO_CONFIG = prevConfig;
  }
});

test('real DOM: level-3 hero reflects a usable bounded_act grant while P-ATTN-02 is absent', { skip: domChrome ? false : 'Chrome/Edge not installed' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-ui-policy-hero-l3-dom-'));
  const fp = join(dir, 'frame.md');
  writeFrame(fp, { goal: 'g', doneWhen: 'd', never: [] });
  const raw = readFileSync(fp, 'utf8');
  const fm = raw.match(/```yaml\n([\s\S]*?)\n```/);
  assert.ok(fm);
  const fdoc = parseDocument(fm![1]);
  fdoc.set('policies', ['P-ATTN-03']);
  fdoc.set('autonomy', { level: 3, actionGrants: [{ capability: 'dsh.approval', verb: 'allow_once' }] });
  writeFileSync(fp, raw.replace(fm![0], '```yaml\n' + fdoc.toString() + '```'));
  const prevConfig = process.env.HOZO_CONFIG;
  const readyCfg = join(dir, 'ready-config.json');
  writeFileSync(readyCfg, JSON.stringify({ model: { provider: 'deepseek', name: 'deepseek-flash', apiKey: 'sk-test-ready' } }));
  process.env.HOZO_CONFIG = readyCfg;
  const ui = await startUiServer({ port: 0, ledgerPath: join(dir, 'l.jsonl'), framePath: fp, workspace: join(dir, 'ws'), token: 'policy-hero-l3-dom-token' });
  try {
    const api: any = await (await fetch(ui.url + 'api/autonomy')).json();
    assert.deepEqual(api.capabilities.slice().sort(), ['bounded_act', 'prepare_context'], 'bounded_act is effective through the usable grant');
    assert.deepEqual(api.capabilityStatus.filter((c: any) => c.granted).map((c: any) => c.id).sort(), ['bounded_act', 'prepare_context']);
    await withRealDom(ui.url, async (ev) => {
      await domWait(ev, "typeof setView === 'function' && typeof setSettingsTab === 'function'", 'ui loaded');
      await ev("setView('settings'); setSettingsTab('autonomy'); true");
      await domWait(ev, "!!document.querySelector('#autonomy .brief-frame') && (document.querySelector('#autonomy .brief-frame').textContent||'').indexOf('级别 3') >= 0", 'policy-limited level-3 autonomy hero rendered');
      const zh = await ev("(document.querySelector('#autonomy .brief-hero .brief-note')||{}).textContent||''");
      assert.match(zh, /有界动作/, 'hero names the effective bounded_act capability');
      assert.match(zh, /P-ATTN-02/);
      assert.equal(/仅能准备上下文/.test(zh), false, 'hero must not call bounded_act inactive when it is granted');
      await ev("localStorage.setItem('hozo-lang','en'); applyLang(); true");
      const en = await ev("(document.querySelector('#autonomy .brief-hero .brief-note')||{}).textContent||''");
      assert.match(en, /bounded actions/i);
      assert.match(en, /Self-heal/);
      assert.equal(/Can prepare context only/.test(en), false);
      assert.equal(/Bounded actions still need per-item grants/.test(en), false, 'hero must not imply the usable grant is missing');
    });
  } finally {
    await ui.close();
    if (prevConfig === undefined) delete process.env.HOZO_CONFIG; else process.env.HOZO_CONFIG = prevConfig;
  }
});

test('real DOM: Hozo disabled banner and ungranted capabilities when Judge/Prepare not ready', { skip: domChrome ? false : 'Chrome/Edge not installed' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-ui-readiness-dom-'));
  const fp = join(dir, 'frame.md');
  writeFrame(fp, { goal: 'g', doneWhen: 'd', never: [] });
  writeFileSync(fp, readFileSync(fp, 'utf8').replace('  actionGrants: []', '  actionGrants:\n    - { capability: dsh.approval, verb: allow_once }'));
  const ledger = new Ledger(join(dir, 'l.jsonl'));
  const prevConfig = process.env.HOZO_CONFIG;
  const mockCfg = join(dir, 'mock-config.json');
  writeFileSync(mockCfg, JSON.stringify({ model: { provider: 'mock', name: 'mock-model' } }));
  process.env.HOZO_CONFIG = mockCfg;
  const ui = await startUiServer({ port: 0, ledgerPath: ledger.filePath, framePath: fp, workspace: join(dir, 'ws'), token: 'readiness-dom-token' });
  try {
    await withRealDom(ui.url, async (ev) => {
      await domWait(ev, "!!document.getElementById('autonomyDisabled') && document.querySelectorAll('#autonomyCapabilities .autonomy-row').length === 4", 'readiness disabled autonomy rendered');
      const info = await ev("(() => { var d=document.getElementById('autonomyDisabled'); var rows=Array.from(document.querySelectorAll('#autonomyCapabilities .autonomy-row')).map(function(r){return r.innerText}); var ar=Array.from(document.querySelectorAll('#autonomy .autonomy-row')).map(function(r){return r.innerText}).filter(function(t){return t.indexOf('dsh.approval')>=0}); var heads=Array.from(document.querySelectorAll('#autonomy h3')).map(function(h){return h.innerText}); return { dis: d.innerText, rows: rows, hero: (document.querySelector('#autonomy .brief-eyebrow')||{}).innerText||'', frame: (document.querySelector('#autonomy .brief-frame')||{}).innerText||'', revoke: !!document.getElementById('autonomyRevoke'), actionRows: ar, heads: heads, grantRevoke: !!document.querySelector('#autonomy button') }; })()");
      assert.match(info.dis, /Hozo 未启用/);
      assert.match(info.dis, /Judge/);
      assert.match(info.dis, /Prepare/);
      assert.match(info.hero, /未启用/);
      assert.match(info.frame, /级别 3/);
      assert.equal(info.rows.length, 4);
      assert.equal(info.rows.some((r: string) => r.includes('打回伪注意力')), false, 'unwired reject_pseudo is not exposed as a capability row');
      assert.equal(info.rows.some((r: string) => r.includes('已授权')), false, 'no capability claims granted while Hozo disabled');
      assert.equal(info.revoke, true, 'revoke stays accessible even when effective level is 0');
      assert.equal(info.actionRows.length, 1);
      assert.match(info.actionRows[0], /未生效/);
      assert.match(info.heads.join(' '), /Hozo 未启用/);
      await ev("window.confirm=()=>true; var s=document.getElementById('autonomyLevel'); s.value='3'; document.getElementById('autonomyNote').value='keep-3'; document.getElementById('autonomySave').click(); true");
      await domWait(ev, "document.getElementById('notice').innerText.indexOf('已保存配置等级 3')>=0", 'unready save toast explains configured vs effective level');
      const toast = await ev("document.getElementById('notice').innerText");
      assert.match(toast, /Hozo 未启用/);
      assert.match(toast, /生效等级 0/);
    });
  } finally {
    await ui.close();
    if (prevConfig === undefined) delete process.env.HOZO_CONFIG; else process.env.HOZO_CONFIG = prevConfig;
  }
});

test('real DOM: new ledger status auto-refreshes for Today/Judge, refreshes on view switch, and Settings edits survive polling', { skip: domChrome ? false : 'Chrome/Edge not installed' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-ui-live-dom-'));
  const fp = join(dir, 'frame.md');
  writeFrame(fp, { goal: 'g', doneWhen: 'd', never: [] });
  const raw = readFileSync(fp, 'utf8');
  const fm = raw.match(/```yaml\n([\s\S]*?)\n```/);
  assert.ok(fm);
  const fdoc = parseDocument(fm![1]);
  fdoc.set('windows', [{ id: 'always', start: '00:00', end: '23:59', depth: 'deep', days: ['all'] }]);
  writeFileSync(fp, raw.replace(fm![0], '```yaml\n' + fdoc.toString() + '```'));
  const ledger = new Ledger(join(dir, 'l.jsonl'));
  const addReq = (id: string, summary: string) => {
    const r: AttentionRequest = { id, source: 'test', summary, class: 'decide', priority: 2 };
    ledger.append({ kind: 'request_received', at: new Date().toISOString(), request: r });
    appendTestAllocation(ledger, r, { requestIds: [id], revision: 1, form: 'now', decidedAt: new Date().toISOString() });
  };
  addReq('live-1', 'LIVE initial item');
  const previousDir = process.env.HOZO_ATTENTION_DIR;
  process.env.HOZO_ATTENTION_DIR = dir;
  const ui = await startUiServer({ port: 0, ledgerPath: ledger.filePath, framePath: fp, workspace: join(dir, 'ws'), token: 'live-token' });
  try {
    await withRealDom(ui.url, async (ev) => {
      await domWait(ev, "!!document.querySelector('#todayList .card') && document.body.innerHTML.indexOf('LIVE initial item') >= 0", 'initial render', 15000);
      const firstUpdated = await ev("document.getElementById('updated').textContent");
      assert.match(String(firstUpdated), /^更新于 \d\d:\d\d:\d\d$/);
      // Today auto-refresh: new ledger events appear without clicking Refresh.
      addReq('live-2', 'LIVE auto refreshed item');
      await domWait(ev, "document.body.innerHTML.indexOf('LIVE auto refreshed item') >= 0", 'Today auto-refresh shows new ledger status', 12000);
      const secondUpdated = await ev("document.getElementById('updated').textContent");
      assert.match(String(secondUpdated), /^更新于 \d\d:\d\d:\d\d$/);
      const stampSeconds = (v: unknown) => { const m = /^更新于 (\d\d):(\d\d):(\d\d)$/.exec(String(v)); return m ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) : -1; };
      assert.ok(stampSeconds(secondUpdated) >= stampSeconds(firstUpdated), 'updated timestamp is refreshed after auto-refresh');
      // Judge visible: the same poll reloads its spans/data.
      await ev("document.querySelector('#tabs button[data-view=observability]').click(); true");
      await domWait(ev, "document.getElementById('view-observability').hidden === false && document.getElementById('hobsOverview').textContent.length > 0", 'judge view shown');
      const beforeJudge = await ev("document.getElementById('updated').textContent");
      mkdirSync(join(dir, 'workspace', 'state'), { recursive: true });
      writeFileSync(join(dir, 'workspace', 'state', 'judge-spans.jsonl'), JSON.stringify({ at: new Date().toISOString(), requestId: 'live-judge-span', stage: 'judge', engine: 'runtime', provider: 'deepseek', modelId: 'judge-poll-model', classification: 'outcome', form: 'batch', latencyMs: 9999, inputTokens: 1, outputTokens: 1, cost: 0.01, cutHash: 'pollcut' }) + '\n');
      addReq('live-3', 'LIVE judge-view auto refreshed item');
      await domWait(ev, "document.getElementById('hobsRequests').textContent.indexOf('LIVE judge-view auto refreshed item') >= 0 && document.getElementById('hobsStages').textContent.indexOf('judge-poll-model') >= 0", 'auto-refresh while Judge visible also reloads judge spans', 12000);
      const afterJudge = await ev("document.getElementById('updated').textContent");
      assert.match(String(afterJudge), /^更新于 \d\d:\d\d:\d\d$/);
      const judgeStampSeconds = (v: unknown) => { const m = /^更新于 (\d\d):(\d\d):(\d\d)$/.exec(String(v)); return m ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) : -1; };
      assert.ok(judgeStampSeconds(afterJudge) >= judgeStampSeconds(beforeJudge), 'updated timestamp is refreshed while Judge is visible');
      // Settings editing: polling must not rebuild the form or lose inputs.
      await ev("document.querySelector('#tabs button[data-view=settings]').click(); true");
      await domWait(ev, "!!document.getElementById('frameGoal') && !document.querySelector('[data-sec=frame]').hidden", 'frame settings shown');
      await ev("var fg=document.getElementById('frameGoal'); fg.value='draft-in-progress'; fg.dispatchEvent(new Event('input',{bubbles:true})); true");
      addReq('live-4', 'LIVE while-settings item');
      await new Promise(r => setTimeout(r, 5600));
      const afterWait = await ev("({ value: document.getElementById('frameGoal').value, hasNew: document.body.innerHTML.indexOf('LIVE while-settings item') >= 0 })");
      assert.equal(afterWait.value, 'draft-in-progress', 'polling skips Settings so the edit is preserved');
      assert.equal(afterWait.hasNew, false, 'Settings is not reloaded by the 5s poll');
      // Switching into a non-settings view refreshes immediately (no extra poll wait).
      await ev("document.querySelector('#tabs button[data-view=today]').click(); true");
      await domWait(ev, "document.body.innerHTML.indexOf('LIVE while-settings item') >= 0", 'view switch refreshes immediately', 2500);
    });
  } finally {
    await ui.close();
    if (previousDir === undefined) delete process.env.HOZO_ATTENTION_DIR; else process.env.HOZO_ATTENTION_DIR = previousDir;
  }
});

test('Observability page: range-filtered judge summary, provenance and unconfigured-model note', { skip: domChrome ? false : 'Chrome/Edge not installed' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-obs-page-'));
  const previousDir = process.env.HOZO_ATTENTION_DIR;
  const previousConfig = process.env.HOZO_CONFIG;
  const previousKey = process.env.DEEPSEEK_API_KEY;
  process.env.HOZO_ATTENTION_DIR = dir;
  const cfg = join(dir, 'hozo.config.json');
  writeFileSync(cfg, JSON.stringify({ version: '1.0', model: { provider: 'deepseek', name: 'deepseek-flash', apiKey: '' } }));
  process.env.HOZO_CONFIG = cfg;
  delete process.env.DEEPSEEK_API_KEY;
  invalidateModelStatusCache();
  const fp = join(dir, 'frame.md');
  writeFrame(fp, { goal: 'g', doneWhen: 'd', never: [] });
  mkdirSync(join(dir, 'workspace', 'state'), { recursive: true });
  const nowMs = Date.now();
  const times = [
    new Date(nowMs - 60_000).toISOString(), new Date(nowMs - 30_000).toISOString(),
    new Date(nowMs - 3 * 86400_000).toISOString(), new Date(nowMs - 3 * 86400_000 + 60_000).toISOString(),
  ];
  const cls = [['outcome', 'batch'], ['signal', 'defer'], ['outcome', 'now'], ['decide', 'batch']];
  const lats = [100, 200, 500, 600];
  const spans = times.map((at, i) => ({ at, requestId: 'judge-' + i, stage: 'judge', engine: 'runtime', provider: 'deepseek', modelId: 'deepseek-flash', classification: cls[i][0], form: cls[i][1], latencyMs: lats[i], inputTokens: 10, outputTokens: 5, cost: 0.001, cutHash: 'cut' + i }));
  writeFileSync(join(dir, 'workspace', 'state', 'judge-spans.jsonl'), spans.map(s => JSON.stringify(s)).join('\n') + '\n');
  const ledger = new Ledger(join(dir, 'l.jsonl'));
  const ui = await startUiServer({ port: 0, ledgerPath: ledger.filePath, framePath: fp, workspace: join(dir, 'ws'), token: 'judge-token' });
  try {
    const st: any = await (await fetch(ui.url + 'api/status')).json();
    assert.equal(st.model.judge.key, false);
    assert.equal(st.model.judge.provider, 'deepseek');
    assert.equal(st.judgeSpans.length, 4);
    const o24: any = await (await fetch(ui.url + 'api/observability?range=24h', { headers: { 'x-hozo-token': 'judge-token' } })).json();
    assert.equal(o24.judge.total, 2, 'API judge summary is filtered to the range (not the last 50 of all spans)');
    assert.equal(o24.judge.summary.knownCost, 0.002);
    const obsHtml = await (await fetch(ui.url)).text();
    for (const pair of [
      '"outcome absorbed":"结果类本地记录（历史）"',
      '"scheduled":"已排期"',
      '"listed":"无需关注"',
      '"deferred to debt":"已延后"',
      '"accepted and listed":"已接受 · 无需关注"',
      '"outcome absorbed":"Outcome local record (legacy)"',
      '"scheduled":"Scheduled"',
      '"listed":"No attention needed"',
      '"accepted and listed":"Accepted · No attention needed"',
      '"low-risk outcome: local record":"低风险结果：无需关注"',
      '"escape: status":"自检：状态同步 → 无需关注"',
      '"low-risk outcome: local record":"Low-risk outcome: no attention needed"',
      '"escape: status":"Self-check: status sync → no attention needed"',
      '"user pull now":"用户拉到现在"',
      '"user pull now":"Pulled to now by user"',
      'listed:"已列出"',
      "does not change this request's handling record or reopen the request.",
    ]) assert.ok(obsHtml.includes(pair), 'observability P5 label present: ' + pair);
    {
      const zhMap = /var REASON_ZH=(\{.*?\});/.exec(obsHtml);
      const enMap = /var REASON_EN=(\{.*?\});/.exec(obsHtml);
      assert.ok(zhMap && enMap, 'observability reason maps are embedded');
      const mapZh = JSON.parse(zhMap![1]), mapEn = JSON.parse(enMap![1]);
      for (const k of Object.keys(REASON_LABELS)) assert.ok(k in mapZh, 'observability zh reason map covers ' + k);
      for (const k of Object.keys(REASON_LABELS_EN)) assert.ok(k in mapEn, 'observability en reason map covers ' + k);
    }
    for (const old of [
      '"outcome absorbed":"结果类已吸收"',
      '"scheduled":"等窗口"',
      '"listed":"只读摘要"',
      '"accepted and listed":"已接受为只读摘要"',
      '"outcome absorbed":"Outcome absorbed"',
      '"scheduled":"Waiting for window"',
      '"listed":"Read-only digest"',
      '"accepted and listed":"Accepted as read-only digest"',
      'listed:"仅摘要"',
      "does not change Hozo's handled record or reopen the request.",
    ]) assert.equal(obsHtml.includes(old), false, 'observability obsolete label removed: ' + old);
    await withRealDom(ui.url, async (ev) => {
      await domWait(ev, "!!document.querySelector('#brief .brief-frame')", 'initial render', 15000);
      await ev("document.querySelector('#tabs button[data-view=observability]').click(); true");
      await domWait(ev, "document.getElementById('view-observability').hidden === false && !!document.getElementById('hobsJudgeProvenance')", 'observability view + judge provenance rendered');
      let prov = await ev("document.getElementById('hobsJudgeProvenance').textContent");
      assert.match(prov, /当前配置 judge · deepseek\/deepseek-flash · key (missing|缺失)/);
      assert.match(prov, /judge-spans\.jsonl/);
      assert.match(prov, /telemetry，非 ledger/);
      assert.match(prov, /当前未配置 judge 模型；历史 span 仍保留/);
      await ev("document.querySelector('#hobsRanges [data-hobs-range=\"24h\"]').click(); true");
      await domWait(ev, "!!document.querySelector('#hobsJudgeSummary .hobs-stat-value') && document.querySelector('#hobsJudgeSummary .hobs-stat-value').textContent === '2'", '24h judge summary n=2', 15000);
      const sum24 = await ev("document.getElementById('hobsJudgeSummary').textContent");
      assert.match(sum24, /100 ms/);
      assert.equal(sum24.includes('500 ms'), false);
      assert.match(sum24, /0 \(0%\)/);
      assert.match(sum24, /样本 n/);
      await ev("document.querySelector('#hobsRanges [data-hobs-range=\"7d\"]').click(); true");
      await domWait(ev, "document.querySelector('#hobsJudgeSummary .hobs-stat-value') && document.querySelector('#hobsJudgeSummary .hobs-stat-value').textContent === '4'", '7d judge summary n=4', 15000);
      const sum7 = await ev("document.getElementById('hobsJudgeSummary').textContent");
      assert.match(sum7, /200 ms/);
      assert.match(sum7, /500 ms/);
      assert.match(sum7, /\$0\.00400/);
      const listText = await ev("document.getElementById('hobsJudgeList').textContent");
      for (let i = 0; i < 4; i++) assert.ok(listText.includes('judge-' + i), 'judge span list includes judge-' + i);
      const pageText = await ev("document.getElementById('view-observability').textContent");
      assert.match(pageText, /观测/);
      assert.equal(await ev("document.querySelectorAll('#hobsTabs [data-hobs-tab]').length"), 5);
      assert.equal(await ev("Array.from(document.querySelectorAll('#hobsRanges [data-hobs-range]')).map(function(b){return b.getAttribute('data-hobs-range')}).join(',')"), 'today,24h,7d,30d,all');
      // A configured judge hides the unconfigured notice.
      writeFileSync(cfg, JSON.stringify({ version: '1.0', model: { provider: 'deepseek', name: 'deepseek-flash', apiKey: 'sk-test-judge' } }));
      invalidateModelStatusCache();
      await ev("(async function(){ await load(); return true })()");
      await domWait(ev, "document.getElementById('hobsJudgeProvenance') && !document.getElementById('hobsJudgeProvenance').textContent.includes('当前未配置 judge 模型')", 'configured model notice cleared');
      prov = await ev("document.getElementById('hobsJudgeProvenance').textContent");
      assert.match(prov, /当前配置 judge · deepseek\/deepseek-flash · key (present|在场|存在|可用|已配置)/);
    });
  } finally {
    await ui.close();
    if (previousDir === undefined) delete process.env.HOZO_ATTENTION_DIR; else process.env.HOZO_ATTENTION_DIR = previousDir;
    if (previousConfig === undefined) delete process.env.HOZO_CONFIG; else process.env.HOZO_CONFIG = previousConfig;
    if (previousKey === undefined) delete process.env.DEEPSEEK_API_KEY; else process.env.DEEPSEEK_API_KEY = previousKey;
    invalidateModelStatusCache();
  }
});
test('real DOM: observability overview, routing, stages and requests render from ledger with honest unmeasured labels', { skip: domChrome ? false : 'Chrome/Edge not installed' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-obs-ui-'));
  const prevDir = process.env.HOZO_ATTENTION_DIR;
  process.env.HOZO_ATTENTION_DIR = dir;
  const fp = join(dir, 'frame.md');
  writeFrame(fp, { goal: 'g', doneWhen: 'd', never: [] });
  const rawFrame = readFileSync(fp, 'utf8');
  const fm = rawFrame.match(/```yaml\n([\s\S]*?)\n```/);
  assert.ok(fm);
  const fdoc = parseDocument(fm![1]);
  fdoc.set('windows', [{ id: 'always', start: '00:00', end: '23:59', depth: 'deep', days: ['all'] }]);
  writeFileSync(fp, rawFrame.replace(fm![0], '```yaml\n' + fdoc.toString() + '```'));
  const now = new Date().toISOString();
  const ledger = new Ledger(join(dir, 'l.jsonl'));
  const req: AttentionRequest = { id: 'obs-ui-1', source: 'test', summary: 'OBS UI sample request', class: 'decide', priority: 2 };
  ledger.append({ kind: 'request_received', at: now, request: req });
  ledger.append({ kind: 'judge', at: now, requestId: 'obs-ui-1', judged: { class: 'decide', priority: 2, form: 'now', v: { disagreement: .5, monitor: .2, option: .2, risk: .2 }, rationale: 'sample rationale' } });
  appendTestAllocation(ledger, req, { requestIds: ['obs-ui-1'], revision: 1, form: 'now', reason: 'judge now | N:1 merge', decidedAt: now });
  const req2: AttentionRequest = { id: 'obs-ui-2', source: 'test', summary: 'OBS UI parametric request', class: 'decide', priority: 2 };
  ledger.append({ kind: 'request_received', at: now, request: req2 });
  appendTestAllocation(ledger, req2, { requestIds: ['obs-ui-2'], revision: 1, form: 'now', reason: 'policy P-ATTN-02 not confirmed: present for human', decidedAt: now });
  ledger.append({ kind: 'prepared', at: now, requestId: 'obs-ui-1', prepared: { requestId: 'obs-ui-1', kind: 'decision_brief', content: 'PREPARED DRAFT BODY', createdAt: now, engine: 'llm' } });
  ledger.append({ kind: 'surfaced', at: now, requestId: 'obs-ui-1' });
  ledger.append({ kind: 'delivery', at: now, requestId: 'obs-ui-1', form: 'now' });
  ledger.append({ kind: 'memory_exposure', at: now, requestId: 'obs-ui-1', stage: 'judge', memoryIds: ['file-memory:index', 'mem_ui'] });
  ledger.append({ kind: 'memory_op', at: now, requestId: 'obs-ui-1', stage: 'judge', op: 'save', ok: true, mutating: true, filename: 'feedback_ui.md' });
  ledger.append({ kind: 'memory_op', at: now, requestId: 'obs-ui-1', stage: 'judge', op: 'save', ok: false, mutating: true, code: 'budget_exhausted' });
  mkdirSync(join(dir, 'memory'), { recursive: true });
  writeFileSync(join(dir, 'memory', 'MEMORY.md'), '# Memory Index\n- [UI sample](feedback_ui.md) — sample memory\n', 'utf8');
  writeFileSync(join(dir, 'memory', 'feedback_ui.md'), '---\nname: UI sample\ndescription: sample memory\ntype: feedback\nlastWriteAt: ' + Date.now() + '\nlastReadAt: ' + Date.now() + '\n---\n\nsample body\n', 'utf8');
  mkdirSync(join(dir, 'workspace', 'state', 'traces'), { recursive: true });
  const traceId = 'attention-judge-obs-ui-1-2026-12-17T04-00-00-000Z';
  writeFileSync(join(dir, 'workspace', 'state', 'judge-spans.jsonl'), JSON.stringify({ at: now, requestId: 'obs-ui-1', stage: 'judge', engine: 'runtime', provider: 'deepseek', modelId: 'judge-ui-model', classification: 'decide', form: 'now', latencyMs: 120, inputTokens: 10, outputTokens: 5, cost: 0.001, costKnown: true, cutHash: 'uicut', traceId }) + '\n');
  writeFileSync(join(dir, 'workspace', 'state', 'traces', traceId + '.jsonl'), [
    { type: 'trace_started', traceId, sessionId: 'attention-judge-obs-ui-1', model: 'judge-ui-model', timestamp: now },
    { type: 'step_started', step: 1, timestamp: now, context: { system: 'TRACE SECRET PROMPT', messages: [] } },
    { type: 'step_completed', step: 1, timestamp: now, durationMs: 120, output: { text: 'TRACE OUTPUT TEXT', messages: [] }, usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 } },
    { type: 'trace_finished', timestamp: now, status: 'completed', durationMs: 130 },
  ].map(e => JSON.stringify(e)).join('\n') + '\n');
  mkdirSync(join(dir, 'workspace', 'state', 'usage'), { recursive: true });
  writeFileSync(join(dir, 'workspace', 'state', 'usage', 'usage.jsonl'), JSON.stringify({ ts: Date.parse(now), model: 'deepseek-flash', cost: 0.001, inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 }) + '\n');
  const ui = await startUiServer({ port: 0, ledgerPath: ledger.filePath, framePath: fp, workspace: join(dir, 'ws'), token: 'obs-ui-token' });
  try {
    await withRealDom(ui.url, async (ev) => {
      await domWait(ev, "!!document.querySelector('#brief .brief-frame')", 'initial render', 15000);
      await ev("document.querySelector('#tabs button[data-view=observability]').click(); true");
      await domWait(ev, "!!document.getElementById('hobsKpi') && !!document.querySelector('#hobsTabs [data-hobs-tab=overview]')", 'observability overview rendered', 15000);
      const ov = await ev("({ kpi: document.getElementById('hobsKpi').textContent, text: document.getElementById('hobsOverview').textContent, updated: document.getElementById('obsUpdated').textContent })");
      assert.match(ov.kpi, /judge-ui-model|1/);
      assert.match(ov.text, /OBS UI sample request/);
      assert.match(ov.text, /去向 · 最新处置/);
      assert.match(ov.text, /usage/);
      assert.match(ov.updated, /^更新于 \d\d:\d\d:\d\d/);
      const obsNow = await ev("document.getElementById('hobsNow').textContent");
      for (const label of ['当前窗', '已排期', '已延后', '已过期', '无需关注', '异常记录', '已结束']) {
        assert.ok(obsNow.includes(label), 'observability snapshot shows approved P5 label ' + label + ': ' + obsNow);
      }
      assert.equal(/Hozo 暂缓|Paused by Hozo|你延后|Deferred by you|未了结|Open /.test(obsNow), false, 'observability snapshot has no obsolete count labels: ' + obsNow);
      assert.ok(await ev("!!document.getElementById('hobsActivityChart')"));
      // Routing tab: latest decision chain and recorded reason.
      await ev("document.querySelector('#hobsTabs [data-hobs-tab=routing]').click(); true");
      await domWait(ev, "document.getElementById('hobsRouting').hidden === false && document.getElementById('hobsRouteLatest').textContent.indexOf('最近一次决定') >= 0", 'routing tab rendered');
      const rt = await ev("document.getElementById('hobsRouting').textContent");
      assert.match(rt, /最近一次决定/);
      assert.match(rt, /judge now/);
      assert.match(rt, /逐门槛过程未记录/);
      assert.match(rt, /模型判断现在 · N:1 合并/, 'compound reason uses server-provided canonical label');
      assert.match(rt, /策略 P-ATTN-02 未在帧中确认，交你判断/, 'parametric reason uses server-provided canonical label');
      assert.ok(await ev("document.getElementById('hobsOverview').hidden === true && document.getElementById('hobsRouting').hidden === false"));
      // Stages tab: judge summary + prepare latest/all toggle + honest unmeasured marker.
      await ev("document.querySelector('#hobsTabs [data-hobs-tab=stages]').click(); true");
      await domWait(ev, "document.getElementById('hobsStages').hidden === false && !!document.getElementById('hobsJudgeSummary')", 'stages tab rendered');
      const stg = await ev("document.getElementById('hobsStages').textContent");
      assert.match(stg, /判断 (Judge|判断)/);
      assert.match(stg, /转化 (Prepare|预备)/);
      assert.match(stg, /judge-ui-model/);
      assert.match(stg, /延迟 \/ tokens \/ 成本 \/ 错误：已写入 state\/stage-spans\.jsonl/);
      assert.match(stg, /PREPARED DRAFT BODY/);
      assert.ok(await ev("!!document.querySelector('#hobsPreparePanel .hobs-prep')"));
      // Requests tab: list, search, detail and safe trace metadata.
      await ev("document.querySelector('#hobsTabs [data-hobs-tab=requests]').click(); true");
      await domWait(ev, "document.getElementById('hobsRequests').hidden === false && !!document.querySelector('#hobsRequestList details.hobs-request')", 'requests tab rendered');
      const beforeSearch = await ev("document.getElementById('hobsRequestList').textContent");
      assert.match(beforeSearch, /OBS UI sample request/);
      await ev("var i=document.getElementById('hobsSearch'); i.value='no-such-request-xyz'; i.dispatchEvent(new Event('input',{bubbles:true})); true");
      await domWait(ev, "document.getElementById('hobsRequestList').textContent.indexOf('没有匹配的请求') >= 0", 'search empty state');
      await ev("var i=document.getElementById('hobsSearch'); i.value='obs-ui-1'; i.dispatchEvent(new Event('input',{bubbles:true})); true");
      await domWait(ev, "!!document.querySelector('#hobsRequestList details.hobs-request')", 'search restores row');
      await ev("document.querySelector('#hobsRequestList details.hobs-request > summary').click(); true");
      await domWait(ev, "!!document.querySelector('#hobsRequestList details.hobs-request[open]')", 'request details open');
      const detail = await ev("document.querySelector('#hobsRequestList details.hobs-request').textContent");
      assert.match(detail, /时间花在哪里/);
      assert.match(detail, /原始字段/);
      // safe metadata trace (no raw by default; raw is behind a second explicit fetch)
      await ev("Array.from(document.querySelectorAll('#hobsRequestList button')).find(function(b){return b.textContent.indexOf('查看调用 trace')>=0}).click(); true");
      await domWait(ev, "!!document.querySelector('#hobsRequestList .hobs-trace-panel')", 'trace metadata panel rendered');
      const tr = await ev("document.querySelector('#hobsRequestList .hobs-trace-panel').textContent");
      assert.match(tr, /调用 trace · completed/);
      assert.match(tr, /step 1/);
      assert.equal(tr.includes('TRACE SECRET PROMPT'), false, 'trace raw prompt is not in the default metadata response');
      assert.match(tr, /隐藏原文|显示原文/);
      // The raw details fetch uses the real fetch promise chain and renders system/output fields textually.
      await ev("document.querySelector('#hobsRequestList .hobs-trace-raw > summary').click(); true");
      await domWait(ev, "!!document.querySelector('#hobsRequestList .hobs-raw-content') && document.querySelector('#hobsRequestList .hobs-raw-content').textContent.indexOf('TRACE SECRET PROMPT') >= 0", 'raw trace content rendered');
      const rawTrace = await ev("document.querySelector('#hobsRequestList .hobs-raw-content').textContent");
      assert.match(rawTrace, /TRACE OUTPUT TEXT/);
      assert.equal(rawTrace.includes('读取原文失败'), false, 'raw fetch chain must not fail after starting');
      // Memory tab: read-only memory exposure/tool ops/file index panel renders even when empty.
      await ev("document.querySelector('#hobsTabs [data-hobs-tab=memory]').click(); true");
      await domWait(ev, "document.getElementById('hobsMemory').hidden === false && !!document.getElementById('hobsMemoryPanel')", 'memory tab rendered');
      const mt = await ev("document.getElementById('hobsMemory').textContent");
      assert.match(mt, /记忆/);
      assert.ok(await ev("!!document.getElementById('hobsMemoryStats')"));
      assert.ok(await ev("!!document.getElementById('hobsMemoryFiles')"));
      assert.match(mt, /file-memory:index, mem_ui/);
      assert.match(mt, /feedback_ui\.md/);
      assert.match(mt, /budget_exhausted/);
      const em = await ev("document.getElementById('hobsMemoryFiles').textContent");
      assert.match(em, /1 \/ 200/);
      assert.match(em, /主题 1 \/ 200|topics 1 \/ 200/);
    });
  } finally {
    await ui.close();
    if (prevDir === undefined) delete process.env.HOZO_ATTENTION_DIR; else process.env.HOZO_ATTENTION_DIR = prevDir;
  }
});

test('real DOM: observability shows unknown cost honestly, renders unrecorded bars, and ignores stale range responses', { skip: domChrome ? false : 'Chrome/Edge not installed' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-obs-unknown-'));
  const prevDir = process.env.HOZO_ATTENTION_DIR;
  process.env.HOZO_ATTENTION_DIR = dir;
  const fp = join(dir, 'frame.md');
  writeFrame(fp, { goal: 'g', doneWhen: 'd', never: [] });
  const rawFrame = readFileSync(fp, 'utf8');
  const fm = rawFrame.match(/```yaml\n([\s\S]*?)\n```/);
  assert.ok(fm);
  const fdoc = parseDocument(fm![1]);
  fdoc.set('windows', [{ id: 'always', start: '00:00', end: '23:59', depth: 'deep', days: ['all'] }]);
  writeFileSync(fp, rawFrame.replace(fm![0], '```yaml\n' + fdoc.toString() + '```'));
  const base = Date.now();
  const mk = (id: string, at: string, latencyMs: number, extra: Record<string, unknown> = {}) => ({
    at, requestId: id, stage: 'judge', engine: 'runtime', provider: 'deepseek', modelId: 'deepseek-flash',
    classification: 'decide', form: 'now', latencyMs, inputTokens: 10, outputTokens: 5, cost: 0.01, costKnown: true, cutHash: 'h-' + id, ...extra,
  });
  const spans = [
    mk('recent-known', new Date(base - 60_000).toISOString(), 100),
    mk('recent-unknown', new Date(base - 30_000).toISOString(), 200, { cost: 0, costKnown: false, classification: 'signal', form: 'batch' }),
    mk('mid-known', new Date(base - 3 * 86400_000).toISOString(), 400, { cost: 0.02 }),
    mk('old-known', new Date(base - 10 * 86400_000).toISOString(), 500, { cost: 0.03 }),
  ];
  mkdirSync(join(dir, 'workspace', 'state'), { recursive: true });
  writeFileSync(join(dir, 'workspace', 'state', 'judge-spans.jsonl'), spans.map(s => JSON.stringify(s)).join('\n') + '\n');
  const ledger = new Ledger(join(dir, 'l.jsonl'));
  const ui = await startUiServer({ port: 0, ledgerPath: ledger.filePath, framePath: fp, workspace: join(dir, 'ws'), token: 'obs-unknown-token' });
  try {
    await withRealDom(ui.url, async (ev) => {
      await domWait(ev, "!!document.querySelector('#brief .brief-frame')", 'initial render', 15000);
      await ev("document.querySelector('#tabs button[data-view=observability]').click(); true");
      await domWait(ev, "document.getElementById('view-observability').hidden === false && !!document.getElementById('hobsJudgeProvenance')", 'observability view rendered', 15000);
      await ev("document.querySelector('#hobsRanges [data-hobs-range=\"30d\"]').click(); true");
      await domWait(ev, "document.getElementById('view-observability').getAttribute('data-displayed-range') === '30d' && document.querySelector('#hobsJudgeSummary .hobs-stat-value') && document.querySelector('#hobsJudgeSummary .hobs-stat-value').textContent === '4'", '30d summary loaded', 15000);
      const sum = await ev("document.getElementById('hobsJudgeSummary').textContent");
      assert.match(sum, /未计价/);
      assert.equal(sum.includes('$0.00000'), false, 'unknown-priced span is not presented as a known zero cost in the summary');
      const aRows = await ev("Array.from(document.querySelectorAll('#hobsActivity .hobs-table tr')).map(function(r){return r.textContent})");
      const aUnpriced = aRows.filter(function(r: string){return r.indexOf('未计价') >= 0});
      assert.ok(aUnpriced.length > 0, 'bucket data table labels unknown cost');
      assert.equal(aUnpriced.some(function(r: string){return r.indexOf('$0.00000') >= 0}), false, 'unknown-cost bucket is not rendered as $0.00000');
      const badTip = await ev("Array.from(document.querySelectorAll('#hobsActivityChart .hobs-barcol')).filter(function(c){return c.title.indexOf('未计价') >= 0 && c.title.indexOf('$0.00000') >= 0}).length");
      assert.equal(badTip, 0, 'unknown-cost activity tooltip must not say $0.00000');
      assert.equal(await ev("Array.from(document.querySelectorAll('#hobsActivityChart .hobs-barcol')).some(function(c){return c.title.indexOf('未计价') >= 0})"), true);
      const jRows = await ev("Array.from(document.querySelectorAll('#hobsJudgePanel .hobs-table tr')).map(function(r){return r.textContent})");
      const jUnpriced = jRows.filter(function(r: string){return r.indexOf('未计价') >= 0});
      assert.ok(jUnpriced.length > 0, 'judge bucket data table labels unknown cost');
      assert.equal(jUnpriced.some(function(r: string){return r.indexOf('$0.00000') >= 0}), false);
      const jOut = await ev("Array.from(document.querySelectorAll('#hobsJudgeChart .hobs-barcol')).filter(function(c){return c.title.indexOf('未计价') >= 0 && c.title.indexOf('$0.00000') >= 0}).length");
      assert.equal(jOut, 0);
      assert.ok(await ev("Array.from(document.querySelectorAll('#hobsJudgeChart .hobs-barcol')).some(function(c){return c.title.indexOf('未计价') >= 0})"));
      // Unrecorded hatched bars must be visible (not 0px) in overview and judge charts.
      const uHeights = await ev("Array.from(document.querySelectorAll('#hobsActivityChart .hobs-barcol.unrecorded .hobs-bar')).map(function(b){return b.style.height})");
      assert.ok(uHeights.length > 0, 'overview has unrecorded buckets for 30d');
      assert.ok(uHeights.every(function(h: string){return h === '46px'}), 'unrecorded overview bars have visible height');
      const uRect = await ev("(function(){var b=document.querySelector('#hobsActivityChart .hobs-barcol.unrecorded .hobs-bar');return b?b.getBoundingClientRect().height:0})()");
      assert.ok(Number(uRect) > 0, 'unrecorded overview bar is visible in the real DOM');
      const juHeights = await ev("Array.from(document.querySelectorAll('#hobsJudgeChart .hobs-barcol.unrecorded .hobs-bar')).map(function(b){return b.style.height})");
      assert.ok(juHeights.length > 0, 'judge has unrecorded buckets for 30d');
      assert.ok(juHeights.every(function(h: string){return h === '46px'}), 'unrecorded judge bars have visible height');
      // Stale range response: delay the 24h request but immediately switch to 7d.
      await ev("(function(){window.__realFetch=window.fetch;window.__delayObsOnce=true;window.fetch=function(u,o){var url=String(u);if(window.__delayObsOnce&&url.indexOf('/api/observability?range=24h')>=0){window.__delayObsOnce=false;return new Promise(function(resolve,reject){setTimeout(function(){window.__realFetch(url,{headers:(o&&o.headers)||{}}).then(resolve,reject)},400)})}return window.__realFetch(u,o)}})(); true");
      await ev("document.querySelector('#hobsRanges [data-hobs-range=\"24h\"]').click(); document.querySelector('#hobsRanges [data-hobs-range=\"7d\"]').click(); true");
      await domWait(ev, "document.getElementById('view-observability').getAttribute('data-displayed-range') === '7d' && document.querySelector('#hobsJudgeSummary .hobs-stat-value').textContent === '3'", '7d response became current after rapid switch', 15000);
      await new Promise(r => setTimeout(r, 750));
      const finalState = await ev("({range: document.getElementById('view-observability').getAttribute('data-displayed-range'), n: document.querySelector('#hobsJudgeSummary .hobs-stat-value').textContent, h2: document.querySelector('#hobsOverviewPanel h2').textContent, err: document.getElementById('hobsError').hidden})");
      assert.equal(finalState.range, '7d');
      assert.equal(finalState.n, '3', 'the stale 24h response (n=2) never overwrote the 7d data (n=3)');
      assert.match(finalState.h2, /7 天/);
      assert.equal(finalState.err, true);
    });
  } finally {
    await ui.close();
    if (prevDir === undefined) delete process.env.HOZO_ATTENTION_DIR; else process.env.HOZO_ATTENTION_DIR = prevDir;
  }
});

test('real DOM: observability empty range distinguishes history outside and offers view all', { skip: domChrome ? false : 'Chrome/Edge not installed' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-obs-history-'));
  const prevDir = process.env.HOZO_ATTENTION_DIR;
  process.env.HOZO_ATTENTION_DIR = dir;
  const fp = join(dir, 'frame.md');
  writeFrame(fp, { goal: 'g', doneWhen: 'd', never: [] });
  const rawFrame = readFileSync(fp, 'utf8');
  const fm = rawFrame.match(/```yaml\n([\s\S]*?)\n```/);
  assert.ok(fm);
  const fdoc = parseDocument(fm![1]);
  fdoc.set('windows', [{ id: 'always', start: '00:00', end: '23:59', depth: 'deep', days: ['all'] }]);
  writeFileSync(fp, rawFrame.replace(fm![0], '```yaml\n' + fdoc.toString() + '```'));
  const oldAt = new Date(Date.now() - 10 * 86400_000).toISOString();
  const ledger = new Ledger(join(dir, 'l.jsonl'));
  const req: AttentionRequest = { id: 'history-1', source: 'test', summary: 'HISTORY OUTSIDE RANGE', class: 'decide', priority: 2 };
  ledger.append({ kind: 'request_received', at: oldAt, request: req });
  ledger.append({ kind: 'judge', at: oldAt, requestId: 'history-1', judged: { class: 'decide', priority: 2, form: 'now', v: { disagreement: .5, monitor: .2, option: .2, risk: .2 }, rationale: 'old decide' } });
  appendTestAllocation(ledger, req, { requestIds: ['history-1'], revision: 1, disposition: 'absorb', release: 'self_heal', execution: 'n/a', form: 'batch', visibility: 'listed', priority: 1, reason: 'outcome absorbed', decidedAt: oldAt });
  ledger.append({ kind: 'prepared', at: oldAt, requestId: 'history-1', prepared: { requestId: 'history-1', kind: 'decision_brief', content: 'OLD DRAFT', createdAt: oldAt, engine: 'llm' } });
  mkdirSync(join(dir, 'workspace', 'state'), { recursive: true });
  writeFileSync(join(dir, 'workspace', 'state', 'judge-spans.jsonl'), JSON.stringify({ at: oldAt, requestId: 'history-1', stage: 'judge', engine: 'runtime', provider: 'deepseek', modelId: 'deepseek-flash', classification: 'decide', form: 'now', latencyMs: 100, inputTokens: 5, outputTokens: 2, cost: 0.001, costKnown: true, cutHash: 'history-cut' }) + '\n');
  const ui = await startUiServer({ port: 0, ledgerPath: ledger.filePath, framePath: fp, workspace: join(dir, 'ws'), token: 'obs-history-token' });
  try {
    await withRealDom(ui.url, async (ev) => {
      await domWait(ev, "!!document.querySelector('#brief .brief-frame')", 'initial render', 15000);
      await ev("document.querySelector('#tabs button[data-view=observability]').click(); true");
      await domWait(ev, "document.getElementById('view-observability').hidden === false && !!document.getElementById('hobsJudgeProvenance')", 'observability rendered', 15000);
      await ev("document.querySelector('#hobsRanges [data-hobs-range=\"24h\"]').click(); true");
      await domWait(ev, "document.getElementById('view-observability').getAttribute('data-displayed-range') === '24h'", '24h empty range loaded', 15000);
      const empty = await ev("document.getElementById('hobsEmpty').textContent");
      assert.match(empty, /这个区间没有活动/);
      assert.match(empty, /历史有/);
      assert.ok(await ev("document.getElementById('hobsEmpty').textContent.indexOf('查看全部') >= 0"));
      await ev("document.querySelector('#hobsTabs [data-hobs-tab=stages]').click(); true");
      const jEmpty = await ev("document.getElementById('hobsJudgePanel').textContent");
      assert.match(jEmpty, /这个区间没有 judge span/);
      assert.match(jEmpty, /历史有/);
      const pEmpty = await ev("document.getElementById('hobsPreparePanel').textContent");
      assert.match(pEmpty, /这个区间没有 prepared 事件/);
      assert.match(pEmpty, /历史有/);
      await ev("document.querySelector('#hobsTabs [data-hobs-tab=routing]').click(); true");
      const rEmpty = await ev("document.getElementById('hobsRouteEmpty').textContent");
      assert.match(rEmpty, /这个区间没有路由记录/);
      assert.match(rEmpty, /历史有/);
      await ev("document.querySelector('#hobsTabs [data-hobs-tab=requests]').click(); true");
      const qEmpty = await ev("document.getElementById('hobsRequestList').textContent");
      assert.match(qEmpty, /这个区间没有收到请求/);
      assert.match(qEmpty, /历史有/);
      await ev("document.querySelector('#hobsRanges [data-hobs-range=\"30d\"]').click(); window.__allTabsStillRequests=true; true");
      await domWait(ev, "document.getElementById('view-observability').getAttribute('data-displayed-range') === '30d'", '30d range includes history', 15000);
      const q30 = await ev("document.getElementById('hobsRequestList').textContent");
      assert.match(q30, /HISTORY OUTSIDE RANGE/);
    });
  } finally {
    await ui.close();
    if (prevDir === undefined) delete process.env.HOZO_ATTENTION_DIR; else process.env.HOZO_ATTENTION_DIR = prevDir;
  }
});

test('real DOM: unsaved Settings edits survive view switches and background polling', { skip: domChrome ? false : 'Chrome/Edge not installed' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-ui-unsaved-settings-'));
  const fp = join(dir, 'frame.md');
  writeFrame(fp, { goal: 'g', doneWhen: 'd', never: [] });
  const raw = readFileSync(fp, 'utf8');
  const fm = raw.match(/```yaml\n([\s\S]*?)\n```/);
  assert.ok(fm);
  const fdoc = parseDocument(fm![1]);
  fdoc.set('windows', [{ id: 'always', start: '00:00', end: '23:59', depth: 'deep', days: ['all'] }]);
  writeFileSync(fp, raw.replace(fm![0], '```yaml\n' + fdoc.toString() + '```'));
  const ledger = new Ledger(join(dir, 'l.jsonl'));
  const ui = await startUiServer({ port: 0, ledgerPath: ledger.filePath, framePath: fp, workspace: join(dir, 'ws'), token: 'unsaved-token' });
  try {
    await withRealDom(ui.url, async (ev) => {
      const idle = () => ev("new Promise(function(res){(function chk(){if(!window.__hozoLoadBusy)res(true);else setTimeout(chk,50)})()})");
      await domWait(ev, "!!document.querySelector('#brief .brief-frame')", 'initial render', 15000);
      await ev("setView('settings'); setSettingsTab('frame'); true");
      await domWait(ev, "!!document.getElementById('frameGoal') && !document.querySelector('[data-sec=frame]').hidden", 'frame settings shown');
      await ev("var g=document.getElementById('frameGoal'); g.value='UNSAVED goal - keep me'; g.dispatchEvent(new Event('input',{bubbles:true})); var n=document.getElementById('frameNever'); n.value='UNSAVED never'; n.dispatchEvent(new Event('input',{bubbles:true})); true");
      await ev("document.querySelector('#tabs button[data-view=observability]').click(); true");
      await domWait(ev, "document.getElementById('view-observability').hidden === false", 'judge view shown');
      await idle();
      const afterSwitch = await ev("({ goal: (document.getElementById('frameGoal')||{}).value, never: (document.getElementById('frameNever')||{}).value })");
      assert.equal(afterSwitch.goal, 'UNSAVED goal - keep me', 'switching to Judge preserves unsaved Settings edits');
      assert.equal(afterSwitch.never, 'UNSAVED never');
      await new Promise(r => setTimeout(r, 5600));
      const afterPoll = await ev("({ goal: (document.getElementById('frameGoal')||{}).value, never: (document.getElementById('frameNever')||{}).value })");
      assert.equal(afterPoll.goal, 'UNSAVED goal - keep me', 'background poll on Judge preserves hidden unsaved Settings edits');
      assert.equal(afterPoll.never, 'UNSAVED never');
      await ev("document.querySelector('#tabs button[data-view=settings]').click(); setSettingsTab('frame'); true");
      await domWait(ev, "!document.querySelector('[data-sec=frame]').hidden", 'back to frame settings');
      const back = await ev("({ goal: document.getElementById('frameGoal').value, never: document.getElementById('frameNever').value })");
      assert.equal(back.goal, 'UNSAVED goal - keep me', 'switching back shows the preserved edit');
      assert.equal(back.never, 'UNSAVED never');
    });
  } finally { await ui.close(); }
});

test('real DOM: partially answered DSH question survives blur, polling and view switches', { skip: domChrome ? false : 'Chrome/Edge not installed' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-ui-qform-state-'));
  const fp = join(dir, 'frame.md');
  writeFrame(fp, { goal: 'g', doneWhen: 'd', never: [] });
  const raw = readFileSync(fp, 'utf8');
  const fm = raw.match(/```yaml\n([\s\S]*?)\n```/);
  assert.ok(fm);
  const fdoc = parseDocument(fm![1]);
  fdoc.set('windows', [{ id: 'always', start: '00:00', end: '23:59', depth: 'deep', days: ['all'] }]);
  writeFileSync(fp, raw.replace(fm![0], '```yaml\n' + fdoc.toString() + '```'));
  const ledger = new Ledger(join(dir, 'l.jsonl'));
  const qreq: AttentionRequest = { id: 'q-live-1', source: 'dsh', summary: 'DSH question needing an answer', class: 'decide', priority: 2 };
  ledger.append({ kind: 'request_received', at: '2026-12-16T00:00:00.000Z', request: qreq });
  appendTestAllocation(ledger, qreq, { requestIds: ['q-live-1'], revision: 1, form: 'now', decidedAt: '2026-12-16T00:00:01.000Z' });
  const broker = new DshApprovalBroker();
  broker.openQuestion('q-live-1', [
    { id: 'choice', header: 'Choose', question: 'Which mode?', options: [{ label: 'Fast' }, { label: 'Safe' }] },
    { id: 'multi', header: 'Multi', question: 'Which features?', multiSelect: true, options: [{ label: 'Alpha' }, { label: 'Beta' }] },
    { id: 'free', header: 'Free', question: 'Anything else?' },
  ] as any);
  const ui = await startUiServer({ port: 0, ledgerPath: ledger.filePath, framePath: fp, workspace: join(dir, 'ws'), token: 'qform-token', dshApprovalBroker: broker });
  const answerState = "({ radio: document.querySelector('.qform input[type=radio][value=\"Fast\"]').checked, check: document.querySelector('.qform input[type=checkbox][value=\"Alpha\"]').checked, text: document.querySelectorAll('.qform .qcustom')[2].value })";
  try {
    await withRealDom(ui.url, async (ev) => {
      const idle = () => ev("new Promise(function(res){(function chk(){if(!window.__hozoLoadBusy)res(true);else setTimeout(chk,50)})()})");
      await domWait(ev, "!!document.querySelector('.qform')", 'question form rendered', 15000);
      await ev("(() => { var r=document.querySelector('.qform input[type=radio][value=\"Fast\"]'); r.focus(); r.click(); var c=document.querySelector('.qform input[type=checkbox][value=\"Alpha\"]'); c.click(); var ta=document.querySelectorAll('.qform .qcustom'); ta[2].value='my partial answer'; ta[2].dispatchEvent(new Event('input',{bubbles:true})); document.activeElement && document.activeElement.blur(); return true; })()");
      assert.equal(await ev("document.activeElement === document.body || document.activeElement === null"), true, 'answer was blurred before the 5s poll window');
      const before = await ev(answerState);
      assert.equal(before.radio, true);
      assert.equal(before.check, true);
      assert.equal(before.text, 'my partial answer');
      await new Promise(r => setTimeout(r, 5600));
      const after = await ev(answerState);
      assert.equal(after.radio, true, 'checked radio survives 5s polling after blur');
      assert.equal(after.check, true, 'checked checkbox survives 5s polling after blur');
      assert.equal(after.text, 'my partial answer', 'custom answer text survives 5s polling after blur');
      await ev("document.querySelector('#tabs button[data-view=observability]').click(); true");
      await domWait(ev, "document.getElementById('view-observability').hidden === false", 'judge visible');
      await idle();
      await ev("document.querySelector('#tabs button[data-view=today]').click(); true");
      await domWait(ev, "document.getElementById('view-today').hidden === false", 'today visible');
      await idle();
      const afterSwitch = await ev(answerState);
      assert.equal(afterSwitch.radio, true, 'checked radio survives view-switch rebuild');
      assert.equal(afterSwitch.check, true);
      assert.equal(afterSwitch.text, 'my partial answer');
    });
  } finally { await ui.close(); try { broker.cancel('q-live-1'); } catch {} }
});

test('real DOM: polling pauses while a detail or trace is open, then resumes and keeps focus', { skip: domChrome ? false : 'Chrome/Edge not installed' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-ui-reading-hold-'));
  const fp = join(dir, 'frame.md');
  writeFrame(fp, { goal: 'g', doneWhen: 'd', never: [] });
  const raw = readFileSync(fp, 'utf8');
  const fm = raw.match(/```yaml\n([\s\S]*?)\n```/);
  assert.ok(fm);
  const fdoc = parseDocument(fm![1]);
  fdoc.set('windows', [{ id: 'always', start: '00:00', end: '23:59', depth: 'deep', days: ['all'] }]);
  writeFileSync(fp, raw.replace(fm![0], '```yaml\n' + fdoc.toString() + '```'));
  const ledger = new Ledger(join(dir, 'l.jsonl'));
  const addReq = (id: string, summary: string) => {
    const r: AttentionRequest = { id, source: 'test', summary, class: 'decide', priority: 2 };
    ledger.append({ kind: 'request_received', at: new Date().toISOString(), request: r });
    appendTestAllocation(ledger, r, { requestIds: [id], revision: 1, form: 'now', decidedAt: new Date().toISOString() });
  };
  addReq('read-1', 'READ initial item');
  const ui = await startUiServer({ port: 0, ledgerPath: ledger.filePath, framePath: fp, workspace: join(dir, 'ws'), token: 'reading-token' });
  try {
    await withRealDom(ui.url, async (ev) => {
      await domWait(ev, "!!document.querySelector('#todayList details.qdetail')", 'initial card details rendered', 15000);
      await ev("var d=document.querySelector('#todayList details.qdetail'); d.open=true; window.__readingDetail=d; true");
      addReq('read-2', 'READ hidden while details open');
      await new Promise(r => setTimeout(r, 5600));
      const held = await ev("({ open: window.__readingDetail.open, same: document.contains(window.__readingDetail), hasNew: document.body.innerHTML.indexOf('READ hidden while details open') >= 0 })");
      assert.equal(held.open, true, 'open details survives 5s poll');
      assert.equal(held.same, true, 'details node was not replaced');
      assert.equal(held.hasNew, false, 'poll paused while a details element is open');
      await ev("window.__readingDetail.open=false; var b=Array.from(document.querySelectorAll('#todayList .card button')).find(function(x){var t=x.textContent.trim();return t==='Defer'||t==='延后'}); if(!b)throw new Error('defer button missing'); window.__focusLabel=b.textContent.trim(); b.focus(); true");
      await domWait(ev, "document.body.innerHTML.indexOf('READ hidden while details open') >= 0", 'poll resumes after details closes', 12000);
      assert.equal(await ev("document.activeElement ? document.activeElement.textContent.trim() : ''"), await ev('window.__focusLabel'), 'poll keeps focus on the focused button');
      await ev("(() => { var c=document.querySelector('#todayList .card'); var b=Array.from(c.querySelectorAll('button')).find(function(x){var t=x.innerText;return t==='Trace'||t==='追踪'}); if(!b)throw new Error('trace button missing'); b.click(); return true; })()");
      await domWait(ev, "!!document.querySelector('.trace-output')", 'trace output rendered');
      addReq('read-3', 'READ hidden while trace open');
      await new Promise(r => setTimeout(r, 5600));
      const held2 = await ev("({ trace: !!document.querySelector('.trace-output'), hasNew: document.body.innerHTML.indexOf('READ hidden while trace open') >= 0 })");
      assert.equal(held2.trace, true, 'trace output survives 5s poll');
      assert.equal(held2.hasNew, false, 'poll paused while trace output is shown');
      await ev("var t=document.querySelector('.trace-output'); if(t)t.remove(); true");
      await domWait(ev, "document.body.innerHTML.indexOf('READ hidden while trace open') >= 0", 'poll resumes after trace is removed', 12000);
    });
  } finally { await ui.close(); }
});

test('real DOM: empty current window shows pending breakdown and 查看其他窗 navigation', { skip: domChrome ? false : 'Chrome/Edge not installed' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-ui-empty-breakdown-'));
  const fp = join(dir, 'frame.md');
  writeFrame(fp, { goal: 'g', doneWhen: 'd', never: [] });
  const raw = readFileSync(fp, 'utf8');
  const fm = raw.match(/```yaml\n([\s\S]*?)\n```/);
  assert.ok(fm);
  const fdoc = parseDocument(fm![1]);
  fdoc.set('windows', [{ id: 'always', start: '00:00', end: '23:59', depth: 'deep', days: ['all'] }]);
  writeFileSync(fp, raw.replace(fm![0], '```yaml\n' + fdoc.toString() + '```'));
  const ledger = new Ledger(join(dir, 'l.jsonl'));
  const sreq: AttentionRequest = { id: 'sched-live', source: 'test', summary: 'Scheduled later item', class: 'decide', priority: 2 };
  ledger.append({ kind: 'request_received', at: '2026-12-16T00:00:00.000Z', request: sreq });
  appendTestAllocation(ledger, sreq, { requestIds: ['sched-live'], revision: 1, form: 'batch', windowId: 'always', windowDate: '2099-01-01', disposition: 'accept', visibility: 'surfaced', decidedAt: '2026-12-16T00:00:01.000Z' });
  const dreq: AttentionRequest = { id: 'debt-live', source: 'test', summary: 'Debt only item', class: 'signal', priority: 1 };
  ledger.append({ kind: 'request_received', at: '2026-12-16T00:00:00.000Z', request: dreq });
  appendTestAllocation(ledger, dreq, { requestIds: ['debt-live'], revision: 1, form: 'defer', disposition: 'accept', visibility: 'listed', decidedAt: '2026-12-16T00:00:01.000Z' });
  const heartbeatPath = join(dir, 'heartbeat.json');
  writeFileSync(heartbeatPath, JSON.stringify({ running: true, lastTickAt: new Date().toISOString() }));
  const ui = await startUiServer({ port: 0, ledgerPath: ledger.filePath, framePath: fp, workspace: join(dir, 'ws'), heartbeatPath, token: 'empty-token' });
  try {
    const st: any = await (await fetch(ui.url + 'api/status')).json();
    const gs: Record<string, number> = {};
    for (const g of st.surface.groups) gs[g.id] = g.items.length;
    assert.equal(gs.focus || 0, 0);
    assert.equal(gs.upcoming, 1);
    assert.equal(gs.pausedByHozo, 1);
    await withRealDom(ui.url, async (ev) => {
      await domWait(ev, "!!document.getElementById('emptyGoOutside')", 'empty current window hint shown', 15000);
      const info = await ev("({ text: document.getElementById('todayList').innerText, breakdown: (document.getElementById('pendingBreakdown')||{}).innerText||'', btn: document.getElementById('emptyGoOutside').innerText })");
      assert.match(info.text, /当前窗没有需要你处理的事项/);
      assert.match(info.text, /其他窗 待处理 2/);
      assert.match(info.text, /无需处理 0/);
      assert.match(info.breakdown, /其他窗：待处理/);
      assert.match(info.breakdown, /已排期 1/);
      assert.match(info.breakdown, /已延后 1/);
      assert.match(info.breakdown, /已过期 0/);
      assert.match(info.breakdown, /无需处理/);
      assert.equal(info.btn.includes('查看其他窗'), true);
      await ev("document.getElementById('emptyGoOutside').click(); true");
      await domWait(ev, "document.getElementById('view-hozo').hidden === false && document.getElementById('view-today').hidden === true", '查看其他窗 navigates to Other windows', 3000);
    });
  } finally { await ui.close(); }
});


test('N7: repeated defer and resurface are idempotent; reopen allows a new defer', async () => {
  const { ledger, ui } = await setup();
  const post = (path: string, body: any) => fetch(ui.url + path, { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': 'test-token' }, body: JSON.stringify(body) });
  try {
    const d1 = await post('api/defer', { id: 'u1', reason: 'later' });
    assert.equal(d1.status, 200);
    assert.notEqual((await d1.json() as any).idempotent, true);
    const d2 = await post('api/defer', { id: 'u1', reason: 'later' });
    assert.equal(d2.status, 200);
    assert.equal((await d2.json() as any).idempotent, true);
    assert.equal(ledger.all().filter(e => e.kind === 'defer' && e.requestId === 'u1').length, 1, 'duplicate defer click records one defer event');
    assert.equal(ledger.all().filter(e => e.kind === 'defer').length, 1);
    const st: any = await (await fetch(ui.url + 'api/status')).json();
    assert.equal(st.funnel.deferred, 1, 'deferred funnel counts one event, not duplicate clicks');

    const r1 = await post('api/resurface', { id: 'u1' });
    assert.equal(r1.status, 200);
    const r2 = await post('api/resurface', { id: 'u1' });
    assert.equal(r2.status, 200);
    assert.equal((await r2.json() as any).idempotent, true);
    assert.equal(ledger.all().filter(e => e.kind === 'resurface' && e.requestId === 'u1').length, 1);

    const d3 = await post('api/defer', { id: 'u1', reason: 'again' });
    assert.equal(d3.status, 200);
    assert.notEqual((await d3.json() as any).idempotent, true);
    const d4 = await post('api/defer', { id: 'u1', reason: 'again' });
    assert.equal(d4.status, 200);
    assert.equal((await d4.json() as any).idempotent, true);
    assert.equal(ledger.all().filter(e => e.kind === 'defer' && e.requestId === 'u1').length, 2, 'after resurface a new defer is allowed once');

    const before = ledger.all().length;
    const unknown = await post('api/defer', { id: 'no-such-request' });
    assert.equal(unknown.status, 400);
    assert.equal(ledger.all().length, before, 'unknown ids are rejected without ledger writes');
  } finally { await ui.close(); }
});

test('N7: repeated ignore is idempotent and trace reads are read-only', async () => {
  const { ledger, ui } = await setup();
  const post = (path: string, body: any) => fetch(ui.url + path, { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': 'test-token' }, body: JSON.stringify(body) });
  try {
    const i1 = await post('api/ignore', { id: 'u1' });
    assert.equal(i1.status, 200);
    const i2 = await post('api/ignore', { id: 'u1' });
    assert.equal(i2.status, 200);
    assert.equal((await i2.json() as any).idempotent, true);
    assert.equal(ledger.all().filter(e => e.kind === 'ignore' && e.requestId === 'u1').length, 1);

    const before = readFileSync(ledger.filePath, 'utf8');
    const t1 = await fetch(ui.url + 'api/trace?id=u1', { headers: { 'x-hozo-token': 'test-token' } }).then(r => r.json()) as { text: string };
    const t2 = await fetch(ui.url + 'api/trace?id=u1', { headers: { 'x-hozo-token': 'test-token' } }).then(r => r.json()) as { text: string };
    assert.equal(t1.text, t2.text);
    assert.equal((t1.text.match(/\bignored\b/g) || []).length, 1, 'trace contains one ignored event, not duplicates');
    assert.equal(readFileSync(ledger.filePath, 'utf8'), before, 'trace GET does not append ledger events');
  } finally { await ui.close(); }
});

test('N7: repeated pull-now, unpull and act are idempotent', async () => {
  const { ledger, ui } = await setup();
  const post = (path: string, body: any) => fetch(ui.url + path, { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': 'test-token' }, body: JSON.stringify(body) });
  try {
    const p1 = await post('api/pull-now', { id: 'u1' });
    assert.equal(p1.status, 200);
    assert.notEqual((await p1.json() as any).idempotent, true);
    const p2 = await post('api/pull-now', { id: 'u1' });
    assert.equal(p2.status, 200);
    assert.equal((await p2.json() as any).idempotent, true);
    assert.equal(ledger.all().filter(e => e.kind === 'allocation' && e.allocation.requestIds.includes('u1')).length, 2, 'duplicate pull-now writes one new allocation revision');

    const u1 = await post('api/unpull', { id: 'u1' });
    assert.equal(u1.status, 200);
    const u2 = await post('api/unpull', { id: 'u1' });
    assert.equal(u2.status, 200);
    assert.equal((await u2.json() as any).idempotent, true);
    assert.equal(ledger.all().filter(e => e.kind === 'unpull' && e.requestId === 'u1').length, 1);
    assert.equal(ledger.all().filter(e => e.kind === 'allocation' && e.allocation.requestIds.includes('u1')).length, 3);

    const a1 = await post('api/act', { id: 'u1' });
    assert.equal(a1.status, 200);
    const a2 = await post('api/act', { id: 'u1' });
    assert.equal(a2.status, 200);
    assert.equal((await a2.json() as any).idempotent, true);
    assert.equal(ledger.all().filter(e => e.kind === 'acted' && e.requestId === 'u1').length, 1, 'duplicate act records one acted event');
    assert.equal(ledger.all().filter(e => e.kind === 'delivery' && e.requestId === 'u1').length, 1);
  } finally { await ui.close(); }
});

test('N7 real DOM: long lists default to top 5, expand inside a bounded scroll area, preserve scroll across refresh and full reload, collapse, surface toggle errors', { skip: domChrome ? false : 'Chrome/Edge not installed' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-ui-n7-lists-'));
  const fp = join(dir, 'frame.md');
  writeFrame(fp, { goal: 'g', doneWhen: 'd', never: [] });
  const raw = readFileSync(fp, 'utf8');
  const fm = raw.match(/```yaml\n([\s\S]*?)\n```/);
  assert.ok(fm);
  const fdoc = parseDocument(fm![1]);
  fdoc.set('windows', [{ id: 'always', start: '00:00', end: '23:59', depth: 'deep', days: ['all'] }]);
  writeFileSync(fp, raw.replace(fm![0], '```yaml\n' + fdoc.toString() + '```'));
  const ledger = new Ledger(join(dir, 'l.jsonl'));
  for (let i = 0; i < 24; i++) {
    const req: AttentionRequest = { id: 'sch-' + i, source: 'test', summary: 'Scheduled row ' + i, class: 'decide', priority: 2 };
    ledger.append({ kind: 'request_received', at: '2026-12-16T00:00:00.000Z', request: req });
    appendTestAllocation(ledger, req, { requestIds: [req.id], revision: 1, form: 'batch', windowId: 'always', windowDate: '2099-01-01', disposition: 'accept', visibility: 'surfaced', decidedAt: '2026-12-16T00:00:01.000Z' });
  }
  for (let i = 0; i < 8; i++) {
    const req: AttentionRequest = { id: 'lst-' + i, source: 'test', summary: 'Listed row ' + i, class: 'signal', priority: 1 };
    ledger.append({ kind: 'request_received', at: '2026-12-16T00:00:00.000Z', request: req });
    appendTestAllocation(ledger, req, { requestIds: [req.id], revision: 1, form: 'batch', disposition: 'absorb', visibility: 'listed', decidedAt: '2026-12-16T00:00:01.000Z' });
  }
  for (let i = 0; i < 7; i++) {
    const req: AttentionRequest = { id: 'dbt-' + i, source: 'test', summary: 'Debt row ' + i, class: 'signal', priority: 1 };
    ledger.append({ kind: 'request_received', at: '2026-12-16T00:00:00.000Z', request: req });
    appendTestAllocation(ledger, req, { requestIds: [req.id], revision: 1, form: 'defer', disposition: 'accept', visibility: 'listed', decidedAt: '2026-12-16T00:00:01.000Z' });
  }
  const ui = await startUiServer({ port: 0, ledgerPath: ledger.filePath, framePath: fp, workspace: join(dir, 'ws'), token: 'n7-lists-token' });
  try {
    await withRealDom(ui.url, async (ev) => {
      await domWait(ev, "!!document.querySelector('#upcomingList .list-more') && document.querySelectorAll('#upcomingList .qrow').length === 5", 'scheduled list initially capped at 5', 15000);
      const initial = await ev("({ sched: document.querySelectorAll('#upcomingList .qrow').length, listed: document.querySelectorAll('#digestList .qrow').length, debt: document.querySelectorAll('#deferredList .qrow').length, schedCount: (document.querySelector('#upcomingList .list-count')||{}).textContent, schedToggle: (document.querySelector('#upcomingList [data-list-toggle]')||{}).textContent, schedExpanded: (document.querySelector('#upcomingList [data-list-toggle]')||{}).getAttribute('aria-expanded'), listedToggle: (document.querySelector('#digestList [data-list-toggle]')||{}).textContent, debtToggle: (document.querySelector('#deferredList [data-list-toggle]')||{}).textContent, title: document.getElementById('upcomingTitle').textContent })");
      assert.equal(initial.sched, 5, 'scheduled renders default top 5 of 24');
      assert.equal(initial.listed, 5, 'listed renders default top 5 of 8');
      assert.equal(initial.debt, 5, 'debt renders default top 5 of 7');
      assert.match(initial.schedCount, /已显示 5 \/ 共 24/);
      assert.match(initial.schedToggle, /展开全部（24）/);
      assert.equal(initial.schedExpanded, 'false');
      assert.match(initial.listedToggle, /展开全部（8）/);
      assert.match(initial.debtToggle, /展开全部（7）/);
      assert.match(initial.title, /24/);

      await ev("document.querySelector('#tabs button[data-view=hozo]').click(); true");
      await domWait(ev, "document.getElementById('view-hozo').hidden === false", 'outside window visible');
      await ev("document.querySelector('#upcomingList [data-list-toggle]').click(); true");
      await domWait(ev, "document.querySelectorAll('#upcomingList .qrow').length === 24 && (document.querySelector('#upcomingList [data-list-toggle]')||{}).getAttribute('aria-expanded') === 'true'", 'scheduled list expands to all rows');
      const expanded = await ev("(() => { var w=document.querySelector('#upcomingList .list-window'); var b=document.querySelector('#upcomingList [data-list-toggle]'); var cs=getComputedStyle(w); return { rows: document.querySelectorAll('#upcomingList .qrow').length, overflow: cs.overflowY, maxHeight: cs.maxHeight, scrollable: w.scrollHeight > w.clientHeight, toggle: b.textContent, expanded: b.getAttribute('aria-expanded') }; })()");
      assert.equal(expanded.rows, 24);
      assert.equal(expanded.overflow, 'auto');
      assert.equal(expanded.maxHeight, '360px');
      assert.equal(expanded.scrollable, true, 'expanded long list scrolls in a bounded region');
      assert.match(expanded.toggle, /收起/);
      assert.equal(expanded.expanded, 'true');

      const scrollBefore = await ev("(() => { var w=document.querySelector('#upcomingList .list-window'); var target=Math.min(180,Math.max(0,w.scrollHeight-w.clientHeight-1)); w.scrollTop=target; w.dispatchEvent(new Event('scroll')); return w.scrollTop; })()");
      assert.ok(scrollBefore > 0, 'expanded list must be scrollable before testing scroll preservation: ' + scrollBefore);
      await ev("(async function(){await load(true);return true})()");
      await domWait(ev, "document.querySelectorAll('#upcomingList .qrow').length === 24 && (document.querySelector('#upcomingList [data-list-toggle]')||{}).getAttribute('aria-expanded') === 'true'", 'expanded state survives refresh');
      const afterRefresh = await ev("({ top: document.querySelector('#upcomingList .list-window').scrollTop, rows: document.querySelectorAll('#upcomingList .qrow').length })");
      assert.equal(afterRefresh.rows, 24);
      assert.ok(Math.abs(afterRefresh.top - scrollBefore) <= 1, 'expanded list scrollTop survives load(true)/polling refresh: before=' + scrollBefore + ' after=' + afterRefresh.top);

      // Expansion + scroll position persist across a full page reload (sessionStorage), not just in-memory refresh.
      await ev("window.__n7BeforeReload = true; setTimeout(function(){ location.reload(); }, 0); true").catch(() => {});
      const reloadDeadline = Date.now() + 15000;
      let reloaded: any = null;
      while (Date.now() < reloadDeadline) {
        try {
          const st = await ev("(window.__n7BeforeReload === undefined && document.readyState === 'complete' && document.querySelectorAll('#upcomingList .qrow').length === 24 && document.querySelector('#upcomingList .list-window')) ? { top: document.querySelector('#upcomingList .list-window').scrollTop, rows: document.querySelectorAll('#upcomingList .qrow').length, expanded: (document.querySelector('#upcomingList [data-list-toggle]')||{}).getAttribute('aria-expanded') } : null");
          if (st) { reloaded = st; break; }
        } catch {}
        await new Promise(r => setTimeout(r, 100));
      }
      assert.ok(reloaded, 'full page reload restores the expanded scheduled list');
      assert.equal(reloaded.rows, 24);
      assert.equal(reloaded.expanded, 'true');
      assert.ok(Math.abs(reloaded.top - scrollBefore) <= 1, 'full page reload restores expanded list scrollTop: before=' + scrollBefore + ' after=' + reloaded.top);

      await ev("document.querySelector('#upcomingList [data-list-toggle]').click(); true");
      await domWait(ev, "document.querySelectorAll('#upcomingList .qrow').length === 5 && (document.querySelector('#upcomingList [data-list-toggle]')||{}).getAttribute('aria-expanded') === 'false'", 'scheduled list collapses');

      // A failing refresh from a list toggle must surface a product-level error instead of being swallowed.
      await ev("(() => { window.__n7OrigLoad = window.load; window.load = function(){ return Promise.reject(new Error('list refresh boom')); }; document.querySelector('#digestList [data-list-toggle]').click(); return true; })()");
      await domWait(ev, "document.getElementById('notice').className.indexOf('notice-err') >= 0 && document.getElementById('notice').textContent.indexOf('刷新列表失败：list refresh boom') >= 0", 'list toggle refresh error is surfaced');
      const toggleError = await ev("({ text: document.getElementById('notice').textContent, hidden: document.getElementById('notice').hidden, role: document.getElementById('notice').getAttribute('role'), listedRows: document.querySelectorAll('#digestList .qrow').length })");
      assert.match(toggleError.text, /刷新列表失败：list refresh boom/);
      assert.equal(toggleError.hidden, false);
      assert.equal(toggleError.role, 'alert');
      assert.equal(toggleError.listedRows, 5, 'failed refresh does not pretend to expand: ' + toggleError.listedRows);
      await ev("window.load = window.__n7OrigLoad; true");
    });
  } finally { await ui.close(); }
});

test('N7 real DOM: per-operation feedback, trace toggle and ignore confirmation', { skip: domChrome ? false : 'Chrome/Edge not installed' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-ui-n7-feedback-'));
  const previousConfig = process.env.HOZO_CONFIG;
  const fixtureConfig = join(dir, 'hozo.config.json');
  writeFileSync(fixtureConfig, JSON.stringify({ version: '1.0', model: { provider: 'deepseek', name: 'deepseek-flash', apiKey: '' } }));
  process.env.HOZO_CONFIG = fixtureConfig;
  const fp = join(dir, 'frame.md');
  writeFrame(fp, { goal: 'g', doneWhen: 'd', never: [] });
  const raw = readFileSync(fp, 'utf8');
  const fm = raw.match(/```yaml\n([\s\S]*?)\n```/);
  assert.ok(fm);
  const fdoc = parseDocument(fm![1]);
  fdoc.set('windows', [{ id: 'always', start: '00:00', end: '23:59', depth: 'deep', days: ['all'] }]);
  writeFileSync(fp, raw.replace(fm![0], '```yaml\n' + fdoc.toString() + '```'));
  const ledger = new Ledger(join(dir, 'l.jsonl'));
  const req: AttentionRequest = { id: 'n7-item', source: 'test', summary: 'N7 feedback item', class: 'decide', priority: 2 };
  ledger.append({ kind: 'request_received', at: 't', request: req });
  appendTestAllocation(ledger, req, { requestIds: ['n7-item'], revision: 1, form: 'now', decidedAt: '2026-12-16T00:00:00.000Z' });
  const ui = await startUiServer({ port: 0, ledgerPath: ledger.filePath, framePath: fp, workspace: join(dir, 'ws'), token: 'n7-feedback-token' });
  try {
    await withRealDom(ui.url, async (ev) => {
      await domWait(ev, "!!document.querySelector('#todayList .card') && !!document.querySelector('#brief .brief-frame')", 'initial card render', 15000);

      // Trace: one block per card, toggles, and repeated fetches never append ledger events.
      const ledgerBeforeTrace = readFileSync(ledger.filePath, 'utf8');
      await ev("Array.from(document.querySelectorAll('#todayList .card .actions button')).find(b => b.textContent === '追踪').click(); true");
      await domWait(ev, "document.querySelectorAll('#todayList .card .trace-output').length === 1", 'first trace click renders one block');
      const traceOpen = await ev("({ blocks: document.querySelectorAll('#todayList .card .trace-output').length, notice: document.getElementById('notice').textContent, ok: document.getElementById('notice').className.indexOf('notice-ok') >= 0, traceBtn: Array.from(document.querySelectorAll('#todayList .card .actions button')).find(b => b.textContent === '收起追踪') ? '收起追踪' : '', expanded: Array.from(document.querySelectorAll('#todayList .card .actions button')).filter(b => b.getAttribute('aria-expanded') === 'true').length })");
      assert.equal(traceOpen.blocks, 1);
      assert.match(traceOpen.notice, /已加载追踪：n7-item/);
      assert.equal(traceOpen.ok, true, 'trace load has product-level success feedback');
      assert.equal(traceOpen.traceBtn, '收起追踪');
      assert.equal(traceOpen.expanded, 1);
      await ev("Array.from(document.querySelectorAll('#todayList .card .actions button')).find(b => b.textContent === '收起追踪').click(); true");
      await domWait(ev, "document.querySelectorAll('#todayList .card .trace-output').length === 0", 'second trace click closes the block instead of adding another');
      await ev("Array.from(document.querySelectorAll('#todayList .card .actions button')).find(b => b.textContent === '追踪').click(); true");
      await domWait(ev, "document.querySelectorAll('#todayList .card .trace-output').length === 1", 'third trace click reopens a single block');
      assert.equal(readFileSync(ledger.filePath, 'utf8'), ledgerBeforeTrace, 'trace opens/closes do not add ledger events');

      // Ignore: success confirmation, and an immediate retry over the API is a no-op.
      await ev("Array.from(document.querySelectorAll('#todayList .card .actions button')).find(b => b.textContent === '忽略').click(); true");
      await domWait(ev, "document.getElementById('notice').textContent.indexOf('已忽略') >= 0 && document.querySelectorAll('#todayList .card').length === 0", 'ignore confirmation shown and card removed');
      const ignoreNotice = await ev("({ text: document.getElementById('notice').textContent, cls: document.getElementById('notice').className, role: document.getElementById('notice').getAttribute('role'), hidden: document.getElementById('notice').hidden })");
      assert.match(ignoreNotice.text, /已忽略/);
      assert.match(ignoreNotice.cls, /notice-ok/);
      assert.equal(ignoreNotice.role, 'status');
      assert.equal(ignoreNotice.hidden, false);
      assert.equal(ledger.all().filter(e => e.kind === 'ignore' && e.requestId === 'n7-item').length, 1);
      const retry = await fetch(ui.url + 'api/ignore', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': 'n7-feedback-token' }, body: JSON.stringify({ id: 'n7-item' }) });
      assert.equal(retry.status, 200);
      assert.equal((await retry.json() as any).idempotent, true);
      assert.equal(ledger.all().filter(e => e.kind === 'ignore' && e.requestId === 'n7-item').length, 1, 'retry does not duplicate ignore');

      // Model save: explicit success + failure confirmation (not silent, not raw JSON).
      await ev("document.querySelector('#tabs button[data-view=settings]').click(); document.querySelector('#settingsTabs button[data-settings=model]').click(); true");
      await domWait(ev, "!!document.getElementById('model-judge-provider') && document.querySelectorAll('#modelCfg .model-stage').length === 2", 'model settings shown');
      await ev("(() => { document.getElementById('model-judge-provider').value='mock'; document.getElementById('model-judge-name').value=''; document.getElementById('model-judge-key').value=''; document.querySelector('#modelCfg .model-stage[data-stage=judge] .model-actions button').click(); return true; })()");
      await domWait(ev, "document.getElementById('notice').textContent.indexOf('已保存判断模型') >= 0", 'model save success feedback shown');
      const saveNotice = await ev("({ text: document.getElementById('notice').textContent, cls: document.getElementById('notice').className, role: document.getElementById('notice').getAttribute('role'), hidden: document.getElementById('notice').hidden })");
      assert.match(saveNotice.text, /已保存判断模型：mock\/mock-model/);
      assert.match(saveNotice.cls, /notice-ok/);
      assert.equal(saveNotice.role, 'status');
      assert.equal(saveNotice.hidden, false);
      assert.equal(JSON.parse(readFileSync(fixtureConfig, 'utf8')).attention.judge.provider, 'mock', 'model save persisted to config');

      await domWait(ev, "!!document.getElementById('model-judge-provider')", 'model form re-rendered after save');
      await ev("(() => { document.getElementById('model-judge-provider').value='deepseek'; document.getElementById('model-judge-name').value=''; document.querySelector('#modelCfg .model-stage[data-stage=judge] .model-actions button').click(); return true; })()");
      await domWait(ev, "document.getElementById('notice').className.indexOf('notice-err') >= 0 && document.getElementById('notice').textContent.indexOf('保存判断模型失败：') >= 0", 'model save failure feedback shown');
      const failNotice = await ev("({ text: document.getElementById('notice').textContent, cls: document.getElementById('notice').className, role: document.getElementById('notice').getAttribute('role') })");
      assert.match(failNotice.text, /保存判断模型失败：/);
      assert.match(failNotice.text, /模型名必填/);
      assert.equal(failNotice.text.includes('model name required'), false, 'backend validation error is localized in the toast');
      const failInline = await ev("({hidden:document.getElementById('model-judge-result').hidden, text:document.getElementById('model-judge-result').innerText})");
      assert.equal(failInline.hidden, false, 'model save failure is shown inline too');
      assert.match(failInline.text, /保存失败：模型名必填/);
      assert.equal(failInline.text.includes('model name required'), false, 'backend validation error is localized inline');
      assert.equal(failNotice.text.includes('{"error"'), false, 'failure feedback does not print raw JSON');
      assert.match(failNotice.cls, /notice-err/);
      assert.equal(failNotice.role, 'alert');
      assert.equal(JSON.parse(readFileSync(fixtureConfig, 'utf8')).attention.judge.provider, 'mock', 'failed save leaves saved config unchanged');
    });
  } finally {
    await ui.close();
    if (previousConfig === undefined) delete process.env.HOZO_CONFIG; else process.env.HOZO_CONFIG = previousConfig;
  }
});


test('N7: repeated disclose at the same level does not append a duplicate prepared event', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-ui-n7-disclose-'));
  const ledger = new Ledger(join(dir, 'l.jsonl'));
  const signal: AttentionRequest = { id: 's1', source: 'ci', summary: 'CI 红了', class: 'signal', priority: 1 };
  const signalAlloc: Allocation = { ...allocation, requestIds: ['s1'], disposition: 'accept', form: 'batch', visibility: 'listed', priority: 1, bucket: 'investment', reason: 'signal batched' };
  const signalPrepared: PreparedAction = { requestId: 's1', kind: 'signal_line', content: '【信号】CI 红了', createdAt: 't', transform: { kind: 'progressive', reason: 'signal', withheld: ['摘要', '细节', '依据'], disclosure: { level: 'signal', withheld: ['摘要', '细节', '依据'], next: 'summary' } } };
  ledger.append({ kind: 'request_received', at: 't', request: signal });
  ledger.append({ kind: 'allocation', at: 't', allocation: signalAlloc });
  ledger.append({ kind: 'prepared', at: 't', requestId: 's1', prepared: signalPrepared });
  const prevConfig = process.env.HOZO_CONFIG;
  const readyCfg = join(dir, 'ready-config.json');
  writeFileSync(readyCfg, JSON.stringify({ model: { provider: 'deepseek', name: 'deepseek-flash', apiKey: 'sk-test-ready' } }));
  process.env.HOZO_CONFIG = readyCfg;
  const ui = await startUiServer({ port: 0, ledgerPath: ledger.filePath, workspace: join(dir, 'ws'), token: 'test-token' });
  const post = (body: any) => fetch(ui.url + 'api/disclose', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': 'test-token' }, body: JSON.stringify(body) });
  try {
    const first = await post({ id: 's1', level: 'summary' });
    assert.equal(first.status, 200);
    const firstBody = await first.json() as any;
    assert.notEqual(firstBody.idempotent, true);
    const second = await post({ id: 's1', level: 'summary' });
    assert.equal(second.status, 200);
    const secondBody = await second.json() as any;
    assert.equal(secondBody.idempotent, true);
    assert.equal(secondBody.content, firstBody.content);
    assert.equal(ledger.all().filter(e => e.kind === 'prepared' && e.requestId === 's1' && e.prepared.transform?.disclosure?.level === 'summary').length, 1);
    const detail = await post({ id: 's1', level: 'detail' });
    assert.equal(detail.status, 200);
    assert.notEqual((await detail.json() as any).idempotent, true);
    assert.equal(ledger.all().filter(e => e.kind === 'prepared' && e.requestId === 's1').length, 3, 'initial signal + one summary + one detail');
  } finally { await ui.close(); if (prevConfig === undefined) delete process.env.HOZO_CONFIG; else process.env.HOZO_CONFIG = prevConfig; }
});


test('N7: act → resurface → act within the same millisecond is allowed (ledger order, not timestamp compare)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-ui-n7-samems-'));
  const ledger = new Ledger(join(dir, 'l.jsonl'));
  ledger.append({ kind: 'request_received', at: '2026-12-16T00:00:00.000Z', request });
  appendTestAllocation(ledger, request, { decidedAt: '2026-12-16T00:00:00.000Z' });
  ledger.append({ kind: 'prepared', at: '2026-12-16T00:00:00.000Z', requestId: 'u1', prepared });
  const same = '2026-12-16T00:00:01.000Z';
  ledger.append({ kind: 'delivery', at: same, requestId: 'u1', form: 'now' });
  ledger.append({ kind: 'acted', at: same, requestId: 'u1', form: 'now' });
  ledger.append({ kind: 'resurface', at: same, requestId: 'u1' });
  const ui = await startUiServer({ port: 0, ledgerPath: ledger.filePath, workspace: join(dir, 'ws'), token: 'test-token' });
  const act = () => fetch(ui.url + 'api/act', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': 'test-token' }, body: JSON.stringify({ id: 'u1' }) });
  try {
    const second = await act();
    assert.equal(second.status, 200);
    const secondBody = await second.json() as any;
    assert.notEqual(secondBody.idempotent, true, 'resurface after acted re-enables act even when timestamps are equal');
    assert.equal(ledger.all().filter(e => e.kind === 'acted' && e.requestId === 'u1').length, 2);
    const third = await act();
    assert.equal(third.status, 200);
    assert.equal((await third.json() as any).idempotent, true, 'a repeat directly after the second act is still idempotent');
    assert.equal(ledger.all().filter(e => e.kind === 'acted' && e.requestId === 'u1').length, 2);
  } finally { await ui.close(); }
});


test('real DOM: prepared textarea edit + Act sends editedText and normal window delivery is unchanged', { skip: domChrome ? false : 'Chrome/Edge not installed' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-n3-ui-producer-dom-'));
  const fp = join(dir, 'frame.md');
  writeFrame(fp, { goal: 'g', doneWhen: 'd', never: [] });
  const raw = readFileSync(fp, 'utf8');
  const fm = raw.match(/```yaml\n([\s\S]*?)\n```/);
  assert.ok(fm);
  const fdoc = parseDocument(fm![1]);
  fdoc.set('windows', [{ id: 'always', start: '00:00', end: '23:59', depth: 'deep', days: ['all'] }]);
  fdoc.set('quiet', []);
  writeFileSync(fp, raw.replace(fm![0], '```yaml\n' + fdoc.toString() + '```'));
  const ledger = new Ledger(join(dir, 'l.jsonl'));
  const r: AttentionRequest = { id: 'producer-1', source: 'test', summary: 'UI producer test', class: 'decide', priority: 2 };
  ledger.append({ kind: 'request_received', at: '2026-12-13T00:00:00Z', request: r });
  const a: Allocation = { requestIds: ['producer-1'], disposition: 'accept', release: 'wait', execution: 'n/a', form: 'now', priority: 2, visibility: 'surfaced', mergedFrom: [], priorRefs: [], reason: 'decide', decidedAt: '2026-12-13T00:00:00Z' };
  const d = attachDistinction(r, uiTestFrame, a);
  ledger.append({ kind: 'allocation', at: a.decidedAt, allocation: a });
  ledger.append({ kind: 'distinction', at: a.decidedAt, distinction: d });
  ledger.append({ kind: 'prepared', at: '2026-12-13T00:00:01Z', requestId: 'producer-1', prepared: { requestId: 'producer-1', kind: 'decision_brief', content: 'draft llm text', createdAt: '2026-12-13T00:00:01Z' } });
  const ui = await startUiServer({ port: 0, ledgerPath: ledger.filePath, workspace: join(dir, 'ws'), token: 'dom-token', framePath: fp });
  try {
    await withRealDom(ui.url, async (ev) => {
      await domWait(ev, "!!document.querySelector('#todayList .card')", 'producer card rendered', 15000);
      const deliveredBefore = ledger.all().filter(e => e.kind === 'delivery').length;
      assert.ok(deliveredBefore >= 1, 'normal UI load window-delivered the card');
      const edited = await ev("(() => { const card=document.querySelector('#todayList .card'); const det=card.querySelector('details'); if(det) det.open=true; const t=card.querySelector('textarea.prepared-edit'); if(!t) return 'no-textarea'; t.value='edited from the DOM'; t.dispatchEvent(new Event('input',{bubbles:true})); const b=Array.from(card.querySelectorAll('button')).find(x=>x.innerText.indexOf('收下')>=0 || x.innerText.indexOf('Acknowledge')>=0 || x.innerText.indexOf('处理')>=0 || x.innerText.indexOf('Act')>=0); if(!b) return 'no-act-button'; b.click(); return 'clicked'; })()");
      assert.equal(edited, 'clicked');
      for (let i = 0; i < 100 && !ledger.all().some(e => e.kind === 'acted' && e.requestId === 'producer-1'); i++) await new Promise(res => setTimeout(res, 50));
      const acted = ledger.all().find((e): e is Extract<LedgerEvent, { kind: 'acted' }> => e.kind === 'acted' && e.requestId === 'producer-1');
      assert.ok(acted, 'Act button writes acted');
      assert.equal(acted.edited, true);
      assert.equal(acted.editedText, 'edited from the DOM');
      const deliveries = ledger.all().filter(e => e.kind === 'delivery');
      assert.equal(deliveries.length, deliveredBefore, 'normal UI path adds no second delivery event');
      assert.equal((deliveries[0] as any).editedText, undefined, 'windowArrival delivery has no editedText');
    });
  } finally { await ui.close(); }
});

test('R170: 速览 rename + card hierarchy markers in server HTML; internal glance ids stay', async () => {
  const { ui } = await setup();
  try {
    const html = await (await fetch(ui.url)).text();
    assert.equal(html.includes('扫览'), false, 'no 扫览 in UI HTML');
    assert.equal(html.includes('扫揽'), false, 'no 扫揽 in UI HTML');
    assert.ok(html.includes('速览'), 'user-visible copy uses 速览');
    assert.ok(html.includes('id="glanceTitle"'), 'internal glance id stays');
    assert.ok(html.includes('glanceList'));
    for (const needle of ['来源原文', 'row-ahozo', 'item-badges', 'j-section', 'raw-json', 'prepared-block', 'prepared-content', 'prepared-edit-box', 'card-secondary', '收下（仅本地）', 'Acknowledge (local only)', 'data-bi-zh', 'uiContentSig']) {
      assert.ok(html.includes(needle), 'UI HTML includes ' + needle);
    }
    assert.equal(html.includes('det.appendChild(el("summary","预备"))'), false, 'old collapsed 预备 details removed');
    assert.equal(html.includes('head.appendChild(el("div",item.request?item.request.summary:item.id,"card-title"))'), false, 'raw summary is no longer always the card title');
    const guide = readFileSync(join(process.cwd(), 'docs', 'USER-GUIDE.md'), 'utf8');
    assert.equal(guide.includes('扫览'), false);
    assert.ok(guide.includes('速览'));
    const readModel = readFileSync(join(process.cwd(), 'src', 'attention', 'transport', 'ui-read-model.ts'), 'utf8');
    assert.ok(readModel.includes("focus: { title: '接下来'"), 'read model keeps the approved focus group title');
    assert.ok(readModel.includes("glance: { title: '速览'"), 'read model keeps the approved glance group title');
  } finally { await ui.close(); }
});

test('R170 real DOM: A_hozo conclusion primary, raw summary only behind 来源原文, A_hozo routing basis visible, question/pending controls stay prominent', { skip: domChrome ? false : 'Chrome/Edge not installed' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-ui-r170-card-'));
  const fp = join(dir, 'frame.md');
  writeFrame(fp, { goal: 'g', doneWhen: 'd', never: [] });
  const rawFrame = readFileSync(fp, 'utf8');
  const fm = rawFrame.match(/```yaml\n([\s\S]*?)\n```/);
  assert.ok(fm);
  const fdoc = parseDocument(fm![1]);
  fdoc.set('windows', [{ id: 'always', start: '00:00', end: '23:59', depth: 'deep', days: ['all'] }]);
  fdoc.set('quiet', []);
  writeFileSync(fp, rawFrame.replace(fm![0], '```yaml\n' + fdoc.toString() + '```'));
  const ledger = new Ledger(join(dir, 'l.jsonl'));
  const rawSummary = JSON.stringify({ verdict: 'PASS', checks: Array.from({ length: 24 }, (_, i) => ({ name: 'check-' + i, ok: true })) });
  const req: AttentionRequest = { id: 'r170-hier', source: 'dsh', summary: rawSummary, class: 'decide', priority: 2 };
  ledger.append({ kind: 'request_received', at: 't', request: req });
  const a: Allocation = { requestIds: ['r170-hier'], disposition: 'accept', release: 'wait', execution: 'n/a', form: 'now', priority: 2, visibility: 'surfaced', mergedFrom: [], priorRefs: [], reason: 'judge now', decidedAt: '2026-12-13T00:00:00Z' };
  const cut = buildDistinction(req, uiTestFrame, a, 'llm', { judge: { class: 'decide', priority: 2, form: 'now', v: { disagreement: .5, monitor: .2, option: .2, risk: .2 }, rationale: 'R170 judge rationale: low re-entry cost.' } });
  a.cutRef = cut.id;
  ledger.append({ kind: 'allocation', at: a.decidedAt, allocation: a });
  ledger.append({ kind: 'distinction', at: a.decidedAt, distinction: cut });
  ledger.append({ kind: 'prepared', at: '2026-12-13T00:00:01Z', requestId: 'r170-hier', prepared: { requestId: 'r170-hier', kind: 'decision_brief', content: '【结论】低 re-entry cost：可以直接确认。\n【关键依据】全部检查通过。\n【建议】现在确认。', createdAt: '2026-12-13T00:00:01Z', engine: 'llm' } });

  const qreq: AttentionRequest = { id: 'r170-q', source: 'dsh', summary: 'Question item', class: 'decide', priority: 2 };
  ledger.append({ kind: 'request_received', at: 't', request: qreq });
  appendTestAllocation(ledger, qreq, { requestIds: ['r170-q'], revision: 1, form: 'now', decidedAt: '2026-12-13T00:00:02Z' });
  const areq: AttentionRequest = { id: 'r170-approval', source: 'dsh', summary: 'Approval item', class: 'decide', priority: 2 };
  ledger.append({ kind: 'request_received', at: 't', request: areq });
  appendTestAllocation(ledger, areq, { requestIds: ['r170-approval'], revision: 1, form: 'now', decidedAt: '2026-12-13T00:00:03Z' });
  const broker = new DshApprovalBroker();
  broker.open('r170-approval');
  broker.openQuestion('r170-q', [{ id: 'choice', header: 'Choose', question: 'Which mode?', options: [{ label: 'Fast' }, { label: 'Safe' }] }] as any);
  const ui = await startUiServer({ port: 0, ledgerPath: ledger.filePath, framePath: fp, workspace: join(dir, 'ws'), token: 'r170-card-token', dshApprovalBroker: broker });
  try {
    await withRealDom(ui.url, async (ev) => {
      await domWait(ev, "document.querySelectorAll('#todayList .card').length >= 3 && !!document.querySelector('#todayList .qform')", 'three focus cards incl. question form', 15000);
      const snap = await ev(`(() => {
        const cards = Array.from(document.querySelectorAll('#todayList .card'));
        const c = cards.find(x => x.querySelector('.card-title') && x.querySelector('.card-title').textContent.indexOf('低 re-entry cost') >= 0);
        if (!c) return { found: false };
        const head = c.querySelector('.card-head');
        const det = c.querySelector('details.qdetail');
        const qcard = cards.find(x => x.querySelector('.qform'));
        const acard = cards.find(x => Array.from(x.querySelectorAll('.actions button')).some(b => b.textContent.indexOf('允许一次') >= 0));
        const qform = qcard ? qcard.querySelector('.qform') : null;
        const qdetail = qcard ? qcard.querySelector('details.qdetail') : null;
        return {
          found: true,
          title: c.querySelector('.card-title').textContent,
          headText: head.textContent,
          detailsOpen: det ? det.open : null,
          detailsSummary: det ? det.querySelector('summary').textContent : '',
          detailsText: det ? det.textContent : '',
          preparedVisible: (c.querySelector('.prepared-content')||{}).textContent || '',
          preparedParent: c.querySelector('.prepared-content') ? (c.querySelector('.prepared-content').closest('details') ? 'details' : 'visible') : 'missing',
          secondary: (c.querySelector('.card-secondary')||{}).textContent || '',
          json: (c.querySelector('.sourcejson')||{}).textContent || '',
          primaryText: (() => { const cl = c.cloneNode(true); cl.querySelectorAll('details').forEach(d => d.remove()); return cl.textContent || ''; })(),
          techSummary: (c.querySelector('details.raw-json > summary')||{}).textContent || '',
          techText: (c.querySelector('details.raw-json')||{}).textContent || '',
          buttons: Array.from(c.querySelectorAll('.actions button')).map(b => b.textContent),
          qBeforeDetails: qform && qdetail ? !!(qform.compareDocumentPosition(qdetail) & Node.DOCUMENT_POSITION_FOLLOWING) : null,
          qCardText: qcard ? qcard.textContent : '',
          approvalBtns: acard ? Array.from(acard.querySelectorAll('.actions button')).map(b => b.textContent) : [],
        };
      })()`);
      assert.equal(snap.found, true, 'prepared card exists');
      assert.match(snap.title, /低 re-entry cost/);
      assert.equal(/verdict|check-0/.test(snap.headText), false, 'raw JSON is not the card title/head: ' + snap.headText.slice(0, 200));
      assert.match(snap.preparedVisible, /关键依据/);
      assert.equal(snap.preparedParent, 'visible', 'prepared body is not inside a collapsed details');
      assert.equal(snap.detailsOpen, false, 'source details is collapsed by default');
      assert.match(snap.detailsSummary, /来源原文/);
      assert.equal(/路由依据/.test(snap.detailsSummary), false, 'routing basis is not hidden under 来源原文');
      assert.match(snap.detailsText, /"verdict":"PASS"/);
      assert.match(snap.techSummary, /技术详情/);
      assert.match(snap.techText, /【落账】/);
      assert.match(snap.techText, /处置=accept/);
      assert.match(snap.techText, /visibility=surfaced/);
      assert.equal(/A_hozo|A_attn|M10|Hozo handle|bounded_act|low_risk_decide|self_heal|visibility=|disposition=|【cut】|【Pack】|【transform】/.test(snap.primaryText), false, 'internal jargon leaked into primary card: ' + snap.primaryText.slice(0, 500));
      assert.match(snap.json, /"source": "dsh"/);
      assert.match(snap.secondary, /R170 judge rationale/);
      assert.ok(snap.buttons.includes('收下（仅本地）'), 'local ack button label: ' + snap.buttons.join(','));
      assert.equal(snap.buttons.includes('Act'), false);
      assert.ok(snap.qCardText.includes('Which mode?'));
      assert.equal(snap.qBeforeDetails, true, 'question form is above the source details (prominent)');
      assert.ok(snap.approvalBtns.includes('允许一次'), 'pending approval options remain visible: ' + JSON.stringify(snap.approvalBtns));
    });
  } finally { await ui.close(); try { broker.cancel('r170-q'); broker.cancel('r170-approval'); } catch {} }
});

test('real DOM: judgment-first rows show triage badges and structured analysis; only raw source and technical details are collapsed', { skip: domChrome ? false : 'Chrome/Edge not installed' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-ui-judgment-first-'));
  const fp = join(dir, 'frame.md');
  writeFrame(fp, { goal: 'g', doneWhen: 'd', never: [] });
  const raw = readFileSync(fp, 'utf8');
  const fm = raw.match(/```yaml\n([\s\S]*?)\n```/);
  assert.ok(fm);
  const fdoc = parseDocument(fm![1]);
  fdoc.set('windows', [{ id: 'always', start: '00:00', end: '23:59', depth: 'deep', days: ['all'] }]);
  fdoc.set('quiet', []);
  writeFileSync(fp, raw.replace(fm![0], '```yaml\n' + fdoc.toString() + '```'));
  const ledger = new Ledger(join(dir, 'l.jsonl'));
  const nowIso = new Date().toISOString();
  const upReq: AttentionRequest = { id: 'judgment-up', source: 'dsh', summary: 'RAW SOURCE UPCOMING TEXT', class: 'decide', priority: 2 };
  ledger.append({ kind: 'request_received', at: nowIso, request: upReq });
  const upA: Allocation = { ...allocation, requestIds: ['judgment-up'], revision: 1, form: 'batch', windowId: 'always', windowDate: '2099-01-01', visibility: 'listed', reason: 'judge defer', decidedAt: nowIso } as any;
  (upA as any).decision = { intent: 'decision', m10Mode: 'value_tradeoff', requiresUserChoice: true, assessment: { sufficiency: 'value_tradeoff', grounds: { analyzed: ['A 已分析'], impacts: ['A 影响'], missing: ['A 缺失'] }, paths: [{ label: 'A 方案', impact: 'A 影响', grounds: ['A 依据'], recommended: true }, { label: 'B 方案', impact: 'B 影响', grounds: ['B 依据'] }], recommendation: 'A 推荐', rationale: 'A 理由', round: 1, gathered: [] } };
  const upCut = buildDistinction(upReq, uiTestFrame, upA, 'llm', { judge: { class: 'decide', priority: 2, form: 'defer', v: { disagreement: .5, monitor: .2, option: .2, risk: .2 }, rationale: 'ROW JUDGE RATIONALE visible' } });
  upA.cutRef = upCut.id;
  ledger.append({ kind: 'allocation', at: nowIso, allocation: upA });
  ledger.append({ kind: 'distinction', at: nowIso, distinction: upCut });
  ledger.append({ kind: 'prepared', at: nowIso, requestId: 'judgment-up', prepared: { requestId: 'judgment-up', kind: 'decision_brief', content: '【结论】行结论：A_hozo 建议暂缓（M10）。\n【关键依据】行依据：A_hozo 已检查全部通过。\n【建议】行建议：先确认再推进。', createdAt: nowIso, engine: 'llm' } });
  const up2: AttentionRequest = { id: 'judgment-up-2', source: 'dsh', summary: 'SECOND ITEM BOUNDARY', class: 'signal', priority: 1 };
  ledger.append({ kind: 'request_received', at: nowIso, request: up2 });
  appendTestAllocation(ledger, up2, { requestIds: ['judgment-up-2'], revision: 1, form: 'batch', windowId: 'always', windowDate: '2099-02-01', visibility: 'listed', reason: 'judge defer', decidedAt: nowIso });
  const digReq: AttentionRequest = { id: 'judgment-digest', source: 'dsh', summary: 'RAW SOURCE DIGEST TEXT', class: 'signal', priority: 1 };
  ledger.append({ kind: 'request_received', at: nowIso, request: digReq });
  const digA: Allocation = { ...allocation, requestIds: ['judgment-digest'], revision: 1, form: 'batch', disposition: 'absorb', visibility: 'listed', reason: 'outcome absorbed', decidedAt: nowIso, priority: 1 } as any;
  const digCut = buildDistinction(digReq, uiTestFrame, digA, 'llm', { judge: { class: 'signal', priority: 1, form: 'batch', v: { disagreement: .2, monitor: .2, option: .2, risk: .2 }, rationale: 'DIGEST JUDGE RATIONALE visible' } });
  digA.cutRef = digCut.id;
  ledger.append({ kind: 'allocation', at: nowIso, allocation: digA });
  ledger.append({ kind: 'distinction', at: nowIso, distinction: digCut });
  const ui = await startUiServer({ port: 0, ledgerPath: ledger.filePath, framePath: fp, workspace: join(dir, 'ws'), token: 'judgment-first-token' });
  try {
    await withRealDom(ui.url, async (ev) => {
      await domWait(ev, "document.querySelectorAll('#upcomingList .qrow').length >= 2 && document.querySelectorAll('#digestList .qrow').length >= 1 && window.__hozoLoadBusy === false", 'upcoming and digest rows render', 20000);
      await ev("setView('hozo'); true");
      const banned = /A_hozo|A_attn|M10|Hozo handle|bounded_act|low_risk_decide|self_heal|visibility=|disposition=|【Pack】|【transform】|【cut】|allow_once|allowed-once|succeeded|submitted|rejected/;
      const up = await ev(`(() => {
        const row = Array.from(document.querySelectorAll('#upcomingList .qrow')).find(r => r.querySelector('.qtitle') && r.querySelector('.qtitle').textContent.indexOf('行结论') >= 0);
        if (!row) return { found: false };
        const title = row.querySelector('.qtitle');
        const block = row.querySelector('.row-ahozo');
        const meta = row.querySelector('.qmeta');
        const badges = row.querySelector('.item-badges');
        const det = row.querySelector('details.qdetail');
        const tech = det ? det.querySelector('details.raw-json') : null;
        const clean = row.cloneNode(true); clean.querySelectorAll('details').forEach(function(d){ d.remove(); });
        return { found: true, title: title ? title.textContent : '', rawInTitle: title ? /RAW SOURCE UPCOMING TEXT/.test(title.textContent) : false, blockVisible: block ? (block.closest('details') ? 'details' : 'visible') : 'missing', beforeMeta: !!(block && meta && (block.compareDocumentPosition(meta) & Node.DOCUMENT_POSITION_FOLLOWING)), badgesBeforeTitle: !!(badges && title && (badges.compareDocumentPosition(title) & Node.DOCUMENT_POSITION_FOLLOWING)), tags: badges ? Array.from(badges.querySelectorAll('.tag')).map(function(t){return t.textContent}) : [], visibleText: clean.textContent || '', prepared: (block && block.querySelector('.prepared-content') || {}).textContent || '', rationale: (block && block.querySelector('.judge-rationale') || {}).textContent || '', m10: (block && block.querySelector('.m10-recommendation') || {}).textContent || '', sections: block ? Array.from(block.querySelectorAll('.j-label')).map(function(x){return x.textContent}) : [], detailsOpen: det ? det.open : null, detailsSummary: det ? det.querySelector('summary').textContent : '', detailsText: det ? det.textContent : '', techSummary: tech ? tech.querySelector('summary').textContent : '', techText: tech ? tech.textContent : '', json: (det && det.querySelector('.sourcejson') || {}).textContent || '' };
      })()`);
      assert.equal(up.found, true, 'judgment-first upcoming row exists');
      assert.match(up.title, /行结论/);
      assert.match(up.title, /Hozo 建议暂缓/);
      assert.equal(/A_hozo|M10/.test(up.title), false, 'displayed judgment content is sanitized of internal terms: ' + up.title);
      assert.equal(up.rawInTitle, false, 'raw source text is no longer the row headline');
      assert.equal(up.blockVisible, 'visible', 'judgment block is visible, not inside details');
      assert.equal(up.beforeMeta, true, 'judgment block comes before provenance metadata');
      assert.equal(up.badgesBeforeTitle, true, 'attention/priority tags lead the row');
      assert.ok(up.tags.includes('需要你选择'), 'attention-cost tag present: ' + up.tags.join(','));
      assert.ok(up.tags.includes('重要'), 'priority tag present: ' + up.tags.join(','));
      assert.match(up.prepared, /行依据/);
      assert.match(up.rationale, /ROW JUDGE RATIONALE visible/);
      assert.match(up.m10, /建议（由你决定）A 推荐/);
      assert.ok(up.sections.includes('关键依据'), 'structured section label present: ' + up.sections.join(','));
      assert.ok(up.sections.includes('建议'), 'structured recommendation section present: ' + up.sections.join(','));
      assert.match(up.visibleText, /判断详情/);
      assert.match(up.visibleText, /还需要补充/);
      assert.match(up.visibleText, /可选方案/);
      assert.match(up.visibleText, /判断说明/);
      assert.equal(up.visibleText.includes('【落账】'), false, 'raw routing codes are not in the primary row');
      assert.equal(up.visibleText.includes('RAW SOURCE UPCOMING TEXT'), false, 'raw source stays out of the primary row');
      assert.equal(banned.test(up.visibleText), false, 'internal jargon leaked into primary row: ' + up.visibleText.slice(0, 500));
      assert.equal(up.detailsOpen, false, 'raw source details stay collapsed by default');
      assert.match(up.detailsSummary, /来源原文/);
      assert.match(up.techSummary, /技术详情/);
      assert.match(up.detailsText, /RAW SOURCE UPCOMING TEXT/);
      assert.match(up.techText, /【落账】/);
      assert.match(up.techText, /处置=accept/);
      assert.match(up.json, /"source": "dsh"/);
      const boundary = await ev(`(() => {
        const rows = Array.from(document.querySelectorAll('#upcomingList .qrow'));
        const i = rows.findIndex(r => r.querySelector('.qtitle') && r.querySelector('.qtitle').textContent.indexOf('行结论') >= 0);
        const r = rows[i], n = rows[i + 1];
        if (!r || !n) return { found: false };
        const rail = r.querySelector(':scope > .item-rail'), nextRail = n.querySelector(':scope > .item-rail');
        if (!rail || !nextRail) return { found: true, rails: false };
        const cs = getComputedStyle(r), railBefore = getComputedStyle(rail, '::before'), railAfter = getComputedStyle(rail, '::after');
        const section = getComputedStyle(document.getElementById('waitingPanel'));
        const intro = getComputedStyle(document.querySelector('#view-hozo .view-intro'));
        const bucket = getComputedStyle(document.getElementById('upcomingList').closest('.bucket'));
        const body = getComputedStyle(document.getElementById('upcomingList').closest('.bucket-body'));
        return { found: true, rails: true, gap: n.getBoundingClientRect().top - r.getBoundingClientRect().bottom, rowHeight: r.getBoundingClientRect().height, itemCard: r.classList.contains('item-card'), itemRow: r.classList.contains('item-row'), nextHasRail: !!nextRail, rowBorder: cs.borderTopWidth, rowRadius: cs.borderTopLeftRadius, rowShadow: cs.boxShadow, rowBg: cs.backgroundColor, railBg: getComputedStyle(rail).backgroundImage, railSize: getComputedStyle(rail).backgroundSize, railHeight: rail.getBoundingClientRect().height, branchLeft: railBefore.borderLeftWidth, branchBottom: railBefore.borderBottomWidth, branchRadius: railBefore.borderBottomLeftRadius, branchHeight: railBefore.height, branchColor: railBefore.borderLeftColor, dotLeft: railAfter.left, dotWidth: railAfter.width, dotHeight: railAfter.height, dotRadius: railAfter.borderTopLeftRadius, dotBorder: railAfter.borderTopWidth, sectionBorder: section.borderTopWidth, sectionRadius: section.borderTopLeftRadius, sectionShadow: section.boxShadow, sectionBg: section.backgroundColor, introBorder: intro.borderTopWidth, introRadius: intro.borderTopLeftRadius, bucketBorder: bucket.borderTopWidth, bucketRadius: bucket.borderTopLeftRadius, bodyPadding: body.paddingLeft };
      })()`);
      assert.equal(boundary.found, true, 'two sibling items exist for boundary check');
      assert.equal(boundary.rails, true, 'each request row carries a connector rail');
      assert.equal(boundary.nextHasRail, true, 'the following request row also carries a connector rail');
      assert.equal(boundary.itemCard, false, 'request rows are no longer nested cards');
      assert.equal(boundary.itemRow, true, 'request row uses the flat item-row layout');
      assert.ok(Math.abs(boundary.gap) < 1, 'flat rows sit flush instead of floating as separate cards: ' + boundary.gap);
      assert.equal(boundary.rowBorder, '0px', 'items have no per-item border');
      assert.equal(boundary.rowRadius, '0px', 'items have no per-item rounded corners');
      assert.equal(boundary.rowShadow, 'none', 'items have no per-item shadow');
      assert.equal(boundary.rowBg, 'rgba(0, 0, 0, 0)', 'items have no per-item card background');
      assert.match(boundary.railBg, /linear-gradient/, 'trunk is a drawn rail');
      assert.match(boundary.railSize, /1px/, 'trunk is a hairline: ' + boundary.railSize);
      assert.ok(boundary.railHeight > 100, 'trunk runs through the request height: ' + boundary.railHeight);
      assert.ok(Math.abs(boundary.railHeight - boundary.rowHeight) < 1, 'rail spans the full request row');
      assert.equal(boundary.branchLeft, '1px', 'elbow connector leaves the trunk');
      assert.equal(boundary.branchBottom, '1px', 'elbow connector turns toward the request');
      assert.equal(boundary.branchRadius, '8px', 'elbow connector is rounded like a mind map');
      assert.equal(boundary.branchHeight, '19px', 'elbow connector meets the node');
      assert.match(boundary.branchColor, /rgb\(185, 191, 208\)/, 'rail uses the visible connector color');
      assert.ok(parseFloat(boundary.dotLeft) >= 24, 'node sits at the end of the branch, not on the trunk: ' + boundary.dotLeft);
      assert.equal(boundary.dotWidth, '9px', 'each request has a connector node');
      assert.equal(boundary.dotHeight, '9px', 'each request has a connector node');
      assert.ok(boundary.dotRadius === '50%' || parseFloat(boundary.dotRadius) >= 4, 'node is round: ' + boundary.dotRadius);
      assert.ok(parseFloat(boundary.dotBorder) >= 1, 'node has a visible outline: ' + boundary.dotBorder);
      assert.equal(boundary.sectionBorder, '0px', 'intermediate section headers are unframed');
      assert.equal(boundary.sectionRadius, '0px', 'intermediate sections have no card radius');
      assert.equal(boundary.sectionShadow, 'none', 'intermediate sections have no card shadow');
      assert.equal(boundary.sectionBg, 'rgba(0, 0, 0, 0)', 'intermediate sections have no card background');
      assert.equal(boundary.introBorder, '0px', 'view intro is a page heading, not a nested card');
      assert.equal(boundary.introRadius, '0px', 'view intro has no card radius');
      assert.equal(boundary.bucketBorder, '1px', 'only the group keeps a frame');
      assert.equal(boundary.bucketRadius, '10px', 'group keeps its rounded frame');
      assert.equal(boundary.bodyPadding, '0px', 'group rows span the full group width');
      const dg = await ev(`(() => {
        const row = Array.from(document.querySelectorAll('#digestList .qrow')).find(r => r.querySelector('.qtitle') && r.querySelector('.qtitle').textContent.indexOf('DIGEST JUDGE RATIONALE visible') >= 0);
        if (!row) return { found: false };
        const title = row.querySelector('.qtitle');
        const badges = row.querySelector('.item-badges');
        const det = row.querySelector('details.qdetail');
        const tech = det ? det.querySelector('details.raw-json') : null;
        const clean = row.cloneNode(true); clean.querySelectorAll('details').forEach(function(d){ d.remove(); });
        return { found: true, title: title ? title.textContent : '', rawInTitle: title ? /RAW SOURCE DIGEST TEXT/.test(title.textContent) : false, tags: badges ? Array.from(badges.querySelectorAll('.tag')).map(function(t){return t.textContent}) : [], visibleText: clean.textContent || '', detailsOpen: det ? det.open : null, detailsSummary: det ? det.querySelector('summary').textContent : '', detailsText: det ? det.textContent : '', techSummary: tech ? tech.querySelector('summary').textContent : '', techText: tech ? tech.textContent : '' };
      })()`);
      assert.equal(dg.found, true, 'digest row is titled by its judge rationale');
      assert.match(dg.title, /DIGEST JUDGE RATIONALE visible/);
      assert.equal(dg.rawInTitle, false, 'digest raw source text is not the headline');
      assert.ok(dg.tags.includes('仅知悉'), 'digest carries a low-attention tag: ' + dg.tags.join(','));
      assert.equal(banned.test(dg.visibleText), false, 'internal jargon leaked into digest primary row: ' + dg.visibleText.slice(0, 400));
      assert.equal(dg.detailsOpen, false, 'digest raw source details stay collapsed');
      assert.match(dg.detailsSummary, /来源原文/);
      assert.match(dg.techSummary, /技术详情/);
      assert.match(dg.detailsText, /RAW SOURCE DIGEST TEXT/);
      assert.match(dg.techText, /【落账】/);
    });
  } finally { await ui.close(); }
});

test('R170 real DOM: idle 5s poll does not rebuild DOM or call applyLang, only stamp advances; data change, manual load and view switch still render', { skip: domChrome ? false : 'Chrome/Edge not installed' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-ui-r170-idle-'));
  const fp = join(dir, 'frame.md');
  writeFrame(fp, { goal: 'g', doneWhen: 'd', never: [] });
  const rawFrame = readFileSync(fp, 'utf8');
  const fm = rawFrame.match(/```yaml\n([\s\S]*?)\n```/);
  assert.ok(fm);
  const fdoc = parseDocument(fm![1]);
  fdoc.set('windows', [{ id: 'always', start: '00:00', end: '23:59', depth: 'deep', days: ['all'] }]);
  fdoc.set('quiet', []);
  writeFileSync(fp, rawFrame.replace(fm![0], '```yaml\n' + fdoc.toString() + '```'));
  const ledger = new Ledger(join(dir, 'l.jsonl'));
  const addReq = (id: string, summary: string) => {
    const r: AttentionRequest = { id, source: 'test', summary, class: 'decide', priority: 2 };
    ledger.append({ kind: 'request_received', at: new Date().toISOString(), request: r });
    appendTestAllocation(ledger, r, { requestIds: [id], revision: 1, form: 'now', decidedAt: new Date().toISOString() });
  };
  addReq('idle-1', 'IDLE initial item');
  const ui = await startUiServer({ port: 0, ledgerPath: ledger.filePath, framePath: fp, workspace: join(dir, 'ws'), token: 'r170-idle-token' });
  try {
    await withRealDom(ui.url, async (ev) => {
      await domWait(ev, "!!document.querySelector('#todayList .card') && window.__hozoLoadBusy === false && !!document.getElementById('brief').textContent", 'initial load settled', 15000);
      await ev("(async function(){await load()})()");
      await new Promise(r => setTimeout(r, 300));
      await ev("window.__idleNode=document.querySelector('#todayList .card'); window.__idleMuts=0; window.__idleObs=new MutationObserver(function(ms){window.__idleMuts+=ms.length}); window.__idleObs.observe(document.getElementById('main'),{childList:true,subtree:true,characterData:true}); window.__origApply=applyLang; window.__applyCalls=0; applyLang=function(){window.__applyCalls++;return window.__origApply.apply(this,arguments)}; window.__stampBefore=document.getElementById('updated').textContent; true");
      await new Promise(r => setTimeout(r, 6400));
      const idle = await ev("({same: window.__idleNode===document.querySelector('#todayList .card'), cards: document.querySelectorAll('#todayList .card').length, muts: window.__idleMuts, apply: window.__applyCalls, before: window.__stampBefore, after: document.getElementById('updated').textContent})");
      assert.equal(idle.same, true, 'idle poll kept the same card node');
      assert.equal(idle.cards, 1);
      assert.equal(idle.muts, 0, 'idle poll mutated main DOM: ' + JSON.stringify(idle));
      assert.equal(idle.apply, 0, 'idle poll did not call applyLang');
      assert.notEqual(idle.after, idle.before, 'local timestamp still advances on an idle poll');
      assert.match(idle.after, /^更新于 \d\d:\d\d:\d\d$/);
      // server data change → next poll re-renders
      addReq('idle-2', 'IDLE auto refreshed item');
      await domWait(ev, "document.body.innerHTML.indexOf('IDLE auto refreshed item') >= 0", 'poll picks up changed data', 12000);
      assert.notEqual(await ev("window.__idleNode === document.querySelector('#todayList .card')"), true, 'changed data re-renders the list');
      // manual load without the skip flag still renders even though data is unchanged
      await ev("window.__idleNode2=document.querySelector('#todayList .card'); (async function(){await load()})()");
      const afterManual = await ev("({replaced: window.__idleNode2 !== document.querySelector('#todayList .card'), cards: document.querySelectorAll('#todayList .card').length})");
      assert.equal(afterManual.replaced, true, 'manual load() re-renders even when data is unchanged');
      assert.equal(afterManual.cards, 2);
      // view switch re-renders
      await ev("window.__idleNode3=document.querySelector('#todayList .card'); setView('hozo'); true");
      await domWait(ev, "window.__idleNode3 !== document.querySelector('#todayList .card')", 'view switch re-renders');
      await ev("setView('today'); true");
      await domWait(ev, "document.getElementById('view-today').hidden === false", 'back to today');
    });
  } finally { await ui.close(); }
});

test('R170 real DOM: zh/en timestamp + dynamic labels, language persists over polls, and the reported mixed-language leftovers are gone', { skip: domChrome ? false : 'Chrome/Edge not installed' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-ui-r170-i18n-'));
  const fp = join(dir, 'frame.md');
  writeFrame(fp, { goal: 'g', doneWhen: 'd', never: [] });
  const rawFrame = readFileSync(fp, 'utf8');
  const fm = rawFrame.match(/```yaml\n([\s\S]*?)\n```/);
  assert.ok(fm);
  const fdoc = parseDocument(fm![1]);
  const dayNames = ['sun','mon','tue','wed','thu','fri','sat'];
  const tomorrow = new Date(); tomorrow.setDate(tomorrow.getDate() + 1);
  fdoc.set('windows', [{ id: 'tom', start: '09:00', end: '10:00', depth: 'deep', days: [dayNames[tomorrow.getDay()]] }]);
  fdoc.set('quiet', []);
  writeFileSync(fp, rawFrame.replace(fm![0], '```yaml\n' + fdoc.toString() + '```'));
  const ledger = new Ledger(join(dir, 'l.jsonl'));
  const upReq: AttentionRequest = { id: 'r170-up', source: 'test', summary: 'Upcoming sample', class: 'decide', priority: 2 };
  ledger.append({ kind: 'request_received', at: '2026-12-16T00:00:00.000Z', request: upReq });
  appendTestAllocation(ledger, upReq, { requestIds: ['r170-up'], revision: 1, form: 'batch', windowId: 'tom', windowDate: '2099-01-01', disposition: 'accept', visibility: 'listed', decidedAt: '2026-12-16T00:00:01.000Z' });
  const dgReq: AttentionRequest = { id: 'r170-dg', source: 'test', summary: 'Digest sample', class: 'signal', priority: 1 };
  ledger.append({ kind: 'request_received', at: '2026-12-16T00:00:00.000Z', request: dgReq });
  appendTestAllocation(ledger, dgReq, { requestIds: ['r170-dg'], revision: 1, form: 'batch', disposition: 'absorb', visibility: 'listed', decidedAt: '2026-12-16T00:00:01.000Z' });
  const hb = join(dir, 'daemon.json');
  writeFileSync(hb, JSON.stringify({ running: true, lastTickAt: new Date().toISOString() }));
  const ui = await startUiServer({ port: 0, ledgerPath: ledger.filePath, framePath: fp, heartbeatPath: hb, workspace: join(dir, 'ws'), token: 'r170-i18n-token' });
  try {
    await withRealDom(ui.url, async (ev) => {
      await domWait(ev, "!!document.querySelector('#todayList .empty') && !!document.getElementById('updated') && window.__hozoLoadBusy === false", 'empty today render', 15000);
      const zh = await ev("({stamp: document.getElementById('updated').textContent, empty: document.querySelector('#todayList .empty').innerText})");
      assert.match(zh.stamp, /^更新于 \d\d:\d\d:\d\d$/);
      assert.match(zh.empty, /下一投入窗口：明天/);
      assert.match(zh.empty, /在跑/);
      assert.match(zh.empty, /查看其他窗 →/);
      // local language choice (no POST): stays over the next poll even though /api/status still reports zh
      await ev("localStorage.setItem('hozo-lang','en'); applyLang(); true");
      const en = await ev("({lang: document.documentElement.lang, stamp: document.getElementById('updated').textContent, brief: document.getElementById('brief').innerText, empty: document.querySelector('#todayList .empty').innerText, hozo: document.getElementById('view-hozo').innerText})");
      assert.equal(en.lang, 'en');
      assert.match(en.stamp, /^updated \d\d:\d\d:\d\d$/);
      assert.match(en.empty, /Next focus window: Tomorrow/);
      assert.match(en.empty, /daemon running/);
      assert.match(en.empty, /View other windows →/);
      assert.equal(/[\u4e00-\u9fff]/.test(en.brief), false, 'brief has no Chinese ui leftovers in en: ' + en.brief.slice(0, 500));
      assert.equal(/[\u4e00-\u9fff]/.test(en.empty), false, 'empty state has no Chinese leftovers: ' + en.empty);
      await new Promise(r => setTimeout(r, 5900));
      const after = await ev("({lang: document.documentElement.lang, stamp: document.getElementById('updated').textContent, empty: document.querySelector('#todayList .empty').innerText})");
      assert.equal(after.lang, 'en', 'language survives poll');
      assert.match(after.stamp, /^updated \d\d:\d\d:\d\d$/);
      assert.equal(/[\u4e00-\u9fff]/.test(after.empty), false, 'empty state stays English after poll: ' + after.empty);
      // select flow switches back to Chinese and persists across the next poll
      await ev("var s=document.getElementById('language'); s.value='zh'; s.dispatchEvent(new Event('change')); true");
      await domWait(ev, "document.documentElement.lang === 'zh-CN'", 'select switches back to zh');
      const back = await ev("({stamp: document.getElementById('updated').textContent, empty: document.querySelector('#todayList .empty').innerText})");
      assert.match(back.stamp, /^更新于 \d\d:\d\d:\d\d$/);
      assert.match(back.empty, /下一投入窗口：明天/);
      await new Promise(r => setTimeout(r, 5700));
      const backAfter = await ev("({lang: document.documentElement.lang, stamp: document.getElementById('updated').textContent, empty: document.querySelector('#todayList .empty').innerText})");
      assert.equal(backAfter.lang, 'zh-CN');
      assert.match(backAfter.stamp, /^更新于 /);
      assert.match(backAfter.empty, /下一投入窗口：明天/);
    });
  } finally { await ui.close(); }
});

test('R170 EN scan: real browser switch to English has no Chinese UI across Today/Outside/Settings/Observability (user content + language option excepted)', { skip: domChrome ? false : 'Chrome/Edge not installed' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-ui-r170-enscan-'));
  const fp = join(dir, 'frame.md');
  writeFrame(fp, { goal: 'g', doneWhen: 'd', never: [] });
  const rawFrame = readFileSync(fp, 'utf8');
  const fm = rawFrame.match(/\`\`\`yaml\n([\s\S]*?)\n\`\`\`/);
  assert.ok(fm);
  const fdoc = parseDocument(fm![1]);
  fdoc.set('windows', [{ id: 'always', start: '00:00', end: '23:59', depth: 'deep', days: ['all'] }]);
  fdoc.set('quiet', []);
  writeFileSync(fp, rawFrame.replace(fm![0], '\`\`\`yaml\n' + fdoc.toString() + '\`\`\`'));
  const ledger = new Ledger(join(dir, 'l.jsonl'));
  const nowIso = new Date().toISOString();
  // learning proposal seed: a listed batch signal that was ignored => cutJ should_not_show proposal
  const oldReq: AttentionRequest = { id: 'en-old', source: 'en-src', summary: 'Proposal source request', class: 'signal', priority: 1 };
  ledger.append({ kind: 'request_received', at: '2026-12-13T00:00:00Z', request: oldReq });
  ledger.append({ kind: 'allocation', at: '2026-12-13T00:00:00Z', allocation: { ...allocation, requestIds: ['en-old'], disposition: 'accept', form: 'batch', visibility: 'listed', decidedAt: '2026-12-13T00:00:00Z' } });
  ledger.append({ kind: 'ignore', at: '2026-12-13T00:01:00Z', requestId: 'en-old' });
  // learning applied usage
  ledger.append({ kind: 'learning_applied', at: '2026-12-13T00:00:10Z', optimizationId: 'opt-en-dom', proposalId: 'proposal:cutJ:should_not_show::en-src', target: 'cutJ', cutType: 'should_not_show', source: 'en-src', expiresAt: '2030-01-01T00:00:00.000Z' });
  const useReq: AttentionRequest = { id: 'en-use', source: 'en-src', summary: 'Learning use request', class: 'decide', priority: 2 };
  ledger.append({ kind: 'request_received', at: '2026-12-13T00:00:00Z', request: useReq });
  appendTestAllocation(ledger, useReq, { requestIds: ['en-use'], revision: 1, form: 'batch', visibility: 'listed', learningOptimizationId: 'opt-en-dom', decidedAt: '2026-12-13T00:01:00Z' });

  // focus card with prepared content + judge rationale
  const focusReq: AttentionRequest = { id: 'en-focus', source: 'test', summary: 'Focus request for scan', class: 'decide', priority: 2 };
  ledger.append({ kind: 'request_received', at: nowIso, request: focusReq });
  const fa: Allocation = { requestIds: ['en-focus'], disposition: 'accept', release: 'wait', execution: 'n/a', form: 'now', priority: 2, visibility: 'surfaced', mergedFrom: [], priorRefs: [], reason: 'judge now', decidedAt: nowIso };
  const fcut = buildDistinction(focusReq, uiTestFrame, fa, 'llm', { judge: { class: 'decide', priority: 2, form: 'now', v: { disagreement: .5, monitor: .2, option: .2, risk: .2 }, rationale: 'English judge rationale for scan.' } });
  fa.cutRef = fcut.id;
  ledger.append({ kind: 'allocation', at: fa.decidedAt, allocation: fa });
  ledger.append({ kind: 'distinction', at: fa.decidedAt, distinction: fcut });
  ledger.append({ kind: 'prepared', at: new Date().toISOString(), requestId: 'en-focus', prepared: { requestId: 'en-focus', kind: 'decision_brief', content: 'Conclusion: low re-entry cost; confirm rollout.\nKey evidence: all checks pass.\nRecommendation: confirm now.', createdAt: '2026-12-16T00:00:02Z', engine: 'llm' } });
  ledger.append({ kind: 'judge', at: nowIso, requestId: 'en-focus', judged: { class: 'decide', priority: 2, form: 'now', v: { disagreement: .5, monitor: .2, option: .2, risk: .2 }, rationale: 'English judge rationale for scan.' } });

  function add(id: string, summary: string, cls: AttentionRequest['class'], priority: number, partial: Partial<Allocation>, prep?: any) {
    const r: AttentionRequest = { id, source: 'test', summary, class: cls, priority };
    ledger.append({ kind: 'request_received', at: '2026-12-16T00:00:00Z', request: r });
    appendTestAllocation(ledger, r, { requestIds: [id], revision: 1, decidedAt: '2026-12-16T00:00:01Z', ...partial });
    if (prep) ledger.append({ kind: 'prepared', at: '2026-12-16T00:00:02Z', requestId: id, prepared: prep });
  }
  add('en-glance', 'Glance request for scan', 'signal', 1, { form: 'batch', windowId: 'always', visibility: 'listed', reason: 'signal batched' });
  add('en-up', 'Upcoming request for scan', 'decide', 2, { form: 'batch', windowId: 'always', windowDate: '2099-01-01', visibility: 'listed' });
  add('en-missed', 'Missed request for scan', 'decide', 2, { form: 'batch', windowId: 'always', windowDate: '2020-01-01', visibility: 'listed' });
  add('en-pause', 'Paused request for scan', 'signal', 1, { form: 'defer', visibility: 'listed', reason: 'below priority floor' });
  add('en-defer', 'Deferred request for scan', 'decide', 2, { form: 'defer', visibility: 'listed' });
  ledger.append({ kind: 'defer', at: '2026-12-16T00:05:00Z', requestId: 'en-defer', reason: 'not now' });
  add('en-digest', 'Digest request for scan', 'signal', 1, { form: 'batch', disposition: 'absorb', visibility: 'listed', reason: 'outcome absorbed' });
  add('en-handled', 'Handled request for scan', 'outcome', 1, { form: 'batch', disposition: 'absorb', visibility: 'absorbed', reason: 'outcome absorbed' });
  add('en-closed', 'Closed request for scan', 'signal', 1, { form: 'batch', visibility: 'listed' });
  ledger.append({ kind: 'ignore', at: '2026-12-16T00:06:00Z', requestId: 'en-closed' });
  ledger.append({ kind: 'request_received', at: '2026-12-16T00:00:00Z', request: { id: 'en-repair', source: 'test', summary: 'Repair request for scan', class: 'signal', priority: 1 } });

  // observability fixtures: judge span, usage, trace, stage span
  mkdirSync(join(dir, 'workspace', 'state', 'traces'), { recursive: true });
  const traceId = 'attention-judge-obs-en-2026-12-17T04-00-00-000Z';
  writeFileSync(join(dir, 'workspace', 'state', 'judge-spans.jsonl'), JSON.stringify({ at: '2026-12-17T04:00:00Z', requestId: 'en-focus', stage: 'judge', engine: 'runtime', provider: 'deepseek', modelId: 'judge-en-model', classification: 'decide', form: 'now', latencyMs: 120, inputTokens: 10, outputTokens: 5, cost: 0.001, costKnown: true, cutHash: 'enscan', traceId }) + '\n');
  writeFileSync(join(dir, 'workspace', 'state', 'judge-spans.jsonl'), readFileSync(join(dir, 'workspace', 'state', 'judge-spans.jsonl'), 'utf8') + JSON.stringify({ at: '2026-12-17T04:01:00Z', requestId: 'en-focus', stage: 'judge', engine: 'runtime', provider: 'deepseek', modelId: 'judge-en-model', classification: 'decide', form: 'now', latencyMs: 200, inputTokens: 12, outputTokens: 6, cost: 0, costKnown: false, cutHash: 'enscan2', traceId }) + '\n');
  writeFileSync(join(dir, 'workspace', 'state', 'traces', traceId + '.jsonl'), [
    { type: 'trace_started', traceId, sessionId: 'attention-judge-obs-en', model: 'judge-en-model', timestamp: '2026-12-17T04:00:00Z' },
    { type: 'step_started', step: 1, timestamp: '2026-12-17T04:00:00Z', context: { system: 'SYSTEM PROMPT', messages: [] } },
    { type: 'step_completed', step: 1, timestamp: '2026-12-17T04:00:00Z', durationMs: 120, output: { text: 'JUDGE OUTPUT', messages: [] }, usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 } },
    { type: 'trace_finished', timestamp: '2026-12-17T04:00:01Z', status: 'completed', durationMs: 130 },
  ].map(e => JSON.stringify(e)).join('\n') + '\n');
  mkdirSync(join(dir, 'workspace', 'state', 'usage'), { recursive: true });
  writeFileSync(join(dir, 'workspace', 'state', 'usage', 'usage.jsonl'), JSON.stringify({ ts: Date.parse('2026-12-17T04:00:00Z'), model: 'deepseek-flash', cost: 0.001, inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 }) + '\n');
  writeFileSync(join(dir, 'workspace', 'state', 'stage-spans.jsonl'), JSON.stringify({ at: '2026-12-17T04:00:00Z', requestId: 'en-focus', stage: 'prepare', engine: 'template', provider: 'deepseek', modelId: 'prepare-en-model', latencyMs: 50, inputTokens: 3, outputTokens: 2, cost: 0.0005, costKnown: true }) + '\n');
  const hb = join(dir, 'daemon.json');
  writeFileSync(hb, JSON.stringify({ running: true, lastTickAt: new Date().toISOString() }));

  // task-123 fixtures: a pending DSH question (server summary in Chinese) + an interrupted AgentOS dispatch (unavailable warning)
  const qreq: AttentionRequest = { id: 'en-question', source: 'dsh', summary: 'DSH 提问：Which mode should I use?（共 2 题）', class: 'decide', priority: 2 };
  ledger.append({ kind: 'request_received', at: nowIso, request: qreq });
  appendTestAllocation(ledger, qreq, { requestIds: ['en-question'], revision: 1, decidedAt: nowIso, form: 'now', disposition: 'accept', visibility: 'surfaced' });
  const broker = new DshApprovalBroker();
  broker.openQuestion('en-question', [
    { id: 'mode', header: 'Mode', question: 'Which mode should I use?', options: [{ label: 'Fast' }, { label: 'Safe' }] },
    { id: 'extra', header: 'Extra', question: 'Any last notes?' },
  ] as any);
  const osReq: AttentionRequest = { id: 'en-agentos', source: 'agentos', summary: 'AgentOS scan warning', class: 'decide', priority: 2, sourceRef: { dispatchId: 'en-d1', status: 'interrupted' } };
  ledger.append({ kind: 'request_received', at: nowIso, request: osReq });
  appendTestAllocation(ledger, osReq, { requestIds: ['en-agentos'], revision: 1, decidedAt: nowIso, form: 'now', disposition: 'accept', visibility: 'surfaced' });
  const sourcesPath = join(dir, 'sources.yaml');
  writeFileSync(sourcesPath, 'version: 1\nsources:\n  agentos:\n    enabled: true\n    consentAt: null\n    mode: read_only\n    paths: []\n');

  const prevAttnDir = process.env.HOZO_ATTENTION_DIR;
  process.env.HOZO_ATTENTION_DIR = dir;
  const ui = await startUiServer({ port: 0, ledgerPath: ledger.filePath, framePath: fp, heartbeatPath: hb, sourcesPath, workspace: join(dir, 'ws'), token: 'r170-enscan-token', dshApprovalBroker: broker });
  try {
    await withRealDom(ui.url, async (ev) => {
      await domWait(ev, "!!document.querySelector('#todayList .card') && window.__hozoLoadBusy === false && !!document.querySelector('#learningList .qrow')", 'initial zh render w/ learning rows', 20000);
      const scanExpr = "(() => { const out=[]; const w=document.createTreeWalker(document.body,NodeFilter.SHOW_TEXT,null,false); let n; while((n=w.nextNode())){ const t=String(n.nodeValue||'').trim(); if(!t || !/[\\u4e00-\\u9fff]/.test(t)) continue; const el=n.parentElement; if(!el) continue; if(!el.getClientRects().length) continue; if(el.closest('#language')) continue; if(el.closest('.card-title,.qtitle,.prepared-content,.prepared-edit,pre,.qtext,.qdetailtext,.qoptlabel,.qoptdesc,.hobs-request-title,.hobs-prep-content,.hobs-link,.hobs-recent-text,.hobs-kv dd,.hobs-trace-step,.hobs-node,.hobs-span-main,.hobs-request-meta')) continue; out.push({t:t.slice(0,100), where:String(el.className||el.tagName).slice(0,80)}); } return out; })()";
      const scan = async (label: string) => {
        const leaks = await ev(scanExpr);
        assert.deepEqual(leaks, [], 'EN Chinese UI leftovers on ' + label + ': ' + JSON.stringify(leaks).slice(0, 1200));
      };
      const zhLeaks = await ev(scanExpr);
      assert.ok(zhLeaks.length > 0, 'positive control: the scan detects Chinese UI before the switch');
      await ev("var s=document.getElementById('language'); s.value='en'; s.dispatchEvent(new Event('change')); true");
      await domWait(ev, "document.documentElement.lang === 'en' && document.getElementById('updated').textContent.indexOf('updated ') === 0", 'switch to en');
      // Today
      const ariaAfterSwitch = await ev("(() => { var ta=document.querySelector('#todayList textarea.prepared-edit'); if(!ta) return null; var det=ta.closest('details'); if(det) det.open=true; var btn=Array.from(document.querySelectorAll('#todayList .card button')).find(function(b){return b.textContent.indexOf('Acknowledge')>=0}); return { label: ta.getAttribute('aria-label'), title: btn ? btn.title : '' }; })()");
      assert.ok(ariaAfterSwitch, 'prepared textarea exists');
      assert.equal(ariaAfterSwitch.label, 'Editable details (local record only)', 'textarea aria-label follows the language switch');
      assert.match(ariaAfterSwitch.title, /Only recorded locally/, 'Act title follows the language switch');
      // task-123: search placeholder/aria and pending question form are fully English in EN
      const searchAttrs = await ev("({ph: document.getElementById('nowSearch').placeholder, aria: document.getElementById('nowSearch').getAttribute('aria-label')})");
      assert.equal(searchAttrs.ph, 'Search any unhandled item by title or ID, pull it to now');
      assert.equal(searchAttrs.aria, 'Search unhandled items');
      const qformInfo = await ev("(() => { var q=document.querySelector('#todayList .qform'); if(!q) return null; var cs=Array.from(q.querySelectorAll('.qcustom')); return {clabel:Array.from(q.querySelectorAll('.qclabel')).map(function(x){return x.innerText}), ph:cs.map(function(c){return c.placeholder}), aria:cs.map(function(c){return c.getAttribute('aria-label')}), submit:q.querySelector('button[type=submit]').innerText}; })()");
      assert.ok(qformInfo, 'pending DSH question form rendered in Today');
      assert.deepEqual(qformInfo.clabel, ['Other / custom answer (optional)', 'Answer']);
      assert.equal(qformInfo.ph[0], 'Choose another option or type a custom answer');
      assert.equal(qformInfo.ph[1], 'Type your answer');
      assert.match(qformInfo.aria[0], /^Mode — Which mode should I use\? — Other \/ custom answer$/);
      assert.match(qformInfo.aria[1], /^Extra — Any last notes\? — Answer$/);
      assert.equal(qformInfo.submit, 'Submit answer');
      // empty-submit validation is dynamically English
      await ev("document.querySelector('#todayList .qform button[type=submit]').click(); true");
      const qVal = await ev("(() => { var e=document.querySelector('#todayList .qform .qerror'); var t=e?e.textContent:null; if(document.activeElement&&document.activeElement.blur)document.activeElement.blur(); if(e)e.hidden=true; return t; })()");
      assert.match(qVal || '', /^Please answer every question: Mode/, 'question validation message is English: ' + qVal);
      assert.equal(/[\u4e00-\u9fff]/.test(qVal || ''), false);
      // server-generated DSH question title is localized for display only; stored request keeps its original summary
      const qCardTitle = await ev("Array.from(document.querySelectorAll('#todayList .card-title')).map(function(x){return x.innerText})");
      assert.ok(qCardTitle.includes('DSH question: Which mode should I use? (2 questions)'), 'DSH question card title localized: ' + JSON.stringify(qCardTitle));
      assert.equal((qCardTitle as string[]).some(function(t: string){return t.indexOf('DSH 提问：') >= 0}), false);
      const qStored = await (await fetch(ui.url + 'api/status')).json() as any;
      const qStoredItem = (qStored.surface.groups.find((g: any) => g.id === 'focus').items as any[]).find((x: any) => x.id === 'en-question');
      assert.equal(qStoredItem && qStoredItem.request && qStoredItem.request.summary, 'DSH 提问：Which mode should I use?（共 2 题）', 'stored request summary is unchanged');
      // AgentOS unavailable warning (Delivery Brief + Settings sources) is English
      const warnTexts = await ev("Array.from(document.querySelectorAll('.channel-unavailable')).map(function(x){return x.innerText})");
      assert.ok(warnTexts.length >= 1, 'AgentOS unavailable warning rendered');
      assert.ok((warnTexts as string[]).some(function(t: string){return t.indexOf('AgentOS decision channel unavailable:') >= 0}), 'AgentOS warning headline is English: ' + JSON.stringify(warnTexts).slice(0, 500));
      assert.equal(/[\u4e00-\u9fff]/.test(warnTexts.join(' ')), false, 'AgentOS warning is English');
      // R17: readiness strip is English and reflects modelReadiness
      const enReady0 = await ev("document.getElementById('readinessStrip').innerText");
      assert.match(enReady0, /Autonomy is off · 0 \/ 2 ready/);
      assert.match(enReady0, /Missing API key/);
      assert.match(enReady0, /Judge/);
      assert.match(enReady0, /Prepare/);
      assert.match(enReady0, /Set up models →/);
      assert.match(enReady0, /does not mean they are reachable/);
      assert.equal(await ev("uiModelErrorText('model name required')"), 'Model name is required — fill in the Model field.');
      assert.equal(await ev("uiModelErrorText('unsupported provider')"), 'Unsupported provider.');
      await scan('Today');
      const focusMetaEn = await ev("Array.from(document.querySelectorAll('#todayList .card .meta')).map(function(x){return x.innerText})");
      assert.ok((focusMetaEn as string[]).some(function(t){return t.indexOf('Model judged: now') >= 0}), 'focus meta reason uses English label: ' + JSON.stringify(focusMetaEn));
      assert.equal((focusMetaEn as string[]).some(function(t){return t.indexOf('judge now') >= 0}), false, 'focus meta does not leak raw reason code: ' + JSON.stringify(focusMetaEn));
      // Other windows + Learning
      await ev("document.querySelector('#tabs button[data-view=hozo]').click(); true");
      await domWait(ev, "document.getElementById('view-hozo').hidden === false", 'outside view');
      await scan('Outside');
      const enLearning = await ev("({rows: document.querySelectorAll('#learningList .qrow').length, text: document.getElementById('learningList').innerText, usage: document.getElementById('learningUsage').innerText})");
      assert.ok(enLearning.rows > 0, 'learning proposals rendered');
      assert.match(enLearning.text, /Display threshold/, 'learning proposal qtitle is English after switch');
      assert.match(enLearning.text, /seen \d+ times/);
      assert.match(enLearning.text, /Type: /);
      assert.match(enLearning.usage, /Used \d+ times/);
      // Confirm dialogs and toasts in EN: intercept confirm and decline so nothing mutates
      await ev("window.__origConfirm=window.confirm; window.__lastConfirm=''; window.confirm=function(m){window.__lastConfirm=String(m); return false}; true");
      const clickedApply = await ev("(() => { var b=Array.from(document.querySelectorAll('#learningList button')).find(function(x){return x.textContent.indexOf('Apply')>=0}); if(!b) return false; b.click(); return true; })()");
      assert.equal(clickedApply, true, 'learning Apply button exists');
      const applyConfirm = await ev("window.__lastConfirm");
      assert.match(applyConfirm, /^Apply learning proposal /, 'EN apply confirm is English: ' + applyConfirm);
      assert.equal(/[\u4e00-\u9fff]/.test(applyConfirm), false);
      const clickedVerify = await ev("(() => { var b=Array.from(document.querySelectorAll('#learningUsage .learning-row button')).find(function(x){return x.textContent.indexOf('Verify')>=0}); if(!b) return false; b.click(); return true; })()");
      assert.equal(clickedVerify, true, 'learning Verify button exists');
      const verifyConfirm = await ev("window.__lastConfirm");
      assert.match(verifyConfirm, /^Verify the effect of learning optimization /, 'EN verify confirm is English: ' + verifyConfirm);
      assert.equal(/[\u4e00-\u9fff]/.test(verifyConfirm), false);
      const clickedRevoke = await ev("(() => { var b=Array.from(document.querySelectorAll('#learningUsage .learning-row button')).find(function(x){return x.textContent.indexOf('Revoke authorization')>=0}); if(!b) return false; b.click(); return true; })()");
      assert.equal(clickedRevoke, true, 'learning Revoke button exists');
      const revokeConfirm = await ev("window.__lastConfirm");
      assert.match(revokeConfirm, /^Revoke learning optimization /, 'EN revoke confirm is English: ' + revokeConfirm);
      assert.equal(/[\u4e00-\u9fff]/.test(revokeConfirm), false);
      await ev("window.confirm=window.__origConfirm; true");
      // Settings all subtabs
      await ev("document.querySelector('#tabs button[data-view=settings]').click(); true");
      await domWait(ev, "document.getElementById('view-settings').hidden === false", 'settings view');
      for (const tab of ['frame', 'sources', 'connections', 'autonomy', 'model', 'general']) {
        await ev("setSettingsTab('" + tab + "'); true");
        await new Promise(r => setTimeout(r, 150));
        await scan('Settings/' + tab);
      }
      // Autonomy inline validation message and helper errors are English in EN
      await ev("setSettingsTab('autonomy'); true");
      const autoErr = await ev("(() => { var b=document.getElementById('autonomySave'); if(!b) return null; b.click(); var e=document.getElementById('autonomyError'); return e ? e.textContent : null; })()");
      assert.ok(autoErr && autoErr.length > 0, 'autonomy inline validation shown');
      assert.equal(/[\u4e00-\u9fff]/.test(autoErr), false, 'autonomy inline validation is English: ' + autoErr);
      const autoHelper = await ev("({step: uiAutonomyError({code:'autonomy-step',currentLevel:1},400,3), invalid: uiAutonomyError({code:'autonomy-level-invalid'},400,2)})");
      assert.equal(/[\u4e00-\u9fff]/.test(autoHelper.step + autoHelper.invalid), false, 'autonomy helper errors are English: ' + JSON.stringify(autoHelper));
      await scan('Settings/autonomy after validation');
      // R17: Model page readiness header/chips/prefill are English
      await ev("setSettingsTab('model'); true");
      const enModel = await ev("({header:document.getElementById('modelHeader').innerText, jchip:document.getElementById('model-judge-chip').innerText, pchip:document.getElementById('model-prepare-chip').innerText, jph:document.getElementById('model-judge-key').placeholder, jdirty:document.getElementById('model-judge-dirty').innerText, eff:document.querySelector('#modelCfg .model-stage[data-stage=judge] .model-effective').innerText, title:document.getElementById('modelHeading').innerText})");
      assert.match(enModel.header, /Hozo is not ready · 0 \/ 2 ready/);
      assert.match(enModel.header, /does not mean they are reachable/);
      assert.match(enModel.jchip, /Missing API key/);
      assert.match(enModel.pchip, /Missing API key/);
      assert.equal(enModel.jph, 'Paste API key');
      assert.match(enModel.jdirty, /Save a configuration with an API key first\./);
      assert.match(enModel.eff, /Effective: deepseek \/ deepseek-flash/);
      assert.equal(enModel.title, 'Model');
      await scan('Settings/model R17 readiness header');
      // Append an unpriced judge span now so its '成本未知' recent text is among the newest 8 (and must localize after range/refresh)
      writeFileSync(join(dir, 'workspace', 'state', 'judge-spans.jsonl'), readFileSync(join(dir, 'workspace', 'state', 'judge-spans.jsonl'), 'utf8') + JSON.stringify({ at: new Date().toISOString(), requestId: 'en-focus', stage: 'judge', engine: 'runtime', provider: 'deepseek', modelId: 'judge-en-model', classification: 'decide', form: 'now', latencyMs: 210, inputTokens: 12, outputTokens: 6, cost: 0, costKnown: false, cutHash: 'enscan3', traceId }) + '\n');
      // Observability tabs
      await ev("document.querySelector('#tabs button[data-view=observability]').click(); true");
      await domWait(ev, "document.getElementById('view-observability').hidden === false && !!document.getElementById('hobsKpi')", 'observability rendered', 20000);
      await scan('Observability/overview');
      const enObsText = await ev("document.getElementById('hobsOverview').innerText");
      assert.match(enObsText, /Selected range · Today/);
      assert.match(enObsText, /Usage & cost/);
      assert.match(enObsText, /Recent activity/);
      assert.match(enObsText, /Data table/);
      assert.match(enObsText, /Right now · snapshot/i);
      const enCoverage = await ev("document.getElementById('hobsCoverage').innerText");
      assert.match(enCoverage, /judge spans 3 \/ 3/);
      assert.match(enCoverage, /usage 1 \/ 1/);
      // Range click and Refresh re-render from server data without applyLang: server recent text must be localized client-side
      await ev("document.querySelector('#hobsRanges [data-hobs-range=all]').click(); true");
      await domWait(ev, "document.getElementById('view-observability').getAttribute('data-displayed-range') === 'all'", 'range all loaded', 15000);
      await scan('Observability/overview range=All');
      const enRecent = await ev("document.getElementById('hobsRecent').innerText");
      assert.match(enRecent, /cost unknown/, 'server judge-span recent text is localized: ' + enRecent.slice(0, 500));
      assert.equal(/收到 ·|成本未知/.test(enRecent), false, 'no Chinese server recent text after range switch');
      ledger.append({ kind: 'request_received', at: new Date().toISOString(), request: { id: 'en-fresh', source: 'test', summary: 'Fresh scan request', class: 'signal', priority: 1 } });
      await ev("document.getElementById('hobsRefresh').click(); true");
      await domWait(ev, "document.getElementById('hobsRecent').innerText.indexOf('Fresh scan request') >= 0", 'Refresh reloaded fresh recent activity', 10000);
      await new Promise(r => setTimeout(r, 250));
      await scan('Observability/overview after Refresh');
      const enRecent2 = await ev("document.getElementById('hobsRecent').innerText");
      assert.match(enRecent2, /Received · Fresh scan request/, 'request_received recent text localized after Refresh: ' + enRecent2.slice(0, 500));
      assert.equal(/收到 ·|成本未知/.test(enRecent2), false, 'no Chinese server recent text after Refresh');
      await ev("document.querySelector('#hobsTabs [data-hobs-tab=routing]').click(); true");
      await new Promise(r => setTimeout(r, 150));
      await scan('Observability/routing');
      await ev("document.querySelector('#hobsTabs [data-hobs-tab=stages]').click(); true");
      await new Promise(r => setTimeout(r, 250));
      await scan('Observability/stages');
      // open first judge span detail and first prepared detail
      const opened = await ev("(() => { var d=document.querySelector('#hobsJudgeList details.hobs-span'); if(d){d.open=true;d.dispatchEvent(new Event('toggle'))} var p=document.querySelector('#hobsPrepareList details.hobs-prep'); if(p){p.open=true} return {d:!!d,p:!!p}; })()");
      assert.equal(opened && opened.d, true, 'judge span detail exists (rich observability fixture)');
      assert.equal(opened && opened.p, true, 'prepared detail exists');
      await scan('Observability/stages+judge-open');
      // requests tab + open first request detail
      await ev("document.querySelector('#hobsTabs [data-hobs-tab=requests]').click(); true");
      await new Promise(r => setTimeout(r, 200));
      await scan('Observability/requests');
      await ev("(() => { var r=document.querySelector('#hobsRequestList details.hobs-request'); if(r){r.open=true} return true; })()");
      await new Promise(r => setTimeout(r, 200));
      await scan('Observability/requests+row-open');
      // open a call trace on the request detail (if a trace button exists)
      const traceOpened = await ev("(() => { var b=Array.from(document.querySelectorAll('#hobsRequestList button')).find(x => x.textContent.indexOf('View call trace') >= 0); if(!b) return false; b.click(); return true; })()");
      assert.equal(traceOpened, true, 'trace button exists for the judge span');
      await domWait(ev, "!!document.querySelector('.hobs-trace-panel')", 'trace panel opened', 10000);
      await scan('Observability/trace-panel');
      // back to today still clean
      await ev("document.querySelector('#tabs button[data-view=today]').click(); true");
      await domWait(ev, "document.getElementById('view-today').hidden === false", 'back to today');
      // wait for a quiet period (busy false && no queued reload) since queued loads may chain
      let quiet = 0;
      for (let i = 0; i < 80 && quiet < 5; i++) {
        const st = await ev("({b:window.__hozoLoadBusy===true, q:window.__hozoReloadQueued===true})");
        quiet = (!st.b && !st.q) ? quiet + 1 : 0;
        await new Promise(r => setTimeout(r, 120));
      }
      assert.ok(quiet >= 5, 'today load reached a quiet period');
      await scan('Today after round-trip');
      // Toast in EN: Trace is read-only (no mutation) and its notices must be English
      const traceBtn = await ev("(() => { var b=Array.from(document.querySelectorAll('#todayList .card button')).find(function(x){return x.textContent==='Trace'}); if(!b) return false; b.click(); return true; })()");
      assert.equal(traceBtn, true, 'card Trace button exists');
      await domWait(ev, "document.getElementById('notice').hidden === false && document.getElementById('notice').textContent.indexOf('Trace loaded') >= 0", 'EN trace loaded toast', 8000);
      assert.equal(/[\u4e00-\u9fff]/.test(await ev("document.getElementById('notice').innerText")), false, 'Trace loaded toast is English');
      const closeInfo = await ev("(() => { var bs=Array.from(document.querySelectorAll('#todayList .card button')); var b=bs.find(function(x){return x.getAttribute('aria-expanded')==='true'||x.textContent.indexOf('Hide trace')>=0||x.textContent.indexOf('收起追踪')>=0}); if(!b) return {ok:false}; b.click(); return {ok:true}; })()");
      assert.equal(closeInfo.ok, true, 'trace close button found');
      await domWait(ev, "document.getElementById('notice').textContent.indexOf('Trace hidden') >= 0", 'EN trace hidden toast', 8000);
      assert.equal(/[\u4e00-\u9fff]/.test(await ev("document.getElementById('notice').innerText")), false, 'Trace hidden toast is English');
      await scan('Today after trace toast');
      // positive English checks for previously hardcoded observability chrome
      await ev("document.querySelector('#tabs button[data-view=observability]').click(); true");
      await domWait(ev, "document.getElementById('view-observability').hidden === false", 'observability again');
      const enLabels = await ev("({ title: document.getElementById('hobsTitle').innerText, range: document.querySelector('#hobsRanges [data-hobs-range=today]').innerText, tab: document.querySelector('#hobsTabs [data-hobs-tab=overview]').innerText, cadence: document.querySelector('.hobs-cadence').innerText })");
      assert.match(enLabels.title, /Observability/);
      assert.equal(enLabels.range, 'Today');
      assert.equal(enLabels.tab, 'Overview');
      assert.match(enLabels.cadence, /Live/);
    });
  } finally { await ui.close(); try { broker.cancel('en-question'); } catch {}
    if (prevAttnDir === undefined) delete process.env.HOZO_ATTENTION_DIR; else process.env.HOZO_ATTENTION_DIR = prevAttnDir;
  }
});

test('P2 EN reason labels: paused/deferred/digest/handled/closed rows are localized; raw codes remain in the API payload', { skip: domChrome ? false : 'Chrome/Edge not installed' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-ui-p2-reason-en-'));
  const fp = join(dir, 'frame.md');
  writeFrame(fp, { goal: 'g', doneWhen: 'd', never: [] });
  const rawFrame = readFileSync(fp, 'utf8');
  const fm = rawFrame.match(/```yaml\n([\s\S]*?)\n```/);
  assert.ok(fm);
  const fdoc = parseDocument(fm![1]);
  fdoc.set('windows', [{ id: 'always', start: '00:00', end: '23:59', depth: 'deep', days: ['all'] }]);
  fdoc.set('quiet', []);
  writeFileSync(fp, rawFrame.replace(fm![0], '```yaml\n' + fdoc.toString() + '```'));
  const ledger = new Ledger(join(dir, 'l.jsonl'));
  function add(id: string, cls: AttentionRequest['class'], partial: Partial<Allocation>, after?: () => void) {
    const req: AttentionRequest = { id, source: 'test', summary: 'EN label ' + id, class: cls, priority: 1 };
    ledger.append({ kind: 'request_received', at: '2026-12-16T00:00:00Z', request: req });
    appendTestAllocation(ledger, req, { requestIds: [id], revision: 1, decidedAt: '2026-12-16T00:00:01Z', ...partial });
    if (after) after();
  }
  add('p2-pause', 'signal', { form: 'defer', visibility: 'listed', reason: 'below priority floor' });
  add('p2-old-pause', 'signal', { form: 'defer', visibility: 'listed', reason: 'quiet hours', decidedAt: '2026-12-10T00:00:00Z' });
  add('p2-digest', 'signal', { form: 'batch', disposition: 'absorb', visibility: 'listed', reason: 'outcome absorbed' });
  add('p2-handled', 'outcome', { form: 'batch', disposition: 'absorb', visibility: 'absorbed', reason: 'outcome absorbed', autonomy: { level: 2, capability: 'low_risk_decide', allowed: true } });
  add('p2-handled-merged', 'outcome', { requestIds: ['p2-handled-merged', 'p2-merged-alias'], mergedFrom: ['p2-merged-alias'], form: 'batch', disposition: 'absorb', visibility: 'absorbed', reason: 'outcome absorbed | N:1 merge', autonomy: { level: 2, capability: 'low_risk_decide', allowed: true } });
  ledger.append({ kind: 'request_received', at: '2026-12-16T00:00:00Z', request: { id: 'p2-merged-alias', source: 'test', summary: 'merged alias', class: 'outcome', priority: 1 } });
  add('p2-handled-timeout', 'outcome', { form: 'batch', disposition: 'absorb', visibility: 'absorbed', reason: 'outcome absorbed', autonomy: { level: 2, capability: 'low_risk_decide', allowed: true } }, () => {
    ledger.append({ kind: 'resolution', at: '2026-12-16T00:04:30Z', resolution: { id: 'p2-res-timeout', requestId: 'p2-handled-timeout', verb: 'allow_once', by: 'a_attn', capability: 'dsh.approval', status: 'timeout', attempt: 1, idempotencyKey: 'p2-res-timeout', at: '2026-12-16T00:04:30Z', error: 'source acknowledgement timeout', errorCode: 'source acknowledgement timeout', receipt: { at: '2026-12-16T00:04:30Z', source: 'dsh', outcome: 'allowed-once' }, authorization: { level: 3, capability: 'dsh.approval', allowed: true } } as any });
  });
  add('p2-handled-acted', 'outcome', { form: 'now', disposition: 'accept', visibility: 'surfaced', reason: 'judge now' }, () => {
    ledger.append({ kind: 'resolution', at: '2026-12-16T00:04:00Z', resolution: { id: 'p2-res-acted', requestId: 'p2-handled-acted', verb: 'allow_once', by: 'a_attn', capability: 'dsh.approval', status: 'succeeded', attempt: 1, idempotencyKey: 'p2-res-acted', at: '2026-12-16T00:04:00Z', settledAt: '2026-12-16T00:04:01Z', receipt: { at: '2026-12-16T00:04:01Z', source: 'dsh', outcome: 'allowed-once' }, authorization: { level: 3, capability: 'dsh.approval', allowed: true, grantCapability: 'bounded_act', grantVerb: 'allow_once', policyId: 'P-ATTN-02' } } as any });
  });
  add('p2-digest-quiet', 'signal', { form: 'batch', disposition: 'absorb', visibility: 'listed', reason: 'quiet hours' });
  add('p2-digest-oos', 'signal', { form: 'batch', disposition: 'absorb', visibility: 'listed', reason: 'matches outOfScope' });
  add('p2-closed', 'signal', { form: 'batch', visibility: 'listed', reason: 'below priority floor' }, () => {
    ledger.append({ kind: 'ignore', at: '2026-12-16T00:02:00Z', requestId: 'p2-closed' });
  });
  add('p2-defer-default', 'signal', { form: 'now', disposition: 'accept', visibility: 'surfaced', reason: 'judge now' }, () => {
    ledger.append({ kind: 'defer', at: '2026-12-16T00:03:00Z', requestId: 'p2-defer-default', reason: 'deferred from UI' });
  });
  add('p2-defer-user', 'signal', { form: 'now', disposition: 'accept', visibility: 'surfaced', reason: 'judge now' }, () => {
    ledger.append({ kind: 'defer', at: '2026-12-16T00:03:00Z', requestId: 'p2-defer-user', reason: 'later after standup' });
  });
  add('p2-defer-pipe', 'signal', { form: 'now', disposition: 'accept', visibility: 'surfaced', reason: 'judge now' }, () => {
    ledger.append({ kind: 'defer', at: '2026-12-16T00:03:00Z', requestId: 'p2-defer-pipe', reason: 'later | after standup' });
  });
  add('p2-defer-code', 'signal', { form: 'now', disposition: 'accept', visibility: 'surfaced', reason: 'judge now' }, () => {
    ledger.append({ kind: 'defer', at: '2026-12-16T00:03:00Z', requestId: 'p2-defer-code', reason: 'judge now' });
  });
  add('p2-defer-blank', 'signal', { form: 'now', disposition: 'accept', visibility: 'surfaced', reason: 'judge now' }, () => {
    ledger.append({ kind: 'defer', at: '2026-12-16T00:03:00Z', requestId: 'p2-defer-blank', reason: '' });
  });
  const returnAt = new Date(2026, 11, 17, 9, 30).toISOString();
  const returnPast = new Date(2026, 11, 16, 10, 0).toISOString();
  add('p2-defer-future', 'signal', { form: 'now', disposition: 'accept', visibility: 'surfaced', reason: 'judge now' }, () => {
    ledger.append({ kind: 'defer', at: '2026-12-16T08:00:00Z', requestId: 'p2-defer-future', reason: 'later', until: returnAt });
  });
  add('p2-defer-returned', 'signal', { form: 'now', disposition: 'accept', visibility: 'surfaced', reason: 'judge now' }, () => {
    ledger.append({ kind: 'defer', at: '2026-12-16T00:05:00Z', requestId: 'p2-defer-returned', reason: 'promised return', until: returnPast });
  });
  add('p2-upcoming', 'signal', { form: 'batch', disposition: 'accept', visibility: 'listed', windowId: 'always', windowDate: '2099-01-01', reason: 'judge batch' });
  add('p2-missed-normal', 'signal', { form: 'batch', disposition: 'accept', visibility: 'listed', windowId: 'always', windowDate: '2020-01-01', reason: 'judge batch' });
  const errReq: AttentionRequest = { id: 'p2-error', source: 'test', summary: 'EN label p2-error', class: 'signal', priority: 2, kind: 'error' };
  ledger.append({ kind: 'request_received', at: '2026-12-16T00:00:00Z', request: errReq });
  appendTestAllocation(ledger, errReq, { requestIds: ['p2-error'], form: 'now', disposition: 'accept', visibility: 'surfaced', reason: 'judge now', windowId: 'always', windowDate: '2020-01-01' });
  const errDueReq: AttentionRequest = { id: 'p2-error-due', source: 'test', summary: 'EN label p2-error-due', class: 'signal', priority: 2, kind: 'error' };
  ledger.append({ kind: 'request_received', at: '2026-12-16T00:00:00Z', request: errDueReq });
  appendTestAllocation(ledger, errDueReq, { requestIds: ['p2-error-due'], form: 'now', disposition: 'accept', visibility: 'surfaced', reason: 'judge now' });
  const hb = join(dir, 'daemon.json');
  writeFileSync(hb, JSON.stringify({ running: false, lastTickAt: new Date().toISOString() }));
  const prevAttnDir = process.env.HOZO_ATTENTION_DIR;
  process.env.HOZO_ATTENTION_DIR = dir;
  const ui = await startUiServer({ port: 0, ledgerPath: ledger.filePath, framePath: fp, heartbeatPath: hb, workspace: join(dir, 'ws'), token: 'p2-reason-en-token' });
  try {
    await withRealDom(ui.url, async (ev) => {
      await domWait(ev, "!!document.getElementById('updated') && window.__hozoLoadBusy === false", 'initial zh render');
      const zhBreakdowns = await ev("({handledMissing: !document.getElementById('handledBreakdown'), digest: document.getElementById('digestBreakdown').textContent})");
      assert.equal(zhBreakdowns.handledMissing, true, 'handled breakdown is removed from the UI');
      assert.match(zhBreakdowns.digest, /静默时段 1 · 范围外 1 · 其他只读 1/);
      const zhLists = await ev("({deferred: document.getElementById('deferredList').textContent})");
      assert.match(zhLists.deferred, /来源：Hozo/);
      assert.match(zhLists.deferred, /来源：你/);
      assert.match(zhLists.deferred, /未约定自动返回时间（可重新浮现）/);
      await ev("var s=document.getElementById('language'); s.value='en'; s.dispatchEvent(new Event('change')); true");
      await domWait(ev, "document.documentElement.lang === 'en'", 'switch to en');
      await ev("document.querySelector('#tabs button[data-view=hozo]').click(); true");
      await domWait(ev, "document.getElementById('view-hozo').hidden === false", 'outside view');
      await ev("var tgl=document.querySelector('#deferredList [data-list-toggle]'); if(tgl) tgl.click(); true");
      await domWait(ev, "document.querySelectorAll('#deferredList .qrow').length === 8", 'merged deferred list expands to all eight rows', 8000);
      const rows = await ev("(() => { var ids=['deferredList','digestList','anomalyList','closedList','missedList','upcomingList']; var out={}; ids.forEach(function(id){ var root=document.getElementById(id); out[id]=root?Array.from(root.querySelectorAll('.qrow')).map(function(r){ var qt=r.querySelector('.qtitle'); var qm=Array.from(r.querySelectorAll('.qmeta')).map(function(x){return x.innerText}); return {title:qt?qt.innerText:'', meta:qm.join(' | ')}; }):[]; }); return out; })()") as Record<string, Array<{ title: string; meta: string }>>;
      const row = (list: string, title: string) => {
        const found = (rows[list] || []).find(r => r.title.trim() === title);
        assert.ok(found, 'row exists in ' + list + ' for ' + title + ': ' + JSON.stringify(rows[list]));
        return found!;
      };
      const paused = row('deferredList', 'EN label p2-pause');
      assert.match(paused.meta, /Deferred · Source: Hozo · Below priority floor/);
      assert.match(paused.meta, /Source Test/);
      assert.match(paused.meta, /Source Test · \d+[hm] ago/, 'paused row asserts source and allocation age together');
      assert.match(paused.meta, /Handling: Accepted/);
      assert.equal(paused.meta.includes('below priority floor'), false);
      assert.equal(/Paused by Hozo|owner Hozo|daily debt review/.test(paused.meta), false, 'no obsolete pause labels or debt-review copy');
      const pausedOld = row('deferredList', 'EN label p2-old-pause');
      assert.match(pausedOld.meta, /Deferred · Source: Hozo · Quiet hours/);
      assert.match(pausedOld.meta, /Source Test · \d+[hm] ago/);
      assert.equal(/daily debt review|past 3-day debt review threshold/.test(pausedOld.meta), false, 'old pause no longer shows debt-review copy');
      const digest = row('digestList', 'EN label p2-digest');
      assert.match(digest.meta, /No attention needed · Outcome local record \(legacy\)/);
      assert.match(digest.meta, /Source Test · \d+[hm] ago/);
      assert.match(digest.meta, /Handling: Legacy local record/);
      assert.equal(digest.meta.includes('outcome absorbed'), false);
      const handled = row('closedList', 'EN label p2-handled');
      assert.match(handled.meta, /Legacy local record · Authorized · Outcome local record \(legacy\)/);
      assert.match(handled.meta, /Source Test · \d+[hm] ago/);
      assert.match(handled.meta, /Handling: Local decision/);
      assert.match(handled.meta, /local record only \(no source receipt\)/);
      assert.equal(handled.meta.includes('outcome absorbed'), false);
      const handledMerged = row('closedList', 'EN label p2-handled-merged');
      assert.match(handledMerged.meta, /Legacy local record · Authorized/);
      assert.match(handledMerged.meta, /Outcome local record \(legacy\) · N:1 merge/);
      assert.equal(/Auto-decided/.test(handledMerged.meta), false, 'capability low_risk_decide does not rename the result');
      const handledActed = row('closedList', 'EN label p2-handled-acted');
      assert.match(handledActed.meta, /Acted for you · Authorized action · Model judged: now/);
      assert.match(handledActed.meta, /source receipt: Allowed once/);
      assert.match(handledActed.meta, /Source Test/);
      const handledTimeout = row('closedList', 'EN label p2-handled-timeout');
      assert.match(handledTimeout.meta, /source receipt unconfirmed \(Unconfirmed\)/);
      assert.equal(/receipt allowed-once/.test(handledTimeout.meta), false, 'non-succeeded resolution is not a confirmed receipt');
      assert.match(handledTimeout.meta, /Authorized/);
      const upcoming = row('upcomingList', 'EN label p2-upcoming');
      assert.match(upcoming.meta, /Source Test · \d+[hm] ago/);
      const missedNormal = row('missedList', 'EN label p2-missed-normal');
      assert.match(missedNormal.meta, /Source Test · \d+[hm] ago/);
      const enBreakdowns = await ev("({handledMissing: !document.getElementById('handledBreakdown'), pending: document.getElementById('pendingBreakdown').innerText, digest: document.getElementById('digestBreakdown').innerText})");
      assert.equal(enBreakdowns.handledMissing, true, 'handled breakdown is removed in English too');
      assert.match(enBreakdowns.pending, /Other windows: Pending · Scheduled 1 · Deferred 8 · Expired 1 \| Nothing to handle · No attention needed 3 · Anomaly records 2 · Closed 5/);
      assert.match(enBreakdowns.digest, /Quiet hours 1 · Out of scope 1 · Other read-only 1/);
      const closed = row('closedList', 'EN label p2-closed');
      assert.match(closed.meta, /Ignored · Below priority floor/);
      assert.equal(closed.meta.includes('below priority floor'), false);
      assert.match(closed.meta, /Source Test · \d+[hm] ago/);
      const deferDefault = row('deferredList', 'EN label p2-defer-default');
      assert.match(deferDefault.meta, /Deferred · Source: you · Deferred from UI/);
      assert.match(deferDefault.meta, /Source Test/);
      assert.match(deferDefault.meta, /Source Test · \d+[hm] ago/);
      assert.match(deferDefault.meta, /Handling: Accepted/);
      assert.match(deferDefault.meta, /no automatic return time \(resurface it yourself\)/);
      assert.equal(deferDefault.meta.includes('deferred from UI'), false);
      const deferFuture = row('deferredList', 'EN label p2-defer-future');
      assert.match(deferFuture.meta, /Deferred · Source: you · later/);
      assert.match(deferFuture.meta, /returns \d{4}-\d{2}-\d{2} \d{2}:\d{2}/);
      assert.match(deferFuture.meta, /returns to now automatically/);
      assert.match(deferFuture.meta, /4h ago/);
      assert.match(deferFuture.meta, /Source Test · 4h ago/, 'deferred row asserts source and defer age on the same row');
      assert.equal(deferFuture.meta.includes('12h ago'), false, 'deferred row displays age since the defer, not allocation age');
      assert.equal(/no automatic return time|daily debt review after 3 days/.test(deferFuture.meta), false, 'a valid future promise does not show no-return or debt-review copy');
      assert.equal((rows['deferredList'] || []).some(r => r.title.includes('EN label p2-defer-returned')), false, 'a due promised return leaves the deferred list');
      const deferUser = row('deferredList', 'EN label p2-defer-user');
      assert.match(deferUser.meta, /Deferred · Source: you · later after standup/);
      const deferPipe = row('deferredList', 'EN label p2-defer-pipe');
      assert.match(deferPipe.meta, /Deferred · Source: you · later \| after standup/);
      assert.equal(deferPipe.meta.includes('later · after standup'), false);
      const deferCode = row('deferredList', 'EN label p2-defer-code');
      assert.match(deferCode.meta, /Deferred · Source: you · judge now/);
      assert.equal(deferCode.meta.includes('Model judged: now'), false);
      const deferBlank = row('deferredList', 'EN label p2-defer-blank');
      assert.match(deferBlank.meta, /^Deferred · Source: you/);
      assert.equal(deferBlank.meta.includes('Model judged: now'), false, 'blank user reason must not display the allocation reason');
      assert.equal(deferBlank.meta.includes('judge now'), false, 'blank user reason must not display raw allocation reason');
      const technical = row('anomalyList', 'EN label p2-error');
      assert.match(technical.meta, /Anomaly record · read-only audit · not your obligation/);
      assert.match(technical.meta, /Source Test/);
      assert.match(technical.meta, /\d+[hm] ago · Source Test/, 'technical row asserts age and source together');
      assert.match(technical.meta, /Handling: Accepted/);
      assert.equal((rows['missedList'] || []).some(r => r.title.includes('EN label p2-error')), false, 'machine error is not in Expired');
      await ev("var ns=document.getElementById('nowSearch'); ns.value='p2-error-due'; ns.dispatchEvent(new Event('input',{bubbles:true})); true");
      await domWait(ev, "document.getElementById('nowSearchResults').textContent.indexOf('p2-error-due') >= 0", 'technical search candidate appears', 4000);
      const searchText = await ev("document.getElementById('nowSearchResults').textContent");
      assert.match(searchText, /Other windows · Anomaly record/, 'due technical search candidate is labeled as an anomaly record under Other windows');
      assert.equal(/Current window/.test(searchText), false, 'due technical search candidate is not labeled Current window: ' + String(searchText).slice(0, 300));
      await ev("var ns=document.getElementById('nowSearch'); ns.value='p2-defer-user'; ns.dispatchEvent(new Event('input',{bubbles:true})); true");
      await domWait(ev, "document.getElementById('nowSearchResults').textContent.indexOf('p2-defer-user') >= 0", 'deferred search candidate appears', 4000);
      const searchDeferred = await ev("document.getElementById('nowSearchResults').textContent");
      assert.match(searchDeferred, /Other windows · Deferred · Source: you/, 'deferred search candidate uses its bucket and source, not the raw due flag');
      assert.equal(/Current window/.test(searchDeferred), false, 'deferred item whose allocation is due is still outside the current window');
      await ev("document.getElementById('refresh').click(); true");
      await domWait(ev, "window.__hozoLoadBusy === false && document.getElementById('nowSearchResults').textContent.indexOf('p2-defer-user') >= 0", 'deferred search candidate survives a background refresh', 4000);
      const searchAfterRefresh = await ev("document.getElementById('nowSearchResults').textContent");
      assert.match(searchAfterRefresh, /Other windows · Deferred · Source: you/, 'refresh keeps the user query results instead of silently clearing them');
    });
    const status = await (await fetch(ui.url + 'api/status')).json() as any;
    const items = status.surface.groups.flatMap((g: any) => g.items || []);
    const pausedApi = items.find((i: any) => i.id === 'p2-pause');
    assert.ok(pausedApi, 'paused item present in API surface');
    assert.equal(pausedApi.reason, 'below priority floor', 'raw reason remains in API/ledger');
    assert.equal(pausedApi.reasonLabelEn, 'Below priority floor');
    const deferApi = items.find((i: any) => i.id === 'p2-defer-default');
    assert.equal(deferApi.deferReason, 'deferred from UI', 'raw defer reason remains in API/ledger');
    assert.equal(deferApi.deferReasonLabelEn, 'Deferred from UI');
    const pipeApi = items.find((i: any) => i.id === 'p2-defer-pipe');
    assert.equal(pipeApi.deferReason, 'later | after standup');
    assert.equal(pipeApi.deferReasonLabelEn, undefined, 'user text with separator is not translated');
    const codeApi = items.find((i: any) => i.id === 'p2-defer-code');
    assert.equal(codeApi.deferReason, 'judge now');
    assert.equal(codeApi.deferReasonLabelEn, undefined, 'user text matching a known code is not translated');
    const techGroup = status.surface.groups.find((g: any) => g.id === 'technical');
    assert.ok(techGroup && techGroup.items.some((i: any) => i.id === 'p2-error'), 'machine error is in technical group');
    assert.equal(status.surface.groups.find((g: any) => g.id === 'missed').items.some((i: any) => i.id === 'p2-error'), false);
    const handledGroup = status.surface.groups.find((g: any) => g.id === 'handled');
    const absorbedApi = handledGroup.items.find((i: any) => i.id === 'p2-handled');
    assert.equal(absorbedApi.resultLabel, '本地记录（历史）', 'outcome absorb is shown as a legacy local record even when low_risk_decide authorized it');
    assert.equal(absorbedApi.authorityLabelEn, 'Authorized by autonomy (low_risk_decide)');
    const actedApi = handledGroup.items.find((i: any) => i.id === 'p2-handled-acted');
    assert.equal(actedApi.resultLabel, '已代行');
    assert.equal(actedApi.lastResolution.receipt.outcome, 'allowed-once');
    assert.equal(actedApi.receiptConfirmed, true);
    assert.equal(actedApi.authorityLabelEn, 'Authorized action (dsh.approval) · grant bounded_act:allow_once · policy P-ATTN-02');
    const timeoutApi = handledGroup.items.find((i: any) => i.id === 'p2-handled-timeout');
    assert.equal(timeoutApi.receiptConfirmed, false);
    assert.equal(timeoutApi.receiptUnconfirmed, true);
    assert.equal(timeoutApi.lastResolution.receipt.outcome, 'allowed-once', 'raw resolution receipt field remains for audit');
    assert.ok(typeof status.frame.nextWindowStartAt === 'string', 'status.frame exposes the Defer return time');
    assert.ok(Date.parse(status.frame.nextWindowStartAt) > Date.parse('2026-12-16T12:00:00.000Z'), 'nextWindowStartAt is a future ISO timestamp');
    const deferredGroup = status.surface.groups.find((g: any) => g.id === 'deferredByUser');
    const futureApi = deferredGroup.items.find((i: any) => i.id === 'p2-defer-future');
    assert.equal(futureApi.deferUntil, returnAt, 'promised return is visible in the API payload');
    assert.equal(deferredGroup.items.some((i: any) => i.id === 'p2-defer-returned'), false, 'due promised return no longer waits in deferredByUser');
    assert.ok(status.surface.groups.find((g: any) => g.id === 'focus').items.some((i: any) => i.id === 'p2-defer-returned'), 'due promised return is back in focus');
  } finally {
    await ui.close();
    if (prevAttnDir === undefined) delete process.env.HOZO_ATTENTION_DIR; else process.env.HOZO_ATTENTION_DIR = prevAttnDir;
  }
});

test('R170 EN pending DSH question: qform labels/placeholder/aria/submit/validation + localized title, stored request unchanged', { skip: domChrome ? false : 'Chrome/Edge not installed' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-ui-r170-en-qform-'));
  const fp = join(dir, 'frame.md');
  writeFrame(fp, { goal: 'g', doneWhen: 'd', never: [] });
  const raw = readFileSync(fp, 'utf8');
  const fm = raw.match(/```yaml\n([\s\S]*?)\n```/);
  assert.ok(fm);
  const fdoc = parseDocument(fm![1]);
  fdoc.set('windows', [{ id: 'always', start: '00:00', end: '23:59', depth: 'deep', days: ['all'] }]);
  writeFileSync(fp, raw.replace(fm![0], '```yaml\n' + fdoc.toString() + '```'));
  const ledger = new Ledger(join(dir, 'l.jsonl'));
  const qreq: AttentionRequest = { id: 'en-qform', source: 'dsh', summary: 'DSH 提问：Which mode should I use?（共 2 题）', class: 'decide', priority: 2 };
  ledger.append({ kind: 'request_received', at: '2026-12-17T00:00:00Z', request: qreq });
  appendTestAllocation(ledger, qreq, { requestIds: ['en-qform'], revision: 1, form: 'now', decidedAt: '2026-12-17T00:00:01Z' });
  const broker = new DshApprovalBroker();
  broker.openQuestion('en-qform', [
    { id: 'mode', header: 'Mode', question: 'Which mode should I use?', options: [{ label: 'Fast' }, { label: 'Safe' }] },
    { id: 'notes', header: 'Notes', question: 'Any last notes?' },
  ] as any);
  const ui = await startUiServer({ port: 0, ledgerPath: ledger.filePath, framePath: fp, workspace: join(dir, 'ws'), token: 'en-qform-token', dshApprovalBroker: broker });
  try {
    await withRealDom(ui.url, async (ev) => {
      await domWait(ev, "!!document.querySelector('.qform')", 'question form rendered (zh)', 15000);
      const readState = "(() => { var q=document.querySelector('.qform'); return { label:q.querySelector('.qclabel').innerText, ph:q.querySelector('.qcustom').placeholder, aria:q.querySelector('.qcustom').getAttribute('aria-label'), submit:q.querySelector('button[type=submit]').innerText, title:document.querySelector('#todayList .card-title').innerText }; })()";
      const zh = await ev(readState);
      assert.equal(zh.label, '其他 / 自定义回答（可选）');
      assert.equal(zh.ph, '选择其他内容或输入自定义回答');
      assert.equal(zh.aria, 'Mode — Which mode should I use? — 其他 / 自定义回答');
      assert.equal(zh.submit, '提交回答');
      assert.equal(zh.title, 'DSH 提问：Which mode should I use?（共 2 题）');
      await ev("var s=document.getElementById('language'); s.value='en'; s.dispatchEvent(new Event('change')); true");
      await domWait(ev, "document.documentElement.lang === 'en' && document.getElementById('updated').textContent.indexOf('updated ') === 0", 'switch to en');
      const en = await ev(readState);
      assert.equal(en.label, 'Other / custom answer (optional)');
      assert.equal(en.ph, 'Choose another option or type a custom answer');
      assert.equal(en.aria, 'Mode — Which mode should I use? — Other / custom answer');
      assert.equal(en.submit, 'Submit answer');
      assert.equal(en.title, 'DSH question: Which mode should I use? (2 questions)');
      assert.equal(/[\u4e00-\u9fff]/.test(en.label + en.ph + en.aria + en.submit + en.title), false, 'no Chinese left in qform attributes/text');
      await ev("document.querySelector('.qform button[type=submit]').click(); true");
      const qerr = await ev("(() => { var e=document.querySelector('.qform .qerror'); var t=e.textContent; if(document.activeElement&&document.activeElement.blur)document.activeElement.blur(); e.hidden=true; return t; })()");
      assert.equal(qerr, 'Please answer every question: Mode');
      const st = await (await fetch(ui.url + 'api/status')).json() as any;
      const it = (st.surface.groups.find((g: any) => g.id === 'focus').items as any[]).find((x: any) => x.id === 'en-qform');
      assert.equal(it.request.summary, 'DSH 提问：Which mode should I use?（共 2 题）');
      await ev("var s=document.getElementById('language'); s.value='zh'; s.dispatchEvent(new Event('change')); true");
      await domWait(ev, "document.documentElement.lang !== 'en'", 'switch back to zh');
      const back = await ev(readState);
      assert.equal(back.label, '其他 / 自定义回答（可选）');
      assert.equal(back.ph, '选择其他内容或输入自定义回答');
      assert.equal(back.aria, 'Mode — Which mode should I use? — 其他 / 自定义回答');
      assert.equal(back.submit, '提交回答');
      assert.equal(back.title, 'DSH 提问：Which mode should I use?（共 2 题）');
    });
  } finally { await ui.close(); try { broker.cancel('en-qform'); } catch {} }
});

test('R14 DSH turn_end card: reply form replaces local-only ack; state submitted → accepted → completed; non-DSH stays truthful', { skip: domChrome ? false : 'Chrome/Edge not installed' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-ui-r14-reply-'));
  const fp = join(dir, 'frame.md');
  writeFrame(fp, { goal: 'g', doneWhen: 'd', never: [] });
  const raw = readFileSync(fp, 'utf8');
  const fm = raw.match(/```yaml\n([\s\S]*?)\n```/);
  assert.ok(fm);
  const fdoc = parseDocument(fm![1]);
  fdoc.set('windows', [{ id: 'always', start: '00:00', end: '23:59', depth: 'deep', days: ['all'] }]);
  writeFileSync(fp, raw.replace(fm![0], '```yaml\n' + fdoc.toString() + '```'));
  const ledger = new Ledger(join(dir, 'l.jsonl'));
  const dshReq: AttentionRequest = { id: 'dsh:sdom:turn_end:1', source: 'dsh', summary: 'DSH 回合结束：请继续下一步', class: 'outcome', priority: 1, kind: 'status', provenance: 'agent_output', sourceRef: { sessionId: 'sdom', turn: 1 } };
  ledger.append({ kind: 'request_received', at: '2026-12-18T00:00:00Z', request: dshReq });
  appendTestAllocation(ledger, dshReq, { requestIds: [dshReq.id], revision: 1, form: 'now', decidedAt: '2026-12-18T00:00:01Z' });
  const plainReq: AttentionRequest = { id: 'u-reply-plain', source: 'test', summary: '普通来源卡片', class: 'decide', priority: 2 };
  ledger.append({ kind: 'request_received', at: '2026-12-18T00:00:02Z', request: plainReq });
  appendTestAllocation(ledger, plainReq, { requestIds: [plainReq.id], revision: 1, form: 'now', decidedAt: '2026-12-18T00:00:03Z' });
  const sourcesPath = join(dir, 'sources.yaml');
  writeFileSync(sourcesPath, 'version: 1\nsources:\n  dsh:\n    enabled: true\n');
  const ui = await startUiServer({ port: 0, ledgerPath: ledger.filePath, framePath: fp, sourcesPath, workspace: join(dir, 'ws'), token: 'reply-dom-token' });
  try {
    await withRealDom(ui.url, async (ev) => {
      await domWait(ev, "!!document.querySelector('#todayList .dshreply textarea.dshreply-input')", 'DSH reply form rendered', 15000);
      const dshStatus = await (await fetch(ui.url + 'api/status')).json() as any;
      assert.equal(dshStatus.dshReplyAvailable, true, 'enabled DSH source advertises reply capability');
      const init = await ev("(() => { var cards=Array.from(document.querySelectorAll('#todayList .card')); var dc=cards.find(function(c){return !!c.querySelector('.dshreply')}); var oc=cards.find(function(c){return c.querySelector('.card-title')&&c.querySelector('.card-title').textContent.indexOf('普通来源卡片')>=0}); return { textareas: dc?dc.querySelectorAll('textarea.dshreply-input').length:0, submit: dc&&dc.querySelector('[data-dsh-reply-submit]')?dc.querySelector('[data-dsh-reply-submit]').textContent:'', dshAck: dc?Array.from(dc.querySelectorAll('button')).some(function(b){return b.textContent.indexOf('收下')>=0}):null, plainAck: oc?Array.from(oc.querySelectorAll('button')).some(function(b){return b.textContent.indexOf('收下（仅本地）')>=0}):null, plainReply: oc?!!oc.querySelector('.dshreply'):false, states: dc?Array.from(dc.querySelectorAll('[data-dsh-reply-state]')).map(function(s){return s.getAttribute('data-dsh-reply-state')}):[] }; })()");
      assert.equal(init.textareas, 1, 'DSH turn_end card has the reply textarea');
      assert.equal(init.submit, '处理 / 回复 DSH');
      assert.equal(init.dshAck, false, 'DSH turn_end card has no local-only 收下 button');
      assert.equal(init.plainAck, true, 'non-DSH/no-source card still uses the truthful local-only ack');
      assert.equal(init.plainReply, false, 'non-DSH card has no reply form');

      await ev("(() => { var ta=document.querySelector('.dshreply-input'); ta.value='please continue'; ta.dispatchEvent(new Event('input',{bubbles:true})); document.querySelector('[data-dsh-reply-submit]').click(); return true; })()");
      await domWait(ev, "(() => { var s=document.querySelector('[data-dsh-reply-state]'); return !!s && s.getAttribute('data-dsh-reply-state')==='submitted'; })()", 'submitted state rendered');
      let replies = ledger.all().filter((e): e is Extract<LedgerEvent, { kind: 'dsh_reply' }> => e.kind === 'dsh_reply').map(e => e.reply);
      assert.equal(replies.length, 1);
      assert.equal(replies[0].state, 'submitted');
      assert.equal(replies[0].text, 'please continue');
      assert.equal(replies[0].sessionId, 'sdom');
      const replyId = replies[0].replyId;
      assert.equal(await ev("document.querySelectorAll('.dshreply textarea.dshreply-input').length"), 0, 'no submit form while waiting for DSH accept');

      applyDshReplyAck(ledger, { requestId: replyId, state: 'accepted' });
      await ev("load(true).then(function(){return true})");
      await domWait(ev, "(() => { var s=document.querySelector('[data-dsh-reply-state]'); return !!s && s.getAttribute('data-dsh-reply-state')==='accepted'; })()", 'accepted state rendered');
      const accepted = await ev("document.querySelector('[data-dsh-reply-state]').textContent");
      assert.match(accepted, /DSH 已接受/);
      assert.equal(await ev("document.querySelectorAll('.dshreply textarea.dshreply-input').length"), 0, 'accepted is still waiting, not success, no re-send form');

      applyDshReplyTurnEnd(ledger, { kind: 'turn_end', session_id: 'sdom', turn: 2, reason: { kind: 'completed' }, reply_request_ids: [replyId] });
      await ev("load(true).then(function(){return true})");
      await domWait(ev, "(() => { var s=document.querySelector('[data-dsh-reply-state]'); return !!s && s.getAttribute('data-dsh-reply-state')==='completed'; })()", 'completed state rendered');
      const completed = await ev("document.querySelector('[data-dsh-reply-state]').textContent");
      assert.equal(completed, 'DSH 已回复（回合结束；不代表工作已交付验证）');
      await ev("localStorage.setItem('hozo-lang','en'); load(true).then(function(){return true})");
      await domWait(ev, "(() => { var s=document.querySelector('[data-dsh-reply-state]'); return !!s && s.getAttribute('data-dsh-reply-state')==='completed'; })()", 'completed state rendered in English');
      assert.equal(await ev("document.querySelector('[data-dsh-reply-state]').textContent"), 'DSH replied (turn ended; not proof the work was delivered or verified)');
      await ev("localStorage.setItem('hozo-lang','zh'); load(true).then(function(){return true})");
      const afterDone = await ev("(() => { var dc=document.querySelector('#todayList .card .dshreply'); return { textarea: dc?!!dc.querySelector('textarea.dshreply-input'):false, retry: dc?!!dc.querySelector('[data-dsh-reply-retry]'):false }; })()");
      assert.equal(afterDone.textarea, false, 'one reply per turn_end item; completed card does not offer another send');
      assert.equal(afterDone.retry, false);
    });
  } finally { await ui.close(); }
});

test('R16 Claude Stop card: reply form replaces local-only ack; submitting → running → succeeded; non-Claude stays truthful', { skip: domChrome ? false : 'Chrome/Edge not installed' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-ui-r16-reply-'));
  const fp = join(dir, 'frame.md');
  writeFrame(fp, { goal: 'g', doneWhen: 'd', never: [] });
  const raw = readFileSync(fp, 'utf8');
  const fm = raw.match(/```yaml\n([\s\S]*?)\n```/);
  assert.ok(fm);
  const fdoc = parseDocument(fm![1]);
  fdoc.set('windows', [{ id: 'always', start: '00:00', end: '23:59', depth: 'deep', days: ['all'] }]);
  writeFileSync(fp, raw.replace(fm![0], '```yaml\n' + fdoc.toString() + '```'));
  const ledger = new Ledger(join(dir, 'l.jsonl'));
  const sid = '11111111-1111-4111-8111-111111111111';
  const claudeReq: AttentionRequest = { id: 'claude-hook:' + sid + ':Stop:test', source: 'claude', summary: 'Claude 回合结束：测试回复卡片', class: 'outcome', priority: 1, kind: 'status', provenance: 'agent_output', sourceRef: { hookEventName: 'Stop', sessionId: sid, cwd: dir, promptId: 'prompt-dom' } };
  ledger.append({ kind: 'request_received', at: '2026-12-18T00:00:00Z', request: claudeReq });
  appendTestAllocation(ledger, claudeReq, { requestIds: [claudeReq.id], revision: 1, form: 'now', decidedAt: '2026-12-18T00:00:01Z' });
  const plainReq: AttentionRequest = { id: 'u-claude-reply-plain', source: 'test', summary: '普通来源卡片', class: 'decide', priority: 2 };
  ledger.append({ kind: 'request_received', at: '2026-12-18T00:00:02Z', request: plainReq });
  appendTestAllocation(ledger, plainReq, { requestIds: [plainReq.id], revision: 1, form: 'now', decidedAt: '2026-12-18T00:00:03Z' });
  const started: string[] = [];
  const sourcesPath = join(dir, 'sources.yaml');
  writeFileSync(sourcesPath, 'version: 1\nsources:\n  claude:\n    enabled: true\n');
  const ui = await startUiServer({ port: 0, ledgerPath: ledger.filePath, framePath: fp, sourcesPath, workspace: join(dir, 'ws'), token: 'claude-dom-token', claudeReplyRunner: { start: async (replyId) => { started.push(replyId); }, close: () => {} } });
  try {
    await withRealDom(ui.url, async (ev) => {
      await domWait(ev, "!!document.querySelector('#todayList .claudereply textarea.claudereply-input')", 'Claude reply form rendered', 15000);
      const init = await ev("(() => { var cards=Array.from(document.querySelectorAll('#todayList .card')); var cc=cards.find(function(c){return !!c.querySelector('.claudereply')}); var pc=cards.find(function(c){return c.querySelector('.card-title')&&c.querySelector('.card-title').textContent.indexOf('普通来源卡片')>=0}); return { textareas:cc?cc.querySelectorAll('textarea.claudereply-input').length:0, submit:cc&&cc.querySelector('[data-claude-reply-submit]')?cc.querySelector('[data-claude-reply-submit]').textContent:'', claudeAck:cc?Array.from(cc.querySelectorAll('button')).some(function(b){return b.textContent.indexOf('收下')>=0}):null, plainAck:pc?Array.from(pc.querySelectorAll('button')).some(function(b){return b.textContent.indexOf('收下（仅本地）')>=0}):null, plainReply:pc?!!pc.querySelector('.claudereply'):false }; })()");
      assert.equal(init.textareas, 1, 'Claude Stop card has the reply textarea');
      assert.equal(init.submit, '处理 / 回复 Claude');
      assert.equal(init.claudeAck, false, 'Claude Stop card has no local-only 收下 button');
      assert.equal(init.plainAck, true, 'non-Claude card still uses the truthful local-only ack');
      assert.equal(init.plainReply, false, 'non-Claude card has no Claude reply form');
      assert.equal(await ev("document.querySelectorAll('#todayList .claudereply').length"), 1, 'only the Claude Stop card gets a reply form');

      await ev("(() => { var ta=document.querySelector('.claudereply-input'); ta.value='please continue'; ta.dispatchEvent(new Event('input',{bubbles:true})); document.querySelector('[data-claude-reply-submit]').click(); return true; })()");
      await domWait(ev, "(() => { var s=document.querySelector('[data-claude-reply-state]'); return !!s && s.getAttribute('data-claude-reply-state')==='submitting'; })()", 'submitting state rendered');
      const replies = ledger.all().filter((e): e is Extract<LedgerEvent, { kind: 'claude_reply' }> => e.kind === 'claude_reply').map(e => e.reply);
      assert.equal(replies.length, 1);
      assert.equal(replies[0].state, 'submitting');
      assert.equal(replies[0].text, 'please continue');
      assert.equal(replies[0].sessionId, sid);
      assert.equal(replies[0].cwd, dir);
      assert.equal(replies[0].itemId, claudeReq.id);
      const replyId = replies[0].replyId;
      assert.deepEqual(started, [replyId], 'UI submit is wired to the authenticated Claude reply route + runner');
      assert.equal(await ev("document.querySelectorAll('.claudereply textarea.claudereply-input').length"), 0, 'no submit form while submitting');

      markClaudeReplyRunning(ledger, replyId);
      await ev("load(true).then(function(){return true})");
      await domWait(ev, "(() => { var s=document.querySelector('[data-claude-reply-state]'); return !!s && s.getAttribute('data-claude-reply-state')==='running'; })()", 'running state rendered');
      assert.match(await ev("document.querySelector('[data-claude-reply-state]').textContent"), /Claude 处理中/);
      assert.equal(await ev("document.querySelectorAll('.claudereply textarea.claudereply-input').length"), 0, 'no resend form while running');

      finishClaudeReply(ledger, replyId, { state: 'succeeded', exitCode: 0, resultSubtype: 'success', isError: false, resultSummary: 'ok', actualSessionId: sid });
      await ev("load(true).then(function(){return true})");
      await domWait(ev, "(() => { var s=document.querySelector('[data-claude-reply-state]'); return !!s && s.getAttribute('data-claude-reply-state')==='succeeded'; })()", 'succeeded state rendered');
      assert.equal(await ev("document.querySelector('[data-claude-reply-state]').textContent"), 'Claude 已回复（运行结束；不代表工作已交付验证）');
      await ev("localStorage.setItem('hozo-lang','en'); load(true).then(function(){return true})");
      await domWait(ev, "(() => { var s=document.querySelector('[data-claude-reply-state]'); return !!s && s.getAttribute('data-claude-reply-state')==='succeeded'; })()", 'succeeded state rendered in English');
      assert.equal(await ev("document.querySelector('[data-claude-reply-state]').textContent"), 'Claude replied (run ended; not proof the work was delivered or verified)');
      await ev("localStorage.setItem('hozo-lang','zh'); load(true).then(function(){return true})");
      const afterDone = await ev("(() => { var cc=document.querySelector('#todayList .card .claudereply'); return { textarea: cc?!!cc.querySelector('textarea.claudereply-input'):false, retry: cc?!!cc.querySelector('[data-claude-reply-retry]'):false }; })()");
      assert.equal(afterDone.textarea, false, 'one reply per Stop item; succeeded card does not offer another send');
      assert.equal(afterDone.retry, false);
    });
  } finally { await ui.close(); }
});

test('R14 F3 DSH eligible rows in glance/digest/deferred expose the reply form and can submit', { skip: domChrome ? false : 'Chrome/Edge not installed' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-ui-r14-f3-'));
  const fp = join(dir, 'frame.md');
  writeFrame(fp, { goal: 'g', doneWhen: 'd', never: [] });
  const raw = readFileSync(fp, 'utf8');
  const fm = raw.match(/```yaml\n([\s\S]*?)\n```/);
  assert.ok(fm);
  const fdoc = parseDocument(fm![1]);
  fdoc.set('windows', [{ id: 'always', start: '00:00', end: '23:59', depth: 'deep', days: ['all'] }]);
  writeFileSync(fp, raw.replace(fm![0], '```yaml\n' + fdoc.toString() + '```'));
  const ledger = new Ledger(join(dir, 'l.jsonl'));
  const add = (id: string, summary: string, alloc: any = {}) => {
    const req: AttentionRequest = { id, source: 'dsh', summary, class: 'outcome', priority: 1, kind: 'status', provenance: 'agent_output', sourceRef: { sessionId: id.split(':')[1], turn: 1 } };
    ledger.append({ kind: 'request_received', at: '2026-12-18T00:00:00Z', request: req });
    appendTestAllocation(ledger, req, { requestIds: [id], revision: 1, form: 'now', decidedAt: '2026-12-18T00:00:01Z', ...alloc });
    return req;
  };
  const glance = add('dsh:g3:turn_end:1', 'DSH glance reply eligible', { form: 'batch' });
  add('dsh:d3:turn_end:1', 'DSH digest reply eligible', { form: 'batch', disposition: 'absorb', visibility: 'listed' });
  const deferred = add('dsh:f3:turn_end:1', 'DSH deferred reply eligible', { form: 'now' });
  ledger.append({ kind: 'defer', at: '2026-12-18T00:00:02Z', requestId: deferred.id });
  const sourcesPath = join(dir, 'sources.yaml');
  writeFileSync(sourcesPath, 'version: 1\nsources:\n  dsh:\n    enabled: true\n');
  const ui = await startUiServer({ port: 0, ledgerPath: ledger.filePath, framePath: fp, sourcesPath, workspace: join(dir, 'ws'), token: 'r14-f3-token' });
  try {
    await withRealDom(ui.url, async (ev) => {
      await domWait(ev, "!!document.querySelector('#glanceList .rowreply .dshreply textarea.dshreply-input')", 'glance DSH reply form rendered', 15000);
      const init = await ev("(() => { var gl=document.querySelector('#glanceList'); var dg=document.querySelector('#digestList'); return { glance: !!gl.querySelector('.rowreply .dshreply textarea.dshreply-input'), digest: !!dg.querySelector('.rowreply .dshreply textarea.dshreply-input'), focusReply: !!document.querySelector('#todayList .dshreply'), glTitle: gl.querySelector('.qtitle') ? gl.querySelector('.qtitle').textContent : '' }; })()");
      assert.equal(init.glance, true, 'glance DSH turn_end has reply textarea');
      assert.equal(init.digest, true, 'digest DSH turn_end has reply textarea');
      assert.equal(init.focusReply, false, 'this fixture has no focus DSH item');
      assert.match(init.glTitle, /glance reply eligible/);
      const dock = await ev(`(() => {
        const row = document.querySelector('#glanceList .qrow');
        if (!row) return { found: false };
        const kids = Array.from(row.children);
        const actions = kids.find(c => c.classList && c.classList.contains('qactions'));
        const main = row.querySelector(':scope > .qmain');
        const reply = row.querySelector(':scope > .rowreply');
        if (!actions || !main || !reply) return { found: true, complete: false };
        const r = row.getBoundingClientRect(), a = actions.getBoundingClientRect(), m = main.getBoundingClientRect(), rp = reply.getBoundingClientRect();
        const cs = getComputedStyle(actions);
        return { found: true, complete: true, actionsTop: a.top, replyBottom: rp.bottom, mainBottom: m.bottom, actionsRight: a.right, rowRight: r.right, actionsWidth: a.width, replyWidth: rp.width, mainWidth: m.width, rowWidth: r.width, actionsIndex: kids.indexOf(actions), replyIndex: kids.indexOf(reply), last: row.lastElementChild === actions, borderTop: cs.borderTopWidth, justify: cs.justifyContent };
      })()`);
      assert.equal(dock.found, true, 'glance row exists for action footer check');
      assert.equal(dock.complete, true, 'row has main, reply and action regions');
      assert.ok(dock.actionsTop >= dock.replyBottom - 0.5, 'action bar is below the reply region: ' + JSON.stringify(dock));
      assert.ok(dock.actionsTop >= dock.mainBottom - 0.5, 'action bar is below the main content');
      assert.ok(dock.actionsIndex > dock.replyIndex, 'DOM focus order matches the visual order: actions follow reply');
      assert.equal(dock.last, true, 'action bar is the final footer of the request row');
      assert.ok(dock.actionsWidth > dock.rowWidth * 0.6, 'action bar spans the footer, not a top-right column: ' + dock.actionsWidth + ' / ' + dock.rowWidth);
      assert.ok(dock.replyWidth > dock.rowWidth * 0.6, 'reply disclosure keeps the full row width for long input');
      assert.ok(dock.mainWidth > dock.rowWidth * 0.6, 'main content gets full width once buttons leave the top-right');
      assert.equal(dock.borderTop, '1px', 'footer action bar has a top divider');
      assert.ok(dock.justify === 'flex-end' || dock.justify === 'flow-end', 'footer actions align right on desktop: ' + dock.justify);
      assert.ok(dock.rowRight - dock.actionsRight <= 16 && dock.rowRight - dock.actionsRight >= 8, 'footer actions sit at the content edge: ' + (dock.rowRight - dock.actionsRight));


      await ev("(() => { var det=document.querySelector('#glanceList .rowreply'); det.open=true; var ta=det.querySelector('textarea.dshreply-input'); ta.value='from glance'; ta.dispatchEvent(new Event('input',{bubbles:true})); det.querySelector('[data-dsh-reply-submit]').click(); return true; })()");
      await domWait(ev, "(() => { var evs=Array.from(document.querySelectorAll('#glanceList .rowreply')); return evs.some(function(d){return d.querySelector('[data-dsh-reply-state]')}); })()", 'glance reply submitted state', 12000);
      let replies = ledger.all().filter((e): e is Extract<LedgerEvent, { kind: 'dsh_reply' }> => e.kind === 'dsh_reply').map(e => e.reply);
      assert.equal(replies.length, 1);
      assert.equal(replies[0].itemId, glance.id);
      assert.equal(replies[0].text, 'from glance');
      assert.equal(replies[0].state, 'submitted');

      await ev("document.querySelector('#tabs button[data-view=hozo]').click(); true");
      await domWait(ev, "document.getElementById('view-hozo').hidden === false", 'outside window view visible');
      const ded = await ev("!!document.querySelector('#deferredList .rowreply .dshreply textarea.dshreply-input')");
      assert.equal(ded, true, 'deferred DSH turn_end has reply textarea');
      await ev("(() => { var det=document.querySelector('#deferredList .rowreply'); det.open=true; var ta=det.querySelector('textarea.dshreply-input'); ta.value='from deferred'; ta.dispatchEvent(new Event('input',{bubbles:true})); det.querySelector('[data-dsh-reply-submit]').click(); return true; })()");
      await domWait(ev, "(() => { var evs=Array.from(document.querySelectorAll('#deferredList .rowreply')); return evs.some(function(d){return d.querySelector('[data-dsh-reply-state]')}); })()", 'deferred reply submitted state', 12000);
      replies = ledger.all().filter((e): e is Extract<LedgerEvent, { kind: 'dsh_reply' }> => e.kind === 'dsh_reply').map(e => e.reply);
      assert.equal(replies.length, 2);
      assert.equal(replies[1].itemId, deferred.id);
      assert.equal(replies[1].text, 'from deferred');
      assert.equal(replies[1].state, 'submitted');
    });
  } finally { await ui.close(); }
});


test('R16 Claude rows in glance/digest/deferred expose the shared row reply slot; stale Stop warns and can submit', { skip: domChrome ? false : 'Chrome/Edge not installed' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-ui-r16-rows-'));
  const fp = join(dir, 'frame.md');
  writeFrame(fp, { goal: 'g', doneWhen: 'd', never: [] });
  const raw = readFileSync(fp, 'utf8');
  const fm = raw.match(/```yaml\n([\s\S]*?)\n```/);
  assert.ok(fm);
  const fdoc = parseDocument(fm![1]);
  fdoc.set('windows', [{ id: 'always', start: '00:00', end: '23:59', depth: 'deep', days: ['all'] }]);
  writeFileSync(fp, raw.replace(fm![0], '```yaml\n' + fdoc.toString() + '```'));
  const ledger = new Ledger(join(dir, 'l.jsonl'));
  const sidA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const sidB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const sidC = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const addClaude = (id: string, summary: string, sid: string, alloc: any = {}) => {
    const req: AttentionRequest = { id, source: 'claude', summary, class: 'outcome', priority: 1, kind: 'status', provenance: 'agent_output', sourceRef: { hookEventName: 'Stop', sessionId: sid, cwd: dir, promptId: id } };
    ledger.append({ kind: 'request_received', at: '2026-12-18T00:00:00Z', request: req });
    appendTestAllocation(ledger, req, { requestIds: [id], revision: 1, form: 'now', decidedAt: '2026-12-18T00:00:01Z', ...alloc });
    return req;
  };
  const old = addClaude('claude-hook:old:Stop:1', 'Claude glance OLD', sidA, { form: 'batch' });
  addClaude('claude-hook:new:Stop:2', 'Claude glance NEW', sidA, { form: 'batch' });
  addClaude('claude-hook:digest:Stop:3', 'Claude digest reply eligible', sidB, { form: 'batch', disposition: 'absorb', visibility: 'listed' });
  const deferred = addClaude('claude-hook:deferred:Stop:4', 'Claude deferred reply eligible', sidC, { form: 'now' });
  ledger.append({ kind: 'defer', at: '2026-12-18T00:00:02Z', requestId: deferred.id });
  const started: string[] = [];
  const sourcesPath = join(dir, 'sources.yaml');
  writeFileSync(sourcesPath, 'version: 1\nsources:\n  claude:\n    enabled: true\n');
  const ui = await startUiServer({ port: 0, ledgerPath: ledger.filePath, framePath: fp, sourcesPath, workspace: join(dir, 'ws'), token: 'r16-rows-token', claudeReplyRunner: { start: async (replyId) => { started.push(replyId); }, close: () => {} } });
  try {
    const st = await (await fetch(ui.url + 'api/status')).json() as any;
    assert.equal(st.claudeReplyAvailable, true, 'runner capability is advertised in /api/status');
    await withRealDom(ui.url, async (ev) => {
      await domWait(ev, "!!document.querySelector('#glanceList .rowreply .claudereply textarea.claudereply-input')", 'glance Claude row reply form rendered', 15000);
      const init = await ev("(() => { var gl=document.querySelector('#glanceList'), dg=document.querySelector('#digestList'), df=document.querySelector('#deferredList'); var rows=Array.from(gl.querySelectorAll('.rowreply')); function titleOf(d){var q=d.closest('.qrow');return q&&q.querySelector('.qtitle')?q.querySelector('.qtitle').textContent:''} var oldRow=rows.find(function(d){return titleOf(d).indexOf('OLD')>=0}); var newRow=rows.find(function(d){return titleOf(d).indexOf('NEW')>=0}); return { glance: gl.querySelectorAll('.rowreply .claudereply textarea.claudereply-input').length, digest: dg.querySelectorAll('.rowreply .claudereply textarea.claudereply-input').length, deferred: df.querySelectorAll('.rowreply .claudereply textarea.claudereply-input').length, focusReply: !!document.querySelector('#todayList .dshreply'), oldStale: !!(oldRow&&oldRow.querySelector('[data-claude-reply-stale]')), oldSummary: oldRow&&oldRow.querySelector('details.rowreply > summary')?oldRow.querySelector('details.rowreply > summary').textContent:'', newStale: !!(newRow&&newRow.querySelector('[data-claude-reply-stale]')), newSummary: newRow&&newRow.querySelector('details.rowreply > summary')?newRow.querySelector('details.rowreply > summary').textContent:'', sourceCount: gl.querySelectorAll('.rowreply[data-reply-source=claude]').length }; })()");
      assert.equal(init.glance, 2, 'both glance Claude rows expose the shared row reply slot');
      assert.equal(init.digest, 1, 'digest Claude row exposes the reply textarea');
      assert.equal(init.deferred, 1, 'deferred Claude row exposes the reply textarea');
      assert.equal(init.focusReply, false, 'there is no Claude focus card in this fixture');
      assert.equal(init.sourceCount, 2, 'glance row slots are source-aware Claude details');
      assert.equal(init.oldStale, true, 'older Stop for the same session shows the current-session warning');
      assert.equal(init.newStale, false, 'latest Stop for the session has no stale warning');
      assert.match(init.oldSummary, /旧卡|older card/);
      assert.match(init.newSummary, /处理 \/ 回复 Claude|Handle \/ Reply to Claude/);
      assert.doesNotMatch(init.newSummary, /旧卡|older card/);

      await ev("(() => { var rows=Array.from(document.querySelectorAll('#glanceList .rowreply')); var det=rows.find(function(d){var q=d.closest('.qrow'); return q&&q.querySelector('.qtitle')&&q.querySelector('.qtitle').textContent.indexOf('OLD')>=0}); det.open=true; var ta=det.querySelector('textarea.claudereply-input'); ta.value='from stale glance'; ta.dispatchEvent(new Event('input',{bubbles:true})); det.querySelector('[data-claude-reply-submit]').click(); return true; })()");
      await domWait(ev, "(() => { var rows=Array.from(document.querySelectorAll('#glanceList .rowreply')); return rows.some(function(d){var q=d.closest('.qrow'); return q&&q.querySelector('.qtitle')&&q.querySelector('.qtitle').textContent.indexOf('OLD')>=0&&d.querySelector('[data-claude-reply-state]')}); })()", 'glance Claude reply submitted state', 12000);
      let replies = ledger.all().filter((e): e is Extract<LedgerEvent, { kind: 'claude_reply' }> => e.kind === 'claude_reply').map(e => e.reply);
      assert.equal(replies.length, 1);
      assert.equal(replies[0].itemId, old.id);
      assert.equal(replies[0].text, 'from stale glance');
      assert.equal(replies[0].state, 'submitting');

      await ev("document.querySelector('#tabs button[data-view=hozo]').click(); true");
      await domWait(ev, "document.getElementById('view-hozo').hidden === false", 'outside window view visible');
      const ded = await ev("!!document.querySelector('#deferredList .rowreply .claudereply textarea.claudereply-input')");
      assert.equal(ded, true, 'deferred Claude Stop has the reply textarea');
      await ev("(() => { var det=document.querySelector('#deferredList .rowreply'); det.open=true; var ta=det.querySelector('textarea.claudereply-input'); ta.value='from deferred claude'; ta.dispatchEvent(new Event('input',{bubbles:true})); det.querySelector('[data-claude-reply-submit]').click(); return true; })()");
      await domWait(ev, "(() => { var rows=Array.from(document.querySelectorAll('#deferredList .rowreply')); return rows.some(function(d){return d.querySelector('[data-claude-reply-state]')}); })()", 'deferred Claude reply submitted state', 12000);
      replies = ledger.all().filter((e): e is Extract<LedgerEvent, { kind: 'claude_reply' }> => e.kind === 'claude_reply').map(e => e.reply);
      assert.equal(replies.length, 2);
      assert.equal(replies[1].itemId, deferred.id);
      assert.equal(replies[1].text, 'from deferred claude');
      assert.equal(replies[1].state, 'submitting');
      assert.equal(started.length, 2, 'both row submissions reached the authenticated runner');
    });
  } finally { await ui.close(); }
});

test('R16 standalone UI without a Claude runner hides reply CTA and labels why', { skip: domChrome ? false : 'Chrome/Edge not installed' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-ui-r16-standalone-'));
  const fp = join(dir, 'frame.md');
  writeFrame(fp, { goal: 'g', doneWhen: 'd', never: [] });
  const raw = readFileSync(fp, 'utf8');
  const fm = raw.match(/```yaml\n([\s\S]*?)\n```/);
  assert.ok(fm);
  const fdoc = parseDocument(fm![1]);
  fdoc.set('windows', [{ id: 'always', start: '00:00', end: '23:59', depth: 'deep', days: ['all'] }]);
  writeFileSync(fp, raw.replace(fm![0], '```yaml\n' + fdoc.toString() + '```'));
  const ledger = new Ledger(join(dir, 'l.jsonl'));
  const sid = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  const req: AttentionRequest = { id: 'claude-hook:standalone:Stop:1', source: 'claude', summary: 'Claude standalone report', class: 'outcome', priority: 1, kind: 'status', provenance: 'agent_output', sourceRef: { hookEventName: 'Stop', sessionId: sid, cwd: dir, promptId: 'prompt-standalone' } };
  ledger.append({ kind: 'request_received', at: '2026-12-18T00:00:00Z', request: req });
  appendTestAllocation(ledger, req, { requestIds: [req.id], revision: 1, form: 'now', decidedAt: '2026-12-18T00:00:01Z' });
  const ui = await startUiServer({ port: 0, ledgerPath: ledger.filePath, framePath: fp, workspace: join(dir, 'ws'), token: 'r16-standalone-token' });
  try {
    const st = await (await fetch(ui.url + 'api/status')).json() as any;
    assert.equal(st.claudeReplyAvailable, false, 'standalone UI has no Claude reply runner');
    await withRealDom(ui.url, async (ev) => {
      await domWait(ev, "!!document.querySelector('#todayList .card .claudereply')", 'Claude card rendered without runner', 15000);
      const init = await ev("(() => { var c=document.querySelector('#todayList .card .claudereply'); return { textareas: document.querySelectorAll('#todayList .card textarea.claudereply-input').length, submit: document.querySelectorAll('#todayList .card [data-claude-reply-submit]').length, retry: document.querySelectorAll('#todayList .card [data-claude-reply-retry]').length, note: c&&c.querySelector('[data-claude-reply-unavailable]')?c.querySelector('[data-claude-reply-unavailable]').textContent:'', ack: Array.from(document.querySelectorAll('#todayList .card button')).some(function(b){return b.textContent.indexOf('收下')>=0}) }; })()");
      assert.equal(init.textareas, 0, 'no dead Claude reply textarea when runner is unavailable');
      assert.equal(init.submit, 0, 'no dead submit CTA when runner is unavailable');
      assert.equal(init.retry, 0, 'no dead retry CTA when runner is unavailable');
      assert.match(init.note, /不可用|unavailable/i, 'an explicit unavailable label explains the missing runner');
      assert.equal(init.ack, false, 'Claude Stop card still has no local-only 收下');
      const post = await fetch(ui.url + 'api/claude/reply', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': 'r16-standalone-token' }, body: JSON.stringify({ requestId: req.id, text: 'x' }) });
      assert.equal(post.status, 503, 'server still fails closed if called directly without a runner');
    });
  } finally { await ui.close(); }
});

test('R16 handled auto-absorbed Claude/DSH Stops expose reply UI; merged transcript alias does not make newest Stop stale', { skip: domChrome ? false : 'Chrome/Edge not installed' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-ui-r16-handled-'));
  const fp = join(dir, 'frame.md');
  writeFrame(fp, { goal: 'g', doneWhen: 'd', never: [] });
  const raw = readFileSync(fp, 'utf8');
  const fm = raw.match(/```yaml\n([\s\S]*?)\n```/);
  assert.ok(fm);
  const fdoc = parseDocument(fm![1]);
  fdoc.set('windows', [{ id: 'always', start: '00:00', end: '23:59', depth: 'deep', days: ['all'] }]);
  writeFileSync(fp, raw.replace(fm![0], '```yaml\n' + fdoc.toString() + '```'));
  const ledger = new Ledger(join(dir, 'l.jsonl'));
  const sid = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
  const handled: any = { form: 'defer', disposition: 'absorb', visibility: 'absorbed', autonomy: { level: 2, capability: 'low_risk_decide', allowed: true } };
  const add = (req: AttentionRequest, alloc: any = handled, first = false) => {
    ledger.append({ kind: 'request_received', at: '2026-12-18T00:00:' + (first ? '00' : '01') + 'Z', request: req });
    appendTestAllocation(ledger, req, { requestIds: [req.id], revision: 1, decidedAt: '2026-12-18T00:00:02Z', ...alloc });
    return req;
  };
  const oldReq: AttentionRequest = { id: 'claude-hook:old:Stop:handled', source: 'claude', summary: 'Claude handled OLD Stop', class: 'outcome', priority: 1, kind: 'status', provenance: 'agent_output', sourceRef: { hookEventName: 'Stop', sessionId: sid, cwd: dir, promptId: 'p-old' } };
  add(oldReq, handled, true);
  const newReq: AttentionRequest = { id: 'claude-hook:new:Stop:merged', source: 'claude', summary: 'Claude handled NEW merged Stop', class: 'outcome', priority: 1, kind: 'status', provenance: 'agent_output', sourceRef: { hookEventName: 'Stop', sessionId: sid, cwd: dir, promptId: 'p-new' } };
  const transcriptAlias: AttentionRequest = { id: 'claude:alias-transcript:9cb', source: 'claude', summary: 'Claude handled NEW merged Stop', class: 'outcome', priority: 1, kind: 'status', provenance: 'agent_output', sourceRef: { origin: 'transcript-end-turn', sessionId: sid, cwd: dir, promptId: 'p-new' } };
  ledger.append({ kind: 'request_received', at: '2026-12-18T00:00:03Z', request: newReq });
  ledger.append({ kind: 'request_received', at: '2026-12-18T00:00:04Z', request: transcriptAlias });
  appendTestAllocation(ledger, newReq, { requestIds: [newReq.id, transcriptAlias.id], mergedFrom: [transcriptAlias.id], revision: 1, decidedAt: '2026-12-18T00:00:05Z', ...handled });
  const dshReq: AttentionRequest = { id: 'dsh:handled:turn_end:1', source: 'dsh', summary: 'DSH handled reply eligible', class: 'outcome', priority: 1, kind: 'status', provenance: 'agent_output', sourceRef: { sessionId: 'sdom-handled', turn: 1 } };
  add(dshReq);
  const plainReq: AttentionRequest = { id: 'plain-handled', source: 'test', summary: '普通已办事项', class: 'outcome', priority: 1 };
  add(plainReq, handled);
  const closedDshReq: AttentionRequest = { id: 'dsh:closed:turn_end:1', source: 'dsh', summary: 'DSH closed Stop has no reply', class: 'outcome', priority: 1, kind: 'status', provenance: 'agent_output', sourceRef: { sessionId: 'sdom-closed', turn: 1 } };
  add(closedDshReq, { form: 'now', disposition: 'accept', visibility: 'surfaced' });
  ledger.append({ kind: 'ignore', at: '2026-12-18T00:00:06Z', requestId: closedDshReq.id });
  const repairDshReq: AttentionRequest = { id: 'dsh:repair:turn_end:1', source: 'dsh', summary: 'DSH repair Stop has no reply', class: 'outcome', priority: 1, kind: 'status', provenance: 'agent_output', sourceRef: { sessionId: 'sdom-repair', turn: 1 } };
  ledger.append({ kind: 'request_received', at: '2026-12-18T00:00:07Z', request: repairDshReq });
  const started: string[] = [];
  const sourcesPath = join(dir, 'sources.yaml');
  writeFileSync(sourcesPath, 'version: 1\nsources:\n  dsh:\n    enabled: true\n  claude:\n    enabled: true\n');
  const ui = await startUiServer({ port: 0, ledgerPath: ledger.filePath, framePath: fp, sourcesPath, workspace: join(dir, 'ws'), token: 'r16-handled-token', claudeReplyRunner: { start: async (replyId) => { started.push(replyId); }, close: () => {} } });
  try {
    await withRealDom(ui.url, async (ev) => {
      await domWait(ev, "!!document.querySelector('#closedList .rowreply .claudereply textarea.claudereply-input')", 'handled Claude reply form rendered', 15000);
      const init = await ev("(() => { var hl=document.querySelector('#closedList'); var rows=Array.from(hl.querySelectorAll('.qrow')); function rowFor(fragment){return rows.find(function(r){var t=r.querySelector('.qtitle'); return t&&t.textContent.indexOf(fragment)>=0})} var oldRow=rowFor('OLD Stop'), newRow=rowFor('NEW merged'), dshRow=rowFor('DSH handled'), plainRow=rowFor('普通已办'); return { rows: rows.length, claudeOld: oldRow?oldRow.querySelectorAll('.rowreply .claudereply textarea.claudereply-input').length:0, claudeNew: newRow?newRow.querySelectorAll('.rowreply .claudereply textarea.claudereply-input').length:0, dsh: dshRow?dshRow.querySelectorAll('.rowreply .dshreply textarea.dshreply-input').length:0, plainSlots: plainRow?plainRow.querySelectorAll('.rowreply').length:0, oldStale: !!(oldRow&&oldRow.querySelector('[data-claude-reply-stale]')), newStale: !!(newRow&&newRow.querySelector('[data-claude-reply-stale]')), oldSummary: oldRow&&oldRow.querySelector('details.rowreply > summary')?oldRow.querySelector('details.rowreply > summary').textContent:'', newSummary: newRow&&newRow.querySelector('details.rowreply > summary')?newRow.querySelector('details.rowreply > summary').textContent:'', openCount: Array.from(hl.querySelectorAll('details.rowreply')).filter(function(d){return d.open}).length, claudeReplySlots: hl.querySelectorAll('.rowreply .claudereply textarea.claudereply-input').length, dshReplySlots: hl.querySelectorAll('.rowreply[data-reply-source=dsh] textarea.dshreply-input').length }; })()");
      assert.equal(init.rows, 5, 'four handled rows plus one closed row are rendered in the merged Ended list');
      assert.equal(init.claudeOld, 1, 'handled auto-absorbed Claude Stop (old) has a reply textarea');
      assert.equal(init.claudeNew, 1, 'handled auto-absorbed Claude Stop (new) has a reply textarea');
      assert.equal(init.dsh, 1, 'handled DSH turn_end has a reply textarea');
      assert.equal(init.plainSlots, 0, 'ordinary handled item stays clean (no reply details)');
      assert.equal(init.claudeReplySlots, 2);
      assert.equal(init.dshReplySlots, 1);
      assert.equal(init.openCount, 0, 'handled reply details start collapsed');
      assert.equal(init.oldStale, true, 'genuinely older handled Stop is still warned');
      assert.equal(init.newStale, false, 'newest merged Stop is NOT stale just because a transcript alias is newer in raw request order');
      assert.match(init.oldSummary, /旧卡|older card/);
      assert.doesNotMatch(init.newSummary, /旧卡|older card/);
      const recovery = await ev("(() => { var hl=document.querySelector('#closedList'); var d=hl.querySelector('details.rowreply[data-reply-recovery=true]'); var cl=document.getElementById('closedList'), an=document.getElementById('anomalyList'); function rowTitle(r){var t=r.querySelector('.qtitle');return t?t.textContent:''} var closedRow=Array.from(cl.querySelectorAll('.qrow')).find(function(r){return rowTitle(r).indexOf('DSH closed Stop')>=0}); var repairRow=Array.from((an||document).querySelectorAll('#anomalyList .qrow')).find(function(r){return rowTitle(r).indexOf('DSH repair Stop')>=0}); return { summary: d&&d.querySelector('summary')?d.querySelector('summary').textContent:'', note: d&&d.querySelector('.rowreply-recovery-note')?d.querySelector('.rowreply-recovery-note').textContent:'', submit: d&&d.querySelector('[data-claude-reply-submit]')?d.querySelector('[data-claude-reply-submit]').textContent:'', closedRows: cl?cl.querySelectorAll('.qrow').length:0, hasClosedRow: !!closedRow, closedRowSlots: closedRow?closedRow.querySelectorAll('.rowreply').length:0, anomalyRows: an?an.querySelectorAll('.qrow').length:0, hasRepairRow: !!repairRow, repairRowSlots: repairRow?repairRow.querySelectorAll('.rowreply').length:0 }; })()");
      assert.match(recovery.summary, /恢复性回复 Claude/);
      assert.match(recovery.note, /不会改变这条请求的处理记录/);
      assert.match(recovery.note, /不会重新打开请求/);
      assert.equal(recovery.submit, '发送恢复性回复到 Claude');
      assert.ok(recovery.closedRows >= 4, 'merged Ended list renders closed and handled rows');
      assert.equal(recovery.hasClosedRow, true, 'closed Stop row rendered');
      assert.equal(recovery.closedRowSlots, 0, 'closed history never offers a source reply slot');
      assert.ok(recovery.anomalyRows >= 1, 'needsRepair Stop row rendered in Anomaly records');
      assert.equal(recovery.hasRepairRow, true, 'needsRepair Stop row resolved');
      assert.equal(recovery.repairRowSlots, 0, 'needsRepair rows never offer a source reply slot');

      await ev("document.querySelector('#tabs button[data-view=hozo]').click(); true");
      await domWait(ev, "document.getElementById('view-hozo').hidden === false", 'outside window view visible');
      await ev("(() => { var rows=Array.from(document.querySelectorAll('#closedList .qrow')); var row=rows.find(function(r){var t=r.querySelector('.qtitle'); return t&&t.textContent.indexOf('NEW merged')>=0}); var det=row.querySelector('details.rowreply'); det.open=true; var ta=det.querySelector('textarea.claudereply-input'); ta.value='reply from handled UI'; ta.dispatchEvent(new Event('input',{bubbles:true})); det.querySelector('[data-claude-reply-submit]').click(); return true; })()");
      await domWait(ev, "(() => { var rows=Array.from(document.querySelectorAll('#closedList .qrow')); var row=rows.find(function(r){var t=r.querySelector('.qtitle'); return t&&t.textContent.indexOf('NEW merged')>=0}); return !!row && !!row.querySelector('[data-claude-reply-state]'); })()", 'handled Claude reply submitted state', 12000);
      let claudeReplies = ledger.all().filter((e): e is Extract<LedgerEvent, { kind: 'claude_reply' }> => e.kind === 'claude_reply').map(e => e.reply);
      assert.equal(claudeReplies.length, 1);
      assert.equal(claudeReplies[0].itemId, newReq.id);
      assert.equal(claudeReplies[0].text, 'reply from handled UI');
      assert.equal(claudeReplies[0].state, 'submitting');
      assert.deepEqual(started, [claudeReplies[0].replyId], 'handled UI submit reached the Claude reply runner');
      assert.equal(claudeReplies.some(r => r.itemId === transcriptAlias.id), false, 'the merged transcript alias is not a separate reply target');

      await ev("(() => { var rows=Array.from(document.querySelectorAll('#closedList .qrow')); var row=rows.find(function(r){var t=r.querySelector('.qtitle'); return t&&t.textContent.indexOf('DSH handled')>=0}); var det=row.querySelector('details.rowreply'); det.open=true; var ta=det.querySelector('textarea.dshreply-input'); ta.value='reply from handled DSH'; ta.dispatchEvent(new Event('input',{bubbles:true})); det.querySelector('[data-dsh-reply-submit]').click(); return true; })()");
      await domWait(ev, "(() => { var rows=Array.from(document.querySelectorAll('#closedList .qrow')); var row=rows.find(function(r){var t=r.querySelector('.qtitle'); return t&&t.textContent.indexOf('DSH handled')>=0}); return !!row && !!row.querySelector('[data-dsh-reply-state]'); })()", 'handled DSH reply submitted state', 12000);
      const dshReplies = ledger.all().filter((e): e is Extract<LedgerEvent, { kind: 'dsh_reply' }> => e.kind === 'dsh_reply').map(e => e.reply);
      assert.equal(dshReplies.length, 1);
      assert.equal(dshReplies[0].itemId, dshReq.id);
      assert.equal(dshReplies[0].text, 'reply from handled DSH');
      assert.equal(dshReplies[0].state, 'submitted');
    });
  } finally { await ui.close(); }
});

test('R17 model API exposes readiness and test usability (mock ok stays 200)', { skip: liveSecretUiSkip }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-r17-api-'));
  const cfg = join(dir, 'hozo.config.json');
  writeFileSync(cfg, JSON.stringify({ model: { provider: 'mock', name: 'mock-model' } }));
  const prevConfig = process.env.HOZO_CONFIG;
  process.env.HOZO_CONFIG = cfg;
  const ui = await startUiServer({ port: 0, ledgerPath: join(dir, 'l.jsonl'), framePath: join(dir, 'frame.md'), workspace: join(dir, 'ws'), token: 'r17-token' });
  const post = (path: string, body: any) => fetch(ui.url + path, { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': 'r17-token' }, body: JSON.stringify(body) });
  try {
    const g0 = await (await fetch(ui.url + 'api/model', { headers: { 'x-hozo-token': 'r17-token' } })).json() as any;
    assert.equal(g0.readiness.ready, false);
    assert.equal(g0.readiness.judge.ready, false);
    assert.match(g0.readiness.judge.reason, /mock provider/);
    const mt = await post('api/model/test', { stage: 'judge' });
    assert.equal(mt.status, 200, 'mock test still returns HTTP 200');
    const mj = await mt.json() as any;
    assert.equal(mj.ok, true, 'mock test keeps ok:true');
    assert.equal(mj.usable, false, 'mock test is explicitly not usable for Hozo');
    assert.equal(mj.readiness.ready, false);
    assert.equal(mj.readiness.judge.reason, 'mock provider is not a usable configured LLM');
    const saved = await post('api/model', { stage: 'judge', provider: 'deepseek', name: 'deepseek-flash', apiKey: 'sk-r17-1234' });
    assert.equal(saved.status, 200);
    const sj = await saved.json() as any;
    assert.equal(sj.ok, true);
    assert.equal(sj.readiness.judge.ready, true);
    assert.equal(sj.readiness.prepare.ready, false);
    const g1 = await (await fetch(ui.url + 'api/model', { headers: { 'x-hozo-token': 'r17-token' } })).json() as any;
    assert.equal(g1.readiness.judge.ready, true);
    assert.equal(g1.readiness.prepare.ready, false);
  } finally { await ui.close(); if (prevConfig === undefined) delete process.env.HOZO_CONFIG; else process.env.HOZO_CONFIG = prevConfig; }
});

test('R17 real DOM: readiness strip 0/2 to 2/2, explicit Model CTA focus, inline saved results, completion outlets', { skip: process.platform !== 'win32' ? 'Live secret-storage UI tests run on Windows DPAPI; macOS Keychain is covered by injected unit tests and not live-tested in CI' : (domChrome ? false : 'Chrome/Edge not installed') }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-ui-r17-flow-'));
  const fp = join(dir, 'frame.md');
  writeFrame(fp, { goal: 'g', doneWhen: 'd', never: [] });
  const raw = readFileSync(fp, 'utf8');
  const fm = raw.match(/```yaml\n([\s\S]*?)\n```/);
  assert.ok(fm);
  const fdoc = parseDocument(fm![1]);
  fdoc.set('windows', [{ id: 'always', start: '00:00', end: '23:59', depth: 'deep', days: ['all'] }]);
  writeFileSync(fp, raw.replace(fm![0], '```yaml\n' + fdoc.toString() + '```'));
  const ledger = new Ledger(join(dir, 'l.jsonl'));
  const prevConfig = process.env.HOZO_CONFIG;
  const prevDir = process.env.HOZO_ATTENTION_DIR;
  const prevKey = process.env.DEEPSEEK_API_KEY;
  process.env.HOZO_CONFIG = join(dir, 'hozo.config.json');
  process.env.HOZO_ATTENTION_DIR = dir;
  delete process.env.DEEPSEEK_API_KEY;
  const ui = await startUiServer({ port: 0, ledgerPath: ledger.filePath, framePath: fp, workspace: join(dir, 'ws'), token: 'r17-flow-token' });
  try {
    await withRealDom(ui.url, async (ev) => {
      await domWait(ev, "!!document.getElementById('readinessStrip') && document.getElementById('readinessStrip').innerText.indexOf('自主能力未启用') >= 0", 'fresh readiness strip', 15000);
      const strip0 = await ev("(() => { var s=document.getElementById('readinessStrip'); return { text:s.innerText, role:s.getAttribute('role'), live:s.getAttribute('aria-live'), cta:(document.getElementById('readinessCta')||{}).innerText||'', brief:document.getElementById('brief').innerText }; })()");
      assert.match(strip0.text, /自主能力未启用/);
      assert.match(strip0.text, /0 \/ 2/);
      assert.match(strip0.text, /缺少 API Key/);
      assert.match(strip0.text, /Judge/);
      assert.match(strip0.text, /Prepare/);
      assert.equal(strip0.role, 'status');
      assert.equal(strip0.live, 'polite');
      assert.match(strip0.cta, /配置模型 →/);
      assert.equal(/key present|key missing/.test(strip0.brief), false, 'old raw status.model key line is gone');
      await ev("localStorage.setItem('hozo-settings-tab','general'); document.getElementById('readinessCta').click(); true");
      await domWait(ev, "document.getElementById('view-settings').hidden === false && document.querySelector('#view-settings [data-sec=model]').hidden === false", 'CTA opens Model section', 8000);
      await domWait(ev, "document.activeElement && document.activeElement.id === 'modelHeading'", 'Model heading focused after CTA', 4000);
      const hdr0 = await ev("({ header: document.getElementById('modelHeader').innerText, jchip: document.getElementById('model-judge-chip').innerText, pchip: document.getElementById('model-prepare-chip').innerText, jprov: document.getElementById('model-judge-provider').value, jname: document.getElementById('model-judge-name').value, jph: document.getElementById('model-judge-key').placeholder, jtest: document.querySelector('#modelCfg .model-stage[data-stage=judge] .model-actions button:nth-child(2)').disabled, jdirty: document.getElementById('model-judge-dirty').innerText, jdirtyHidden: document.getElementById('model-judge-dirty').hidden })");
      assert.match(hdr0.header, /Hozo 未就绪/);
      assert.match(hdr0.header, /0 \/ 2/);
      assert.match(hdr0.jchip, /✗ 缺少 API Key/);
      assert.match(hdr0.pchip, /✗ 缺少 API Key/);
      assert.equal(hdr0.jprov, 'deepseek', 'inherited provider is prefilled');
      assert.equal(hdr0.jname, 'deepseek-flash', 'inherited model name is prefilled');
      assert.match(hdr0.jph, /粘贴 API Key/);
      assert.equal(hdr0.jtest, true, 'test is disabled before any saved config');
      assert.equal(hdr0.jdirtyHidden, false);
      assert.match(hdr0.jdirty, /先保存一个带 API Key 的配置/);
      await ev("(() => { var k=document.getElementById('model-judge-key'); k.value='sk-test-judge-1234'; k.dispatchEvent(new Event('input',{bubbles:true})); return true; })()");
      const dirty = await ev("({test: document.querySelector('#modelCfg .model-stage[data-stage=judge] .model-actions button:nth-child(2)').disabled, note: document.getElementById('model-judge-dirty').innerText, noteHidden: document.getElementById('model-judge-dirty').hidden})");
      assert.equal(dirty.test, true, 'editing a field disables Test');
      assert.equal(dirty.noteHidden, false);
      assert.match(dirty.note, /有未保存的修改 — 先保存，再测试。/);
      const dirtyAria = await ev("(() => { var b=document.querySelector('#modelCfg .model-stage[data-stage=judge] .model-actions button:nth-child(2)'); var n=document.getElementById('model-judge-dirty'); return {desc:b.getAttribute('aria-describedby'), live:n.getAttribute('aria-live'), role:n.getAttribute('role')}; })()");
      assert.equal(dirtyAria.desc, 'model-judge-dirty', 'Test is described by its dirty explanation');
      assert.equal(dirtyAria.live, 'polite');
      assert.equal(dirtyAria.role, 'status');
      await ev("(() => { var __of=window.fetch; window.fetch=function(u,o){ if(String(u)==='/api/model' && o && o.method==='POST'){ return new Promise(function(res){ setTimeout(function(){ res(__of(u,o)) }, 600) }) } return __of(u,o) }; return true; })()");
      const busyState = await ev("(() => { var b=document.querySelector('#modelCfg .model-stage[data-stage=judge] .model-actions button'); b.click(); return { busy:b.getAttribute('aria-busy'), disabled:b.disabled, text:b.textContent }; })()");
      assert.equal(busyState.busy, 'true');
      assert.equal(busyState.disabled, true);
      assert.equal(busyState.text, '保存中…');
      await domWait(ev, "document.getElementById('model-judge-result') && !document.getElementById('model-judge-result').hidden && document.getElementById('model-judge-result').innerText.indexOf('已保存判断') >= 0", 'judge saved inline result', 15000);
      const rd1 = await ev("({ strip: document.getElementById('readinessStrip').innerText, header: document.getElementById('modelHeader').innerText, jres: document.getElementById('model-judge-result').innerText, jcls: document.getElementById('model-judge-result').className, jrole: document.getElementById('model-judge-result').getAttribute('role'), jchip: document.getElementById('model-judge-chip').innerText, pchip: document.getElementById('model-prepare-chip').innerText, jtest: document.querySelector('#modelCfg .model-stage[data-stage=judge] .model-actions button:nth-child(2)').disabled })");
      assert.match(rd1.strip, /已就绪 1 \/ 2/);
      assert.match(rd1.strip, /✓ 已就绪/);
      assert.match(rd1.header, /已就绪 1 \/ 2/);
      assert.equal(rd1.jres, '已保存判断；还差：预备 — 缺少 API Key。');
      assert.equal(rd1.jcls.includes('ok'), true);
      assert.equal(rd1.jrole, 'status');
      assert.match(rd1.jchip, /✓ 已就绪/);
      assert.match(rd1.pchip, /✗ 缺少 API Key/);
      assert.equal(rd1.jtest, false, 'test enabled after the stage becomes ready');
      const ban1 = await ev("(() => { var d=document.getElementById('autonomyDisabled'); return d ? {text:d.innerText, cta:(document.getElementById('autonomyConfigureModels')||{}).innerText||''} : null; })()");
      assert.ok(ban1, 'autonomy banner present at 1/2');
      assert.match(ban1.text, /Hozo 未启用 · 已就绪 1 \/ 2/);
      assert.match(ban1.text, /Judge ✓ 已就绪/);
      assert.match(ban1.text, /Prepare ✗ 缺少 API Key/);
      assert.match(ban1.cta, /配置模型 →/);
      await ev("(() => { var k=document.getElementById('model-prepare-key'); k.value='sk-test-prepare-5678'; k.dispatchEvent(new Event('input',{bubbles:true})); return true; })()");
      await ev("document.querySelector('#modelCfg .model-stage[data-stage=prepare] .model-actions button').click(); true");
      await domWait(ev, "document.getElementById('readinessStrip').innerText.indexOf('Hozo 已就绪') >= 0 && document.getElementById('readinessStrip').innerText.indexOf('2 / 2') >= 0", '2/2 ready after prepare save', 15000);
      const rd2 = await ev("({ strip: document.getElementById('readinessStrip').innerText, header: document.getElementById('modelHeader').innerText, next: (document.getElementById('modelNextAction')||{}).innerText||'', pres: document.getElementById('model-prepare-result').innerText, jres: document.getElementById('model-judge-result').innerText, banner: !!document.getElementById('autonomyDisabled') })");
      assert.match(rd2.strip, /Hozo 已就绪/);
      assert.match(rd2.strip, /2 \/ 2/);
      assert.match(rd2.header, /✓ Hozo 已就绪/);
      assert.match(rd2.header, /2 \/ 2/);
      assert.equal(rd2.pres, '已保存预备；两个阶段都已就绪。');
      assert.equal(rd2.jres, '已保存判断；两个阶段都已就绪。', 'the earlier Judge saved-result is recomputed after Prepare reaches 2/2');
      assert.equal(rd2.jres.includes('还差'), false, 'no stale 1/2 "还差" text after 2/2');
      assert.match(rd2.strip, /不代表连通/, 'ready strip keeps the configuration-gate caveat');
      assert.match(rd2.header, /不代表连通/, 'ready header keeps the configuration-gate caveat');
      assert.equal(rd2.next, '接入来源 →', 'no usable source → primary outlet is Sources');
      assert.equal(rd2.banner, false, 'autonomy banner disappears at 2/2');
      await ev("document.getElementById('modelNextAction').click(); true");
      await domWait(ev, "document.querySelector('#view-settings [data-sec=sources]').hidden === false", 'outlet goes to Sources', 5000);
      const outlet = await ev("({ active: (document.querySelector('#settingsTabs button[aria-current=page]')||{}).innerText||'' })");
      assert.equal(outlet.active, '来源');
      await ev("setSettingsTab('model'); true");
      const rev = await ev("(() => { var bs=Array.from(document.querySelectorAll('#modelHeader button')); var b=bs.find(function(x){return x.textContent==='查看自主等级'}); if(!b) return false; b.click(); return true; })()");
      assert.equal(rev, true);
      assert.equal(await ev("(document.querySelector('#settingsTabs button[aria-current=page]')||{}).getAttribute('data-settings')"), 'autonomy');
      await ev("document.querySelector('#tabs button[data-view=today]').click(); true");
      await domWait(ev, "document.getElementById('view-today').hidden === false && window.__hozoLoadBusy === false", 'back to today');
      const strip2 = await ev("({ text: document.getElementById('readinessStrip').innerText, buttons: Array.from(document.querySelectorAll('#readinessStrip button')).map(function(b){return b.innerText}).join('|') })");
      assert.match(strip2.text, /Hozo 已就绪/);
      assert.match(strip2.text, /下一步：接入一个来源/);
      assert.match(strip2.buttons, /接入来源 →/);
    });
  } finally {
    await ui.close();
    if (prevConfig === undefined) delete process.env.HOZO_CONFIG; else process.env.HOZO_CONFIG = prevConfig;
    if (prevDir === undefined) delete process.env.HOZO_ATTENTION_DIR; else process.env.HOZO_ATTENTION_DIR = prevDir;
    if (prevKey === undefined) delete process.env.DEEPSEEK_API_KEY; else process.env.DEEPSEEK_API_KEY = prevKey;
  }
});

test('R17 real DOM: mock marked not usable, Test warns not green, dirty disables Test with explanation, failure persists 10s and edits clear it', { skip: domChrome ? false : 'Chrome/Edge not installed' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-ui-r17-mock-'));
  const fp = join(dir, 'frame.md');
  writeFrame(fp, { goal: 'g', doneWhen: 'd', never: [] });
  const ledger = new Ledger(join(dir, 'l.jsonl'));
  const prevConfig = process.env.HOZO_CONFIG;
  const prevDir = process.env.HOZO_ATTENTION_DIR;
  const prevKey = process.env.DEEPSEEK_API_KEY;
  process.env.HOZO_CONFIG = join(dir, 'hozo.config.json');
  process.env.HOZO_ATTENTION_DIR = dir;
  delete process.env.DEEPSEEK_API_KEY;
  const ui = await startUiServer({ port: 0, ledgerPath: ledger.filePath, framePath: fp, workspace: join(dir, 'ws'), token: 'r17-mock-token' });
  try {
    await withRealDom(ui.url, async (ev) => {
      await domWait(ev, "!!document.getElementById('readinessStrip') && !!document.getElementById('model-judge-provider')", 'initial model view', 15000);
      await ev("setView('settings'); setSettingsTab('model'); true");
      await domWait(ev, "document.querySelector('#view-settings [data-sec=model]').hidden === false", 'model section visible');
      await ev("(() => { var s=document.getElementById('model-judge-provider'); s.value='mock'; s.dispatchEvent(new Event('change',{bubbles:true})); return true; })()");
      const dirty = await ev("({note:document.getElementById('model-judge-dirty').innerText, nh:document.getElementById('model-judge-dirty').hidden, test:document.querySelectorAll('#modelCfg .model-stage[data-stage=judge] .model-actions button')[1].disabled})");
      assert.equal(dirty.nh, false);
      assert.match(dirty.note, /有未保存的修改 — 先保存，再测试。/);
      assert.equal(dirty.test, true, 'dirty field disables Test');
      await ev("(() => { var __of=window.fetch; window.fetch=function(u,o){ if(String(u)==='/api/model' && o && o.method==='POST'){ return new Promise(function(res){ setTimeout(function(){ res(__of(u,o)) }, 500) }) } return __of(u,o) }; return true; })()");
      const busySave = await ev("(() => { var b=document.querySelectorAll('#modelCfg .model-stage[data-stage=judge] .model-actions button')[0]; b.click(); return {text:b.textContent, busy:b.getAttribute('aria-busy')}; })()");
      assert.equal(busySave.text, '保存中…');
      assert.equal(busySave.busy, 'true');
      await domWait(ev, "document.getElementById('model-judge-result').innerText.indexOf('已保存为 Mock 演示模型') >= 0", 'mock saved inline warning', 15000);
      const mockRes = await ev("({text:document.getElementById('model-judge-result').innerText, cls:document.getElementById('model-judge-result').className, role:document.getElementById('model-judge-result').getAttribute('role'), chip:document.getElementById('model-judge-chip').innerText, header:document.getElementById('modelHeader').innerText, strip:document.getElementById('readinessStrip').innerText, test:document.querySelectorAll('#modelCfg .model-stage[data-stage=judge] .model-actions button')[1].disabled})");
      assert.equal(mockRes.text, '已保存为 Mock 演示模型；它不能启用 Hozo。请选择真实提供方并填写 API Key。');
      assert.equal(mockRes.cls.includes('warn'), true);
      assert.equal(mockRes.cls.includes('ok'), false, 'mock is never shown as green/ready');
      assert.equal(mockRes.role, 'status');
      assert.match(mockRes.chip, /Mock 演示模型，不能启用 Hozo/);
      assert.match(mockRes.header, /0 \/ 2/);
      assert.match(mockRes.strip, /0 \/ 2/);
      assert.equal(mockRes.test, false, 'mock stage is testable again after save');
      await ev("document.querySelectorAll('#modelCfg .model-stage[data-stage=judge] .model-actions button')[1].click(); true");
      await domWait(ev, "document.getElementById('model-judge-result').innerText.indexOf('连接成功，但 Mock') >= 0", 'mock test warning shown', 10000);
      const mockTest = await ev("({text:document.getElementById('model-judge-result').innerText, cls:document.getElementById('model-judge-result').className, role:document.getElementById('model-judge-result').getAttribute('role')})");
      assert.equal(mockTest.text, '连接成功，但 Mock 只是演示模型，不能启用 Hozo。请选择真实提供方并填写 API Key。');
      assert.equal(mockTest.cls.includes('warn'), true);
      assert.equal(mockTest.cls.includes('ok'), false, 'mock test success is a warning, not a green pass');
      assert.equal(mockTest.role, 'status');
      await ev("(() => { var k=document.getElementById('model-judge-key'); k.value='x'; k.dispatchEvent(new Event('input',{bubbles:true})); return true; })()");
      const cleared = await ev("({hidden:document.getElementById('model-judge-result').hidden, text:document.getElementById('model-judge-result').innerText})");
      assert.equal(cleared.hidden, true, 'editing a field clears the old result');
      assert.equal(cleared.text, '');
      await ev("(() => { var k=document.getElementById('model-judge-key'); k.value=''; k.dispatchEvent(new Event('input',{bubbles:true})); return true; })()");
      await ev("(() => { var __of=window.fetch; window.fetch=function(u,o){ if(String(u)==='/api/model/test'){ return new Promise(function(res){ setTimeout(function(){ res(new Response(JSON.stringify({ok:false,error:'bad key'}),{status:400,headers:{'content-type':'application/json'}})) }, 500) }) } return __of(u,o) }; return true; })()");
      const busyTest = await ev("(() => { var b=document.querySelectorAll('#modelCfg .model-stage[data-stage=judge] .model-actions button')[1]; b.click(); return {text:b.textContent, busy:b.getAttribute('aria-busy')}; })()");
      assert.equal(busyTest.text, '测试中…');
      assert.equal(busyTest.busy, 'true');
      await domWait(ev, "document.getElementById('model-judge-result').innerText.indexOf('连接失败：bad key') >= 0", 'test failure inline', 8000);
      const fail = await ev("({text:document.getElementById('model-judge-result').innerText, cls:document.getElementById('model-judge-result').className, role:document.getElementById('model-judge-result').getAttribute('role'), hidden:document.getElementById('model-judge-result').hidden})");
      assert.equal(fail.text, '连接失败：bad key。请检查 API Key、模型名、Base URL 和网络后重试。');
      assert.equal(fail.cls.includes('err'), true);
      assert.equal(fail.role, 'alert');
      assert.equal(fail.hidden, false);
      await new Promise(r => setTimeout(r, 10500));
      const still = await ev("({hidden:document.getElementById('model-judge-result').hidden, text:document.getElementById('model-judge-result').innerText})");
      assert.equal(still.hidden, false, 'test failure result persists for more than 10s');
      assert.match(still.text, /连接失败：bad key/);
      await ev("(() => { var b=document.getElementById('model-judge-baseURL'); b.value='https://example.invalid'; b.dispatchEvent(new Event('input',{bubbles:true})); return true; })()");
      const afterEdit = await ev("({hidden:document.getElementById('model-judge-result').hidden, test:document.querySelectorAll('#modelCfg .model-stage[data-stage=judge] .model-actions button')[1].disabled, note:document.getElementById('model-judge-dirty').innerText})");
      assert.equal(afterEdit.hidden, true, 'editing clears the persisted failure');
      assert.equal(afterEdit.test, true);
      assert.match(afterEdit.note, /有未保存的修改/);
    });
  } finally {
    await ui.close();
    if (prevConfig === undefined) delete process.env.HOZO_CONFIG; else process.env.HOZO_CONFIG = prevConfig;
    if (prevDir === undefined) delete process.env.HOZO_ATTENTION_DIR; else process.env.HOZO_ATTENTION_DIR = prevDir;
    if (prevKey === undefined) delete process.env.DEEPSEEK_API_KEY; else process.env.DEEPSEEK_API_KEY = prevKey;
  }
});

test('R17 real DOM: inherited global model prefills effective values, saves without a phantom model-name error, source-aware outlet goes Today', { skip: domChrome ? false : 'Chrome/Edge not installed' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-ui-r17-inherit-'));
  const fp = join(dir, 'frame.md');
  writeFrame(fp, { goal: 'g', doneWhen: 'd', never: [] });
  const raw = readFileSync(fp, 'utf8');
  const fm = raw.match(/```yaml\n([\s\S]*?)\n```/);
  assert.ok(fm);
  const fdoc = parseDocument(fm![1]);
  fdoc.set('windows', [{ id: 'always', start: '00:00', end: '23:59', depth: 'deep', days: ['all'] }]);
  writeFileSync(fp, raw.replace(fm![0], '```yaml\n' + fdoc.toString() + '```'));
  const ledger = new Ledger(join(dir, 'l.jsonl'));
  const cfg = join(dir, 'hozo.config.json');
  writeFileSync(cfg, JSON.stringify({ model: { provider: 'deepseek', name: 'deepseek-flash', apiKey: 'sk-r17-global-key' } }));
  const feed = join(dir, 'feed.json');
  writeFileSync(feed, '[]');
  const sourcesPath = join(dir, 'sources.yaml');
  writeFileSync(sourcesPath, JSON.stringify({ version: 1, sources: { r17feed: { enabled: true, consentAt: null, mode: 'read_only', paths: [feed] } } }));
  const prevConfig = process.env.HOZO_CONFIG;
  const prevDir = process.env.HOZO_ATTENTION_DIR;
  const prevKey = process.env.DEEPSEEK_API_KEY;
  process.env.HOZO_CONFIG = cfg;
  process.env.HOZO_ATTENTION_DIR = dir;
  delete process.env.DEEPSEEK_API_KEY;
  const ui = await startUiServer({ port: 0, ledgerPath: ledger.filePath, framePath: fp, sourcesPath, workspace: join(dir, 'ws'), token: 'r17-inherit-token' });
  try {
    await withRealDom(ui.url, async (ev) => {
      await domWait(ev, "!!document.getElementById('readinessStrip') && document.getElementById('readinessStrip').innerText.indexOf('Hozo 已就绪') >= 0", 'ready readiness strip from global model', 15000);
      const st0 = await ev("({strip:document.getElementById('readinessStrip').innerText, buttons:Array.from(document.querySelectorAll('#readinessStrip button')).map(function(b){return b.innerText}).join('|'), header:document.getElementById('modelHeader').innerText, next:(document.getElementById('modelNextAction')||{}).innerText||''})");
      assert.match(st0.strip, /Hozo 已就绪/);
      assert.match(st0.strip, /2 \/ 2/);
      assert.match(st0.strip, /判断 deepseek-flash/);
      assert.equal(st0.strip.includes('下一步：接入一个来源'), false, 'usable source exists → no source CTA');
      assert.match(st0.strip, /查看自主等级/);
      assert.match(st0.header, /✓ Hozo 已就绪/);
      assert.match(st0.header, /2 \/ 2/);
      assert.equal(st0.next, '回到当前窗 →');
      await ev("setView('settings'); setSettingsTab('model'); true");
      await domWait(ev, "document.querySelector('#view-settings [data-sec=model]').hidden === false", 'model section visible');
      const inh = await ev("({prov:document.getElementById('model-judge-provider').value, name:document.getElementById('model-judge-name').value, ph:document.getElementById('model-judge-key').placeholder, chip:document.getElementById('model-judge-chip').innerText, pchip:document.getElementById('model-prepare-chip').innerText, eff:document.querySelector('#modelCfg .model-stage[data-stage=judge] .model-effective').innerText})");
      assert.equal(inh.prov, 'deepseek');
      assert.equal(inh.name, 'deepseek-flash');
      assert.match(inh.ph, /已由全局配置 \/ 环境变量提供（留空保持不变）/);
      assert.match(inh.chip, /✓ 已就绪/);
      assert.match(inh.pchip, /✓ 已就绪/);
      assert.match(inh.eff, /继承全局配置/);
      await ev("document.querySelector('#modelCfg .model-stage[data-stage=judge] .model-actions button').click(); true");
      await domWait(ev, "document.getElementById('model-judge-result').innerText.indexOf('已保存判断') >= 0", 'inherited judge saves without editing', 15000);
      const jr = await ev("({text:document.getElementById('model-judge-result').innerText, notice:document.getElementById('notice').innerText})");
      assert.equal(jr.text, '已保存判断；两个阶段都已就绪。');
      assert.equal(jr.notice.includes('model name required'), false, 'no phantom model-name error');
      await ev("document.querySelector('#modelCfg .model-stage[data-stage=prepare] .model-actions button').click(); true");
      await domWait(ev, "document.getElementById('model-prepare-result').innerText.indexOf('已保存预备') >= 0", 'inherited prepare saves without editing', 15000);
      const pr = await ev("({text:document.getElementById('model-prepare-result').innerText, notice:document.getElementById('notice').innerText, strip:document.getElementById('readinessStrip').innerText})");
      assert.equal(pr.text, '已保存预备；两个阶段都已就绪。');
      assert.equal(pr.notice.includes('model name required'), false);
      assert.match(pr.strip, /Hozo 已就绪/);
      await ev("document.getElementById('modelNextAction').click(); true");
      await domWait(ev, "document.getElementById('view-today').hidden === false", 'source-aware outlet goes back to Today', 5000);
      assert.equal(await ev("document.body.getAttribute('data-view')"), 'today');
    });
  } finally {
    await ui.close();
    if (prevConfig === undefined) delete process.env.HOZO_CONFIG; else process.env.HOZO_CONFIG = prevConfig;
    if (prevDir === undefined) delete process.env.HOZO_ATTENTION_DIR; else process.env.HOZO_ATTENTION_DIR = prevDir;
    if (prevKey === undefined) delete process.env.DEEPSEEK_API_KEY; else process.env.DEEPSEEK_API_KEY = prevKey;
  }
});


test('UI contract real DOM: glance local actions, all-bucket search zones, and handled rows without fake receipts', { skip: domChrome ? false : 'Chrome/Edge not installed' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-ui-contract-'));
  const fp = join(dir, 'frame.md');
  writeFrame(fp, { goal: 'g', doneWhen: 'd', never: [] });
  const rawFrame = readFileSync(fp, 'utf8');
  const fm = rawFrame.match(/```yaml\n([\s\S]*?)\n```/);
  assert.ok(fm);
  const fdoc = parseDocument(fm![1]);
  fdoc.set('windows', [{ id: 'always', start: '00:00', end: '23:59', depth: 'deep', days: ['all'] }]);
  fdoc.set('quiet', []);
  writeFileSync(fp, rawFrame.replace(fm![0], '```yaml\n' + fdoc.toString() + '```'));
  const ledger = new Ledger(join(dir, 'l.jsonl'));
  const nowIso = new Date().toISOString();
  const addReq = (id: string, summary: string, partial: Partial<Allocation>) => {
    const r: AttentionRequest = { id, source: 'test', summary, class: 'signal', priority: 1 };
    ledger.append({ kind: 'request_received', at: nowIso, request: r });
    appendTestAllocation(ledger, r, { requestIds: [id], revision: 1, decidedAt: nowIso, ...partial });
  };
  addReq('contract-glance-defer', 'GLANCE defer action row', { form: 'batch', visibility: 'listed', disposition: 'accept', reason: 'signal batched' });
  addReq('contract-glance-ack', 'GLANCE ack action row', { form: 'batch', visibility: 'listed', disposition: 'accept', reason: 'signal batched' });
  addReq('contract-focus', 'FOCUS current searchable row', { form: 'now', visibility: 'surfaced', disposition: 'accept', reason: 'judge now' });
  addReq('contract-paused', 'PAUSED hozo searchable row', { form: 'defer', disposition: 'accept', reason: 'default defer' });
  addReq('contract-deferred', 'DEFERRED user searchable row', { form: 'defer', disposition: 'accept', reason: 'judge defer' });
  ledger.append({ kind: 'defer', at: nowIso, requestId: 'contract-deferred', reason: 'later' });
  addReq('contract-handled', 'HANDLED local-only row', { form: 'defer', disposition: 'absorb', visibility: 'absorbed', autonomy: { level: 2, capability: 'low_risk_decide', allowed: true } });
  const subReq: AttentionRequest = { id: 'contract-submitted', source: 'test', summary: 'SUBMITTED unconfirmed action row', class: 'outcome', priority: 1 };
  ledger.append({ kind: 'request_received', at: nowIso, request: subReq });
  appendTestAllocation(ledger, subReq, { requestIds: ['contract-submitted'], revision: 1, form: 'now', disposition: 'accept', visibility: 'surfaced', decidedAt: nowIso });
  ledger.append({ kind: 'resolution', at: nowIso, resolution: { id: 'contract-submitted-res', requestId: 'contract-submitted', verb: 'allow_once', by: 'a_attn', capability: 'dsh.approval', status: 'succeeded', attempt: 1, idempotencyKey: 'contract-submitted-res', at: nowIso, authorization: { level: 3, capability: 'dsh.approval', allowed: true } } as any });
  const prevDir = process.env.HOZO_ATTENTION_DIR;
  process.env.HOZO_ATTENTION_DIR = dir;
  const ui = await startUiServer({ port: 0, ledgerPath: ledger.filePath, framePath: fp, workspace: join(dir, 'ws'), token: 'contract-token' });
  try {
    await withRealDom(ui.url, async (ev) => {
      await domWait(ev, "document.querySelectorAll('#glanceList .qrow').length >= 2 && !!document.querySelector('#glanceList [data-glance-action=defer]') && !!document.querySelector('#glanceList [data-glance-action=ack]')", 'ordinary glance rows expose local actions', 15000);
      const glances = await ev("Array.from(document.querySelectorAll('#glanceList .qrow')).map(function(r){return {text:r.textContent,meta:(r.querySelector('.qmeta')||{}).textContent||'',ack:!!r.querySelector('[data-glance-action=ack]'),defer:!!r.querySelector('[data-glance-action=defer]')}})");
      assert.equal(glances.length, 2);
      for (const g of glances) {
        assert.equal(g.ack, true, 'glance row has local ack: ' + g.text);
        assert.equal(g.defer, true, 'glance row has defer: ' + g.text);
        assert.match(g.meta, /来源 /, 'glance meta includes source');
        assert.match(g.meta, /年龄 \d+[hm]/, 'glance meta includes age');
      }
      const handled = await ev("({note:(document.getElementById('closedTitle')&&document.getElementById('closedTitle').nextElementSibling||{}).textContent||'',meta:Array.from(document.querySelectorAll('#closedList .qrow .qmeta')).map(function(n){return n.textContent}).join('|')})");
      assert.match(handled.note, /处理方式与来源回执作为属性显示/);
      assert.match(handled.meta, /仅本地记录（无来源回执）/);
      assert.match(handled.meta, /处理：本地判断/);
      assert.equal(/ · 回执 /.test(handled.meta), false, 'no fake source receipt without a resolution receipt: ' + handled.meta);
      const readSubmittedMeta = "(() => { var rows=Array.from(document.querySelectorAll('#closedList .qrow')); var r=rows.find(function(x){var t=x.querySelector('.qtitle'); return t&&t.textContent.indexOf('SUBMITTED unconfirmed action row')>=0}); return r?Array.from(r.querySelectorAll('.qmeta')).map(function(n){return n.textContent}).join(' | '):''; })()";
      const submittedZh = await ev(readSubmittedMeta);
      assert.match(submittedZh, /已提交/, 'unconfirmed authorized action shows Submitted result label: ' + submittedZh);
      assert.match(submittedZh, /处理：来源未确认/, 'unconfirmed action handle shows source unconfirmed: ' + submittedZh);
      assert.equal(submittedZh.includes('已代行'), false, 'unconfirmed action is not shown as Acted for you');
      assert.equal(submittedZh.includes('处理：按授权代办'), false, 'unconfirmed action does not claim the confirmed handle');
      await ev("localStorage.setItem('hozo-lang','en'); applyLang(); true");
      const submittedEn = await ev(readSubmittedMeta);
      assert.match(submittedEn, /Submitted/, '已提交 maps to Submitted in English: ' + submittedEn);
      assert.match(submittedEn, /Handling: Source unconfirmed/, 'unconfirmed handle is localized in English: ' + submittedEn);
      assert.equal(/Acted for you/.test(submittedEn), false, 'Acted for you stays reserved for confirmed receipts');
      assert.equal(/Bounded act/.test(submittedEn), false, 'Bounded act stays reserved for confirmed receipts');
      await ev("localStorage.setItem('hozo-lang','zh'); applyLang(); true");
      const search = async (q: string) => {
        await ev("(function(){var s=document.getElementById('nowSearch'); s.value=" + JSON.stringify(q) + "; s.dispatchEvent(new Event('input',{bubbles:true})); return true})()");
        return await ev("document.getElementById('nowSearchResults').textContent");
      };
      const pausedText = await search('PAUSED');
      assert.match(pausedText, /PAUSED hozo searchable row/);
      assert.match(pausedText, /其他窗 · 已延后 · 来源：Hozo/);
      const deferredText = await search('DEFERRED user');
      assert.match(deferredText, /DEFERRED user searchable row/);
      assert.match(deferredText, /其他窗 · 已延后 · 来源：你/);
      const focusText = await search('FOCUS current');
      assert.match(focusText, /FOCUS current searchable row/);
      assert.match(focusText, /当前窗 · 现在/);
      assert.equal(focusText.includes('其他窗'), false, 'a current-window hit is not labelled in Other windows');
      // Real glance defer writes a user defer and moves the row.
      await ev("(function(){window.prompt=function(){return 'later-from-glance'}; var row=Array.from(document.querySelectorAll('#glanceList .qrow')).find(function(r){return r.textContent.indexOf('GLANCE defer action row')>=0}); row.querySelector('[data-glance-action=defer]').click(); return true})()");
      await domWait(ev, "document.getElementById('deferredList').textContent.indexOf('GLANCE defer action row') >= 0", 'glance defer moves the row to deferred', 10000);
      const deferEvent = [...ledger.all()].reverse().find((e: any) => e.kind === 'defer' && e.requestId === 'contract-glance-defer');
      assert.ok(deferEvent, 'glance defer wrote a defer event');
      assert.equal((deferEvent as any).reason, 'later-from-glance');
      const deferStatus = await (await fetch(ui.url + 'api/status')).json() as any;
      assert.equal(typeof deferStatus.frame.nextWindowStartAt, 'string', 'frame exposes the next deep/medium window start for Defer');
      assert.equal((deferEvent as any).until, deferStatus.frame.nextWindowStartAt, 'UI Defer writes the future window start as until');
      assert.ok(Date.parse((deferEvent as any).until) > Date.parse(nowIso), 'Defer return time is a valid future timestamp');
      // Real glance ack is local-only act, never a source reply.
      await ev("(function(){window.confirm=function(){return true}; var row=Array.from(document.querySelectorAll('#glanceList .qrow')).find(function(r){return r.textContent.indexOf('GLANCE ack action row')>=0}); row.querySelector('[data-glance-action=ack]').click(); return true})()");
      await domWait(ev, "document.getElementById('closedList').textContent.indexOf('GLANCE ack action row') >= 0", 'glance ack closes the row', 10000);
      const actedEvent = [...ledger.all()].reverse().find((e: any) => e.kind === 'acted' && e.requestId === 'contract-glance-ack');
      assert.ok(actedEvent, 'glance ack wrote an acted event');
      assert.equal((actedEvent as any).form, 'batch');
      assert.equal(ledger.all().some((e: any) => e.kind === 'dsh_reply' || (e.kind === 'resolution' && (e.resolution.requestId === 'contract-glance-ack' || e.resolution.requestId === 'contract-glance-defer'))), false, 'local ack/defer send nothing to a source');
    });
  } finally {
    await ui.close();
    if (prevDir === undefined) delete process.env.HOZO_ATTENTION_DIR; else process.env.HOZO_ATTENTION_DIR = prevDir;
  }
});

test('real DOM: Other windows uses a settings-style tab bar and shows one framed group at a time', { skip: domChrome ? false : 'Chrome/Edge not installed' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-ui-buckets-'));
  const fp = join(dir, 'frame.md');
  writeFrame(fp, { goal: 'g', doneWhen: 'd', never: [] });
  const raw = readFileSync(fp, 'utf8');
  const fm = raw.match(/```yaml\n([\s\S]*?)\n```/);
  assert.ok(fm);
  const fdoc = parseDocument(fm![1]);
  fdoc.set('windows', [{ id: 'always', start: '00:00', end: '23:59', depth: 'deep', days: ['all'] }]);
  fdoc.set('quiet', []);
  writeFileSync(fp, raw.replace(fm![0], '```yaml\n' + fdoc.toString() + '```'));
  const ledger = new Ledger(join(dir, 'l.jsonl'));
  const prevDir = process.env.HOZO_ATTENTION_DIR;
  process.env.HOZO_ATTENTION_DIR = dir;
  const ui = await startUiServer({ port: 0, ledgerPath: ledger.filePath, framePath: fp, workspace: join(dir, 'ws'), token: 'bucket-token' });
  try {
    await withRealDom(ui.url, async (ev) => {
      await domWait(ev, "document.querySelectorAll('#view-hozo .bucket').length === 6 && document.querySelectorAll('#otherWindowTabs [role=tab]').length === 6 && (window.__hozoLoadBusy === false || window.__hozoLoadBusy === undefined) && !!document.getElementById('owTab-upcoming') && ((document.getElementById('owTab-upcoming').getAttribute('data-bi-zh')||'').indexOf('·') >= 0)", 'other-window tabs and buckets render', 20000);
      await ev("setView('hozo'); true");
      await domWait(ev, "document.getElementById('view-hozo').hidden === false", 'Other windows view is visible', 3000);
      const info = await ev(`(() => {
        var tabs = Array.from(document.querySelectorAll('#otherWindowTabs [role=tab]'));
        var buckets = Array.from(document.querySelectorAll('#view-hozo .bucket[data-bucket]'));
        var head = document.querySelector('#otherWindowTabs');
        return {
          keys: tabs.map(t => t.getAttribute('data-ow-tab')),
          active: tabs.filter(t => t.getAttribute('aria-selected') === 'true').map(t => t.getAttribute('data-ow-tab')),
          visible: buckets.filter(b => !b.hidden).map(b => b.getAttribute('data-bucket')),
          waitingHidden: document.getElementById('waitingPanel').hidden,
          noActionHidden: document.getElementById('noActionPanel').hidden,
          role: head.getAttribute('role'),
          label: head.getAttribute('aria-label'),
          labelZh: head.getAttribute('data-bi-aria-zh'),
          labelEn: head.getAttribute('data-bi-aria-en'),
          panels: buckets.map(x => ({ key: x.getAttribute('data-bucket'), role: x.getAttribute('role'), id: x.id, controls: (tabs.find(t => t.getAttribute('data-ow-tab') === x.getAttribute('data-bucket')) || {}).getAttribute('aria-controls') })),
          labels: tabs.map(t => ({ key: t.getAttribute('data-ow-tab'), zh: t.getAttribute('data-bi-zh'), en: t.getAttribute('data-bi-en') })),
          note: { zh: document.getElementById('owGroupNote').getAttribute('data-bi-zh'), en: document.getElementById('owGroupNote').getAttribute('data-bi-en') },
          styles: buckets.map(x => { var cs=getComputedStyle(x),hd=x.querySelector('.bucket-head'),hs=hd?getComputedStyle(hd):null,pnl=x.parentElement?getComputedStyle(x.parentElement):null; return { bucket:x.getAttribute('data-bucket'), border:cs.borderTopWidth, style:cs.borderTopStyle, radius:cs.borderTopLeftRadius, margin:cs.marginTop, headBg:hs?hs.backgroundColor:'', panelBg:pnl?pnl.backgroundColor:'', headBorder:hs?hs.borderBottomWidth:'', headStyle:hs?hs.borderBottomStyle:'' } }),
          heads: buckets.map(x => { var h3=x.querySelector('.bucket-head h3'),note=h3?h3.nextElementSibling:null; return { bucket:x.getAttribute('data-bucket'), h3:h3?h3.id:'', note:note?note.className:'', listInBody:!!x.querySelector('.bucket-body > #'+x.getAttribute('data-bucket')+'List') } })
        };
      })()`);
      assert.deepEqual(info.keys, ['upcoming','deferred','missed','digest','anomaly','closed']);
      assert.equal(info.role, 'tablist');
      assert.equal(info.labelZh, '其他窗分组');
      assert.equal(info.labelEn, 'Other windows groups');
      assert.ok(info.label === '其他窗分组' || info.label === 'Other windows groups', 'tablist has a localized accessible name: ' + info.label);
      assert.deepEqual(info.active, ['upcoming']);
      assert.deepEqual(info.visible, ['upcoming']);
      assert.equal(info.waitingHidden, false);
      assert.equal(info.noActionHidden, true);
      for (const p of info.panels) {
        assert.equal(p.role, 'tabpanel');
        assert.equal(p.id, 'owPanel-' + p.key);
        assert.equal(p.controls, 'owPanel-' + p.key);
      }
      assert.equal(info.styles.length, 6);
      for (const s of info.styles) {
        assert.equal(s.border, '1px', s.bucket + ' has its own border');
        assert.equal(s.style, 'solid', s.bucket + ' border is visible');
        assert.equal(s.radius, '10px', s.bucket + ' is a framed section');
        assert.equal(s.margin, '12px', s.bucket + ' is spaced from the previous section');
        assert.notEqual(s.headBg, s.panelBg, s.bucket + ' header band differs from the group background');
        assert.equal(s.headBorder, '1px', s.bucket + ' header band has a divider');
        assert.equal(s.headStyle, 'solid', s.bucket + ' header divider is visible');
      }
      for (const h of info.heads) {
        assert.equal(h.h3, h.bucket + 'Title');
        assert.match(h.note, /\bnote\b/);
        assert.equal(h.listInBody, true);
      }
      for (const l of info.labels) {
        assert.match(l.zh || '', / · 0$/, l.key + ' zh tab label carries its count');
        assert.match(l.en || '', / · 0$/, l.key + ' en tab label carries its count');
      }
      assert.match(info.note.zh || '', /待处理/);
      assert.match(info.note.en || '', /Pending/);

      await ev("document.getElementById('owTab-digest').click(); true");
      await domWait(ev, "document.getElementById('owPanel-digest').hidden === false && document.getElementById('owTab-digest').getAttribute('aria-selected') === 'true'", 'digest tab activates', 3000);
      const digest = await ev("({ visible: Array.from(document.querySelectorAll('#view-hozo .bucket[data-bucket]')).filter(b=>!b.hidden).map(b=>b.getAttribute('data-bucket')), waitingHidden: document.getElementById('waitingPanel').hidden, noActionHidden: document.getElementById('noActionPanel').hidden, noteZh: document.getElementById('owGroupNote').getAttribute('data-bi-zh'), noteEn: document.getElementById('owGroupNote').getAttribute('data-bi-en'), saved: localStorage.getItem('hozo-ow-tab') })");
      assert.deepEqual(digest.visible, ['digest']);
      assert.equal(digest.waitingHidden, true);
      assert.equal(digest.noActionHidden, false);
      assert.match(digest.noteZh, /无需处理/);
      assert.match(digest.noteEn, /Nothing to handle/);
      assert.equal(digest.saved, 'digest');

      await ev("(() => { var bar=document.getElementById('otherWindowTabs'); var t=document.getElementById('owTab-digest'); t.focus(); bar.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowRight',bubbles:true})); return true; })()");
      await domWait(ev, "document.getElementById('owPanel-anomaly').hidden === false && document.getElementById('owTab-anomaly').getAttribute('aria-selected') === 'true'", 'arrow key moves to the next group tab', 3000);
      const moved = await ev("({ active: document.querySelector('#otherWindowTabs [aria-selected=true]').getAttribute('data-ow-tab'), focused: document.activeElement && document.activeElement.id, visible: Array.from(document.querySelectorAll('#view-hozo .bucket[data-bucket]')).filter(b=>!b.hidden).map(b=>b.getAttribute('data-bucket')) })");
      assert.equal(moved.active, 'anomaly');
      assert.equal(moved.focused, 'owTab-anomaly');
      assert.deepEqual(moved.visible, ['anomaly']);
    });
  } finally {
    await ui.close();
    if (prevDir === undefined) delete process.env.HOZO_ATTENTION_DIR; else process.env.HOZO_ATTENTION_DIR = prevDir;
  }
});

test('real DOM: observability model gate, prepare empty state and idle trace refresh', { skip: domChrome ? false : 'Chrome/Edge not installed' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-ui-obs-gate-'));
  const fp = join(dir, 'frame.md');
  writeFrame(fp, { goal: 'g', doneWhen: 'd', never: [] });
  const rawFrame = readFileSync(fp, 'utf8');
  const fm = rawFrame.match(/```yaml\n([\s\S]*?)\n```/);
  assert.ok(fm);
  const fdoc = parseDocument(fm![1]);
  fdoc.set('windows', [{ id: 'always', start: '00:00', end: '23:59', depth: 'deep', days: ['all'] }]);
  fdoc.set('quiet', []);
  writeFileSync(fp, rawFrame.replace(fm![0], '```yaml\n' + fdoc.toString() + '```'));
  const ledger = new Ledger(join(dir, 'l.jsonl'));
  const nowIso = new Date().toISOString();
  const req: AttentionRequest = { id: 'obs-gate-1', source: 'test', summary: 'OBS gate sample request', class: 'decide', priority: 2 };
  ledger.append({ kind: 'request_received', at: nowIso, request: req });
  appendTestAllocation(ledger, req, { requestIds: ['obs-gate-1'], revision: 1, form: 'now', reason: 'judge now', decidedAt: nowIso });
  const prevConfig = process.env.HOZO_CONFIG;
  const prevDir = process.env.HOZO_ATTENTION_DIR;
  const prevKey = process.env.DEEPSEEK_API_KEY;
  process.env.HOZO_CONFIG = join(dir, 'hozo.config.json');
  process.env.HOZO_ATTENTION_DIR = dir;
  delete process.env.DEEPSEEK_API_KEY;
  const ui = await startUiServer({ port: 0, ledgerPath: ledger.filePath, framePath: fp, workspace: join(dir, 'ws'), token: 'obs-gate-token' });
  try {
    await withRealDom(ui.url, async (ev) => {
      await domWait(ev, "!!document.getElementById('readinessStrip') && document.getElementById('readinessStrip').innerText.indexOf('自主能力未启用') >= 0", 'model gate starts not ready', 15000);
      await ev("document.querySelector('#tabs button[data-view=observability]').click(); true");
      await domWait(ev, "document.getElementById('view-observability').hidden === false && !!document.getElementById('hobsNow') && !!document.getElementById('hobsKpi')", 'observability rendered', 15000);
      const gate = await ev("({gate:(document.getElementById('hobsModelGate')||{}).textContent||'', now:document.getElementById('hobsNow').textContent})");
      assert.match(gate.gate, /Hozo 未启用（(Judge\/Prepare|判断\/预备) 0\/2）/);
      assert.match(gate.gate, /配置的自主等级 3 不生效/);
      assert.match(gate.now, /配置的自主等级 3 不生效/);
      // Prepare empty state is explained by the model gate, not by an autonomy level that is not effective.
      await ev("document.querySelector('#hobsTabs [data-hobs-tab=stages]').click(); true");
      await domWait(ev, "document.getElementById('hobsStages').hidden === false && !!document.getElementById('hobsPreparePanel')", 'stages tab rendered');
      const prep = await ev("document.getElementById('hobsPreparePanel').textContent");
      assert.match(prep, /Hozo 未启用（(Judge\/Prepare|判断\/预备) 0\/2）：Hozo 不写 prepared/);
      assert.match(prep, /配置的自主等级 3 不生效/);
      await ev("Array.from(document.querySelectorAll('#hobsPreparePanel button')).find(function(b){return b.textContent.indexOf('去设置 → 模型')>=0}).click(); true");
      await domWait(ev, "document.getElementById('view-settings').hidden === false && document.querySelector('#view-settings [data-sec=model]').hidden === false", 'model gate CTA opens Model settings', 8000);
      assert.equal(await ev("(document.querySelector('#settingsTabs button[aria-current=page]')||{}).getAttribute('data-settings')"), 'model');
      // Back to observability: a trace file written without any inbox/status signature change is picked up by the idle poll.
      await ev("document.querySelector('#tabs button[data-view=observability]').click(); true");
      await domWait(ev, "document.getElementById('view-observability').hidden === false && document.getElementById('hobsOverview').textContent.indexOf('OBS gate sample') >= 0 && window.__hozoLoadBusy === false && window.hozoBooted === true", 'observability returned and loaded', 15000);
      await new Promise(r => setTimeout(r, 800)); // let the view-switch load and any queued reload settle
      const sigBefore = await ev("window.__hozoContentSig");
      await ev("(function(){window.__hozoObsCallCount=0; var of=window.loadObservability; window.loadObservability=function(){window.__hozoObsCallCount++; return of.apply(this,arguments)}; return true})()");
      mkdirSync(join(dir, 'workspace', 'state', 'traces'), { recursive: true });
      writeFileSync(join(dir, 'workspace', 'state', 'traces', 'idle-obs-trace.jsonl'), JSON.stringify({ type: 'trace_started', traceId: 'idle-obs-trace', sessionId: 'idle-session', model: 'idle-model', timestamp: new Date().toISOString() }) + '\n');
      await domWait(ev, "window.__hozoObsCallCount >= 1 && document.getElementById('hobsCoverage').textContent.indexOf('traces 1') >= 0", 'idle poll refreshes observability when only trace files changed', 12000);
      assert.equal(await ev("window.__hozoContentSig"), sigBefore, 'inbox/status signature was unchanged; refresh came from the idle observability path');
    });
  } finally {
    await ui.close();
    if (prevConfig === undefined) delete process.env.HOZO_CONFIG; else process.env.HOZO_CONFIG = prevConfig;
    if (prevDir === undefined) delete process.env.HOZO_ATTENTION_DIR; else process.env.HOZO_ATTENTION_DIR = prevDir;
    if (prevKey === undefined) delete process.env.DEEPSEEK_API_KEY; else process.env.DEEPSEEK_API_KEY = prevKey;
  }
});


test('DSH/Claude sources disabled: status advertises no reply capability, POST rejects, and the UI shows no reply form', { skip: domChrome ? false : 'Chrome/Edge not installed' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-ui-dsh-disabled-'));
  const fp = join(dir, 'frame.md');
  writeFrame(fp, { goal: 'g', doneWhen: 'd', never: [] });
  const rawFrame = readFileSync(fp, 'utf8');
  const fm = rawFrame.match(/```yaml\n([\s\S]*?)\n```/);
  assert.ok(fm);
  const fdoc = parseDocument(fm![1]);
  fdoc.set('windows', [{ id: 'always', start: '00:00', end: '23:59', depth: 'deep', days: ['all'] }]);
  writeFileSync(fp, rawFrame.replace(fm![0], '```yaml\n' + fdoc.toString() + '```'));
  const sourcesPath = join(dir, 'sources.yaml');
  writeFileSync(sourcesPath, 'version: 1\nsources:\n  dsh:\n    enabled: false\n  claude:\n    enabled: false\n');
  const ledger = new Ledger(join(dir, 'l.jsonl'));
  const dshReq: AttentionRequest = { id: 'dsh:disabled:turn_end:1', source: 'dsh', summary: 'DSH disabled source reply', class: 'outcome', priority: 1, kind: 'status', provenance: 'agent_output', sourceRef: { sessionId: 'sdom-disabled', turn: 1 } };
  ledger.append({ kind: 'request_received', at: '2026-12-18T00:00:00Z', request: dshReq });
  appendTestAllocation(ledger, dshReq, { requestIds: [dshReq.id], revision: 1, form: 'now', decidedAt: '2026-12-18T00:00:01Z' });
  const claudeReq: AttentionRequest = { id: 'claude-hook:disabled:Stop:1', source: 'claude', summary: 'Claude disabled source reply', class: 'outcome', priority: 1, kind: 'status', provenance: 'agent_output', sourceRef: { hookEventName: 'Stop', sessionId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', cwd: dir, promptId: 'p-disabled' } };
  ledger.append({ kind: 'request_received', at: '2026-12-18T00:00:02Z', request: claudeReq });
  appendTestAllocation(ledger, claudeReq, { requestIds: [claudeReq.id], revision: 1, form: 'now', decidedAt: '2026-12-18T00:00:03Z' });
  const ui = await startUiServer({ port: 0, ledgerPath: ledger.filePath, framePath: fp, sourcesPath, workspace: join(dir, 'ws'), token: 'dsh-disabled-token', claudeReplyRunner: { start: async () => {}, close: () => {} } });
  try {
    await withRealDom(ui.url, async (ev) => {
      await domWait(ev, "!!document.querySelector('#todayList .dshreply .dshreply-unavailable') && !document.querySelector('#todayList .dshreply textarea.dshreply-input') && !!document.querySelector('#todayList .claudereply .claude-reply-unavailable') && !document.querySelector('#todayList .claudereply textarea.claudereply-input')", 'disabled DSH/Claude show unavailable notes without reply forms', 15000);
      const note = await ev("document.querySelector('#todayList .dshreply .dshreply-unavailable').textContent");
      assert.match(note, /DSH 源未启用/);
      assert.match(note, /不会发送新回复/);
      const claudeNote = await ev("document.querySelector('#todayList .claudereply .claude-reply-unavailable').textContent");
      assert.match(claudeNote, /Claude 源未启用/);
      assert.match(claudeNote, /不会发送新回复/);
      const status = await (await fetch(ui.url + 'api/status')).json() as any;
      assert.equal(status.dshReplyAvailable, false);
      assert.equal(status.claudeReplyRunnerAvailable, true, 'runner exists but is gated by source capability');
      assert.equal(status.claudeReplyAvailable, false);
      const before = ledger.all().filter(e => e.kind === 'dsh_reply').length;
      const res = await fetch(ui.url + 'api/dsh/reply', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': 'dsh-disabled-token' }, body: JSON.stringify({ requestId: dshReq.id, text: 'should not be created' }) });
      assert.equal(res.status, 409);
      assert.match(String((await res.json() as any).error), /disabled/);
      assert.equal(ledger.all().filter(e => e.kind === 'dsh_reply').length, before, 'disabled source writes no reply outbox record');
      const claudeBefore = ledger.all().filter(e => e.kind === 'claude_reply').length;
      const cres = await fetch(ui.url + 'api/claude/reply', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': 'dsh-disabled-token' }, body: JSON.stringify({ requestId: claudeReq.id, text: 'should not start claude' }) });
      assert.equal(cres.status, 409);
      assert.match(String((await cres.json() as any).error), /disabled/);
      assert.equal(ledger.all().filter(e => e.kind === 'claude_reply').length, claudeBefore, 'disabled Claude source writes no reply record');
    });
  } finally { await ui.close(); }
});

test('real DOM: general Frame setup, provenance and reset require explicit save', { skip: domChrome ? false : 'Chrome/Edge not installed' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-ui-general-frame-'));
  const fp = join(dir, 'work.md');
  ensureFrame(fp);
  const ledger = new Ledger(join(dir, 'l.jsonl'));
  const prevConfig = process.env.HOZO_CONFIG;
  process.env.HOZO_CONFIG = join(dir, 'missing.config.json');
  invalidateModelStatusCache();
  const ui = await startUiServer({ port: 0, ledgerPath: ledger.filePath, framePath: fp, workspace: join(dir, 'ws'), token: 'general-frame-token' });
  const status = async () => (await (await fetch(ui.url + 'api/status')).json()) as any;
  const waitStatus = async (predicate: (st: any) => boolean, label: string) => {
    const deadline = Date.now() + 12000;
    let last: any;
    while (Date.now() < deadline) {
      last = await status();
      if (predicate(last)) return last;
      await new Promise(r => setTimeout(r, 100));
    }
    throw new Error(label + ': ' + JSON.stringify(last && last.frame));
  };
  try {
    await withRealDom(ui.url, async (ev) => {
      await domWait(ev, "!!document.getElementById('frameGeneralPreset') && document.body.className === 'bootstrap'", 'bootstrap form', 15000);
      const boot = await ev("({actions:Array.from(document.querySelectorAll('#frameForm .settings-actions button')).map(function(b){return b.innerText}), source:document.getElementById('frameProvenance').innerText})");
      assert.deepEqual(boot.actions, ['使用通用 Frame（推荐）', '让 Hozo 起草', '保存帧']);
      assert.match(boot.source, /尚未定义 Frame/);
      await ev("document.getElementById('frameGeneralPreset').click(); true");
      const picked = await ev("(function(){var a=JSON.parse(document.getElementById('frameAdvancedJson').value);return {goal:document.getElementById('frameGoal').value, done:document.getElementById('frameDoneWhen').value, never:document.getElementById('frameNever').value, out:document.getElementById('frameOutOfScope').value, windows:a.windows.length, budget:a.budget.deepPerDay, note:document.getElementById('framePresetNote').innerText}})()");
      assert.equal(picked.goal, GENERAL_FRAME_PRESET.goal);
      assert.equal(picked.done, GENERAL_FRAME_PRESET.doneWhen);
      assert.match(picked.never, /未 @ 我 的群消息/);
      assert.match(picked.out, /纯通知/);
      assert.equal(picked.windows > 0, true, 'general defaults include Windows');
      assert.equal(picked.budget, 6, 'general defaults include budget');
      assert.match(picked.note, /保存帧/);
      const beforeSave = await status();
      assert.equal(beforeSave.frame.bootstrap, true, 'preset selection must not auto-save');
      await ev("document.getElementById('frameSave').click(); true");
      const saved = await waitStatus(st => st.frame && st.frame.bootstrap === false && st.frame.preset === 'general', 'general frame saved');
      assert.equal(saved.frame.goalText, GENERAL_FRAME_PRESET.goal);
      assert.equal(saved.frame.provenance.preset, 'general');
      assert.deepEqual(saved.frame.provenance.overrides, []);
      assert.ok(ledger.all().some((e: any) => e.kind === 'frame_changed' && e.reason === 'frame initialized'), 'saving general writes a frame_changed audit event');
      await ev("setView('settings');setSettingsTab('frame');true");
      await domWait(ev, "!!document.getElementById('frameResetPreset') && !!document.getElementById('frameSave')", 'saved general form', 10000);
      const defaultProv = await ev("document.getElementById('frameProvenance').innerText");
      assert.match(defaultProv, /通用 Frame 预设/);
      assert.match(defaultProv, /所有政策字段均为预设默认/);
      await ev("(function(){var g=document.getElementById('frameGoal');g.value='我的专属目标';g.dispatchEvent(new Event('input',{bubbles:true}));document.getElementById('frameSave').click();return true})()");
      const edited = await waitStatus(st => st.frame && st.frame.goalText === '我的专属目标' && st.frame.provenance.overrides.includes('goal'), 'edited general frame saved');
      assert.deepEqual([...edited.frame.provenance.overrides].sort(), ['goal']);
      await ev("setView('settings');setSettingsTab('frame');true");
      await domWait(ev, "!!document.getElementById('frameResetPreset') && document.getElementById('frameGoal').value === '我的专属目标' && document.getElementById('frameProvenance').innerText.indexOf('已覆盖') >= 0", 'edited frame form', 10000);
      const editedProv = await ev("document.getElementById('frameProvenance').innerText");
      assert.match(editedProv, /已覆盖：目标/);
      const editedActions = await ev("Array.from(document.querySelectorAll('#frameForm .settings-actions button')).map(function(b){return b.innerText})");
      assert.equal(editedActions.includes('恢复通用预设'), true, 'reset is offered for a general preset Frame');
      await ev("document.getElementById('frameResetPreset').click(); true");
      const resetForm = await ev("({goal:document.getElementById('frameGoal').value, note:document.getElementById('framePresetNote').innerText})");
      assert.equal(resetForm.goal, GENERAL_FRAME_PRESET.goal);
      assert.match(resetForm.note, /保存帧/);
      const stillEdited = await status();
      assert.equal(stillEdited.frame.goalText, '我的专属目标', 'reset only fills the form; it does not auto-save');
      await ev("document.getElementById('frameSave').click(); true");
      const final = await waitStatus(st => st.frame && st.frame.goalText === GENERAL_FRAME_PRESET.goal && st.frame.provenance.overrides.length === 0, 'reset saved');
      assert.equal(final.frame.preset, 'general');
      writeFileSync(fp, updateFrameContent(readFileSync(fp, 'utf8'), { capabilityGrants: [] }));
      const revoked = await waitStatus(st => st.frame && st.frame.provenance.overrides.includes('capabilityGrants'), 'capability grant revoked');
      assert.equal((revoked.frame.capabilityAvailability.availability as any[]).find((x: any) => x.id === 'm10.source_return')?.granted, false);
      await domWait(ev, "(function(){var el=document.getElementById('frameProvenance');return !!el && el.innerText.indexOf('已覆盖：能力授权') >= 0})()", 'capability grant provenance label', 15000);
      const revokedProv = await ev("document.getElementById('frameProvenance').innerText");
      assert.match(revokedProv, /已覆盖：能力授权/);
      assert.doesNotMatch(revokedProv, /capabilityGrants/, 'provenance UI must show the user-language label, not the internal field name');
    });
  } finally {
    await ui.close();
    if (prevConfig === undefined) delete process.env.HOZO_CONFIG; else process.env.HOZO_CONFIG = prevConfig;
    invalidateModelStatusCache();
  }
});

test('status reports effective config and env sources without secret values', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-ui-config-sources-'));
  const fp = join(dir, 'work.md');
  writeFrame(fp, { goal: 'g', doneWhen: 'd', never: ['x'] });
  const home = join(dir, 'home');
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, '.env'), 'DEEPSEEK_API_KEY=sk-env-secret\n');
  const cfg = join(dir, 'hozo.config.json');
  writeFileSync(cfg, JSON.stringify({ model: { provider: 'deepseek', name: 'deepseek-flash', apiKey: 'sk-config-secret' } }));
  const prevConfig = process.env.HOZO_CONFIG;
  const prevHome = process.env.HOZO_HOME;
  process.env.HOZO_CONFIG = cfg;
  process.env.HOZO_HOME = home;
  invalidateModelStatusCache();
  const ledger = new Ledger(join(dir, 'l.jsonl'));
  const ui = await startUiServer({ port: 0, ledgerPath: ledger.filePath, framePath: fp, workspace: join(dir, 'ws'), token: 'config-sources-token' });
  try {
    const status = await (await fetch(ui.url + 'api/status')).json() as any;
    assert.equal(status.configSources.config.kind, 'explicit');
    assert.equal(status.configSources.config.path, cfg);
    assert.equal(status.configSources.config.exists, true);
    const userEnv = status.configSources.envCandidates.find((e: any) => e.kind === 'user');
    assert.ok(userEnv, 'user .env candidate is reported');
    assert.equal(userEnv.path, join(home, '.env'));
    assert.equal(userEnv.exists, true);
    const diagnosis = JSON.stringify(status.configSources);
    assert.equal(diagnosis.includes('sk-config-secret'), false, 'config key must not appear in status');
    assert.equal(diagnosis.includes('sk-env-secret'), false, 'env key must not appear in status');
  } finally {
    await ui.close();
    if (prevConfig === undefined) delete process.env.HOZO_CONFIG; else process.env.HOZO_CONFIG = prevConfig;
    if (prevHome === undefined) delete process.env.HOZO_HOME; else process.env.HOZO_HOME = prevHome;
    invalidateModelStatusCache();
  }
});

test('real DOM: bootstrap Frame with ready models is shown as not ready in readiness, Model and Autonomy views', { skip: domChrome ? false : 'Chrome/Edge not installed' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-ui-bootstrap-ready-'));
  const fp = join(dir, 'frame.md');
  ensureFrame(fp);
  const cfg = join(dir, 'hozo.config.json');
  writeFileSync(cfg, JSON.stringify({ model: { provider: 'deepseek', name: 'deepseek-flash', apiKey: 'sk-test-ready' } }));
  const prevConfig = process.env.HOZO_CONFIG;
  const prevKey = process.env.DEEPSEEK_API_KEY;
  process.env.HOZO_CONFIG = cfg;
  delete process.env.DEEPSEEK_API_KEY;
  invalidateModelStatusCache();
  const ledger = new Ledger(join(dir, 'l.jsonl'));
  const ui = await startUiServer({ port: 0, ledgerPath: ledger.filePath, framePath: fp, workspace: join(dir, 'ws'), token: 'bootstrap-ready-token' });
  try {
    await withRealDom(ui.url, async (ev) => {
      await domWait(ev, "!!document.getElementById('readinessFrameCta') && document.getElementById('readinessStrip').innerText.indexOf('尚未定义 Frame') >= 0", 'bootstrap readiness strip', 15000);
      const strip = await ev("({ text: document.getElementById('readinessStrip').innerText, buttons: Array.from(document.getElementById('readinessStrip').querySelectorAll('button')).map(function(b){return b.innerText}) })");
      assert.match(strip.text, /尚未定义 Frame/);
      assert.equal(strip.text.includes('Hozo 已就绪'), false, 'models alone must not make the strip claim ready');
      assert.equal(strip.buttons.includes('设置 Frame →'), true);
      await ev("setView('settings');setSettingsTab('model');true");
      await domWait(ev, "!!document.getElementById('modelSetupFrame') && document.querySelectorAll('#modelCfg .model-stage').length === 2", 'model view with bootstrap frame', 10000);
      const model = await ev("({ header: document.getElementById('modelHeader').innerText, hasFrameCta: !!document.getElementById('modelSetupFrame') })");
      assert.match(model.header, /Hozo 未就绪/);
      assert.match(model.header, /已就绪 2 \/ 2/);
      assert.match(model.header, /Frame 尚未定义/);
      assert.equal(model.hasFrameCta, true, 'Model page points to Frame setup instead of claiming readiness');
      await ev("setSettingsTab('autonomy');true");
      await domWait(ev, "!!document.getElementById('autonomyDisabled') && !!document.getElementById('autonomySetupFrame')", 'autonomy view with bootstrap frame', 10000);
      const autonomy = await ev("({ hero: document.querySelector('#autonomy .brief-hero').innerText, disabled: document.getElementById('autonomyDisabled').innerText })");
      assert.match(autonomy.hero, /Hozo 未启用/);
      assert.match(autonomy.hero, /Frame 尚未定义/);
      assert.equal(autonomy.hero.includes('当前自主等级'), false, 'the view must not show an active level');
      assert.match(autonomy.disabled, /Frame 尚未定义/);
      assert.equal(autonomy.disabled.includes('所有请求直接交给你'), false, 'stale unready copy must be gone');
      await ev("document.getElementById('autonomySetupFrame').click();true");
      await domWait(ev, "(document.querySelector('#settingsTabs button[aria-current=page]')||{}).getAttribute('data-settings') === 'frame'", 'Frame tab from autonomy', 5000);
    });
  } finally {
    await ui.close();
    if (prevConfig === undefined) delete process.env.HOZO_CONFIG; else process.env.HOZO_CONFIG = prevConfig;
    if (prevKey === undefined) delete process.env.DEEPSEEK_API_KEY; else process.env.DEEPSEEK_API_KEY = prevKey;
    invalidateModelStatusCache();
  }
});

test('real DOM: held strip shows new and legacy held counts, reads legacy as read-only, and archive never creates needs-repair', { skip: domChrome ? false : 'Chrome/Edge not installed' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-ui-held-strip-'));
  const fp = join(dir, 'frame.md');
  writeFrame(fp, { goal: 'g', doneWhen: 'd', never: ['noise'] });
  const frame = loadFrame(fp);
  const ledger = new Ledger(join(dir, 'l.jsonl'));
  const newReq: AttentionRequest = { id: 'ui-held-new', source: 'test', summary: 'new held', class: 'decide', priority: 2 };
  assert.equal((await ingestRequest(newReq, frame, ledger, { modelReady: false })).kind, 'held');
  const legacyReq: AttentionRequest = { id: 'ui-held-legacy', source: 'test', summary: 'legacy held', class: 'outcome', priority: 1 };
  ledger.appendAll([
    { kind: 'request_received', at: '2026-12-10T00:00:00.000Z', request: legacyReq },
    { kind: 'allocation', at: '2026-12-10T00:00:00.000Z', allocation: { requestIds: ['ui-held-legacy'], disposition: 'accept', release: 'wait', execution: 'n/a', form: 'now', priority: 1, visibility: 'surfaced', mergedFrom: [], priorRefs: [], reason: ATTN_UNAVAILABLE_REASON, decidedAt: '2026-12-10T00:00:00.000Z' } },
  ]);
  const ui = await startUiServer({ port: 0, ledgerPath: ledger.filePath, framePath: fp, workspace: join(dir, 'ws'), token: 'held-strip-token' });
  try {
    await withRealDom(ui.url, async (ev) => {
      await domWait(ev, "!!document.getElementById('readinessStrip') && document.getElementById('readinessStrip').innerText.indexOf('已暂存 2 条源事件') >= 0", 'held strip counts', 15000);
      const strip = await ev("document.getElementById('readinessStrip').innerText");
      assert.match(strip, /待评估 1/);
      assert.match(strip, /旧版暂存 1（就绪后自动处理）/);
      assert.equal(await ev("!!document.getElementById('heldRelease')"), false, 'unevaluated new held cannot be released');
      assert.equal(await ev("!!document.getElementById('heldArchive')"), true, 'new held offers archive');
      await ev("window.confirm=function(){return true}; document.getElementById('heldArchive').click(); true");
      await domWait(ev, "document.getElementById('readinessStrip').innerText.indexOf('已暂存 1 条源事件') >= 0 && !document.getElementById('heldArchive')", 'held strip after archive', 10000);
      const after = await ev("document.getElementById('readinessStrip').innerText");
      assert.match(after, /旧版暂存 1（就绪后自动处理）/);
      assert.equal(after.includes('待评估'), false, 'legacy is not counted as pending evaluation');
    });
    const surface: any = await (await fetch(ui.url + 'api/status')).json();
    assert.equal(surface.held.legacy, 1);
    assert.equal(surface.held.newHeld, 0);
    assert.equal(surface.held.count, 1);
    assert.equal(surface.surface.groups.some((g: any) => g.items.some((i: any) => i.id === 'ui-held-new' || i.id === 'ui-held-legacy')), false, 'archived-new and read-only legacy items stay out of needs-repair and every surface bucket');
  } finally { await ui.close(); }
});

test('API: manual archive preview/confirm binds sessions, rejects stale hashes and blockers, and blocks later actions', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-ui-archive-api-'));
  const fp = join(dir, 'frame.md');
  writeFrame(fp, { goal: 'g', doneWhen: 'd', never: [] });
  const raw = readFileSync(fp, 'utf8');
  const fm = raw.match(/```yaml\n([\s\S]*?)\n```/);
  assert.ok(fm);
  const fdoc = parseDocument(fm![1]);
  fdoc.set('windows', [{ id: 'always', start: '00:00', end: '23:59', depth: 'deep', days: ['all'] }]);
  fdoc.set('quiet', []);
  writeFileSync(fp, raw.replace(fm![0], '```yaml\n' + fdoc.toString() + '```'));
  const ledger = new Ledger(join(dir, 'l.jsonl'));
  const addReq = (id: string, summary: string, sid?: string) => {
    const req: AttentionRequest = { id, source: 'dsh', summary, class: 'decide', priority: 2, receivedAt: '2026-12-16T00:00:00Z', ...(sid ? { sourceRef: { sessionId: sid } } : {}) };
    ledger.append({ kind: 'request_received', at: '2026-12-16T00:00:00Z', request: req });
    appendTestAllocation(ledger, req, { requestIds: [id], revision: 1, form: 'now', reason: 'judge now', decidedAt: '2026-12-16T00:00:01Z', windowId: 'always' });
    return req;
  };
  addReq('api-s1-a', 'API archive a', 'api-s1');
  addReq('api-s1-b', 'API archive b', 'api-s1');
  addReq('api-s2-a', 'API archive other session', 'api-s2');
  addReq('api-alone', 'API archive alone');
  addReq('api-blk-normal', 'API archive blocked normal', 'api-blk');
  const approval: AttentionRequest = { id: 'dsh:approval:api-blk', source: 'dsh', summary: 'API blocked approval', class: 'decide', priority: 2, kind: 'decision', receivedAt: '2026-12-16T00:00:00Z', provenance: 'agent_request', noMerge: true, sourceRef: { approvalRequestId: 'api-blk', sessionId: 'api-blk' } };
  ledger.append({ kind: 'request_received', at: '2026-12-16T00:00:00Z', request: approval });
  const legacyHeld: AttentionRequest = { id: 'api-legacy-held', source: 'dsh', summary: 'API archive legacy held', class: 'outcome', priority: 1, receivedAt: '2026-12-10T00:00:00Z', sourceRef: { sessionId: 'api-s1' } };
  ledger.append({ kind: 'request_received', at: '2026-12-10T00:00:00Z', request: legacyHeld });
  ledger.append({ kind: 'allocation', at: '2026-12-10T00:00:00Z', allocation: { requestIds: ['api-legacy-held'], disposition: 'accept', release: 'wait', execution: 'n/a', form: 'now', priority: 1, visibility: 'surfaced', mergedFrom: [], priorRefs: [], reason: ATTN_UNAVAILABLE_REASON, decidedAt: '2026-12-10T00:00:00Z' } });
  const ui = await startUiServer({ port: 0, ledgerPath: ledger.filePath, framePath: fp, workspace: join(dir, 'ws'), token: 'archive-api-token' });
  const headers = { 'content-type': 'application/json', 'x-hozo-token': 'archive-api-token' };
  const post = (path: string, body: unknown) => fetch(ui.url + path.replace(/^\//, ''), { method: 'POST', headers, body: JSON.stringify(body) });
  try {
    const notFound = await post('/api/archive', { requestId: 'no-such-request' });
    assert.equal(notFound.status, 404);
    assert.equal((await notFound.json() as any).code, 'archive_request_not_found');
    const pRes = await post('/api/archive', { requestId: 'api-s1-a' });
    assert.equal(pRes.status, 200);
    const preview: any = await pRes.json();
    assert.equal(preview.preview, true);
    assert.equal(preview.scope, 'source_session');
    assert.equal(preview.source, 'dsh');
    assert.equal(preview.sessionId, 'api-s1');
    assert.deepEqual(preview.requestIds, ['api-s1-a', 'api-s1-b']);
    assert.equal(preview.count, 2);
    assert.equal(preview.requestIds.includes('api-legacy-held'), false, 'session sweep excludes legacy read-only held');
    assert.deepEqual(preview.blockers, []);
    const readonlyHeldPreview = await post('/api/archive', { requestId: 'api-legacy-held' });
    assert.equal(readonlyHeldPreview.status, 409);
    assert.equal((await readonlyHeldPreview.json() as any).code, 'archive_readonly_held');
    const noHash = await post('/api/archive', { requestId: 'api-s1-a', confirm: true });
    assert.equal(noHash.status, 409);
    assert.equal((await noHash.json() as any).code, 'archive_selection_changed');
    const stale = await post('/api/archive', { requestId: 'api-s1-a', confirm: true, selectionHash: 'stale' });
    assert.equal(stale.status, 409);
    assert.equal((await stale.json() as any).code, 'archive_selection_changed');
    const cRes = await post('/api/archive', { requestId: 'api-s1-a', confirm: true, selectionHash: preview.selectionHash });
    assert.equal(cRes.status, 200);
    const confirmed: any = await cRes.json();
    assert.equal(confirmed.ok, true);
    assert.equal(confirmed.archived, true);
    assert.equal(confirmed.count, 2);
    const archivedEvent: any = ledger.all().filter((e: any) => e.kind === 'archive').at(-1);
    assert.equal(archivedEvent.scope, 'source_session');
    assert.equal(archivedEvent.actor, 'user');
    assert.deepEqual(archivedEvent.requestIds, ['api-s1-a', 'api-s1-b']);
    const again = await post('/api/archive', { requestId: 'api-s1-a' });
    assert.equal(again.status, 200);
    assert.equal((await again.json() as any).alreadyArchived, true);
    const beforeLen = ledger.all().length;
    for (const [path, body] of [
      ['/api/pull-now', { id: 'api-s1-a' }],
      ['/api/resurface', { id: 'api-s1-a' }],
      ['/api/defer', { id: 'api-s1-a' }],
      ['/api/ignore', { id: 'api-s1-a' }],
      ['/api/unpull', { id: 'api-s1-a' }],
      ['/api/act', { id: 'api-s1-a', form: 'now' }],
      ['/api/disclose', { id: 'api-s1-a', level: 'summary' }],
      ['/api/execute', { id: 'api-s1-a' }],
      ['/api/resolution', { requestId: 'api-s1-a', verb: 'allow_once' }],
      ['/api/dsh/reply', { requestId: 'api-s1-a', text: 'hello' }],
      ['/api/claude/reply', { requestId: 'api-s1-a', text: 'hello' }],
      ['/api/autonomy/quick-grant', { capability: 'dsh.approval', toolName: 'bash', requestId: 'api-s1-a' }],
    ] as Array<[string, any]>) {
      const r = await post(path, body);
      assert.equal(r.status, 409, path + ' refuses archived item');
      assert.equal((await r.json() as any).code, 'archived', path + ' returns archived code');
    }
    assert.equal(ledger.all().length, beforeLen, 'archived mutations append nothing');
    const arrivals = await post('/api/window-arrivals', {});
    assert.equal(arrivals.status, 200);
    assert.equal(ledger.all().some((e: any) => (e.kind === 'delivery' || e.kind === 'surfaced') && e.requestId === 'api-s1-a'), false, 'window arrivals never deliver archived requests');
    const status: any = await (await fetch(ui.url + 'api/status')).json();
    const visible = status.surface.groups.flatMap((g: any) => g.items.map((i: any) => i.id));
    assert.equal(visible.includes('api-s1-a'), false);
    assert.equal(visible.includes('api-s1-b'), false);
    assert.ok(visible.includes('api-s2-a'));
    assert.ok(visible.includes('api-alone'));
    assert.equal(status.surface.counts.totalRequests, 4, 'archived session removed from visible counts (other session, alone, blocked normal + approval = 4)');
    assert.equal(status.held.legacy, 1, 'legacy held row survives the session archive as read-only held');
    const obs: any = await (await fetch(ui.url + 'api/observability?range=all', { headers: { 'x-hozo-token': 'archive-api-token' } })).json();
    const obsRow = obs.requests.items.find((r: any) => r.id === 'api-s1-a');
    assert.ok(obsRow && obsRow.archived, 'archive remains traceable in observability');
    assert.equal(obsRow.archived.scope, 'source_session');
    const alone = await post('/api/archive', { requestId: 'api-alone' });
    const alonePreview: any = await alone.json();
    assert.equal(alonePreview.scope, 'request');
    assert.equal(alonePreview.count, 1);
    const blockedPreviewRes = await post('/api/archive', { requestId: 'api-blk-normal' });
    assert.equal(blockedPreviewRes.status, 200);
    const blockedPreview: any = await blockedPreviewRes.json();
    assert.equal(blockedPreview.scope, 'source_session');
    assert.equal(blockedPreview.count, 2);
    assert.deepEqual(blockedPreview.blockers.map((b: any) => b.kind), ['pending_approval']);
    const blockedConfirm = await post('/api/archive', { requestId: 'api-blk-normal', confirm: true, selectionHash: blockedPreview.selectionHash });
    assert.equal(blockedConfirm.status, 409);
    const blockedBody: any = await blockedConfirm.json();
    assert.equal(blockedBody.code, 'archive_blocked');
    assert.deepEqual(blockedBody.blockers.map((b: any) => b.kind), ['pending_approval']);
    assert.equal(ledger.all().some((e: any) => e.kind === 'archive' && e.requestIds.includes('api-blk-normal')), false);
    ledger.append({ kind: 'resolution', at: '2026-12-16T00:10:00Z', resolution: { id: 'res-api-blk', requestId: approval.id, verb: 'allow_once', by: 'user', capability: 'dsh.approval', status: 'succeeded', attempt: 1, idempotencyKey: 'api-blk-1', at: '2026-12-16T00:10:00Z', reachedAt: '2026-12-16T00:10:00Z', settledAt: '2026-12-16T00:10:01Z', receipt: { at: '2026-12-16T00:10:01Z', source: 'dsh', outcome: 'allowed-once' } } as any });
    const afterResolve = await post('/api/archive', { requestId: 'api-blk-normal' });
    const afterResolvePreview: any = await afterResolve.json();
    assert.deepEqual(afterResolvePreview.blockers, []);
    const okResolve = await post('/api/archive', { requestId: 'api-blk-normal', confirm: true, selectionHash: afterResolvePreview.selectionHash });
    assert.equal(okResolve.status, 200);
    assert.equal((await okResolve.json() as any).count, 2);
    // Funnel/summarize counts are current counts: archiving a no-attention record removes it everywhere.
    const beforeNa: any = await (await fetch(ui.url + 'api/status')).json();
    const naReq: AttentionRequest = { id: 'api-na', source: 'dsh', summary: 'API archive no attention', class: 'outcome', kind: 'status', priority: 1, receivedAt: '2026-12-16T00:00:00Z' };
    ledger.append({ kind: 'request_received', at: '2026-12-16T00:00:00Z', request: naReq });
    appendTestAllocation(ledger, naReq, { requestIds: ['api-na'], revision: 1, form: 'batch', disposition: 'accept', visibility: 'absorbed', reason: 'low-risk outcome: local record', autonomy: { level: 2, capability: 'low_risk_decide', allowed: true }, decidedAt: '2026-12-16T00:00:01Z', windowId: 'always' });
    const withNa: any = await (await fetch(ui.url + 'api/status')).json();
    assert.equal(withNa.funnel.absorbed, 1);
    assert.equal(withNa.funnel.received, beforeNa.funnel.received + 1);
    const naPreviewRes = await post('/api/archive', { requestId: 'api-na' });
    const naPreview: any = await naPreviewRes.json();
    assert.equal(naPreview.scope, 'request');
    assert.equal(naPreview.count, 1);
    const naConfirm = await post('/api/archive', { requestId: 'api-na', confirm: true, selectionHash: naPreview.selectionHash });
    assert.equal(naConfirm.status, 200);
    const afterNa: any = await (await fetch(ui.url + 'api/status')).json();
    assert.equal(afterNa.funnel.absorbed, 0, 'archived no-attention leaves absorbed funnel count');
    assert.equal(afterNa.funnel.received, beforeNa.funnel.received, 'archived request leaves received funnel count');
    assert.equal(afterNa.surface.counts.totalRequests, 2, 'archived no-attention leaves surface counts');
    assert.equal(afterNa.recent.some((r: any) => String(r.summary ?? '').includes('API archive a') || String(r.summary ?? '').includes('API archive no attention')), false, 'Recent activity panel excludes archived request records');
    const digestAfter: any = await (await fetch(ui.url + 'api/digest')).json();
    assert.equal(digestAfter.pending, 2, 'archived request leaves summarize pending (two remaining accept/now requests)');
  } finally { await ui.close(); }
});

test('real DOM: manual archive previews session scope, confirms, removes the whole session, and surfaces blockers', { skip: domChrome ? false : 'Chrome/Edge not installed' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-ui-archive-dom-'));
  const fp = join(dir, 'frame.md');
  writeFrame(fp, { goal: 'g', doneWhen: 'd', never: [] });
  const raw = readFileSync(fp, 'utf8');
  const fm = raw.match(/```yaml\n([\s\S]*?)\n```/);
  assert.ok(fm);
  const fdoc = parseDocument(fm![1]);
  fdoc.set('windows', [{ id: 'always', start: '00:00', end: '23:59', depth: 'deep', days: ['all'] }]);
  fdoc.set('quiet', []);
  writeFileSync(fp, raw.replace(fm![0], '```yaml\n' + fdoc.toString() + '```'));
  const ledger = new Ledger(join(dir, 'l.jsonl'));
  const addReq = (id: string, summary: string, sid?: string) => {
    const req: AttentionRequest = { id, source: 'dsh', summary, class: 'decide', priority: 2, receivedAt: '2026-12-16T00:00:00Z', ...(sid ? { sourceRef: { sessionId: sid } } : {}) };
    ledger.append({ kind: 'request_received', at: '2026-12-16T00:00:00Z', request: req });
    appendTestAllocation(ledger, req, { requestIds: [id], revision: 1, form: 'now', reason: 'judge now', decidedAt: '2026-12-16T00:00:01Z', windowId: 'always' });
  };
  addReq('dom-a', 'DOM session item A', 'dom-s1');
  addReq('dom-b', 'DOM session item B', 'dom-s1');
  addReq('dom-other', 'DOM other session item', 'dom-s2');
  addReq('dom-alone', 'DOM lone item');
  addReq('dom-blk-normal', 'DOM blocked item', 'dom-blk-s');
  const approval: AttentionRequest = { id: 'dsh:approval:dom-blk', source: 'dsh', summary: 'DOM blocked approval', class: 'decide', priority: 2, kind: 'decision', receivedAt: '2026-12-16T00:00:00Z', provenance: 'agent_request', noMerge: true, sourceRef: { approvalRequestId: 'dom-blk', sessionId: 'dom-blk-s' } };
  ledger.append({ kind: 'request_received', at: '2026-12-16T00:00:00Z', request: approval });
  const ui = await startUiServer({ port: 0, ledgerPath: ledger.filePath, framePath: fp, workspace: join(dir, 'ws'), token: 'archive-dom-token' });
  try {
    await withRealDom(ui.url, async (ev) => {
      await domWait(ev, "!!document.getElementById('updated') && window.__hozoLoadBusy === false", 'initial archive DOM render', 15000);
      await ev("window.__archMsg='';window.__confirms=0;window.confirm=function(m){window.__archMsg=m;window.__confirms++;return true};true");
      const btnA = await ev("!!document.querySelector('[data-archive=\"dom-a\"]')");
      assert.equal(btnA, true, 'focus card offers an archive button');
      await ev("document.querySelector('[data-archive=\"dom-a\"]').click(); true");
      await domWait(ev, "window.__confirms === 1 && document.getElementById('notice').textContent.indexOf('已归档 2 条') >= 0 && document.getElementById('todayList').innerText.indexOf('DOM session item A') < 0 && document.getElementById('todayList').innerText.indexOf('DOM session item B') < 0", 'session archive removed both requests', 15000);
      const firstMsg = await ev("window.__archMsg");
      assert.match(firstMsg, /来源会话/);
      assert.match(firstMsg, /2 条相关记录/);
      assert.match(firstMsg, /账本、搜索和审计仍保留/);
      const afterFirst = await ev("({ today: document.getElementById('todayList').innerText, confirms: window.__confirms })");
      assert.match(afterFirst.today, /DOM other session item/);
      assert.match(afterFirst.today, /DOM lone item/);
      assert.equal(afterFirst.confirms, 1);
      await ev("window.__archMsg=''; document.querySelector('[data-archive=\"dom-alone\"]').click(); true");
      await domWait(ev, "window.__confirms === 2 && document.getElementById('notice').textContent.indexOf('已归档 1 条') >= 0 && document.getElementById('todayList').innerText.indexOf('DOM lone item') < 0", 'request-level archive removed alone', 15000);
      const secondMsg = await ev("window.__archMsg");
      assert.match(secondMsg, /归档这条请求/);
      assert.equal(/来源会话/.test(secondMsg), false);
      await ev("window.__archMsg=''; document.querySelector('[data-archive=\"dom-blk-normal\"]').click(); true");
      await domWait(ev, "document.getElementById('notice').textContent.indexOf('本次没有归档任何记录') >= 0", 'blocked archive shows blocker notice', 15000);
      const blocked = await ev("({ notice: document.getElementById('notice').textContent, confirms: window.__confirms, msg: window.__archMsg, today: document.getElementById('todayList').innerText })");
      assert.match(blocked.notice, /来源审批未决/);
      assert.equal(blocked.confirms, 2, 'blocked preview never reaches the confirm prompt');
      assert.equal(blocked.msg, '');
      assert.match(blocked.today, /DOM blocked item/);
      const enBtn = await ev("document.querySelector('[data-archive=\"dom-other\"]').textContent");
      assert.equal(enBtn, '归档…');
    });
    const status: any = await (await fetch(ui.url + 'api/status')).json();
    const ids = status.surface.groups.flatMap((g: any) => g.items.map((i: any) => i.id));
    for (const id of ['dom-a', 'dom-b', 'dom-alone']) assert.equal(ids.includes(id), false, id + ' archived');
    assert.ok(ids.includes('dom-other'));
    assert.ok(ids.includes('dom-blk-normal'));
    const events: any[] = ledger.all().filter((e: any) => e.kind === 'archive');
    assert.equal(events.length, 2);
    assert.deepEqual(events[0].requestIds, ['dom-a', 'dom-b']);
    assert.equal(events[0].scope, 'source_session');
    assert.deepEqual(events[1].requestIds, ['dom-alone']);
    assert.equal(events[1].scope, 'request');
  } finally { await ui.close(); }
});

test('real DOM: M10 grounds, paths and urgency evidence render on the card; M10 returns are labelled as returned not acted', { skip: domChrome ? false : 'Chrome/Edge not installed' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-ui-m10-copy-'));
  const fp = join(dir, 'frame.md');
  writeFrame(fp, { goal: 'g', doneWhen: 'd', never: [] });
  const raw = readFileSync(fp, 'utf8');
  const fm = raw.match(/```yaml\n([\s\S]*?)\n```/);
  assert.ok(fm);
  const fdoc = parseDocument(fm![1]);
  fdoc.set('windows', [{ id: 'always', start: '00:00', end: '23:59', depth: 'deep', days: ['all'] }]);
  fdoc.set('quiet', []);
  writeFileSync(fp, raw.replace(fm![0], '```yaml\n' + fdoc.toString() + '```'));
  const ledger = new Ledger(join(dir, 'l.jsonl'));
  const m10Req: AttentionRequest = { id: 'dom-m10', source: 'test', summary: 'DOM M10 decision', class: 'decide', priority: 2, receivedAt: '2026-12-16T00:00:00Z' };
  ledger.append({ kind: 'request_received', at: '2026-12-16T00:00:00Z', request: m10Req });
  appendTestAllocation(ledger, m10Req, {
    requestIds: ['dom-m10'], revision: 1, form: 'now', visibility: 'surfaced', reason: 'judge now', decidedAt: '2026-12-16T00:00:01Z', windowId: 'always',
    urgentBasis: ['生产支付中断每分钟造成损失'],
    decision: {
      intent: 'decision', m10Mode: 'value_tradeoff', requiresUserChoice: true,
      assessment: {
        sufficiency: 'value_tradeoff',
        grounds: { analyzed: ['方案 A 成本'], impacts: ['延迟上升 20%'], missing: ['用户对延迟的偏好'] },
        paths: [
          { label: '方案 A', impact: '低延迟高成本', grounds: ['压测数据'], recommended: true },
          { label: '方案 B', impact: '低成本高延迟', grounds: ['预算表'] },
        ],
        recommendation: '若延迟优先则选 A',
        rationale: '存在两条合理路径，交给用户选择',
        round: 1, gathered: ['历史压测数据'],
      },
    },
  });
  const retReq: AttentionRequest = { id: 'dom-m10-ret', source: 'claude', summary: 'DOM M10 return', class: 'decide', priority: 2, receivedAt: '2026-12-16T00:00:00Z' };
  ledger.append({ kind: 'request_received', at: '2026-12-16T00:00:00Z', request: retReq });
  appendTestAllocation(ledger, retReq, { requestIds: ['dom-m10-ret'], revision: 1, form: 'defer', visibility: 'absorbed', reason: 'm10: source analysis required', decidedAt: '2026-12-16T00:00:01Z' });
  ledger.append({ kind: 'resolution', at: '2026-12-16T00:00:05Z', resolution: { id: 'res-m10-ret', requestId: 'dom-m10-ret', verb: 'reject', by: 'a_attn', capability: 'claude.permission', status: 'succeeded', attempt: 1, idempotencyKey: 'res-m10-ret', at: '2026-12-16T00:00:02Z', settledAt: '2026-12-16T00:00:05Z', receipt: { at: '2026-12-16T00:00:05Z', source: 'claude', outcome: 'rejected', detail: 'claude hook deny with M10 feedback' }, authorization: { level: 2, capability: 'm10.source_return', allowed: true }, m10Feedback: { channel: 'claude.permission_deny_message', textSha256: 'abc', state: 'delivered', at: '2026-12-16T00:00:05Z' } } as any });
  const ui = await startUiServer({ port: 0, ledgerPath: ledger.filePath, framePath: fp, workspace: join(dir, 'ws'), token: 'm10-copy-token' });
  try {
    const status: any = await (await fetch(ui.url + 'api/status')).json();
    const items = status.surface.groups.flatMap((g: any) => g.items);
    const m10Item = items.find((i: any) => i.id === 'dom-m10');
    assert.ok(m10Item, 'M10 item is on the surface');
    assert.equal(m10Item.m10.sufficiency, 'value_tradeoff');
    assert.equal(m10Item.m10.paths.length, 2);
    assert.deepEqual(m10Item.urgentBasis, ['生产支付中断每分钟造成损失']);
    const retItem = items.find((i: any) => i.id === 'dom-m10-ret');
    assert.ok(retItem, 'returned M10 request is handled');
    assert.equal(retItem.resultLabel, '已打回');
    assert.match(String(retItem.hozoHandle), /M10 依据不足/);
    await withRealDom(ui.url, async (ev) => {
      await domWait(ev, "!!document.getElementById('updated') && window.__hozoLoadBusy === false && document.getElementById('todayList').innerText.indexOf('判断说明') >= 0", 'M10 card render', 15000);
      const text = await ev("document.getElementById('todayList').innerText");
      assert.match(text, /还需要补充/);
      assert.match(text, /用户对延迟的偏好/);
      assert.match(text, /方案 1：方案 A[\s\S]*低延迟高成本[\s\S]*依据：压测数据/);
      assert.match(text, /方案 2：方案 B[\s\S]*低成本高延迟[\s\S]*依据：预算表/);
      assert.match(text, /建议（由你决定）/);
      assert.match(text, /若延迟优先则选 A/);
      assert.match(text, /判断说明：[\s\S]*存在两条合理路径/);
      assert.match(text, /紧急依据：生产支付中断每分钟造成损失/);
      assert.equal(/M10 缺失依据|M10 推荐|M10 依据|路径 1|路径 2/.test(text), false, 'internal wording is not shown on the card: ' + text.slice(0, 500));
    });
  } finally { await ui.close(); }
});

test('real DOM: held strip is hidden once A_attn is ready; new and legacy held items stay out of the surface', { skip: domChrome ? false : 'Chrome/Edge not installed' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-ui-held-ready-'));
  const fp = join(dir, 'frame.md');
  writeFrame(fp, { goal: 'g', doneWhen: 'd', never: [] });
  const frame = loadFrame(fp);
  const ledger = new Ledger(join(dir, 'l.jsonl'));
  const newReq: AttentionRequest = { id: 'ui-held-ready-new', source: 'test', summary: 'new held ready', class: 'decide', priority: 2 };
  assert.equal((await ingestRequest(newReq, frame, ledger, { modelReady: false })).kind, 'held');
  const legacyReq: AttentionRequest = { id: 'ui-held-ready-legacy', source: 'test', summary: 'legacy held ready', class: 'outcome', priority: 1 };
  const failedReq: AttentionRequest = { id: 'ui-held-ready-failed', source: 'test', summary: 'held advance failed', class: 'decide', priority: 2 };
  ledger.appendAll([
    { kind: 'request_received', at: '2026-12-10T00:00:00.000Z', request: failedReq },
    { kind: 'held', at: '2026-12-10T00:00:01.000Z', requestId: 'ui-held-ready-failed', reason: 'model_unavailable' },
    { kind: 'held_transition', at: '2026-12-10T00:00:02.000Z', requestId: 'ui-held-ready-failed', from: 'held', outcome: 'needs_repair', by: 'a_hozo', reason: 'evaluation failed: judge network down' },
    { kind: 'request_received', at: '2026-12-10T00:00:00.000Z', request: legacyReq },
    { kind: 'allocation', at: '2026-12-10T00:00:00.000Z', allocation: { requestIds: ['ui-held-ready-legacy'], disposition: 'accept', release: 'wait', execution: 'n/a', form: 'now', priority: 1, visibility: 'surfaced', mergedFrom: [], priorRefs: [], reason: ATTN_UNAVAILABLE_REASON, decidedAt: '2026-12-10T00:00:00.000Z' } },
  ]);
  const cfg = join(dir, 'ready.json');
  writeFileSync(cfg, JSON.stringify({ model: { provider: 'deepseek', name: 'deepseek-flash', apiKey: 'sk-test-ready' } }));
  const prevConfig = process.env.HOZO_CONFIG;
  process.env.HOZO_CONFIG = cfg;
  invalidateModelStatusCache();
  const ui = await startUiServer({ port: 0, ledgerPath: ledger.filePath, framePath: fp, workspace: join(dir, 'ws'), token: 'held-ready-token' });
  try {
    const status: any = await (await fetch(ui.url + 'api/status')).json();
    assert.equal(status.modelReadiness.ready, true);
    assert.equal(status.held.count, 2);
    assert.equal(status.held.newHeld, 1);
    assert.equal(status.held.legacy, 1);
    await withRealDom(ui.url, async (ev) => {
      await domWait(ev, "!!document.getElementById('updated') && window.__hozoLoadBusy === false && !!document.getElementById('readinessStrip')", 'ready UI render', 15000);
      const strip = await ev("document.getElementById('readinessStrip').innerText");
      assert.equal(/已暂存/.test(strip), false, 'ready Hozo never shows the held strip: ' + strip);
      assert.equal(await ev("!!document.getElementById('heldRelease') || !!document.getElementById('heldArchive')"), false, 'no held actions when ready');
      await domWait(ev, "document.getElementById('anomalyList').innerText.indexOf('暂存记录未能自动处理（待修复）') >= 0", 'held needs-repair anomaly visible', 10000);
      const anomaly = await ev("document.getElementById('anomalyList').innerText");
      assert.match(anomaly, /held advance failed/);
      assert.match(anomaly, /暂存记录未能自动处理（待修复）/);
    });
    const ids = status.surface.groups.flatMap((g: any) => g.items.map((i: any) => i.id));
    assert.equal(ids.includes('ui-held-ready-new') || ids.includes('ui-held-ready-legacy'), false, 'held/legacy items are not on the attention surface');
    assert.ok(ids.includes('ui-held-ready-failed'), 'a held item that could not be advanced is a visible anomaly record');
    const failedItem = status.surface.groups.flatMap((g: any) => g.items).find((i: any) => i.id === 'ui-held-ready-failed');
    assert.equal(failedItem.bucket, 'needsRepair');
    assert.equal(failedItem.repairReason, 'held-needs-repair');
  } finally {
    await ui.close();
    if (prevConfig === undefined) delete process.env.HOZO_CONFIG; else process.env.HOZO_CONFIG = prevConfig;
    invalidateModelStatusCache();
  }
});

test('real DOM: blocked held shows why, archives from the ready UI, and releases manually after the Frame is restored', { skip: domChrome ? false : 'Chrome/Edge not installed' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-ui-held-frameref-'));
  const previousConfig = process.env.HOZO_CONFIG;
  const cfg = join(dir, 'ready.json');
  writeFileSync(cfg, JSON.stringify({ model: { provider: 'deepseek', name: 'deepseek-flash', apiKey: 'sk-test-held-frameref' } }));
  process.env.HOZO_CONFIG = cfg;
  invalidateModelStatusCache();
  const fp = join(dir, 'frame.md');
  writeFrame(fp, { goal: 'g', doneWhen: 'd', never: ['noise'] });
  writeFileSync(fp, updateFrameContent(readFileSync(fp, 'utf8'), { windows: [{ id: 'all', start: '00:00', end: '23:59', depth: 'deep', days: ['all'] }] }), 'utf8');
  const frame = loadFrame(fp);
  const ledger = new Ledger(join(dir, 'l.jsonl'));
  const at = '2026-12-16T00:00:00.000Z';
  const judgeSnapshot = { class: 'decide' as const, priority: 2, kind: 'decision' as const, v: { disagreement: .6, monitor: .3, option: .2, risk: .3 }, form: 'now' as const, rationale: 'needs decision' };
  let judgeCalls = 0;
  const evaluateOne = async () => {
    const res = await evaluateHeldRequests({ ledger, frame, now: new Date('2026-12-16T10:00:00.000Z'), readyNow: () => true, judgeFn: async () => { judgeCalls++; return judgeSnapshot; } });
    assert.equal(res.evaluated, 1);
  };
  const addHeld = (id: string, summary: string) => {
    const request: AttentionRequest = { id, source: 'test', summary, class: 'decide', priority: 2 };
    ledger.appendAll([
      { kind: 'request_received', at, request },
      { kind: 'held', at: '2026-12-16T00:00:01.000Z', requestId: id, reason: 'model_unavailable' },
    ]);
    return request;
  };
  const req: AttentionRequest = { id: 'ui-held-frameref', source: 'test', summary: 'Frame-bound held preview', class: 'decide', priority: 2 };
  addHeld(req.id, req.summary);
  await evaluateOne();
  const missingReq = addHeld('ui-held-frameref-missing', 'Missing FrameRef preview');
  ledger.appendAll([
    { kind: 'judge', at: '2026-12-16T00:00:02.000Z', requestId: missingReq.id, judged: judgeSnapshot },
    { kind: 'held_eval', at: '2026-12-16T00:00:02.000Z', requestId: missingReq.id, allocation: { requestIds: [missingReq.id], disposition: 'accept', release: 'wait', execution: 'n/a', form: 'now', priority: 2, visibility: 'surfaced', mergedFrom: [], priorRefs: [], reason: 'stored preview without FrameRefs', decidedAt: at } },
  ]);
  const oldText = readFileSync(fp, 'utf8');
  writeFileSync(fp, updateFrameContent(oldText, { never: ['noise', 'changed-boundary'] }), 'utf8');
  const ui = await startUiServer({ port: 0, ledgerPath: ledger.filePath, framePath: fp, workspace: join(dir, 'ws'), token: 'held-frameref-token' });
  const headers = { 'content-type': 'application/json', 'x-hozo-token': 'held-frameref-token' };
  try {
    const status: any = await (await fetch(ui.url + 'api/status')).json();
    assert.equal(status.modelReadiness.ready, true);
    assert.equal(status.held.releaseBlocked, 2);
    assert.deepEqual(status.held.releaseBlockedReasons, { frame_changed: 1, frame_ref_missing: 1, frame_ref_inconsistent: 0 });
    assert.equal(status.held.items.find((i: any) => i.id === req.id).releaseBlockedReason, 'frame_changed');
    assert.equal(status.held.items.find((i: any) => i.id === missingReq.id).releaseBlockedReason, 'frame_ref_missing');
    await withRealDom(ui.url, async (ev) => {
      await domWait(ev, "!!document.getElementById('readinessStrip') && window.__hozoLoadBusy === false && document.getElementById('readinessStrip').innerText.indexOf('Frame 或生效策略已变更') >= 0 && document.getElementById('readinessStrip').innerText.indexOf('缺少可验证的 Frame 引用') >= 0", 'blocked held reasons visible', 15000);
      const strip = await ev("document.getElementById('readinessStrip').innerText");
      assert.match(strip, /评估时的 Frame 或生效策略已变更/);
      assert.match(strip, /不会按新 Frame 自动释放或重判/);
      assert.equal(strip.split('切回原 Frame 后可手动释放').length - 1, 1, 'only the recoverable Frame-change message promises manual release after restore');
      assert.match(strip, /缺少可验证的 Frame 引用或引用不一致，无法绑定到任何原 Frame/);
      assert.match(strip, /这些项只能归档/);
      assert.equal(await ev("!!document.getElementById('heldRelease')"), false, 'blocked items do not offer a useless release button');
      assert.equal(await ev("!!document.getElementById('heldArchive')"), true, 'blocked items can still be archived');
      assert.equal((await ev("document.getElementById('brief').innerText")).includes('Frame-bound held preview'), false, 'held remains off the attention surface');

      const beforeBlockedApi = ledger.all().length;
      const blocked = await fetch(ui.url + 'api/held/release', { method: 'POST', headers, body: '{}' });
      assert.equal(blocked.status, 200);
      const blockedBody: any = await blocked.json();
      assert.equal(blockedBody.released, 0);
      assert.equal(blockedBody.blocked, 2);
      assert.equal(ledger.all().length, beforeBlockedApi, 'blocked API release writes nothing');

      await ev("window.confirm=function(){return true}; document.getElementById('heldArchive').click(); true");
      await domWait(ev, "!document.getElementById('heldArchive') && !document.getElementById('heldRelease') && window.__hozoLoadBusy === false", 'blocked held archived from the ready UI', 15000);
      let events = ledger.all();
      assert.ok(events.some(e => e.kind === 'archive' && e.requestIds.includes(req.id)), 'the blocked item was archived through the real UI flow');
      assert.ok(events.some(e => e.kind === 'archive' && e.requestIds.includes(missingReq.id)), 'the permanently unreleasable item was archived too');
      assert.equal(events.some(e => e.kind === 'allocation' && e.allocation.requestIds.includes(req.id)), false, 'archiving never releases an allocation');
      let afterArchive: any = await (await fetch(ui.url + 'api/status')).json();
      assert.equal(afterArchive.held.newHeld, 0);
      assert.equal(afterArchive.held.releaseBlocked, 0);

      const second = addHeld('ui-held-frameref-restore', 'Manual release after restore');
      await evaluateOne();
      const beforeRestore: any = await (await fetch(ui.url + 'api/status')).json();
      assert.equal(beforeRestore.held.newHeld, 1, 'the newly evaluated item is still held before the Frame is restored');
      assert.equal(beforeRestore.held.releaseBlocked, 1, 'the same item is blocked by the changed Frame');
      assert.equal(beforeRestore.held.releaseBlockedReasons.frame_changed, 1);
      writeFileSync(fp, oldText, 'utf8');
      await ev('load(true); true');
      await domWait(ev, "!!document.getElementById('heldRelease') && !!document.getElementById('heldArchive') && document.getElementById('readinessStrip').innerText.indexOf('Hozo 已评估 1') >= 0", 'manual release controls appear after restoring the original Frame', 15000);
      const restoredStrip = await ev("document.getElementById('readinessStrip').innerText");
      assert.equal(restoredStrip.includes('暂存未释放'), false, 'no blocked warning for the matching restored Frame');
      await ev("document.getElementById('heldRelease').click(); true");
      await domWait(ev, "!document.getElementById('heldRelease') && !document.getElementById('heldArchive') && window.__hozoLoadBusy === false", 'manual release removes the held item', 15000);
      events = ledger.all();
      assert.equal(events.some(e => e.kind === 'held_release' && e.requestId === second.id), true, 'the manual release was accepted by the real API');
      const allocations = events.filter((e): e is any => e.kind === 'allocation' && e.allocation.requestIds.includes(second.id));
      assert.equal(allocations.length, 1);
      const preparedEvents = events.filter((e): e is any => e.kind === 'prepared' && e.requestId === second.id);
      assert.ok(preparedEvents.length > 0, 'release writes prepared under the restored Frame');
      for (const preparedEvent of preparedEvents) assert.deepEqual(preparedEvent.frameRef, frameReference(frame));
      assert.equal(judgeCalls, 2, 'manual release reused the stored Judge and did not re-judge');
      const done: any = await (await fetch(ui.url + 'api/status')).json();
      assert.equal(done.held.newHeld, 0);
      assert.equal(done.held.releaseBlocked, 0);
      assert.equal(done.held.items.some((i: any) => i.id === second.id), false);
    });
  } finally {
    await ui.close();
    if (previousConfig === undefined) delete process.env.HOZO_CONFIG; else process.env.HOZO_CONFIG = previousConfig;
    invalidateModelStatusCache();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Frame settings shows every goal read-only and keeps G1-G3 when the primary goal is edited', { skip: findChromeExecutable() ? false : 'Chrome/Edge not installed' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-goals-ui-'));
  const previousAttention = process.env.HOZO_ATTENTION_DIR;
  const previousConfig = process.env.HOZO_CONFIG;
  process.env.HOZO_ATTENTION_DIR = dir;
  const fixtureConfig = join(dir, 'hozo.config.json');
  writeFileSync(fixtureConfig, JSON.stringify({ version: '1.0', model: { provider: 'deepseek', name: 'deepseek-flash', apiKey: '' } }));
  process.env.HOZO_CONFIG = fixtureConfig;
  const fp = join(dir, 'frame.md');
  writeFrame(fp, { goal: '主目标', doneWhen: '主判据', never: ['noise'] });
  const raw = readFileSync(fp, 'utf8');
  const fm = raw.match(/```yaml\n([\s\S]*?)\n```/);
  assert.ok(fm);
  const doc = parseDocument(fm![1]);
  doc.set('goal', [
    { id: 'g0', text: '主目标', doneWhen: '主判据', weight: 0.4, resources: { repo: '.', paths: ['goal-0.ts'] } },
    { id: 'g1', text: '保留“当前窗”原样', doneWhen: 'G1 判据', weight: 0.35, resources: { repo: '.', paths: ['goal-1.ts'] } },
    { id: 'g2', text: '已授权', doneWhen: '已授权', weight: 0.25, resources: { repo: '.', paths: ['goal-2.ts'] } },
    { id: 'g3', text: 'G3 文本', doneWhen: 'G3 完整判据', weight: 0.25, resources: { repo: '.', paths: ['goal-3.ts'] } },
  ]);
  writeFileSync(fp, raw.replace(fm![0], '```yaml\n' + doc.toString() + '```'));
  const ledger = new Ledger(join(dir, 'l.jsonl'));
  const ui = await startUiServer({ port: 0, ledgerPath: ledger.filePath, framePath: fp, workspace: join(dir, 'ws'), token: 'goals-ui-token' });
  try {
    const status = await (await fetch(ui.url + 'api/status')).json() as any;
    assert.deepEqual(status.frame.goals.map((g: any) => g.id), ['g0', 'g1', 'g2', 'g3'], 'status exposes all goals');
    assert.deepEqual(status.frame.goals[3], { id: 'g3', text: 'G3 文本', doneWhen: 'G3 完整判据' });
    assert.equal(status.frame.goalText, '主目标', 'primary goal remains the first goal');
    await withRealDom(ui.url, async (ev) => {
      await domWait(ev, "document.readyState === 'complete' && !!document.getElementById('frameGoal')", 'frame settings ready', 15000);
      await ev("document.querySelector('#tabs button[data-view=settings]').click(); document.querySelector('#settingsTabs button[data-settings=frame]').click(); true");
      await domWait(ev, "document.querySelectorAll('#frameForm .goal-box').length === 4", 'goal list rendered');
      const initial = await ev(`(() => {
        const boxes = Array.from(document.querySelectorAll('#frameForm .goal-box'));
        return {
          groups: Array.from(document.querySelectorAll('#frameForm .settings-group-head h3')).map(h => h.textContent || ''),
          textareas: Array.from(document.querySelectorAll('#frameForm textarea')).map(t => t.id),
          ids: boxes.map(b => b.querySelector('.goal-id').textContent || ''),
          previews: boxes.map(b => b.querySelector('.goal-preview').textContent || ''),
          open: boxes.map(b => b.open),
          texts: boxes.map(b => b.querySelector('.goal-text').textContent || ''),
          dones: boxes.map(b => b.querySelector('.goal-done-text').textContent || ''),
          g1Text: boxes[1].querySelector('.goal-text').textContent || '',
        };
      })()`);
      assert.ok(initial.groups.includes('全部目标'), 'All goals group is visible');
      assert.ok(initial.groups.includes('目标与完成判据'), 'primary edit group remains');
      assert.deepEqual(initial.ids, ['g0', 'g1', 'g2', 'g3']);
      assert.equal(initial.open.every((x: boolean) => !x), true, 'goals start collapsed');
      assert.deepEqual(initial.texts, ['主目标', '保留“当前窗”原样', '已授权', 'G3 文本']);
      assert.deepEqual(initial.dones, ['主判据', 'G1 判据', '已授权', 'G3 完整判据']);
      assert.deepEqual(initial.textareas, ['frameGoal', 'frameDoneWhen', 'frameNever', 'frameOutOfScope', 'frameAdvancedJson'], 'primary edit fields are unchanged');

      const malformedGroup = await ev("(() => { if (typeof goalGroup !== 'function') return { missing: true }; const g = goalGroup([{ id: 'bad' }, { id: 'bad2', text: '', doneWhen: 'x' }, { id: 'ok', text: 'ok text', doneWhen: 'ok done' }]); return { missing: false, count: g.querySelectorAll('.goal-box').length, id: g.querySelector('.goal-id') ? g.querySelector('.goal-id').textContent : '', text: g.querySelector('.goal-text') ? g.querySelector('.goal-text').textContent : '' }; })()");
      assert.equal(malformedGroup.missing, false, 'goalGroup is available for the regression probe');
      assert.equal(malformedGroup.count, 1, 'malformed goals do not render empty boxes');
      assert.equal(malformedGroup.id, 'ok');
      assert.equal(malformedGroup.text, 'ok text');

      // Native details: keyboard focus + activation exposes the full body.
      await ev("(() => { const s = document.querySelectorAll('#frameForm .goal-box')[3].querySelector('summary'); s.focus(); s.click(); return true; })()");
      const opened = await ev(`(() => {
        const b = document.querySelectorAll('#frameForm .goal-box')[3];
        const t = b.querySelector('.goal-text');
        return { open: b.open, focused: document.activeElement === b.querySelector('summary'), visible: t.getClientRects().length > 0, text: t.textContent || '', done: b.querySelector('.goal-done-text').textContent || '' };
      })()`);
      assert.equal(opened.open, true, 'clicking summary opens the goal');
      assert.equal(opened.focused, true, 'summary is keyboard-focusable');
      assert.equal(opened.visible, true, 'expanded goal body is rendered');
      assert.equal(opened.text, 'G3 文本');
      assert.equal(opened.done, 'G3 完整判据');

      // Save the primary goal; the other goals must survive and remain visible.
      await ev("(() => { const g = document.getElementById('frameGoal'); const d = document.getElementById('frameDoneWhen'); window.__preSaveGoal = g; g.value = '主目标（已更新）'; d.value = '主判据（已更新）'; g.dispatchEvent(new Event('input', { bubbles: true })); d.dispatchEvent(new Event('input', { bubbles: true })); document.getElementById('frameSave').click(); return true; })()");
      await domWait(ev, "window.__preSaveGoal && !window.__preSaveGoal.isConnected && document.querySelectorAll('#frameForm .goal-box').length === 4 && document.querySelector('#frameForm .goal-box .goal-preview').textContent === '主目标（已更新）'", 'goal list re-rendered after primary save', 15000);
      const saved = await (await fetch(ui.url + 'api/status')).json() as any;
      assert.deepEqual(saved.frame.goals, [
        { id: 'g0', text: '主目标（已更新）', doneWhen: '主判据（已更新）' },
        { id: 'g1', text: '保留“当前窗”原样', doneWhen: 'G1 判据' },
        { id: 'g2', text: '已授权', doneWhen: '已授权' },
        { id: 'g3', text: 'G3 文本', doneWhen: 'G3 完整判据' },
      ], 'read model reflects the primary text and doneWhen update');
      assert.deepEqual(saved.frame.never, ['noise'], 'unrelated Frame fields still round-trip');
      assert.deepEqual(loadFrame(fp).goal, [
        { id: 'g0', text: '主目标（已更新）', doneWhen: '主判据（已更新）', weight: 0.4, resources: { repo: '.', paths: ['goal-0.ts'] } },
        { id: 'g1', text: '保留“当前窗”原样', doneWhen: 'G1 判据', weight: 0.35, resources: { repo: '.', paths: ['goal-1.ts'] } },
        { id: 'g2', text: '已授权', doneWhen: '已授权', weight: 0.25, resources: { repo: '.', paths: ['goal-2.ts'] } },
        { id: 'g3', text: 'G3 文本', doneWhen: 'G3 完整判据', weight: 0.25, resources: { repo: '.', paths: ['goal-3.ts'] } },
      ], 'the primary save preserves other goal metadata and doneWhen');

      // English labels switch, but user-authored goal text must not be translated in place.
      await ev("localStorage.setItem('hozo-lang','en'); applyLang(); true");
      const english = await ev(`(() => {
        const boxes = Array.from(document.querySelectorAll('#frameForm .goal-box'));
        return {
          groups: Array.from(document.querySelectorAll('#frameForm .settings-group-head h3')).map(h => h.textContent || ''),
          doneLabel: boxes[3].querySelector('.goal-done-label').textContent || '',
          g1Text: boxes[1].querySelector('.goal-text').textContent || '',
          g1Preview: boxes[1].querySelector('.goal-preview').textContent || '',
          g2Preview: boxes[2].querySelector('.goal-preview').textContent || '',
          g2Text: boxes[2].querySelector('.goal-text').textContent || '',
          g2Done: boxes[2].querySelector('.goal-done-text').textContent || '',
        };
      })()`);
      assert.ok(english.groups.includes('All goals'), 'All goals heading is localized');
      assert.equal(english.doneLabel, 'Done when');
      assert.equal(english.g1Text, '保留“当前窗”原样', 'goal content is not translated by the interface language');
      assert.equal(english.g1Preview, '保留“当前窗”原样', 'goal preview is not translated by the interface language');
      assert.equal(english.g2Preview, '已授权', 'UI-dictionary word in a goal preview must stay user text');
      assert.equal(english.g2Text, '已授权', 'UI-dictionary word in goal text must stay user text');
      assert.equal(english.g2Done, '已授权', 'UI-dictionary word in doneWhen must stay user text');
    });
  } finally {
    await ui.close();
    if (previousAttention === undefined) delete process.env.HOZO_ATTENTION_DIR; else process.env.HOZO_ATTENTION_DIR = previousAttention;
    if (previousConfig === undefined) delete process.env.HOZO_CONFIG; else process.env.HOZO_CONFIG = previousConfig;
    invalidateModelStatusCache();
  }
});

test('frameGoalViews keeps every complete goal and drops malformed entries', () => {
  const complete = { id: 'g9', text: '完整目标', doneWhen: '可验证' };
  assert.deepEqual(frameGoalViews([
    { id: 'g0', text: 'ok', doneWhen: 'done' },
    null,
    { id: 'g1' },
    { id: 'g2', text: '', doneWhen: 'x' },
    { id: 'g3', text: 'x', doneWhen: '  ' },
    'not-an-object',
    complete,
  ]), [{ id: 'g0', text: 'ok', doneWhen: 'done' }, complete]);
  assert.deepEqual(frameGoalViews(undefined), []);
  assert.deepEqual(frameGoalViews('not-array'), []);
});

test('API: held status and release use the same explicit policiesPath policy view', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-ui-held-policy-'));
  const previousConfig = process.env.HOZO_CONFIG;
  const previousPolicies = process.env.HOZO_POLICIES;
  try {
    const cfg = join(dir, 'ready.json');
    writeFileSync(cfg, JSON.stringify({ model: { provider: 'deepseek', name: 'deepseek-flash', apiKey: 'sk-test-held-policy' } }));
    process.env.HOZO_CONFIG = cfg;
    invalidateModelStatusCache();
    const activeLib = join(dir, 'policies-active.yaml');
    const retiredLib = join(dir, 'policies-retired.yaml');
    const library = (policyStatus: string) => [
      'version: 1', 'asOf: 2027-01-01', 'status: active',
      'policies:',
      '  - { id: P-ATTN-02, rule: absorb, status: ' + policyStatus + ' }',
      '  - { id: P-ATTN-04, rule: merge, status: active }',
      'invariants: []', 'constitutional: []', '',
    ].join('\n');
    writeFileSync(activeLib, library('active'));
    writeFileSync(retiredLib, library('retired'));
    const fp = join(dir, 'frame.md');
    writeFrame(fp, { goal: 'g', doneWhen: 'd', never: ['noise'] });
    writeFileSync(fp, updateFrameContent(readFileSync(fp, 'utf8'), { windows: [{ id: 'all', start: '00:00', end: '23:59', depth: 'deep', days: ['all'] }], policies: ['P-ATTN-02', 'P-ATTN-04'] }), 'utf8');
    const activeFrame = loadFrame(fp, { policiesPath: activeLib });
    const ledger = new Ledger(join(dir, 'l.jsonl'));
    const req: AttentionRequest = { id: 'ui-held-policy-view', source: 'test', summary: 'policy view held', class: 'decide', priority: 2 };
    ledger.appendAll([
      { kind: 'request_received', at: '2026-12-16T00:00:00.000Z', request: req },
      { kind: 'held', at: '2026-12-16T00:00:01.000Z', requestId: req.id, reason: 'model_unavailable' },
    ]);
    const evaluated = await evaluateHeldRequests({ ledger, frame: activeFrame, now: new Date('2026-12-16T10:00:00.000Z'), readyNow: () => true, judgeFn: async () => ({ class: 'decide', priority: 2, kind: 'decision', v: { disagreement: .6, monitor: .3, option: .2, risk: .3 }, form: 'now', rationale: 'needs decision' }) });
    assert.equal(evaluated.evaluated, 1);
    // A caller's ambient policy library differs from the server's explicit policiesPath. Status and
    // release must both use the explicit server view, not the environment/default one.
    process.env.HOZO_POLICIES = activeLib;
    const headers = { 'content-type': 'application/json', 'x-hozo-token': 'held-policy-token' };

    const retiredUi = await startUiServer({ port: 0, ledgerPath: ledger.filePath, framePath: fp, workspace: join(dir, 'ws'), token: 'held-policy-token', policiesPath: retiredLib });
    try {
      const status: any = await (await fetch(retiredUi.url + 'api/status')).json();
      assert.equal(status.modelReadiness.ready, true);
      assert.equal(status.held.releaseBlocked, 1, 'status uses the same explicit policy view as release');
      assert.equal(status.held.items[0].releaseBlockedReason, 'frame_changed');
      const before = ledger.all().length;
      const blocked = await fetch(retiredUi.url + 'api/held/release', { method: 'POST', headers, body: '{}' });
      assert.equal(blocked.status, 200);
      const blockedBody: any = await blocked.json();
      assert.equal(blockedBody.released, 0);
      assert.equal(blockedBody.blocked, 1);
      assert.equal(ledger.all().length, before, 'a retired effective policy blocks release without writes');
    } finally {
      await retiredUi.close();
    }

    const activeUi = await startUiServer({ port: 0, ledgerPath: ledger.filePath, framePath: fp, workspace: join(dir, 'ws'), token: 'held-policy-token', policiesPath: activeLib });
    try {
      const status: any = await (await fetch(activeUi.url + 'api/status')).json();
      assert.equal(status.held.releaseBlocked, 0, 'status and release agree when the explicit library matches the preview');
      const released = await fetch(activeUi.url + 'api/held/release', { method: 'POST', headers, body: '{}' });
      assert.equal(released.status, 200);
      const releasedBody: any = await released.json();
      assert.equal(releasedBody.released, 1);
      assert.equal(releasedBody.blocked, 0);
      assert.ok(ledger.all().some(e => e.kind === 'held_release' && e.requestId === req.id));
    } finally {
      await activeUi.close();
    }
  } finally {
    if (previousConfig === undefined) delete process.env.HOZO_CONFIG; else process.env.HOZO_CONFIG = previousConfig;
    if (previousPolicies === undefined) delete process.env.HOZO_POLICIES; else process.env.HOZO_POLICIES = previousPolicies;
    invalidateModelStatusCache();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('claimAssessment read model: latest judge/distinction exposed, forged refs downgrade, invalid/legacy omitted, read-only', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-ui-claim-read-'));
  const fp = join(dir, 'frame.md');
  writeFrame(fp, { goal: 'g', doneWhen: 'd', never: [] });
  writeFileSync(fp, updateFrameContent(readFileSync(fp, 'utf8'), { windows: [{ id: 'always', start: '00:00', end: '23:59', depth: 'deep', days: ['all'] }], quiet: [] }), 'utf8');
  const ledger = new Ledger(join(dir, 'l.jsonl'));
  const baseJudge: JudgeSnapshot = { class: 'outcome', priority: 1, kind: 'status', v: { disagreement: 0.2, monitor: 0.2, option: 0.2, risk: 0.2 }, form: 'now', rationale: 'claim read model', origin: 'llm', intent: 'outcome_report', urgency: { immediate: false, evidence: [] } };
  const addReq = (id: string, summary: string, extra: Partial<AttentionRequest> = {}): AttentionRequest => {
    const req: AttentionRequest = { id, source: 'dsh', summary, class: 'outcome', priority: 1, kind: 'status', sourceRef: { sessionId: 's-' + id, reasonKind: 'completed' }, ...extra };
    ledger.append({ kind: 'request_received', at: '2026-12-16T00:00:00Z', request: req });
    return req;
  };
  const addAlloc = (req: AttentionRequest) => appendTestAllocation(ledger, req, { requestIds: [req.id], form: 'now', disposition: 'accept', visibility: 'surfaced', reason: 'judge now', decidedAt: '2026-12-16T00:00:01Z', revision: 1 });
  const addJudge = (reqId: string, claim: any, at = '2026-12-16T00:00:02Z') => ledger.append({ kind: 'judge', at, requestId: reqId, judged: { ...baseJudge, ...(claim !== undefined ? { claimAssessment: claim } : {}) } });

  const reqA = addReq('claim-read-dist', '已完成并测试通过');
  const allocA: Allocation = { ...allocation, requestIds: [reqA.id], form: 'now', disposition: 'accept', visibility: 'surfaced', reason: 'judge now', decidedAt: '2026-12-16T00:00:01Z', revision: 1 };
  const distA = attachDistinction(reqA, uiTestFrame, allocA, 'llm', { judge: { ...baseJudge, claimAssessment: { asserted: 'completed', basis: 'source_assertion', note: '仅来源自述' } } });
  ledger.append({ kind: 'allocation', at: '2026-12-16T00:00:01Z', allocation: allocA });
  ledger.append({ kind: 'distinction', at: '2026-12-16T00:00:01Z', distinction: distA });

  const reqB = addReq('claim-read-valid-contradicted', '完整日志：测试失败，未通过验收', { evidenceText: '测试输出：测试失败，退出码 1' });
  addAlloc(reqB);
  addJudge(reqB.id, { asserted: 'completed', basis: 'source_assertion' }, '2026-12-16T00:00:02Z');
  addJudge(reqB.id, { asserted: 'completed', basis: 'contradicted', evidenceRefs: ['测试失败'], note: '上下文显示测试失败' }, '2026-12-16T00:00:03Z');

  const reqC = addReq('claim-read-valid-context', '已完成并测试通过', { evidenceText: '完整日志：测试全部通过，12/12' });
  addAlloc(reqC);
  addJudge(reqC.id, { asserted: 'completed', basis: 'context_evidence', evidenceRefs: ['测试全部通过'], note: '日志佐证' });

  const reqD = addReq('claim-read-forged', '已完成并测试通过', { evidenceRefs: ['dsh:s1:1'] });
  addAlloc(reqD);
  addJudge(reqD.id, { asserted: 'completed', basis: 'context_evidence', evidenceRefs: ['dsh:s1:1'], note: '伪造引用' });

  const reqE = addReq('claim-read-id-forged', 'claim-read-id-forged 已完成');
  addAlloc(reqE);
  addJudge(reqE.id, { asserted: 'completed', basis: 'contradicted', evidenceRefs: ['claim-read-id-forged'] });

  const reqF = addReq('claim-read-malformed', '非法枚举');
  addAlloc(reqF);
  addJudge(reqF.id, { asserted: 'completed', basis: 'verified' });
  const reqG = addReq('claim-read-extra', '额外字段');
  addAlloc(reqG);
  addJudge(reqG.id, { asserted: 'completed', basis: 'source_assertion', extra: true });
  const reqH = addReq('claim-read-legacy', '旧请求');
  addAlloc(reqH);
  const reqI = addReq('claim-read-latest-omits', '最新判断未声明');
  addAlloc(reqI);
  addJudge(reqI.id, { asserted: 'completed', basis: 'source_assertion' }, '2026-12-16T00:00:02Z');
  addJudge(reqI.id, undefined, '2026-12-16T00:00:03Z');
  const reqJ = addReq('claim-read-norefs', '无引用');
  addAlloc(reqJ);
  addJudge(reqJ.id, { asserted: 'partial', basis: 'context_evidence', note: '无引用' });

  const ui = await startUiServer({ port: 0, ledgerPath: ledger.filePath, framePath: fp, workspace: join(dir, 'ws'), token: 'claim-read-token' });
  try {
    const before = ledger.all().length;
    const status: any = await (await fetch(ui.url + 'api/status')).json();
    assert.equal(ledger.all().length, before, 'status projection is read-only');
    const items: any[] = status.surface.groups.flatMap((g: any) => g.items);
    const byId = (id: string) => items.find(i => i.id === id);
    assert.deepEqual(byId('claim-read-dist')?.claimAssessment, { asserted: 'completed', basis: 'source_assertion', note: '仅来源自述' });
    assert.deepEqual(byId('claim-read-valid-contradicted')?.claimAssessment, { asserted: 'completed', basis: 'contradicted', evidenceRefs: ['测试失败'], note: '上下文显示测试失败' }, 'latest judge wins and real excerpt verifies');
    assert.deepEqual(byId('claim-read-valid-context')?.claimAssessment, { asserted: 'completed', basis: 'context_evidence', evidenceRefs: ['测试全部通过'], note: '日志佐证' });
    assert.deepEqual(byId('claim-read-forged')?.claimAssessment, { asserted: 'completed', basis: 'source_assertion' }, 'forged evidence id downgrades and clears note/refs');
    assert.deepEqual(byId('claim-read-id-forged')?.claimAssessment, { asserted: 'completed', basis: 'source_assertion' }, 'request id is never evidence even when present in summary');
    assert.equal('claimAssessment' in (byId('claim-read-malformed') ?? {}), false, 'invalid enum fails closed');
    assert.equal('claimAssessment' in (byId('claim-read-extra') ?? {}), false, 'unknown keys fail closed on read');
    assert.equal('claimAssessment' in (byId('claim-read-legacy') ?? {}), false, 'legacy item without a claim has no field');
    assert.equal('claimAssessment' in (byId('claim-read-latest-omits') ?? {}), false, 'latest verdict without a claim does not reuse an older one');
    assert.deepEqual(byId('claim-read-norefs')?.claimAssessment, { asserted: 'partial', basis: 'source_assertion' }, 'evidence-backed basis without refs downgrades');
  } finally {
    await ui.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('claimAssessment read model paths: pending-only upgrade, merge and held/rejudge propagate latest claims without staleness', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-ui-claim-paths-'));
  const fp = join(dir, 'frame.md');
  writeFrame(fp, { goal: 'g', doneWhen: 'd', never: [] });
  writeFileSync(fp, updateFrameContent(readFileSync(fp, 'utf8'), { windows: [{ id: 'always', start: '00:00', end: '23:59', depth: 'deep', days: ['all'] }], quiet: [] }), 'utf8');
  const ledger = new Ledger(join(dir, 'l.jsonl'));
  const baseJudge: JudgeSnapshot = { class: 'outcome', priority: 1, kind: 'status', v: { disagreement: 0.2, monitor: 0.2, option: 0.2, risk: 0.2 }, form: 'now', rationale: 'claim path', origin: 'llm', intent: 'outcome_report', urgency: { immediate: false, evidence: [] } };

  const reqP: AttentionRequest = { id: 'claim-pending-up', source: 'dsh', summary: '已完成并测试通过', class: 'decide', priority: 2, sourceRef: { sessionId: 'sp', reasonKind: 'completed' } };
  ledger.append({ kind: 'request_received', at: '2026-12-16T00:00:00Z', request: reqP });
  appendTestAllocation(ledger, reqP, { requestIds: [reqP.id], form: 'defer', disposition: 'reject', visibility: 'absorbed', reason: 'matches never (human boundary)', decidedAt: '2026-12-16T00:00:01Z' });
  ledger.append({ kind: 'judge', at: '2026-12-16T00:00:02Z', requestId: reqP.id, judged: { ...baseJudge, claimAssessment: { asserted: 'completed', basis: 'context_evidence', evidenceRefs: ['测试通过'], note: 'pending audit' } } });

  const reqM: AttentionRequest = { id: 'claim-merge-anchor', source: 'dsh', summary: '合并请求', class: 'outcome', priority: 1, kind: 'status', sourceRef: { sessionId: 'sm' } };
  const reqAlias: AttentionRequest = { id: 'claim-merge-alias', source: 'dsh', summary: '子请求', evidenceText: '子证据：构建成功', class: 'outcome', priority: 1, kind: 'status', sourceRef: { sessionId: 'sm' } };
  ledger.append({ kind: 'request_received', at: '2026-12-16T00:00:00Z', request: reqM });
  ledger.append({ kind: 'request_received', at: '2026-12-16T00:00:00Z', request: reqAlias });
  appendTestAllocation(ledger, reqM, { requestIds: [reqM.id, reqAlias.id], mergedFrom: [reqAlias.id], form: 'now', disposition: 'accept', visibility: 'surfaced', reason: 'merge', decidedAt: '2026-12-16T00:00:01Z', revision: 1 });
  ledger.append({ kind: 'judge', at: '2026-12-16T00:00:02Z', requestId: reqM.id, judged: { ...baseJudge, claimAssessment: { asserted: 'completed', basis: 'source_assertion', note: '旧声明' } } });
  ledger.append({ kind: 'judge', at: '2026-12-16T00:00:03Z', requestId: reqAlias.id, judged: { ...baseJudge, claimAssessment: { asserted: 'completed', basis: 'context_evidence', evidenceRefs: ['构建成功'], note: 'merge latest' } } });

  const reqR: AttentionRequest = { id: 'claim-held-rejudge', source: 'dsh', summary: '重新判断', evidenceText: '最新证据：部分完成', class: 'outcome', priority: 1, kind: 'status', sourceRef: { sessionId: 'sr' } };
  ledger.append({ kind: 'request_received', at: '2026-12-16T00:00:00Z', request: reqR });
  ledger.append({ kind: 'held', at: '2026-12-16T00:00:01Z', requestId: reqR.id, reason: 'model_unavailable' });
  ledger.append({ kind: 'judge', at: '2026-12-16T00:00:02Z', requestId: reqR.id, judged: { ...baseJudge, claimAssessment: { asserted: 'completed', basis: 'source_assertion', note: '旧声明' } } });
  ledger.append({ kind: 'judge', at: '2026-12-16T00:00:03Z', requestId: reqR.id, judged: { ...baseJudge, claimAssessment: { asserted: 'partial', basis: 'context_evidence', evidenceRefs: ['部分完成'], note: 'rejudge audit' } } });
  const allocR: Allocation = { ...allocation, requestIds: [reqR.id], form: 'now', disposition: 'accept', visibility: 'surfaced', reason: 'judge now', decidedAt: '2026-12-16T00:00:04Z', revision: 2 };
  const distR = attachDistinction(reqR, uiTestFrame, allocR, 'llm', { judge: { ...baseJudge, claimAssessment: { asserted: 'partial', basis: 'context_evidence', evidenceRefs: ['部分完成'], note: 'rejudge audit' } } });
  ledger.append({ kind: 'allocation', at: '2026-12-16T00:00:04Z', allocation: allocR });
  ledger.append({ kind: 'distinction', at: '2026-12-16T00:00:04Z', distinction: distR });

  const broker = new DshApprovalBroker();
  broker.open(reqP.id);
  const ui = await startUiServer({ port: 0, ledgerPath: ledger.filePath, framePath: fp, workspace: join(dir, 'ws'), token: 'claim-paths-token', dshApprovalBroker: broker });
  try {
    const status: any = await (await fetch(ui.url + 'api/status')).json();
    const items: any[] = status.surface.groups.flatMap((g: any) => g.items);
    const byId = (id: string) => items.find(i => i.id === id);
    const pending = byId('claim-pending-up');
    assert.ok(pending, 'pending-only promoted item exists');
    assert.equal(pending.bucket, 'focus');
    assert.ok(pending.pendingAction, 'pending-only upgrade path rebuilt the focus item');
    assert.deepEqual(pending.claimAssessment, { asserted: 'completed', basis: 'context_evidence', evidenceRefs: ['测试通过'], note: 'pending audit' });
    const merged = byId('claim-merge-anchor');
    assert.ok(merged, 'merged unit item exists');
    assert.deepEqual(merged.claimAssessment, { asserted: 'completed', basis: 'context_evidence', evidenceRefs: ['构建成功'], note: 'merge latest' }, 'latest judge on merged alias wins over older anchor claim');
    const rejudged = byId('claim-held-rejudge');
    assert.ok(rejudged, 'held/rejudged item exists after allocation');
    assert.deepEqual(rejudged.claimAssessment, { asserted: 'partial', basis: 'context_evidence', evidenceRefs: ['部分完成'], note: 'rejudge audit' }, 'held/rejudge propagates the latest claim, not the stale one');
  } finally {
    await ui.close();
    try { broker.cancel(reqP.id); } catch {}
    rmSync(dir, { recursive: true, force: true });
  }
});

test('real DOM: cards show source claim and verification basis in user language, hide internal enums, note and overclaim', { skip: domChrome ? false : 'Chrome/Edge not installed' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-ui-claim-dom-'));
  const fp = join(dir, 'frame.md');
  writeFrame(fp, { goal: 'g', doneWhen: 'd', never: [] });
  writeFileSync(fp, updateFrameContent(readFileSync(fp, 'utf8'), { windows: [{ id: 'always', start: '00:00', end: '23:59', depth: 'deep', days: ['all'] }], quiet: [] }), 'utf8');
  const ledger = new Ledger(join(dir, 'l.jsonl'));
  const baseJudge: JudgeSnapshot = { class: 'outcome', priority: 1, kind: 'status', v: { disagreement: 0.2, monitor: 0.2, option: 0.2, risk: 0.2 }, form: 'now', rationale: 'claim dom', origin: 'llm', intent: 'outcome_report', urgency: { immediate: false, evidence: [] } };
  const addCard = (id: string, summary: string, claim: any, opts: { viaDistinction?: boolean; rationale?: string; note?: string; evidenceText?: string } = {}) => {
    const req: AttentionRequest = { id, source: 'dsh', summary, class: 'outcome', priority: 1, kind: 'status', ...(opts.evidenceText ? { evidenceText: opts.evidenceText } : {}), sourceRef: { sessionId: 's-' + id, reasonKind: 'completed' } };
    ledger.append({ kind: 'request_received', at: '2026-12-16T00:00:00Z', request: req });
    const judged: JudgeSnapshot = { ...baseJudge, ...(opts.rationale ? { rationale: opts.rationale } : {}), ...(claim ? { claimAssessment: { ...claim, ...(opts.note !== undefined ? { note: opts.note } : {}) } } : {}) };
    const a: Allocation = { ...allocation, requestIds: [id], form: 'now', disposition: 'accept', visibility: 'surfaced', reason: 'judge now', decidedAt: '2026-12-16T00:00:01Z', revision: 1 };
    if (opts.viaDistinction) {
      const d = attachDistinction(req, uiTestFrame, a, 'llm', { judge: judged });
      ledger.append({ kind: 'allocation', at: '2026-12-16T00:00:01Z', allocation: a });
      ledger.append({ kind: 'distinction', at: '2026-12-16T00:00:01Z', distinction: d });
    } else {
      appendTestAllocation(ledger, req, { requestIds: [id], form: 'now', disposition: 'accept', visibility: 'surfaced', reason: 'judge now', decidedAt: '2026-12-16T00:00:01Z', revision: 1 });
      if (claim) ledger.append({ kind: 'judge', at: '2026-12-16T00:00:02Z', requestId: id, judged });
    }
  };
  addCard('claim-dom-1', '声明卡片1：来源称已完成', { asserted: 'completed', basis: 'source_assertion' }, { viaDistinction: true, rationale: '卡片1判断理由：来源称已完成', note: '<img src=x onerror="window.__claimXss=1">经核实此工作已验证交付，receipt success' });
  addCard('claim-dom-2', '声明卡片2：部分完成，日志显示 3/5 项已完成', { asserted: 'partial', basis: 'context_evidence', evidenceRefs: ['3/5 项已完成'] }, { note: '上下文列出了已完成项与剩余项' });
  addCard('claim-dom-5', '无声明卡片', null);
  const ui = await startUiServer({ port: 0, ledgerPath: ledger.filePath, framePath: fp, workspace: join(dir, 'ws'), token: 'claim-dom-token' });
  try {
    await withRealDom(ui.url, async (ev) => {
      await domWait(ev, "!!document.getElementById('updated') && window.__hozoLoadBusy === false && document.querySelectorAll('#todayList .card .j-claim').length === 2", 'claim cards rendered', 15000);
      const snap = await ev("(function(){return Array.from(document.querySelectorAll('#todayList .card')).map(function(c){var clone=c.cloneNode(true);Array.from(clone.querySelectorAll('details')).forEach(function(d){d.remove()});var claim=c.querySelector('.j-claim');return {title:c.querySelector('.card-title')?c.querySelector('.card-title').textContent:'',hasClaim:!!claim,claimText:claim?claim.innerText:'',asserted:c.querySelector('.claim-asserted .j-value-inline')?c.querySelector('.claim-asserted .j-value-inline').textContent:'',basis:c.querySelector('.claim-basis .j-value-inline')?c.querySelector('.claim-basis .j-value-inline').textContent:'',hasNote:!!c.querySelector('.claim-note'),mainText:clone.textContent||'',buttons:claim?claim.querySelectorAll('button').length:0,imgs:c.querySelectorAll('img').length,xss:window.__claimXss||null};});})()");
      const byTitle = (title: string) => snap.find((c: any) => c.title === title);
      const c1 = byTitle('卡片1判断理由：来源称已完成');
      assert.ok(c1, 'claim card from distinction.judge exists');
      assert.equal(c1.asserted, '已完成');
      assert.equal(c1.basis, '来源自述（未独立验证）');
      assert.match(c1.claimText, /来源声明：\s*已完成/);
      assert.match(c1.claimText, /核实情况：\s*来源自述（未独立验证）/);
      assert.equal(c1.hasNote, false, 'note is audit-only and not rendered on the card');
      assert.equal(/onerror|经核实此工作|已验证交付|receipt success/.test(c1.mainText), false, 'note text never appears in the main read area');
      assert.equal(c1.buttons, 0, 'claim details add no buttons/actions');
      const c2 = byTitle('声明卡片2：部分完成，日志显示 3/5 项已完成');
      assert.ok(c2);
      assert.equal(c2.asserted, '部分完成');
      assert.equal(c2.basis, '上下文有佐证（非独立验收）');
      assert.equal(c2.hasNote, false);
      assert.equal(/上下文列出了已完成项与剩余项/.test(c2.mainText), false, 'note text never appears in the main read area');
      const c5 = byTitle('无声明卡片');
      assert.ok(c5);
      assert.equal(c5.hasClaim, false, 'no claimAssessment renders no claim block');
      assert.equal(/来源声明|核实情况/.test(c5.mainText), false);
      for (const c of snap as any[]) {
        assert.equal(c.buttons, 0, 'claim details add no buttons/actions');
        assert.equal(c.hasNote, false, 'no free-text note renders anywhere on a claim card');
        assert.equal(c.imgs, 0, 'HTML in a note never injects an element');
        assert.equal(c.xss, null, 'HTML in a note never executes');
        assert.equal(/claimAssessment|source_assertion|context_evidence|contradicted|status_only|verified delivery/i.test(c.mainText), false, 'internal enum leaked on card: ' + c.mainText.slice(0, 400));
        assert.equal(/已验证交付|receipt success|独立验收通过|经核实此工作/.test(c.mainText), false, 'note/overclaim wording leaked on card: ' + c.mainText.slice(0, 400));
      }
    });
  } finally {
    await ui.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('real DOM: cards show failed/contradicted claims and downgrade forged evidence refs; notes never render', { skip: domChrome ? false : 'Chrome/Edge not installed' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-ui-claim-dom2-'));
  const fp = join(dir, 'frame.md');
  writeFrame(fp, { goal: 'g', doneWhen: 'd', never: [] });
  writeFileSync(fp, updateFrameContent(readFileSync(fp, 'utf8'), { windows: [{ id: 'always', start: '00:00', end: '23:59', depth: 'deep', days: ['all'] }], quiet: [] }), 'utf8');
  const ledger = new Ledger(join(dir, 'l.jsonl'));
  const baseJudge: JudgeSnapshot = { class: 'outcome', priority: 1, kind: 'status', v: { disagreement: 0.2, monitor: 0.2, option: 0.2, risk: 0.2 }, form: 'now', rationale: 'claim dom', origin: 'llm', intent: 'outcome_report', urgency: { immediate: false, evidence: [] } };
  const addCard = (id: string, summary: string, claim: any, note?: string) => {
    const req: AttentionRequest = { id, source: 'dsh', summary, class: 'outcome', priority: 1, kind: 'status', sourceRef: { sessionId: 's-' + id, reasonKind: 'completed' } };
    ledger.append({ kind: 'request_received', at: '2026-12-16T00:00:00Z', request: req });
    const judged: JudgeSnapshot = { ...baseJudge, claimAssessment: { ...claim, ...(note !== undefined ? { note } : {}) } };
    appendTestAllocation(ledger, req, { requestIds: [id], form: 'now', disposition: 'accept', visibility: 'surfaced', reason: 'judge now', decidedAt: '2026-12-16T00:00:01Z', revision: 1 });
    ledger.append({ kind: 'judge', at: '2026-12-16T00:00:02Z', requestId: id, judged });
  };
  addCard('claim-dom-3', '声明卡片3：失败，日志显示测试未通过', { asserted: 'failed', basis: 'contradicted', evidenceRefs: ['测试未通过'] }, '经核实此工作已验证交付，receipt success，Verified complete');
  addCard('claim-dom-4', '声明卡片4：仅状态', { asserted: 'status_only', basis: 'source_assertion' }, '验证通过，已交付；说明'.repeat(20));
  addCard('claim-dom-6', '声明卡片6：伪造引用', { asserted: 'completed', basis: 'context_evidence', evidenceRefs: ['dsh:s1:1'] }, '伪造引用：上下文已核实');
  const ui = await startUiServer({ port: 0, ledgerPath: ledger.filePath, framePath: fp, workspace: join(dir, 'ws'), token: 'claim-dom2-token' });
  try {
    await withRealDom(ui.url, async (ev) => {
      await domWait(ev, "!!document.getElementById('updated') && window.__hozoLoadBusy === false && document.querySelectorAll('#todayList .card .j-claim').length === 3", 'claim cards rendered', 15000);
      const snap = await ev("(function(){return Array.from(document.querySelectorAll('#todayList .card')).map(function(c){var clone=c.cloneNode(true);Array.from(clone.querySelectorAll('details')).forEach(function(d){d.remove()});var claim=c.querySelector('.j-claim');return {title:c.querySelector('.card-title')?c.querySelector('.card-title').textContent:'',hasClaim:!!claim,claimText:claim?claim.innerText:'',asserted:c.querySelector('.claim-asserted .j-value-inline')?c.querySelector('.claim-asserted .j-value-inline').textContent:'',basis:c.querySelector('.claim-basis .j-value-inline')?c.querySelector('.claim-basis .j-value-inline').textContent:'',hasNote:!!c.querySelector('.claim-note'),mainText:clone.textContent||'',buttons:claim?claim.querySelectorAll('button').length:0};});})()");
      const byTitle = (title: string) => snap.find((c: any) => c.title === title);
      const c3 = byTitle('声明卡片3：失败，日志显示测试未通过');
      assert.ok(c3);
      assert.equal(c3.asserted, '失败');
      assert.equal(c3.basis, '与上下文证据矛盾');
      assert.equal(c3.hasNote, false);
      assert.equal(/经核实此工作|已验证交付|receipt success|Verified complete|验证通过/.test(c3.mainText), false, 'note text never appears in the main read area');
      const c4 = byTitle('声明卡片4：仅状态');
      assert.ok(c4);
      assert.equal(c4.asserted, '仅进度或状态');
      assert.equal(c4.basis, '来源自述（未独立验证）');
      assert.equal(c4.hasNote, false);
      assert.equal(/验证通过|已交付|说明说明/.test(c4.mainText), false, 'note text never appears in the main read area');
      const c6 = byTitle('声明卡片6：伪造引用');
      assert.ok(c6);
      assert.equal(c6.asserted, '已完成');
      assert.equal(c6.basis, '来源自述（未独立验证）', 'forged ref is downgraded, never shown as corroborated or contradicted');
      assert.equal(/上下文有佐证|与上下文证据矛盾/.test(c6.claimText), false);
      assert.equal(/伪造引用：上下文已核实/.test(c6.mainText), false, 'note text never appears in the main read area');
      for (const c of snap as any[]) {
        assert.equal(c.buttons, 0, 'claim details add no buttons/actions');
        assert.equal(c.hasNote, false, 'note is never rendered in the main read area');
        assert.equal(/claimAssessment|source_assertion|context_evidence|contradicted|status_only|verified delivery/i.test(c.mainText), false, 'internal enum leaked on card: ' + c.mainText.slice(0, 400));
      assert.equal(/已验证交付|receipt success|独立验收通过|经核实此工作|Verified complete|验证通过/.test(c.mainText), false, 'note/overclaim wording leaked on card: ' + c.mainText.slice(0, 400));
      }
    });
  } finally {
    await ui.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('G1 real DOM: Settings -> Sources rows show a read-only bilingual capability summary, no new action buttons and safe malformed/legacy fallback', { skip: domChrome ? false : 'Chrome/Edge not installed' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-ui-capabilities-dom-'));
  const fp = join(dir, 'frame.md');
  writeFrame(fp, { goal: 'g', doneWhen: 'd', never: [] });
  writeFileSync(fp, updateFrameContent(readFileSync(fp, 'utf8'), { windows: [{ id: 'always', start: '00:00', end: '23:59', depth: 'deep', days: ['all'] }], quiet: [] }), 'utf8');
  const transcriptDir = join(dir, 'claude-projects');
  mkdirSync(transcriptDir, { recursive: true });
  const claudeConfigDir = join(dir, 'claude-config');
  mkdirSync(claudeConfigDir, { recursive: true });
  const settingsPath = join(claudeConfigDir, 'settings.json');
  const hozoHook = { type: 'http', url: 'http://127.0.0.1:9/hook/claude', headers: { Authorization: 'Bearer dom-secret-token' } };
  writeFileSync(settingsPath, JSON.stringify({
    hooks: {
      PermissionRequest: [{ matcher: '', hooks: [hozoHook] }],
      PreToolUse: [{ matcher: 'AskUserQuestion', hooks: [hozoHook] }],
      PostToolUse: [{ matcher: 'AskUserQuestion', hooks: [hozoHook] }],
    },
  }), 'utf8');
  const dshHome = join(dir, 'dsh-home');
  const pluginDir = join(dshHome, 'plugins', 'dsh-hozo-attention');
  mkdirSync(pluginDir, { recursive: true });
  writeFileSync(join(pluginDir, 'package.json'), JSON.stringify({ name: 'dsh-hozo-attention' }), 'utf8');
  const profileDir = join(dshHome, 'profiles', 'desktop');
  mkdirSync(profileDir, { recursive: true });
  writeFileSync(join(profileDir, 'package.json'), JSON.stringify({ name: 'profile', dependencies: { 'dsh-hozo-attention': '1.0.0' } }), 'utf8');
  const exe = join(dir, 'fake-claude.exe');
  writeFileSync(exe, 'placeholder', 'utf8');
  const sourcesPath = join(dir, 'sources.yaml');
  const src = (enabled: boolean, paths: string[]): SourceConfig => ({ enabled, consentAt: null, mode: 'read_only', paths });
  saveSources({
    version: 1,
    sources: {
      claude: src(true, [transcriptDir]),
      codex: src(false, []),
      dsh: src(true, []),
    },
  }, sourcesPath);
  const ledger = new Ledger(join(dir, 'l.jsonl'));
  const ui = await startUiServer({
    port: 0,
    ledgerPath: ledger.filePath,
    framePath: fp,
    sourcesPath,
    workspace: join(dir, 'ws'),
    token: 'cap-dom-token',
    sourceCapabilityOptions: { claudeSettingsPath: settingsPath, dshHome, resolveClaudeExe: () => exe, claudeCliVersion: () => '2.1.283' },
  });
  try {
    await withRealDom(ui.url, async (ev) => {
      await domWait(ev, 'typeof setView === "function" && typeof setSettingsTab === "function" && typeof appendSourceCapabilities === "function"', 'ui loaded');
      await domWait(ev, 'document.querySelectorAll("#sources .src-row").length === 3 && document.querySelectorAll("#sources .src-caps").length === 3', 'source capability summaries rendered');
      await ev('localStorage.setItem("hozo-lang", "zh"); setView("settings"); setSettingsTab("sources"); applyLang(); true');
      const zh = await ev('(function(){var rows={};document.querySelectorAll("#sources .src-row").forEach(function(row){var title=row.querySelector(".src-title span:last-child");var name=title?title.textContent:"";var det=row.querySelector("details.src-caps");rows[name]={summary:det?det.querySelector("summary").textContent:"",caps:det?det.textContent:"",buttons:row.querySelectorAll("button").length,capsButtons:row.querySelectorAll(".src-caps button,.src-caps a,.src-caps input,.src-caps select").length}});return rows})()');
      assert.ok(zh['Claude Code'], 'Claude row rendered');
      assert.ok(zh['Codex'], 'Codex row rendered');
      assert.ok(zh['DSH'], 'DSH row rendered');
      assert.match(zh['Claude Code'].summary, /观察 可用/);
      assert.match(zh['Claude Code'].summary, /提问 可用/);
      assert.match(zh['Claude Code'].summary, /回执 部分可用/);
      assert.match(zh['Codex'].summary, /观察 已停用/);
      assert.match(zh['Codex'].summary, /审批 已停用/);
      assert.match(zh['Codex'].summary, /提问 已停用/);
      assert.match(zh['DSH'].summary, /观察 可用/);
      assert.match(zh['DSH'].summary, /审批 需接入/);
      for (const name of ['Claude Code', 'Codex', 'DSH']) {
        assert.equal(zh[name].buttons, 1, name + ' row keeps only the existing enable/disable switch');
        assert.equal(zh[name].capsButtons, 0, name + ' capability summary has no buttons/links/inputs');
      }
      const claudeCaps = await ev('(function(){var host=document.querySelector("#sources .src-row details[data-source-caps=claude]");host.open=true;var out={};host.querySelectorAll(".src-cap").forEach(function(li){out[li.getAttribute("data-capability")]=li.textContent});out.all=host.textContent;return out})()');
      assert.match(claudeCaps.approval, /支持 · 可用/);
      assert.match(claudeCaps.approval, /Claude 没有对权限决定的独立回执/);
      assert.match(claudeCaps.approval, /超时或没有决定时保留 Claude 原生权限提示/);
      assert.match(claudeCaps.question, /支持 · 可用/);
      assert.match(claudeCaps.question, /非交互 -p 模式需 permission host/);
      assert.match(claudeCaps.question, /Claude 子代理内不可用 AskUserQuestion/);
      assert.match(claudeCaps.question, /由 Claude 原生权限\/提问流程接管/);
      assert.match(claudeCaps.question, /匹配的 PostToolUse 只证明来源工具带这些答案执行/);
      assert.match(claudeCaps.question, /不代表显式审批回执、模型采纳答案或任务完成/);
      assert.match(claudeCaps.reply, /仅支持回复主代理的回合结束卡片/);
      assert.match(claudeCaps.reply, /回复前校验同一会话的启动与结果记录及运行状态/);
      assert.match(claudeCaps.reply, /不代表工作已交付或验证/);
      assert.match(claudeCaps.receipt, /部分支持 · 可用/);
      assert.match(claudeCaps.receipt, /只有回复路径有经校验的 CLI 结果回执/);
      const qReqText = await ev("({ zh: uiCapabilityReqText('claude-question-hooks', false), en: uiCapabilityReqText('claude-question-hooks', true) })");
      assert.match(qReqText.zh, /PreToolUse 与 PostToolUse/);
      assert.match(qReqText.zh, /matcher 仅 AskUserQuestion/);
      assert.match(qReqText.en, /PreToolUse and PostToolUse/);
      assert.match(qReqText.en, /AskUserQuestion matcher only/);
      const codexCaps = await ev('(function(){var host=document.querySelector("#sources .src-row details[data-source-caps=codex]");host.open=true;var out={};host.querySelectorAll(".src-cap").forEach(function(li){out[li.getAttribute("data-capability")]=li.textContent});return out})()');
      assert.match(codexCaps.approval, /部分支持 · 已停用/);
      assert.match(codexCaps.approval, /只处理命令执行与文件变更审批/);
      assert.match(codexCaps.approval, /只附着已运行的 Codex 共享 app-server/);
      assert.match(codexCaps.approval, /先回答者生效/);
      assert.match(codexCaps.approval, /来源清除 pending 请求不代表成功/);
      assert.match(codexCaps.approval, /匹配的 item\/completed 只记录来源对该项的报告/);
      assert.match(codexCaps.question, /部分支持 · 已停用/);
      assert.match(codexCaps.question, /只有来源会话本身触发时才出现结构化提问：Plan 模式/);
      assert.match(codexCaps.question, /任一问题标记 isSecret 时 Hozo 不认领、不显示、不回答/);
      assert.match(codexCaps.question, /default_mode_request_user_input/);
      assert.match(codexCaps.question, /每个 Codex 问题只能回答一个选项/);
      assert.match(codexCaps.question, /Codex 不会为结构化提问发出 item\/completed/);
      assert.match(codexCaps.reply, /部分支持 · 已停用/);
      assert.match(codexCaps.reply, /只支持对真实的 Codex transcript 回合结束卡回复/);
      assert.match(codexCaps.reply, /不新建线程或会话/);
      assert.match(codexCaps.reply, /不自动回复/);
      assert.match(codexCaps.reply, /不 steer、不排队/);
      assert.match(codexCaps.reply, /永不自动重试/);
      assert.match(codexCaps.reply, /不代表任务已交付/);
      assert.match(codexCaps.receipt, /没有来源回执，也不会伪造回执/);
      const dshCaps = await ev('(function(){var host=document.querySelector("#sources .src-row details[data-source-caps=dsh]");host.open=true;var out={};host.querySelectorAll(".src-cap").forEach(function(li){out[li.getAttribute("data-capability")]=li.textContent});return out})()');
      assert.match(dshCaps.approval, /支持 · 需接入/);
      assert.match(dshCaps.approval, /需要：在 DSH 插件设置中开启 approvals（默认关闭）/);
      assert.match(dshCaps.approval, /来源回执只证明来源插件收下了答复，不代表工作已交付/);
      assert.match(dshCaps.question, /需要：在 DSH 插件设置中开启 questions（默认关闭）/);
      assert.match(dshCaps.reply, /需要：在 DSH 插件设置中开启 replies（默认关闭）/);
      assert.match(dshCaps.receipt, /需要：在 DSH 插件设置中至少开启 approvals、questions、replies 之一（默认全部关闭）/);
      assert.match(dshCaps.reply, /「已接受」只表示 DSH 收下回复，不代表回合完成/);
      assert.match(dshCaps.reply, /只有关联到同一回合的回合结束事件才算完成/);
      assert.match(dshCaps.receipt, /「回合结束 \/ 运行结束」只表示来源处理完该回合或运行，不代表工作已交付或验证/);
      const zhAllCaps = await ev('document.querySelector("#sources").querySelectorAll(".src-caps").length && Array.from(document.querySelectorAll("#sources .src-caps")).map(function(x){return x.textContent}).join(" | ")');
      assert.equal(/\b(observe|approval|question|reply|receipt|supported|partial|unsupported|available|needs_setup|disabled|source-enabled|claude-hooks|claude-question-hooks|claude-question-host-permission-mode|claude-question-no-subagents|claude-question-native-fallback|claude-question-tool-executed-only|tool-executed|claude-cli|codex-transcript|dsh-plugin-installed|dsh-plugin-registered|dsh-approvals-opt-in|dsh-questions-opt-in|dsh-replies-opt-in|dsh-receipt-channel-opt-in|claude-permission-request-only|source-event|source-ack|source-ack-or-turn-end|validated-run|hook-response|turn-end)\b/.test(zhAllCaps), false, 'internal capability enum codes/evidence types never render in the main text');
      assert.equal(zhAllCaps.includes('dom-secret-token'), false, 'capability summary never shows a token');
      assert.equal(zhAllCaps.includes(dir), false, 'capability summary never shows a filesystem path');

      // English switch updates every capability summary through applyLang (no internal enum leakage).
      await ev('localStorage.setItem("hozo-lang", "en"); applyLang(); true');
      const en = await ev('(function(){var rows={};document.querySelectorAll("#sources .src-row").forEach(function(row){var title=row.querySelector(".src-title span:last-child");var name=title?title.textContent:"";var det=row.querySelector("details.src-caps");rows[name]={summary:det?det.querySelector("summary").textContent:"",caps:det?det.textContent:""}});return rows})()');
      assert.match(en['Claude Code'].summary, /Capabilities: Observe available/);
      assert.match(en['Claude Code'].summary, /Ask available/);
      assert.match(en['Claude Code'].summary, /Receipt partly available/);
      assert.match(en['Claude Code'].caps, /Supported · Available/);
      assert.match(en['Claude Code'].caps, /No independent source acknowledgement for permission decisions/);
      assert.match(en['Codex'].summary, /Observe off/);
      assert.match(en['Codex'].summary, /Approve off/);
      assert.match(en['Codex'].summary, /Ask off/);
      assert.match(en['Codex'].summary, /Reply off/);
      assert.match(en['Codex'].caps, /Turn ended only means the correlated new turn reported completed/);
      assert.match(en['Codex'].caps, /never retried automatically/);
      assert.match(en['Codex'].caps, /Only command-execution and file-change approvals are claimed/);
      assert.match(en['Codex'].caps, /Hozo only attaches to an already running shared Codex app-server/);
      assert.match(en['Codex'].caps, /The same request is broadcast to every subscribed client and the first response wins/);
      assert.match(en['Codex'].caps, /A cleared pending request \(serverRequest\/resolved\) does not prove success/);
      assert.match(en['Codex'].caps, /A matching item\/completed records only what the source reported/);
      assert.match(en['Codex'].caps, /Hozo declares experimentalApi when attaching/);
      assert.match(en['Codex'].caps, /Each Codex question takes one answer/);
      assert.match(en['Codex'].caps, /Codex emits no item\/completed for structured questions/);
      assert.match(en['Codex'].caps, /If any question is marked isSecret Hozo does not claim/);
      assert.match(en['DSH'].summary, /Observe available/);
      assert.match(en['DSH'].summary, /Approve needs setup/);
      assert.match(en['DSH'].caps, /Needs: enable approvals in the DSH plugin settings/);
      assert.match(en['DSH'].caps, /enable questions in the DSH plugin settings/);
      assert.match(en['DSH'].caps, /enable replies in the DSH plugin settings/);
      assert.match(en['DSH'].caps, /enable at least one of approvals, questions or replies in the DSH plugin settings/);
      assert.match(en['DSH'].caps, /Accepted only means DSH admitted the reply; it is not completion/);
      for (const name of ['Claude Code', 'Codex', 'DSH']) assert.equal(/[\u4e00-\u9fff]/.test(en[name].summary + en[name].caps), false, name + ' English summary has no Chinese leftovers');

      // Legacy/malformed/unknown matrix data degrades safely: no throw, no fabricated support/availability.
      const degraded = await ev('(function(){var results={};function run(label,status){var host=document.createElement("div");document.body.appendChild(host);appendSourceCapabilities(host,"claude",status);results[label]=host.textContent;host.remove()}run("legacy",{});run("garbage",{sourceCapabilities:"not-a-matrix"});run("empty",{sourceCapabilities:{sources:[]}});run("badCell",{sourceCapabilities:{sources:[{source:"claude",capabilities:[{capability:"observe",support:"unsupported",state:"available"},{capability:"teleport",support:"supported",state:"available"}]}]}});var custom=document.createElement("div");appendSourceCapabilities(custom,"agentos",{});results.custom=custom.textContent;var goodHost=document.createElement("div");appendSourceCapabilities(goodHost,"claude",{sourceCapabilities:{sources:[{source:"claude",capabilities:[{capability:"observe",support:"supported",state:"available",requirements:[],limits:[],evidence:"source-event"}]}]}});results.good=goodHost.querySelector("summary")?goodHost.querySelector("summary").textContent:"";return results})()');
      for (const label of ['legacy', 'garbage', 'empty', 'badCell']) {
        assert.equal(degraded[label], 'Capability information unavailable', label + ' shows only the unavailable note');
        assert.equal(/available|available|supported|Supported/.test(degraded[label].replace('Capability information unavailable', '')), false, label + ' never fabricates support');
      }
      assert.equal(degraded.custom, '', 'custom sources do not render a fabricated capability summary');
      assert.match(degraded.good, /Observe available/);
    });
  } finally {
    await ui.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('real DOM: Claude question form is source-labelled and bilingual, distinct from DSH, adds no extra buttons, and tool_executed wording never overclaims', { skip: domChrome ? false : 'Chrome/Edge not installed' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-ui-claude-question-'));
  try {
    const fp = join(dir, 'frame.md');
    writeFrame(fp, { goal: 'g', doneWhen: 'd', never: [] });
    const raw = readFileSync(fp, 'utf8');
    const fm = raw.match(/```yaml\n([\s\S]*?)\n```/);
    assert.ok(fm);
    const fdoc = parseDocument(fm![1]);
    fdoc.set('windows', [{ id: 'always', start: '00:00', end: '23:59', depth: 'deep', days: ['all'] }]);
    fdoc.set('quiet', []);
    writeFileSync(fp, raw.replace(fm![0], '```yaml\n' + fdoc.toString() + '\n```'));
    const ledger = new Ledger(join(dir, 'l.jsonl'));
    const claudeReq: AttentionRequest = { id: 'claude-q-dom', source: 'claude', summary: 'Claude 提问：Which mode?（共 1 题）', class: 'decide', priority: 2, noMerge: true, sourceRef: { hookEventName: 'PreToolUse', sessionId: 's-dom', toolName: 'AskUserQuestion', toolUseId: 'toolu_dom' } };
    const dshReq: AttentionRequest = { id: 'dsh-q-dom', source: 'dsh', summary: 'DSH 提问：Which mode?（共 1 题）', class: 'decide', priority: 2 };
    const doneReq: AttentionRequest = { id: 'claude-q-done', source: 'claude', summary: 'Claude 提问：Resolved?（共 1 题）', class: 'decide', priority: 2, noMerge: true, sourceRef: { hookEventName: 'PreToolUse', sessionId: 's-done', toolName: 'AskUserQuestion', toolUseId: 'toolu_done' } };
    ledger.append({ kind: 'request_received', at: '2026-12-17T00:00:00Z', request: claudeReq });
    appendTestAllocation(ledger, claudeReq, { requestIds: ['claude-q-dom'], revision: 1, form: 'now', decidedAt: '2026-12-17T00:00:01Z' });
    ledger.append({ kind: 'request_received', at: '2026-12-17T00:00:00Z', request: dshReq });
    appendTestAllocation(ledger, dshReq, { requestIds: ['dsh-q-dom'], revision: 1, form: 'now', decidedAt: '2026-12-17T00:00:02Z' });
    ledger.append({ kind: 'request_received', at: '2026-12-17T00:00:00Z', request: doneReq });
    appendTestAllocation(ledger, doneReq, { requestIds: ['claude-q-done'], revision: 1, form: 'now', decidedAt: '2026-12-17T00:00:03Z' });
    ledger.append({ kind: 'resolution', at: '2026-12-17T00:00:04Z', resolution: {
      id: 'res-claude-done', requestId: 'claude-q-done', verb: 'answer', by: 'user', capability: 'claude.question', status: 'succeeded', attempt: 1,
      idempotencyKey: 'claude-q-done:answer:1', at: '2026-12-17T00:00:04Z', settledAt: '2026-12-17T00:00:05Z',
      choice: { questionCount: 1, customCount: 0, choiceDiffered: false },
      receipt: { at: '2026-12-17T00:00:05Z', source: 'claude', outcome: 'tool_executed', detail: 'matching PostToolUse' },
    } });
    const broker = new DshApprovalBroker();
    const questions = [{ id: 'q1', question: 'Which mode?', header: 'Mode', options: [{ label: 'Fast' }, { label: 'Safe' }] }];
    broker.openQuestion('claude-q-dom', questions, 'claude.question');
    broker.openQuestion('dsh-q-dom', questions, 'dsh.question');
    const ui = await startUiServer({ port: 0, ledgerPath: ledger.filePath, framePath: fp, workspace: join(dir, 'ws'), token: 'cq-dom-token', dshApprovalBroker: broker });
    try {
      await withRealDom(ui.url, async (ev) => {
        await domWait(ev, "document.querySelectorAll('#todayList .qform').length === 2", 'both question forms rendered', 15000);
        const page = await (await fetch(ui.url)).text();
        assert.equal(page.includes('DSH 提问 — 请在「接下来」回答'), false, 'question note is not hardcoded to DSH');
        assert.ok(page.includes('questionSourceLabel(item&&item.pendingAction,false)') && page.includes('questionSourceLabel(item&&item.pendingAction,true)'), 'question note derives its label from the pending source');
        const readForms = "(() => { var out={}; Array.from(document.querySelectorAll('#todayList .qform')).forEach(function(q){ var c=q.closest('.card'); var title=c&&c.querySelector('.card-title')?c.querySelector('.card-title').textContent:''; out[q.getAttribute('data-qid')]={ aria:q.getAttribute('aria-label'), title:title, formButtons:Array.from(q.querySelectorAll('button')).map(function(b){return b.textContent}), cardButtons:Array.from(c.querySelectorAll('button')).map(function(b){return b.textContent}), actions:Array.from(c.querySelectorAll('.actions button')).map(function(b){return b.textContent}) }; }); return { forms: out, outcomeZh: uiOutcomeLabel('tool_executed', false), outcomeEn: uiOutcomeLabel('tool_executed', true) }; })()";
        const zh = await ev(readForms);
        assert.equal(zh.forms['claude-q-dom'].aria, 'Claude 提问');
        assert.equal(zh.forms['dsh-q-dom'].aria, 'DSH 提问');
        assert.equal(zh.forms['claude-q-dom'].title, 'Claude 提问：Which mode?（共 1 题）');
        assert.equal(zh.forms['dsh-q-dom'].title, 'DSH 提问：Which mode?（共 1 题）');
        assert.deepEqual(zh.forms['claude-q-dom'].formButtons, ['提交回答']);
        assert.deepEqual(zh.forms['claude-q-dom'].cardButtons, ['提交回答'], 'no extra buttons on a Claude question card');
        assert.deepEqual(zh.forms['claude-q-dom'].actions, []);
        assert.deepEqual(zh.forms['dsh-q-dom'].cardButtons, ['提交回答'], 'Claude and DSH question cards have the same local controls');
        assert.equal(zh.outcomeZh, '来源工具已执行（不代表模型采纳答案或任务完成）');
        await ev("setView('hozo'); true");
        await domWait(ev, "document.getElementById('view-hozo').hidden === false && document.getElementById('closedList').textContent.indexOf('Resolved?') >= 0", 'zh closed tool_executed row visible', 12000);
        const closedMetaZh = await ev("(() => { var rows=Array.from(document.querySelectorAll('#closedList .qrow')); var r=rows.find(function(x){var t=x.querySelector('.qtitle'); return t&&t.textContent.indexOf('Resolved?')>=0}); return r&&r.querySelector('.qmeta')?r.querySelector('.qmeta').textContent:''; })()");
        assert.match(closedMetaZh, /来源回执：来源工具已执行（不代表模型采纳答案或任务完成）/);
        assert.equal(/已完成|审批通过|工作成功/.test(closedMetaZh), false, 'tool_executed never renders as generic work success');
        await ev("setView('today'); true");
        await domWait(ev, "document.getElementById('view-today').hidden === false && document.querySelectorAll('#todayList .qform').length === 2", 'back to question forms', 12000);
        await ev("localStorage.setItem('hozo-lang','en'); applyLang(); true");
        await domWait(ev, "document.documentElement.lang === 'en' && document.querySelectorAll('#todayList .qform').length === 2", 'English question forms', 12000);
        const en = await ev(readForms);
        assert.equal(en.forms['claude-q-dom'].aria, 'Claude question');
        assert.equal(en.forms['dsh-q-dom'].aria, 'DSH question');
        assert.equal(en.forms['claude-q-dom'].title, 'Claude question: Which mode? (1 question)');
        assert.equal(en.forms['dsh-q-dom'].title, 'DSH question: Which mode? (1 question)');
        assert.deepEqual(en.forms['claude-q-dom'].formButtons, ['Submit answer']);
        assert.deepEqual(en.forms['claude-q-dom'].cardButtons, ['Submit answer']);
        assert.equal(en.outcomeEn, 'Source tool executed (not model adoption or task completion)');
        assert.equal(/[\u4e00-\u9fff]/.test(en.forms['claude-q-dom'].aria + en.forms['claude-q-dom'].title + en.forms['claude-q-dom'].cardButtons.join(' ')), false, 'Claude question UI has no Chinese leftovers in EN');
        await ev("setView('hozo'); true");
        await domWait(ev, "document.getElementById('view-hozo').hidden === false && document.getElementById('closedList').textContent.indexOf('Claude question: Resolved?') >= 0", 'closed tool_executed row visible', 12000);
        const closedMeta = await ev("(() => { var rows=Array.from(document.querySelectorAll('#closedList .qrow')); var r=rows.find(function(x){var t=x.querySelector('.qtitle'); return t&&t.textContent.indexOf('Resolved?')>=0}); return r&&r.querySelector('.qmeta')?r.querySelector('.qmeta').textContent:''; })()");
        assert.match(closedMeta, /source receipt: Source tool executed \(not model adoption or task completion\)/);
        assert.equal(/Completed|approved|work success/.test(closedMeta), false, 'closed row wording does not claim approval or task success');
      });
    } finally { try { broker.cancel('claude-q-dom'); broker.cancel('dsh-q-dom'); } catch {} await ui.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
