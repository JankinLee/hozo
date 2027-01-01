import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { parseDocument } from 'yaml';
import { Ledger } from '../infrastructure/ledger.js';
import { startUiServer } from '../transport/ui.js';
import { writeFrame } from '../application/bootstrap.js';
import { attachDistinction } from '../core/distinction.js';
import { deriveMemories } from '../application/autonomy-memory.js';
import type { Allocation, AttentionRequest, Frame, LedgerEvent, PreparedAction } from '../core/types.js';

const uiRoot = mkdtempSync(join(tmpdir(), 'hozo-n3-producers-root-'));
process.env.HOZO_ATTENTION_DIR = uiRoot;
{
  const fpath = join(uiRoot, 'frames', 'work.md');
  writeFrame(fpath, { goal: '测试目标', doneWhen: '测试完成', never: ['noise'] });
  const txt = readFileSync(fpath, 'utf8');
  const m = txt.match(/```yaml\n([\s\S]*?)\n```/);
  if (m) {
    const doc = parseDocument(m[1]);
    doc.set('windows', [{ id: 'always', start: '00:00', end: '23:59', depth: 'deep', days: ['all'] }]);
    doc.set('quiet', []);
    writeFileSync(fpath, txt.replace(m[0], '```yaml\n' + doc.toString() + '```'));
  }
}
const uiTestFrame: Frame = { domain: 'work', version: 1, status: 'active', todo: [], goal: [], inScope: [], outOfScope: [], never: [], notManaged: [], windows: [], priorityRules: [], raw: {} };
const baseRequest: AttentionRequest = { id: 'u1', source: 'test', summary: '选择方案 A', class: 'decide', priority: 2 };
const baseAllocation: Allocation = { requestIds: ['u1'], disposition: 'accept', release: 'wait', execution: 'n/a', form: 'now', priority: 2, visibility: 'surfaced', mergedFrom: [], priorRefs: [], reason: 'decide', decidedAt: '2026-12-13T00:00:00Z' };
const prepared: PreparedAction = { requestId: 'u1', kind: 'decision_brief', content: 'draft content', createdAt: '2026-12-13T00:00:00Z' };

function seedRequest(ledger: Ledger, id: string, content = 'draft content') {
  const request = { ...baseRequest, id, summary: '选择方案 ' + id };
  const allocation = { ...baseAllocation, requestIds: [id] };
  const distinction = attachDistinction(request, uiTestFrame, allocation);
  ledger.append({ kind: 'request_received', at: '2026-12-13T00:00:00Z', request });
  ledger.append({ kind: 'allocation', at: '2026-12-13T00:00:00Z', allocation });
  ledger.append({ kind: 'distinction', at: '2026-12-13T00:00:00Z', distinction });
  ledger.append({ kind: 'prepared', at: '2026-12-13T00:00:01Z', requestId: id, prepared: { ...prepared, requestId: id, content } });
}

async function setupUi() {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-n3-producers-'));
  const ledger = new Ledger(join(dir, 'l.jsonl'));
  const ui = await startUiServer({ port: 0, ledgerPath: ledger.filePath, workspace: join(dir, 'ws'), token: 'test-token' });
  const base = ui.url.replace(/\/$/, '');
  const post = (path: string, body: any) => fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': 'test-token' }, body: JSON.stringify(body) });
  return { dir, ledger, ui, post };
}

