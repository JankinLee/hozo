import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Ledger } from './ledger.js';
import { inboxItems, listedItems, startUiServer, statusPayload, surfacePayload } from './ui.js';
import { DshApprovalBroker } from './approval-bridge.js';
import { applyDshReplyAck, applyDshReplyTurnEnd } from './dsh-reply.js';
import { finishClaudeReply, markClaudeReplyRunning } from './claude-reply.js';
import { traceRequest } from './core/trace.js';
import { invalidateModelStatusCache } from './ui-read-model.js';
import { loadFrame, updateFrameContent } from './frame.js';
import { writeFrame } from './bootstrap.js';
import { attachDistinction, buildDistinction } from './core/distinction.js';
import { ingestRequest } from './ingest.js';
import type { AttentionRequest, Allocation, Frame, LedgerEvent, PreparedAction } from './core/types.js';
import { parseDocument } from 'yaml';

// ui.spec uses the default frame path in many tests: keep a global frame with an all-day window so non-urgent now is due.
const uiRoot = mkdtempSync(join(tmpdir(), 'hozo-ui-root-'));
process.env.HOZO_ATTENTION_DIR = uiRoot;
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


test('window arrival writes delivery; act writes acted', async () => {
  const { ledger, ui } = await setup();
  try {
    const inbox = await fetch(ui.url + 'api/inbox');
    assert.equal(inbox.status, 200);
    const deliveries = ledger.all().filter(e => e.kind === 'delivery');
    assert.equal(deliveries.length, 1);
    assert.equal((deliveries[0] as any).windowArrival, true);
    const act = await fetch(ui.url + 'api/act', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': 'test-token' }, body: JSON.stringify({ id: 'u1' }) });
    assert.equal(act.status, 200);
    assert.equal(ledger.all().filter(e => e.kind === 'acted').length, 1);
    const after = await (await fetch(ui.url + 'api/inbox')).json() as { items: any[] };
    assert.equal(after.items.length, 0);
  } finally {
    await ui.close();
  }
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


test('model config can be read and saved per stage', async () => {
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
    assert.equal(data.judge.key, '••••');
  } finally {
    await ui.close();
    if (prev === undefined) delete process.env.HOZO_CONFIG; else process.env.HOZO_CONFIG = prev;
  }
});


test('migrate encrypts plaintext keys in config', async () => {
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
    assert.match(html, /还在等你/);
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
test('inbox records one surfaced event per request', async () => {
  const { ledger, ui } = await setup();
  try {
    await fetch(ui.url + 'api/inbox');
    await fetch(ui.url + 'api/inbox');
    const surfaced = ledger.all().filter(e => e.kind === 'surfaced');
    assert.equal(surfaced.length, 1);
    const status = await (await fetch(ui.url + 'api/status')).json() as { metrics: { surfaced: number; unacted: number } };
    assert.equal(status.metrics.surfaced, 1);
    assert.equal(status.metrics.unacted, 1);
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




test('self-use can be started from the ui', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-ui-'));
  const selfUsePath = join(dir, 'selfuse.json');
  const ui = await startUiServer({ port: 0, ledgerPath: join(dir, 'l.jsonl'), workspace: join(dir, 'ws'), selfUsePath, token: 'test-token' });
  try {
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
  assert.equal(groups.handled[0].resultLabel, '已代决');
  assert.equal(groups.needsRepair.some(i => i.id === 'repair-item' && i.repairReason === 'invalid-cut'), true);
  // Invariant: a total, exactly-once partition whose counts equal group lengths.
  const allIds = surface.groups.flatMap(g => g.items.map(i => i.id));
  assert.equal(allIds.length, ids.length);
  assert.equal(new Set(allIds).size, ids.length);
  const c = surface.counts;
  assert.equal(c.focus, 1); assert.equal(c.glance, 1); assert.equal(c.upcoming, 1); assert.equal(c.missed, 1);
  assert.equal(c.pausedByHozo, 1); assert.equal(c.deferredByUser, 1); assert.equal(c.digest, 1); assert.equal(c.handled, 1);
  assert.equal(c.closed, 2); assert.equal(c.needsRepair, 1);
  assert.equal(c.dueNow, 2); assert.equal(c.open, 6); assert.equal(c.noAction, 2); assert.equal(c.totalRequests, 11);
  assert.equal(surface.groups.reduce((n, g) => n + g.items.length, 0), c.totalRequests);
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
    await fetch(ui.url + 'api/inbox');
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
    await fetch(ui.url + 'api/inbox');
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
    assert.deepEqual(st.capabilityStatus.filter((x: any) => x.granted).map((x: any) => x.id).sort(), ['low_risk_decide', 'prepare_context', 'reject_pseudo', 'self_heal']);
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
    assert.equal(p2.hitCount, 2);
    assert.equal(p2.lastHit, '2026-12-15T02:00:00.000Z');
    const p6 = j.policies.find((p: any) => p.id === 'P-ATTN-06');
    assert.equal(p6.confirmed, false);
    assert.equal(p6.hitCount, 0);
    assert.equal(p6.lastHit, null);
  } finally { await ui.close(); }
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
  const child = spawn(exe, ['--headless=new', '--disable-gpu', '--no-sandbox', '--disable-dev-shm-usage', '--remote-debugging-port=0', '--user-data-dir=' + profile, '--no-first-run', '--no-default-browser-check', 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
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
    try { return await run(ev); } finally { try { await send('Browser.close'); } catch {} }
  } finally {
    try { ws && ws.close(); } catch {}
    try { child.kill(); } catch {}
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
      assert.equal(/source|decide|p2|accept|defer/.test(String(info.meta).toLowerCase()), false, 'main card meta has no raw internal tokens: ' + info.meta);
      assert.match(info.focus, /接下来 · 3/);
      assert.match(info.pendingMetric, /现在要你处理 3/);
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

      // N6: new outside-window headings and pendingBreakdown follow the language toggle (i18n).
      await ev("localStorage.setItem('hozo-lang','en'); applyLang(); true");
      const enN6 = await ev("({ breakdown: (document.getElementById('pendingBreakdown')||{}).innerText||'', upcoming: (document.getElementById('upcomingTitle')||{}).innerText||'', paused: (document.getElementById('pausedTitle')||{}).innerText||'', missed: (document.getElementById('missedTitle')||{}).innerText||'' })");
      assert.match(enN6.breakdown, /Outside window：Waiting for a window/);
      assert.match(enN6.breakdown, /Window missed/);
      assert.match(enN6.breakdown, /Paused by Hozo/);
      assert.match(enN6.breakdown, /Deferred by you/);
      assert.match(enN6.breakdown, /Read-only digest/);
      assert.match(enN6.breakdown, /Handled by Hozo/);
      assert.match(enN6.breakdown, /Closed/);
      assert.match(enN6.breakdown, /Needs check/);
      assert.match(enN6.upcoming, /Waiting for a window/);
      assert.match(enN6.paused, /Paused by Hozo/);
      assert.match(enN6.missed, /Window missed/);
      await ev("localStorage.setItem('hozo-lang','zh'); applyLang(); true");
      const zhN6 = await ev("({ breakdown: (document.getElementById('pendingBreakdown')||{}).innerText||'' })");
      assert.match(zhN6.breakdown, /窗口外：等窗口/);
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
    assert.equal(html.includes('让 A_attn 起草'), false, 'old A_attn draft button copy is gone');
    assert.equal(html.includes('Draft with A_attn'), false, 'old A_attn draft button copy is gone in EN too');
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
      assert.equal(frameView.text.includes('A_attn'), false, 'no A_attn in the user-facing frame form');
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

      await ev("setSettingsTab('general'); true");
      await domWait(ev, "document.getElementById('urgentEnabled') && document.getElementById('urgentEnabled').checked === true", 'general page ready');
      const general = await ev(`(() => {
        const sec = document.querySelector('#view-settings [data-sec=general]');
        const sw = document.getElementById('urgentEnabled');
        const cs = getComputedStyle(sw);
        return {
          head: (sec.querySelector('.settings-head h2') || {}).innerText || '',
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
      assert.deepEqual(general.groups, ['外观', '紧急通知', '自用', '维护'], 'visible General groups are coherent; empty Domain is hidden');
      assert.equal(general.domainHidden, true);
      assert.equal(/\bAccent\b|\bTools\b|Urgent notifications|\bEnabled\b|\bGranularity\b|\bCount\b|\bDetail\b/.test(general.text), false, 'general page has no leftover English labels');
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
      assert.equal(general.text.includes('A_attn'), false);

      // A real click on the switch label (not just a synthetic change event) toggles the same urgent pref.
      await ev("document.querySelector('.switch-ctl').click(); true");
      await domWait(ev, "document.getElementById('urgentEnabled').checked === false", 'urgent switch label click toggles off');
      assert.equal((await (await fetch(ui.url + 'api/urgent-prefs')).json() as any).enabled, false);
      await ev("document.querySelector('.switch-ctl').click(); true");
      await domWait(ev, "document.getElementById('urgentEnabled').checked === true", 'urgent switch label click toggles on');
      assert.equal((await (await fetch(ui.url + 'api/urgent-prefs')).json() as any).enabled, true);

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
      assert.deepEqual(en.groups, ['Appearance', 'Urgent notifications', 'Self-use', 'Maintenance']);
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
      assert.deepEqual(domains.chips, ['personal', 'work · 当前']);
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

test('real DOM: A_attn disabled banner and ungranted capabilities when Judge/Prepare not ready', { skip: domChrome ? false : 'Chrome/Edge not installed' }, async () => {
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
      await domWait(ev, "!!document.getElementById('autonomyDisabled') && document.querySelectorAll('#autonomyCapabilities .autonomy-row').length === 5", 'readiness disabled autonomy rendered');
      const info = await ev("(() => { var d=document.getElementById('autonomyDisabled'); var rows=Array.from(document.querySelectorAll('#autonomyCapabilities .autonomy-row')).map(function(r){return r.innerText}); var ar=Array.from(document.querySelectorAll('#autonomy .autonomy-row')).map(function(r){return r.innerText}).filter(function(t){return t.indexOf('dsh.approval')>=0}); var heads=Array.from(document.querySelectorAll('#autonomy h3')).map(function(h){return h.innerText}); return { dis: d.innerText, rows: rows, hero: (document.querySelector('#autonomy .brief-eyebrow')||{}).innerText||'', frame: (document.querySelector('#autonomy .brief-frame')||{}).innerText||'', revoke: !!document.getElementById('autonomyRevoke'), actionRows: ar, heads: heads, grantRevoke: !!document.querySelector('#autonomy button') }; })()");
      assert.match(info.dis, /A_attn 未启用/);
      assert.match(info.dis, /Judge/);
      assert.match(info.dis, /Prepare/);
      assert.match(info.hero, /未启用/);
      assert.match(info.frame, /级别 3/);
      assert.equal(info.rows.length, 5);
      assert.equal(info.rows.some((r: string) => r.includes('已授权')), false, 'no capability claims granted while A_attn disabled');
      assert.equal(info.revoke, true, 'revoke stays accessible even when effective level is 0');
      assert.equal(info.actionRows.length, 1);
      assert.match(info.actionRows[0], /未生效/);
      assert.match(info.heads.join(' '), /A_attn 未启用/);
      await ev("window.confirm=()=>true; var s=document.getElementById('autonomyLevel'); s.value='3'; document.getElementById('autonomyNote').value='keep-3'; document.getElementById('autonomySave').click(); true");
      await domWait(ev, "document.getElementById('notice').innerText.indexOf('已保存配置等级 3')>=0", 'unready save toast explains configured vs effective level');
      const toast = await ev("document.getElementById('notice').innerText");
      assert.match(toast, /A_attn 未启用/);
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
      assert.equal(await ev("document.querySelectorAll('#hobsTabs [data-hobs-tab]').length"), 4);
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
  appendTestAllocation(ledger, req, { requestIds: ['obs-ui-1'], revision: 1, form: 'now', reason: 'judge now', decidedAt: now });
  ledger.append({ kind: 'prepared', at: now, requestId: 'obs-ui-1', prepared: { requestId: 'obs-ui-1', kind: 'decision_brief', content: 'PREPARED DRAFT BODY', createdAt: now, engine: 'llm' } });
  ledger.append({ kind: 'surfaced', at: now, requestId: 'obs-ui-1' });
  ledger.append({ kind: 'delivery', at: now, requestId: 'obs-ui-1', form: 'now' });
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
      assert.ok(await ev("!!document.getElementById('hobsActivityChart')"));
      // Routing tab: latest decision chain and recorded reason.
      await ev("document.querySelector('#hobsTabs [data-hobs-tab=routing]').click(); true");
      await domWait(ev, "document.getElementById('hobsRouting').hidden === false && document.getElementById('hobsRouteLatest').textContent.indexOf('最近一次决定') >= 0", 'routing tab rendered');
      const rt = await ev("document.getElementById('hobsRouting').textContent");
      assert.match(rt, /最近一次决定/);
      assert.match(rt, /judge now/);
      assert.match(rt, /逐门槛过程未记录/);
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

test('real DOM: empty current window shows pending breakdown and 查看窗口外 navigation', { skip: domChrome ? false : 'Chrome/Edge not installed' }, async () => {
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
      assert.match(info.text, /等窗口 1/);
      assert.match(info.text, /Hozo 暂缓 1/);
      assert.match(info.breakdown, /窗口外：/);
      assert.match(info.breakdown, /等窗口 1/);
      assert.match(info.breakdown, /Hozo 暂缓 1/);
      
      assert.equal(info.btn.includes('查看窗口外'), true);
      await ev("document.getElementById('emptyGoOutside').click(); true");
      await domWait(ev, "document.getElementById('view-hozo').hidden === false && document.getElementById('view-today').hidden === true", '查看窗口外 navigates to Outside window', 3000);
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
      const initial = await ev("({ sched: document.querySelectorAll('#upcomingList .qrow').length, listed: document.querySelectorAll('#digestList .qrow').length, debt: document.querySelectorAll('#pausedList .qrow').length, schedCount: (document.querySelector('#upcomingList .list-count')||{}).textContent, schedToggle: (document.querySelector('#upcomingList [data-list-toggle]')||{}).textContent, schedExpanded: (document.querySelector('#upcomingList [data-list-toggle]')||{}).getAttribute('aria-expanded'), listedToggle: (document.querySelector('#digestList [data-list-toggle]')||{}).textContent, debtToggle: (document.querySelector('#pausedList [data-list-toggle]')||{}).textContent, title: document.getElementById('upcomingTitle').textContent })");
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
    for (const needle of ['来源原文/路由依据', 'prepared-block', 'prepared-content', 'prepared-edit-box', 'card-secondary', '收下（仅本地）', 'Acknowledge (local only)', 'data-bi-zh', 'uiContentSig']) {
      assert.ok(html.includes(needle), 'UI HTML includes ' + needle);
    }
    assert.equal(html.includes('det.appendChild(el("summary","预备"))'), false, 'old collapsed 预备 details removed');
    assert.equal(html.includes('head.appendChild(el("div",item.request?item.request.summary:item.id,"card-title"))'), false, 'raw summary is no longer always the card title');
    const guide = readFileSync(join(process.cwd(), 'docs', 'USER-GUIDE.md'), 'utf8');
    assert.equal(guide.includes('扫览'), false);
    assert.ok(guide.includes('速览'));
    const readModel = readFileSync(join(process.cwd(), 'src', 'attention', 'ui-read-model.ts'), 'utf8');
    assert.ok(readModel.includes('现在 · 速览'));
  } finally { await ui.close(); }
});

test('R170 real DOM: prepared conclusion primary, judge info secondary, raw summary + bridge behind 来源原文/路由依据, question/pending controls stay prominent', { skip: domChrome ? false : 'Chrome/Edge not installed' }, async () => {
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
      assert.match(snap.detailsSummary, /来源原文\/路由依据/);
      assert.match(snap.detailsText, /"verdict":"PASS"/);
      assert.match(snap.detailsText, /【实现层】/);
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
      assert.match(zh.empty, /查看窗口外 →/);
      // local language choice (no POST): stays over the next poll even though /api/status still reports zh
      await ev("localStorage.setItem('hozo-lang','en'); applyLang(); true");
      const en = await ev("({lang: document.documentElement.lang, stamp: document.getElementById('updated').textContent, brief: document.getElementById('brief').innerText, empty: document.querySelector('#todayList .empty').innerText, hozo: document.getElementById('view-hozo').innerText})");
      assert.equal(en.lang, 'en');
      assert.match(en.stamp, /^updated \d\d:\d\d:\d\d$/);
      assert.match(en.empty, /Next focus window: Tomorrow/);
      assert.match(en.empty, /daemon running/);
      assert.match(en.empty, /View outside window →/);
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
      assert.equal(ariaAfterSwitch.label, 'Editable prepared content', 'textarea aria-label follows the language switch');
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
      // Outside window + Learning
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
      assert.match(enModel.header, /A_attn is not ready · 0 \/ 2 ready/);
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
  const ui = await startUiServer({ port: 0, ledgerPath: ledger.filePath, framePath: fp, workspace: join(dir, 'ws'), token: 'reply-dom-token' });
  try {
    await withRealDom(ui.url, async (ev) => {
      await domWait(ev, "!!document.querySelector('#todayList .dshreply textarea.dshreply-input')", 'DSH reply form rendered', 15000);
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
      assert.match(completed, /DSH 已回复/);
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
  const ui = await startUiServer({ port: 0, ledgerPath: ledger.filePath, framePath: fp, workspace: join(dir, 'ws'), token: 'claude-dom-token', claudeReplyRunner: { start: async (replyId) => { started.push(replyId); }, close: () => {} } });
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
      assert.match(await ev("document.querySelector('[data-claude-reply-state]').textContent"), /Claude 已回复/);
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
  const ui = await startUiServer({ port: 0, ledgerPath: ledger.filePath, framePath: fp, workspace: join(dir, 'ws'), token: 'r14-f3-token' });
  try {
    await withRealDom(ui.url, async (ev) => {
      await domWait(ev, "!!document.querySelector('#glanceList .rowreply .dshreply textarea.dshreply-input')", 'glance DSH reply form rendered', 15000);
      const init = await ev("(() => { var gl=document.querySelector('#glanceList'); var dg=document.querySelector('#digestList'); return { glance: !!gl.querySelector('.rowreply .dshreply textarea.dshreply-input'), digest: !!dg.querySelector('.rowreply .dshreply textarea.dshreply-input'), focusReply: !!document.querySelector('#todayList .dshreply'), glTitle: gl.querySelector('.qtitle') ? gl.querySelector('.qtitle').textContent : '' }; })()");
      assert.equal(init.glance, true, 'glance DSH turn_end has reply textarea');
      assert.equal(init.digest, true, 'digest DSH turn_end has reply textarea');
      assert.equal(init.focusReply, false, 'this fixture has no focus DSH item');
      assert.match(init.glTitle, /glance reply eligible/);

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
  const ui = await startUiServer({ port: 0, ledgerPath: ledger.filePath, framePath: fp, workspace: join(dir, 'ws'), token: 'r16-rows-token', claudeReplyRunner: { start: async (replyId) => { started.push(replyId); }, close: () => {} } });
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
  const started: string[] = [];
  const ui = await startUiServer({ port: 0, ledgerPath: ledger.filePath, framePath: fp, workspace: join(dir, 'ws'), token: 'r16-handled-token', claudeReplyRunner: { start: async (replyId) => { started.push(replyId); }, close: () => {} } });
  try {
    await withRealDom(ui.url, async (ev) => {
      await domWait(ev, "!!document.querySelector('#handledList .rowreply .claudereply textarea.claudereply-input')", 'handled Claude reply form rendered', 15000);
      const init = await ev("(() => { var hl=document.querySelector('#handledList'); var rows=Array.from(hl.querySelectorAll('.qrow')); function rowFor(fragment){return rows.find(function(r){var t=r.querySelector('.qtitle'); return t&&t.textContent.indexOf(fragment)>=0})} var oldRow=rowFor('OLD Stop'), newRow=rowFor('NEW merged'), dshRow=rowFor('DSH handled'), plainRow=rowFor('普通已办'); return { rows: rows.length, claudeOld: oldRow?oldRow.querySelectorAll('.rowreply .claudereply textarea.claudereply-input').length:0, claudeNew: newRow?newRow.querySelectorAll('.rowreply .claudereply textarea.claudereply-input').length:0, dsh: dshRow?dshRow.querySelectorAll('.rowreply .dshreply textarea.dshreply-input').length:0, plainSlots: plainRow?plainRow.querySelectorAll('.rowreply').length:0, oldStale: !!(oldRow&&oldRow.querySelector('[data-claude-reply-stale]')), newStale: !!(newRow&&newRow.querySelector('[data-claude-reply-stale]')), oldSummary: oldRow&&oldRow.querySelector('details.rowreply > summary')?oldRow.querySelector('details.rowreply > summary').textContent:'', newSummary: newRow&&newRow.querySelector('details.rowreply > summary')?newRow.querySelector('details.rowreply > summary').textContent:'', openCount: Array.from(hl.querySelectorAll('details.rowreply')).filter(function(d){return d.open}).length, claudeReplySlots: hl.querySelectorAll('.rowreply .claudereply textarea.claudereply-input').length, dshReplySlots: hl.querySelectorAll('.rowreply[data-reply-source=dsh] textarea.dshreply-input').length }; })()");
      assert.equal(init.rows, 4, 'four handled rows are rendered');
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

      await ev("document.querySelector('#tabs button[data-view=hozo]').click(); true");
      await domWait(ev, "document.getElementById('view-hozo').hidden === false", 'outside window view visible');
      await ev("(() => { var rows=Array.from(document.querySelectorAll('#handledList .qrow')); var row=rows.find(function(r){var t=r.querySelector('.qtitle'); return t&&t.textContent.indexOf('NEW merged')>=0}); var det=row.querySelector('details.rowreply'); det.open=true; var ta=det.querySelector('textarea.claudereply-input'); ta.value='reply from handled UI'; ta.dispatchEvent(new Event('input',{bubbles:true})); det.querySelector('[data-claude-reply-submit]').click(); return true; })()");
      await domWait(ev, "(() => { var rows=Array.from(document.querySelectorAll('#handledList .qrow')); var row=rows.find(function(r){var t=r.querySelector('.qtitle'); return t&&t.textContent.indexOf('NEW merged')>=0}); return !!row && !!row.querySelector('[data-claude-reply-state]'); })()", 'handled Claude reply submitted state', 12000);
      let claudeReplies = ledger.all().filter((e): e is Extract<LedgerEvent, { kind: 'claude_reply' }> => e.kind === 'claude_reply').map(e => e.reply);
      assert.equal(claudeReplies.length, 1);
      assert.equal(claudeReplies[0].itemId, newReq.id);
      assert.equal(claudeReplies[0].text, 'reply from handled UI');
      assert.equal(claudeReplies[0].state, 'submitting');
      assert.deepEqual(started, [claudeReplies[0].replyId], 'handled UI submit reached the Claude reply runner');
      assert.equal(claudeReplies.some(r => r.itemId === transcriptAlias.id), false, 'the merged transcript alias is not a separate reply target');

      await ev("(() => { var rows=Array.from(document.querySelectorAll('#handledList .qrow')); var row=rows.find(function(r){var t=r.querySelector('.qtitle'); return t&&t.textContent.indexOf('DSH handled')>=0}); var det=row.querySelector('details.rowreply'); det.open=true; var ta=det.querySelector('textarea.dshreply-input'); ta.value='reply from handled DSH'; ta.dispatchEvent(new Event('input',{bubbles:true})); det.querySelector('[data-dsh-reply-submit]').click(); return true; })()");
      await domWait(ev, "(() => { var rows=Array.from(document.querySelectorAll('#handledList .qrow')); var row=rows.find(function(r){var t=r.querySelector('.qtitle'); return t&&t.textContent.indexOf('DSH handled')>=0}); return !!row && !!row.querySelector('[data-dsh-reply-state]'); })()", 'handled DSH reply submitted state', 12000);
      const dshReplies = ledger.all().filter((e): e is Extract<LedgerEvent, { kind: 'dsh_reply' }> => e.kind === 'dsh_reply').map(e => e.reply);
      assert.equal(dshReplies.length, 1);
      assert.equal(dshReplies[0].itemId, dshReq.id);
      assert.equal(dshReplies[0].text, 'reply from handled DSH');
      assert.equal(dshReplies[0].state, 'submitted');
    });
  } finally { await ui.close(); }
});

test('R17 model API exposes readiness and test usability (mock ok stays 200)', async () => {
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
    assert.equal(mj.usable, false, 'mock test is explicitly not usable for A_attn');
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

test('R17 real DOM: readiness strip 0/2 to 2/2, explicit Model CTA focus, inline saved results, completion outlets', { skip: domChrome ? false : 'Chrome/Edge not installed' }, async () => {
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
      assert.match(hdr0.header, /A_attn 未就绪/);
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
      assert.match(ban1.text, /A_attn 未启用 · 已就绪 1 \/ 2/);
      assert.match(ban1.text, /Judge ✓ 已就绪/);
      assert.match(ban1.text, /Prepare ✗ 缺少 API Key/);
      assert.match(ban1.cta, /配置模型 →/);
      await ev("(() => { var k=document.getElementById('model-prepare-key'); k.value='sk-test-prepare-5678'; k.dispatchEvent(new Event('input',{bubbles:true})); return true; })()");
      await ev("document.querySelector('#modelCfg .model-stage[data-stage=prepare] .model-actions button').click(); true");
      await domWait(ev, "document.getElementById('readinessStrip').innerText.indexOf('A_attn 已就绪') >= 0 && document.getElementById('readinessStrip').innerText.indexOf('2 / 2') >= 0", '2/2 ready after prepare save', 15000);
      const rd2 = await ev("({ strip: document.getElementById('readinessStrip').innerText, header: document.getElementById('modelHeader').innerText, next: (document.getElementById('modelNextAction')||{}).innerText||'', pres: document.getElementById('model-prepare-result').innerText, jres: document.getElementById('model-judge-result').innerText, banner: !!document.getElementById('autonomyDisabled') })");
      assert.match(rd2.strip, /A_attn 已就绪/);
      assert.match(rd2.strip, /2 \/ 2/);
      assert.match(rd2.header, /✓ A_attn 已就绪/);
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
      assert.match(strip2.text, /A_attn 已就绪/);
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
      assert.equal(mockRes.text, '已保存为 Mock 演示模型；它不能启用 A_attn。请选择真实提供方并填写 API Key。');
      assert.equal(mockRes.cls.includes('warn'), true);
      assert.equal(mockRes.cls.includes('ok'), false, 'mock is never shown as green/ready');
      assert.equal(mockRes.role, 'status');
      assert.match(mockRes.chip, /Mock 演示模型，不能启用 A_attn/);
      assert.match(mockRes.header, /0 \/ 2/);
      assert.match(mockRes.strip, /0 \/ 2/);
      assert.equal(mockRes.test, false, 'mock stage is testable again after save');
      await ev("document.querySelectorAll('#modelCfg .model-stage[data-stage=judge] .model-actions button')[1].click(); true");
      await domWait(ev, "document.getElementById('model-judge-result').innerText.indexOf('连接成功，但 Mock') >= 0", 'mock test warning shown', 10000);
      const mockTest = await ev("({text:document.getElementById('model-judge-result').innerText, cls:document.getElementById('model-judge-result').className, role:document.getElementById('model-judge-result').getAttribute('role')})");
      assert.equal(mockTest.text, '连接成功，但 Mock 只是演示模型，不能启用 A_attn。请选择真实提供方并填写 API Key。');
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
      await domWait(ev, "!!document.getElementById('readinessStrip') && document.getElementById('readinessStrip').innerText.indexOf('A_attn 已就绪') >= 0", 'ready readiness strip from global model', 15000);
      const st0 = await ev("({strip:document.getElementById('readinessStrip').innerText, buttons:Array.from(document.querySelectorAll('#readinessStrip button')).map(function(b){return b.innerText}).join('|'), header:document.getElementById('modelHeader').innerText, next:(document.getElementById('modelNextAction')||{}).innerText||''})");
      assert.match(st0.strip, /A_attn 已就绪/);
      assert.match(st0.strip, /2 \/ 2/);
      assert.match(st0.strip, /判断 deepseek-flash/);
      assert.equal(st0.strip.includes('下一步：接入一个来源'), false, 'usable source exists → no source CTA');
      assert.match(st0.strip, /查看自主等级/);
      assert.match(st0.header, /✓ A_attn 已就绪/);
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
      assert.match(pr.strip, /A_attn 已就绪/);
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
