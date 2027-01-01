import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { readSelfUse, renderSelfUse, selfUseStatus, startSelfUse } from './selfuse.js';
import type { LedgerEvent } from '../core/types.js';

test('self-use start persists and does not reset', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'hozo-su-')), 'selfuse.json');
  const first = startSelfUse(file, new Date('2026-12-01T00:00:00Z'));
  const second = startSelfUse(file, new Date('2026-12-02T00:00:00Z'));
  assert.equal(second.startedAt, first.startedAt);
  assert.equal(readSelfUse(file)?.startedAt, first.startedAt);
});

test('self-use completes after 7 days with 20 requests and 3 acts', () => {
  const state = { startedAt: '2026-12-01T00:00:00Z', targetDays: 7 };
  const events: LedgerEvent[] = [];
  for (let i = 0; i < 20; i++) events.push({ kind: 'request_received', at: '2026-12-02T00:00:00Z', request: { id: 'r' + i, source: 'test', summary: 'x', class: 'signal', priority: 1 } });
  for (let i = 0; i < 3; i++) events.push({ kind: 'delivery', at: '2026-12-03T00:00:00Z', requestId: 'r' + i, form: 'now' });
  const status = selfUseStatus(state, events, new Date('2026-12-09T00:00:00Z'));
  assert.equal(status.elapsedDays, 7);
  assert.equal(status.requests, 20);
  assert.equal(status.acts, 3);
  assert.equal(status.complete, true);
  assert.match(renderSelfUse(status), /COMPLETE/);
});

test('self-use acts count acted once and ignore same-request legacy delivery', () => {
  const state = { startedAt: '2026-12-01T00:00:00Z', targetDays: 7 };
  const events: LedgerEvent[] = [
    { kind: 'request_received', at: '2026-12-02T00:00:00Z', request: { id: 'r1', source: 'test', summary: 'x', class: 'signal', priority: 1 } },
    { kind: 'delivery', at: '2026-12-03T00:00:00Z', requestId: 'r1', form: 'now' },
    { kind: 'acted', at: '2026-12-03T00:00:00Z', requestId: 'r1', form: 'now' },
  ];
  assert.equal(selfUseStatus(state, events, new Date('2026-12-03T01:00:00Z')).acts, 1);
});

test('self-use does not complete early', () => {
  const state = { startedAt: '2026-12-01T00:00:00Z', targetDays: 7 };
  const events: LedgerEvent[] = [{ kind: 'request_received', at: '2026-12-02T00:00:00Z', request: { id: 'r1', source: 'test', summary: 'x', class: 'signal', priority: 1 } }];
  const status = selfUseStatus(state, events, new Date('2026-12-05T00:00:00Z'));
  assert.equal(status.complete, false);
  assert.equal(status.requests, 1);
  assert.match(renderSelfUse(status), /in progress/);
});