test('HTTP /api/act derives edited from editedText, persists it, ignores forged boolean, and yields prepare:edited memory', async () => {
  const { ledger, ui, post } = await setupUi();
  try {
    for (const id of ['u1', 'u2', 'u3']) seedRequest(ledger, id);
    // Normal UI path: window-arrival delivery first, then Act only appends acted.
    await post('/api/window-arrivals', {});
    assert.equal(ledger.all().filter(e => e.kind === 'delivery' && e.windowArrival === true).length, 3);
    const r1 = await post('/api/act', { id: 'u1', editedText: '  draft content changed  ' });
    assert.equal(r1.status, 200);
    const a1 = ledger.all().filter((e): e is Extract<LedgerEvent, { kind: 'acted' }> => e.kind === 'acted' && e.requestId === 'u1').at(-1);
    assert.equal(a1?.edited, true);
    assert.equal(a1?.editedText, 'draft content changed');
    const deliveriesU1 = ledger.all().filter(e => e.kind === 'delivery' && e.requestId === 'u1');
    assert.equal(deliveriesU1.length, 1);
    assert.equal((deliveriesU1[0] as any).windowArrival, true);
    assert.equal((deliveriesU1[0] as any).editedText, undefined, 'normal windowArrival delivery must not carry editedText');

    const r2 = await post('/api/act', { id: 'u2', editedText: 'draft content', edited: true });
    assert.equal(r2.status, 200);
    const a2 = ledger.all().filter((e): e is Extract<LedgerEvent, { kind: 'acted' }> => e.kind === 'acted' && e.requestId === 'u2').at(-1);
    assert.equal(a2?.edited, false, 'same text must derive edited=false even if the client says true');
    assert.equal(a2?.editedText, undefined);

    const r3 = await post('/api/act', { id: 'u3', editedText: 'another draft content' });
    assert.equal(r3.status, 200);
    const memory = deriveMemories(ledger.all(), new Date()).find(m => m.topic === 'prepare' && m.claim.topic === 'prepare' && m.claim.signal === 'edited');
    assert.ok(memory, 'prepare:edited memory derives from the real API path');
    assert.equal(memory.status, 'active');
    assert.equal(memory.support.length, 2);
    assert.deepEqual(memory.support.map(ref => ref.requestId).sort(), ['u1', 'u3']);
  } finally { await ui.close(); }
});

test('no prior delivery: 409 then override with the same editedText payload persists both delivery and acted text', async () => {
  const { ledger, ui, post } = await setupUi();
  try {
    const now = new Date().toISOString();
    for (let i = 0; i < 6; i++) ledger.append({ kind: 'delivery', at: now, requestId: 'old' + i, form: 'now' });
    seedRequest(ledger, 'u2');
    const payload = { id: 'u2', editedText: 'override edited text' };
    const blocked = await post('/api/act', payload);
    assert.equal(blocked.status, 409);
    assert.equal(ledger.all().filter(e => e.kind === 'acted' && e.requestId === 'u2').length, 0);
    const override = await post('/api/act', { ...payload, override: true });
    assert.equal(override.status, 200);
    const acted = ledger.all().find((e): e is Extract<LedgerEvent, { kind: 'acted' }> => e.kind === 'acted' && e.requestId === 'u2');
    const delivery = ledger.all().find((e): e is Extract<LedgerEvent, { kind: 'delivery' }> => e.kind === 'delivery' && e.requestId === 'u2');
    assert.equal(acted?.override, true);
    assert.equal(acted?.edited, true);
    assert.equal(acted?.editedText, 'override edited text');
    assert.equal(delivery?.override, true);
    assert.equal(delivery?.edited, true);
    assert.equal(delivery?.editedText, 'override edited text');
    assert.equal(ledger.all().filter(e => e.kind === 'delivery' && e.requestId === 'u2').length, 1);
  } finally { await ui.close(); }
});

test('GET /api/memory + POST ack/retire append memory_feedback and change derived lifecycle', async () => {
  const { ledger, ui, post } = await setupUi();
  try {
    const req: AttentionRequest = { id: 'm1', source: 'test', summary: 'memory api', class: 'signal', priority: 1, kind: 'task' };
    ledger.append({ kind: 'request_received', at: '2026-12-14T00:00:00Z', request: req });
    ledger.append({ kind: 'allocation', at: '2026-12-14T00:00:00Z', allocation: { ...baseAllocation, requestIds: ['m1'], priority: 1 } });
    ledger.append({ kind: 'ignore', at: '2026-12-14T00:00:01Z', requestId: 'm1' });
    const before = deriveMemories(ledger.all(), new Date()).find(m => m.topic === 'timing');
    assert.ok(before);
    const list = await (await fetch(ui.url + 'api/memory')).json() as any;
    assert.equal(list.items.some((m: any) => m.id === before.id), true);
    assert.ok(Array.isArray(list.holds));
    const ack = await post('/api/memory/ack', { id: before.id });
    assert.equal(ack.status, 200);
    const afterAck = deriveMemories(ledger.all(), new Date()).find(m => m.id === before.id)!;
    assert.ok(afterAck.acknowledgedAt);
    assert.equal(afterAck.status, before.status);
    const retireNoConfirm = await post('/api/memory/retire', { id: before.id });
    assert.equal(retireNoConfirm.status, 400);
    const retire = await post('/api/memory/retire', { id: before.id, confirm: true });
    assert.equal(retire.status, 200);
    const afterRetire = deriveMemories(ledger.all(), new Date()).find(m => m.id === before.id)!;
    assert.equal(afterRetire.status, 'retired');
    assert.ok(afterRetire.retiredAt);
    const active = await (await fetch(ui.url + 'api/memory?status=active')).json() as any;
    assert.equal(active.items.some((m: any) => m.id === before.id), false);
    assert.equal(afterRetire.status, 'retired', 'retire is terminal even with newer independent evidence');
  } finally { await ui.close(); }
});


