import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { readJsonArray, readJsonlSourceFile, type GenericConfig, type GenericCursor } from './generic.js';

const cfg: GenericConfig = { adapter: 'json_array', key: 'dispatchId', fields: { summary: 'objective', status: 'status' } };
const empty: GenericCursor = { items: {}, lines: {} };

function writeArray(items: unknown[]): string {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-gen-'));
  const file = join(dir, 'items.json');
  writeFileSync(file, JSON.stringify(items));
  return file;
}

const base = [
  { dispatchId: 'd1', objective: 'A', status: 'interrupted', lastAttemptAt: 't1' },
  { dispatchId: 'd2', objective: 'B', status: 'completed', lastAttemptAt: 't1' },
];

test('baseline read emits nothing and records keys', () => {
  const file = writeArray(base);
  const r = readJsonArray('demo', file, cfg, empty);
  assert.equal(r.requests.length, 0);
  assert.ok(Object.keys(r.cursor.items).length >= 2);
});

test('status change emits one request', () => {
  const file = writeArray(base);
  const first = readJsonArray('demo', file, cfg, empty);
  writeFileSync(file, JSON.stringify([{ ...base[0], status: 'completed', lastAttemptAt: 't2' }, base[1]]));
  const second = readJsonArray('demo', file, cfg, first.cursor);
  assert.equal(second.requests.length, 1);
  assert.equal(second.requests[0].class, 'outcome');
});

test('new item emits one request', () => {
  const file = writeArray(base);
  const first = readJsonArray('demo', file, cfg, empty);
  writeFileSync(file, JSON.stringify([...base, { dispatchId: 'd3', objective: 'C', status: 'interrupted', lastAttemptAt: 't2' }]));
  const second = readJsonArray('demo', file, cfg, first.cursor);
  assert.equal(second.requests.length, 1);
  assert.equal(second.requests[0].class, 'decide');
});


test('empty json_array baseline then new item emits one request', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-gen-empty-'));
  const file = join(dir, 'items.json');
  writeFileSync(file, '[]');
  const first = readJsonArray('demo', file, cfg, empty);
  assert.equal(first.requests.length, 0);
  writeFileSync(file, JSON.stringify([base[0]]));
  const second = readJsonArray('demo', file, cfg, first.cursor);
  assert.equal(second.requests.length, 1);
  assert.equal(second.requests[0].id, 'demo:d1:interrupted');
});
test('backfill emits all and is idempotent on a second run', () => {
  const file = writeArray(base);
  const r = readJsonArray('demo', file, cfg, empty, { backfill: true });
  assert.equal(r.requests.length, 2);
  const again = readJsonArray('demo', file, cfg, r.cursor, { backfill: true });
  assert.equal(again.requests.length, 0);
});


test('json_array tolerates a UTF-8 BOM', () => {
  const dir = mkdtempSync(join(tmpdir(), "hozo-gen-"));
  const file = join(dir, 'items.json');
  writeFileSync(file, '\uFEFF' + JSON.stringify(base));
  const r = readJsonArray('demo', file, cfg, empty, { backfill: true });
  assert.equal(r.requests.length, 2);
});
test('jsonl baseline then append', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-gen-'));
  const file = join(dir, 'items.jsonl');
  writeFileSync(file, JSON.stringify(base[0]) + '\n');
  const lcfg: GenericConfig = { ...cfg, adapter: 'jsonl' };
  const first = readJsonlSourceFile('demo', file, lcfg, empty);
  assert.equal(first.requests.length, 0);
  appendFileSync(file, JSON.stringify(base[1]) + '\n');
  const second = readJsonlSourceFile('demo', file, lcfg, first.cursor);
  assert.equal(second.requests.length, 1);
});

test('E1: generic sourceRef is sanitized to dispatchId + status (json_array and jsonl)', () => {
  const secretItem = { ...base[0], instruction: 'PRIVATE-INSTRUCTION-XYZ', capsule: { token: 'capsule-secret' }, authorization: 'Bearer leak' };
  const file = writeArray([secretItem]);
  const r = readJsonArray('demo', file, cfg, empty, { backfill: true });
  assert.equal(r.requests.length, 1);
  assert.deepEqual(r.requests[0].sourceRef, { dispatchId: 'd1', status: 'interrupted' });
  assert.equal(JSON.stringify(r.requests[0]).includes('PRIVATE-INSTRUCTION-XYZ'), false);
  assert.equal(JSON.stringify(r.requests[0]).includes('capsule-secret'), false);
  assert.equal(JSON.stringify(r.requests[0]).includes('Bearer leak'), false);

  const dir = mkdtempSync(join(tmpdir(), 'hozo-gen-ref-'));
  const lfile = join(dir, 'items.jsonl');
  writeFileSync(lfile, JSON.stringify(secretItem) + '\n');
  const lr = readJsonlSourceFile('demo', lfile, { ...cfg, adapter: 'jsonl' }, empty, { backfill: true });
  assert.equal(lr.requests.length, 1);
  assert.deepEqual(lr.requests[0].sourceRef, { dispatchId: 'd1', status: 'interrupted' });

  const noStatus = readJsonArray('notes', file, { adapter: 'json_array', key: 'dispatchId' }, empty, { backfill: true });
  assert.deepEqual(noStatus.requests[0].sourceRef, { dispatchId: 'd1' });
});

