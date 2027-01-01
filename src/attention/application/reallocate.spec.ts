import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Ledger } from '../infrastructure/ledger.js';
import { reallocateWithJudge } from './reallocate.js';
import type { AttentionRequest, Frame, JudgeSnapshot } from '../core/types.js';

const frame: Frame = {
  domain: 'work', version: 1, status: 'active', todo: [], goal: [], inScope: [],
  outOfScope: [], never: [], notManaged: [], windows: [], priorityRules: [], raw: { policies: ['P-ATTN-02', 'P-ATTN-03', 'P-ATTN-06'] }, autonomy: { level: 2 },
};
const request: AttentionRequest = { id: 'r1', source: 'test', summary: '选择方案 A', class: 'decide', priority: 2 };
const defer: JudgeSnapshot = {
  class: 'decide', priority: 2, kind: 'decision',
  v: { disagreement: 0.5, monitor: 0.2, option: 0.2, risk: 0.2 }, form: 'defer', rationale: 'test',
};

test('judged defer re-routes and bumps revision', () => {
  const ledger = new Ledger(join(mkdtempSync(join(tmpdir(), 'hozo-realloc-')), 'l.jsonl'));
  const result = reallocateWithJudge(request, frame, defer, ledger, new Date('2026-12-13T10:00:00+08:00'), 2);
  assert.equal(result.request.class, 'decide');
  assert.equal(result.allocation.form, 'defer');
  assert.match(result.allocation.reason, /judge defer/);
  assert.equal(result.allocation.revision, 2);
});

test('judged now surfaces a signal', () => {
  const ledger = new Ledger(join(mkdtempSync(join(tmpdir(), 'hozo-realloc-')), 'l.jsonl'));
  const judged: JudgeSnapshot = { ...defer, class: 'signal', priority: 1, kind: 'decision', form: 'now' };
  const result = reallocateWithJudge({ ...request, class: 'signal', priority: 1 }, frame, judged, ledger);
  assert.equal(result.allocation.form, 'now');
  assert.match(result.allocation.reason, /judge now/);
});

test('judged priority-1 decision returns escape hits for audit without overriding the judge', () => {
  const ledger = new Ledger(join(mkdtempSync(join(tmpdir(), 'hozo-realloc-')), 'l.jsonl'));
  const judged: JudgeSnapshot = { ...defer, class: 'decide', priority: 1, kind: 'decision', form: 'now' };
  const result = reallocateWithJudge({ ...request, summary: '是否上线？' }, frame, judged, ledger);
  assert.ok(result.escapes.some(h => h.type === 'decision'));
  assert.equal(result.allocation.reason, 'judge now');
});

test('confirmed learning window optimization applies to every eligible allocation until expiry (not consumed after delivery)', () => {
  const ledger = new Ledger(join(mkdtempSync(join(tmpdir(), 'hozo-realloc-learn-')), 'l.jsonl'));
  const expiresAt = '2026-12-13T11:00:00+08:00';
  ledger.append({ kind: 'learning_applied', at: '2026-12-13T09:59:00+08:00', optimizationId: 'opt-l1', proposalId: 'proposal:window', target: 'window', source: 'test', expiresAt });
  const first = reallocateWithJudge(request, frame, defer, ledger, new Date('2026-12-13T10:00:00+08:00'), 2);
  assert.equal(first.allocation.form, 'now');
  assert.equal(first.allocation.visibility, 'surfaced');
  assert.equal(first.allocation.learningOptimizationId, 'opt-l1');
  assert.equal(first.allocation.reason, 'learned window promotion');
  ledger.append({ kind: 'allocation', at: '2026-12-13T10:00:00+08:00', allocation: first.allocation });
  const second = reallocateWithJudge(request, frame, defer, ledger, new Date('2026-12-13T10:01:00+08:00'), 3);
  assert.equal(second.allocation.form, 'now', 'pre-delivery rejudge must not burn the learning');
  assert.equal(second.allocation.learningOptimizationId, 'opt-l1');
  ledger.append({ kind: 'allocation', at: '2026-12-13T10:01:00+08:00', allocation: second.allocation });
  ledger.append({ kind: 'delivery', at: '2026-12-13T10:01:30+08:00', requestId: 'r1', form: 'now' });
  const third = reallocateWithJudge(request, frame, defer, ledger, new Date('2026-12-13T10:02:00+08:00'), 4);
  assert.equal(third.allocation.form, 'now', 'delivery is not consumption: the confirmed hypothesis still applies');
  assert.equal(third.allocation.learningOptimizationId, 'opt-l1');
  assert.equal(third.allocation.reason, 'learned window promotion');
  ledger.append({ kind: 'allocation', at: third.allocation.decidedAt, allocation: third.allocation });
  const atExpiry = reallocateWithJudge(request, frame, defer, ledger, new Date(expiresAt), 5);
  assert.equal(atExpiry.allocation.form, 'now', 'decidedAt == expiresAt is still inside the TTL');
  assert.equal(atExpiry.allocation.learningOptimizationId, 'opt-l1');
  const afterExpiry = reallocateWithJudge(request, frame, defer, ledger, new Date(Date.parse(expiresAt) + 1), 6);
  assert.equal(afterExpiry.allocation.form, 'defer');
  assert.equal(afterExpiry.allocation.learningOptimizationId, undefined);
});

test('learning window optimization does not apply to another source', () => {
  const ledger = new Ledger(join(mkdtempSync(join(tmpdir(), 'hozo-realloc-learn-src-')), 'l.jsonl'));
  ledger.append({ kind: 'learning_applied', at: '2026-12-13T09:59:00+08:00', optimizationId: 'opt-l2', target: 'window', source: 'other', expiresAt: '2026-12-13T11:00:00+08:00' });
  const out = reallocateWithJudge(request, frame, defer, ledger, new Date('2026-12-13T10:00:00+08:00'));
  assert.equal(out.allocation.form, 'defer');
  assert.equal(out.allocation.learningOptimizationId, undefined);
});