test('UI client HTML wires the Act button, editable prepared textarea, and 409 payload reuse with editedText', async () => {
  const { ui } = await setupUi();
  try {
    const html = await (await fetch(ui.url)).text();
    assert.ok(html.includes('prepared-edit'), 'editable prepared textarea exists');
    assert.ok(html.includes('actItem(item.id,actBtn,editBox?editBox.value:undefined)'), 'Act button sends the textarea text');
    assert.ok(html.includes('payload.editedText=editedText'), 'actItem includes editedText in its payload');
    assert.ok(html.includes('Object.assign({},payload,{override:true})'), '409 confirm reuses the same payload (editedText retained)');
    assert.equal(/samples\s*≥\s*3|samples\s*≥\s*10|regret\s*≤\s*0\.2|样本\s*≥\s*3|样本\s*≥\s*10|后悔率\s*≤\s*0\.2|下一等级|自动证据不足|evidence-insufficient/.test(html), false, 'full HTML has no stale static evidence-gate copy');
  } finally { await ui.close(); }
});


test('editedText compares full trimmed text before the 4000 cap; cleared text is edited with no text; HTTP edited boolean is ignored', async () => {
  const { ledger, ui, post } = await setupUi();
  try {
    const long = 'a'.repeat(5000);
    seedRequest(ledger, 'u-long', long);
    await post('/api/window-arrivals', {});
    const rLong = await post('/api/act', { id: 'u-long', editedText: long, override: true });
    assert.equal(rLong.status, 200);
    const actedLong = ledger.all().filter((e): e is Extract<LedgerEvent, { kind: 'acted' }> => e.kind === 'acted' && e.requestId === 'u-long').at(-1);
    assert.equal(actedLong?.edited, false, 'unchanged 5000-char text must compare equal before the storage cap');
    assert.equal(actedLong?.editedText, undefined);

    seedRequest(ledger, 'u-clear', 'something here');
    await post('/api/window-arrivals', {});
    const rClear = await post('/api/act', { id: 'u-clear', editedText: '   ', override: true });
    assert.equal(rClear.status, 200);
    const actedClear = ledger.all().find((e): e is Extract<LedgerEvent, { kind: 'acted' }> => e.kind === 'acted' && e.requestId === 'u-clear');
    assert.equal(actedClear?.edited, true, 'clearing non-empty prepared text is an edit');
    assert.equal(actedClear?.editedText, undefined, 'cleared text has nothing to persist');

    seedRequest(ledger, 'u-forge', 'original');
    await post('/api/window-arrivals', {});
    const rForge = await post('/api/act', { id: 'u-forge', edited: true, override: true });
    assert.equal(rForge.status, 200);
    const actedForge = ledger.all().find((e): e is Extract<LedgerEvent, { kind: 'acted' }> => e.kind === 'acted' && e.requestId === 'u-forge');
    assert.equal(actedForge?.edited, false, 'legacy HTTP edited:true without editedText must not be trusted');
    assert.equal(actedForge?.editedText, undefined);

    seedRequest(ledger, 'u-trunc', 'original');
    await post('/api/window-arrivals', {});
    const rTrunc = await post('/api/act', { id: 'u-trunc', editedText: 'b'.repeat(5000), override: true });
    assert.equal(rTrunc.status, 200);
    const actedTrunc = ledger.all().find((e): e is Extract<LedgerEvent, { kind: 'acted' }> => e.kind === 'acted' && e.requestId === 'u-trunc');
    assert.equal(actedTrunc?.edited, true);
    assert.equal(actedTrunc?.editedText?.length, 4000, 'storage is capped at 4000 chars after full-text comparison');
    assert.equal(actedTrunc?.editedText, 'b'.repeat(4000));

    const memory = deriveMemories(ledger.all(), new Date()).find(m => m.topic === 'prepare' && m.claim.topic === 'prepare' && m.claim.signal === 'edited');
    assert.ok(memory);
    assert.deepEqual(memory.support.map(ref => ref.requestId).sort(), ['u-clear', 'u-trunc']);
  } finally { await ui.close(); }
});