test('jsonl malformed lines block and a half-written tail waits for completion', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-gen-cursor-'));
  const file = join(dir, 'items.jsonl');
  const lcfg: GenericConfig = { ...cfg, adapter: 'jsonl' };
  const r1 = JSON.stringify({ dispatchId: 'd1', objective: 'A', status: 'interrupted', lastAttemptAt: 't1' });
  const r2 = JSON.stringify({ dispatchId: 'd2', objective: 'B', status: 'interrupted', lastAttemptAt: 't2' });
  writeFileSync(file, 'not-json\n' + r1 + '\n');
  const blocked = readJsonlSourceFile('demo', file, lcfg, empty, { backfill: true });
  assert.equal(blocked.requests.length, 0);
  assert.ok(blocked.warnings.length >= 1);
  assert.equal(blocked.cursor.lines[file], 0);
  const cut = Math.floor(r2.length / 2);
  writeFileSync(file, r1 + '\n' + r2.slice(0, cut));
  const first = readJsonlSourceFile('demo', file, lcfg, blocked.cursor, { backfill: true });
  assert.equal(first.requests.length, 1, 'complete record read; half-written tail waits');
  assert.equal(first.requests[0].id, 'demo:d1:interrupted');
  assert.equal(first.cursor.lines[file], 1);
  appendFileSync(file, r2.slice(cut) + '\n');
  const second = readJsonlSourceFile('demo', file, lcfg, first.cursor, { backfill: true });
  assert.equal(second.requests.length, 1);
  assert.equal(second.requests[0].id, 'demo:d2:interrupted');
});

test('generic source: structured options are validated, bounded and keep the source read-only', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-gen-options-'));
  const file = join(dir, 'items.jsonl');
  const item = {
    attentionId: 'choice-1',
    status: 'pending',
    summary: 'Pick one',
    options: [
      { id: 'a', label: '方案 A', description: 'first' },
      { id: 'b', label: '方案 B' },
      { id: 'bad id', label: 'dropped' },
      { id: 'a', label: 'duplicate' },
    ],
  };
  writeFileSync(file, JSON.stringify(item) + '\n');
  const lcfg: GenericConfig = { adapter: 'jsonl', key: 'attentionId', fields: { summary: 'summary', status: 'status' } };
  const first = readJsonlSourceFile('agent-decisions', file, lcfg, empty, { backfill: true });
  assert.equal(first.requests.length, 1);
  assert.deepEqual(first.requests[0].options, [
    { id: 'a', label: '方案 A', description: 'first' },
    { id: 'b', label: '方案 B' },
  ]);
  assert.equal(first.requests[0].noMerge, true, 'explicit choices must not be merged into another request');
  assert.deepEqual(first.requests[0].sourceRef, { dispatchId: 'choice-1', status: 'pending' }, 'unknown fields do not leak into sourceRef');
  assert.equal(readFileSync(file, 'utf8'), JSON.stringify(item) + '\n', 'reading never rewrites the source file');
});

test('generic source: options can be mapped from a configured field and absent options stay inert', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-gen-options-map-'));
  const file = join(dir, 'items.json');
  writeFileSync(file, JSON.stringify([{ id: 'x', title: 'Notify', choices: [{ id: 'ok', label: 'OK' }] }]));
  const mapped = readJsonArray('notes', file, { adapter: 'json_array', key: 'id', fields: { summary: 'title', options: 'choices' } }, empty, { backfill: true });
  assert.deepEqual(mapped.requests[0].options, [{ id: 'ok', label: 'OK' }]);
  const plain = readJsonArray('notes', writeArray(base), { adapter: 'json_array', key: 'dispatchId', fields: { summary: 'objective', status: 'status' } }, empty, { backfill: true });
  assert.equal(plain.requests[0].options, undefined);
  assert.equal(plain.requests[0].noMerge, undefined);
});
