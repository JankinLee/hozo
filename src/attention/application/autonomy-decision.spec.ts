import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Ledger } from '../infrastructure/ledger.js';
import { appendAllocationWithCalibration, calibrationMode, decideAllocation as decideAllocationImpl, semanticLedgerFingerprint } from './autonomy-decision.js';
import { deriveMemories, calibrationHolds } from './autonomy-memory.js';
import type { Allocation, AttentionRequest, Frame, JudgeSnapshot, LedgerEvent } from '../core/types.js';

const baseFrame: Frame = { domain: 'work', version: 1, status: 'active', todo: [], goal: [], inScope: [], outOfScope: [], never: ['never-match'], notManaged: [], windows: [{ id: 'all', start: '00:00', end: '23:59', depth: 'deep' }], priorityRules: [], raw: { policies: ['P-ATTN-02', 'P-ATTN-03', 'P-ATTN-06'] } };
const holdFrame: Frame = { ...baseFrame, autonomy: { level: 2 } };

function req(id: string, extra: Partial<AttentionRequest> = {}): AttentionRequest {
  return { id, source: 'claude', summary: '同类请求 ' + id, class: 'signal', priority: 1, kind: 'task', ...extra };
}
const outcomeJudge: JudgeSnapshot = { class: 'outcome', priority: 1, kind: 'error', v: { disagreement: 0.2, monitor: 0.2, option: 0.2, risk: 0.2 }, form: 'defer', rationale: 'test llm outcome' };
/** These fixtures exercise calibration on an already LLM-judged outcome; unjudged outcome is covered elsewhere. */
const decideAllocation: typeof decideAllocationImpl = (input) => decideAllocationImpl(
  input.request.class === 'outcome' && !input.judged ? { ...input, judged: outcomeJudge } : input,
);
function alloc(id: string, at: string, extra: Partial<Allocation> = {}): Allocation {
  return { requestIds: [id], disposition: 'accept', release: 'wait', execution: 'n/a', form: 'now', priority: 1, visibility: 'surfaced', mergedFrom: [], priorRefs: [], reason: 'x', decidedAt: at, ...extra };
}
function event(request: AttentionRequest, at: string): LedgerEvent { return { kind: 'request_received', at, request }; }
function allocationEvent(allocation: Allocation, at: string): LedgerEvent { return { kind: 'allocation', at, allocation }; }

const T = '2026-12-10T00:01:00.000Z';
const now = new Date('2026-12-10T03:00:00.000Z');

function heldEvents(): LedgerEvent[] {
  const old = req('p1', { class: 'outcome', kind: 'error' });
  const absorbed = alloc('p1', T, { disposition: 'absorb', release: 'self_heal', form: 'defer', visibility: 'absorbed', autonomy: { level: 2, capability: 'low_risk_decide', allowed: true } });
  return [
    event(old, T),
    allocationEvent(absorbed, T),
    allocationEvent({ ...absorbed, pulledNow: true, disposition: 'accept', release: 'wait', form: 'now', visibility: 'surfaced', revision: 2, reason: 'user pull now', decidedAt: '2026-12-10T00:02:00.000Z' }, '2026-12-10T00:02:00.000Z'),
  ];
}

test('escape cues are audit-only and do not override an LLM-judged decision', () => {
  const summary = '每 5 分钟同步状态：进度 80%，请确认是否继续';
  const request = req('esc-audit', { summary, class: 'signal', priority: 1, kind: 'status' });
  const judged: JudgeSnapshot = { class: 'decide', priority: 2, kind: 'decision', v: { disagreement: 0.8, monitor: 0.2, option: 0.2, risk: 0.3 }, form: 'now', rationale: 'needs user confirmation', origin: 'llm' };
  const result = decideAllocationImpl({ request, frame: holdFrame, events: [], judged, now, env: { HOZO_AUTONOMY_CALIBRATION: 'off' } });
  assert.ok(result.escapes.some(h => h.type === 'status'), 'status cue remains visible for audit');
  assert.equal(result.allocation.disposition, 'accept');
  assert.equal(result.allocation.form, 'now');
  assert.equal(result.allocation.visibility, 'surfaced');
});

test('decideAllocation: hold mode withholds only the matching low_risk_decide outcome; observe/off keep old behavior', () => {
  const events = heldEvents();
  const next = req('n1', { class: 'outcome', kind: 'error', rootCause: 'test root' });
  const held = decideAllocation({ request: next, frame: holdFrame, events, now, env: { HOZO_AUTONOMY_CALIBRATION: 'hold' } });
  assert.equal(held.allocation.disposition, 'accept');
  assert.equal(held.allocation.form, 'now');
  assert.equal(held.allocation.visibility, 'surfaced');
  assert.equal(held.allocation.autonomy?.allowed, false);
  assert.ok(held.allocation.calibration?.held.includes('low_risk_decide'));
  assert.match(held.allocation.reason, /calibration hold/);
  assert.equal(held.calibrationHolds.length, 1);

  const observed = decideAllocation({ request: next, frame: holdFrame, events, now, env: { HOZO_AUTONOMY_CALIBRATION: 'observe' } });
  assert.equal(observed.allocation.disposition, 'accept');
  assert.equal(observed.allocation.visibility, 'absorbed');
  assert.equal(observed.allocation.autonomy?.allowed, true);
  assert.ok(observed.calibrationHolds.length === 1, 'observe still computes the would-hold for audit');

  const off = decideAllocation({ request: next, frame: holdFrame, events, now, env: { HOZO_AUTONOMY_CALIBRATION: 'off' } });
  assert.equal(off.allocation.disposition, 'accept');
  assert.equal(off.allocation.visibility, 'absorbed');
  assert.equal(off.allocation.calibration, undefined);
  assert.equal(off.calibrationHolds.length, 0);

  const otherClass = decideAllocation({ request: req('n2', { class: 'signal', kind: 'error' }), frame: holdFrame, events, now, env: { HOZO_AUTONOMY_CALIBRATION: 'hold' } });
  assert.equal(otherClass.calibrationHolds.length, 0);
  assert.equal(otherClass.allocation.calibration, undefined);
});

test('decideAllocation uses post-judge effective features for hold matching', () => {
  const events = heldEvents();
  const pre = req('n3', { class: 'signal', kind: 'task', rootCause: 'test root' });
  const judged: JudgeSnapshot = { class: 'outcome', priority: 2, kind: 'error', v: { disagreement: 0.2, monitor: 0.2, option: 0.2, risk: 0.2 }, form: 'defer', rationale: 'test judge' };
  const result = decideAllocation({ request: pre, frame: holdFrame, events, now, judged, env: { HOZO_AUTONOMY_CALIBRATION: 'hold' } });
  assert.equal(result.request.class, 'outcome');
  assert.equal(result.request.kind, 'error');
  assert.equal(result.calibrationHolds.length, 1);
  assert.equal(result.allocation.autonomy?.allowed, false);
  assert.ok(result.allocation.calibration?.held.includes('low_risk_decide'));
});

test('writer helper writes calibration_hold for a held allocation and semantic fingerprint ignores exposure only', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-dec-'));
  try {
  const ledger = new Ledger(join(dir, 'l.jsonl'));
  const events = heldEvents();
  const next = req('n4', { class: 'outcome', kind: 'error', rootCause: 'test root' });
  const result = decideAllocation({ request: next, frame: holdFrame, events, now, env: { HOZO_AUTONOMY_CALIBRATION: 'observe' } });
  ledger.append({ kind: 'allocation', at: result.allocation.decidedAt, allocation: result.allocation });
  appendAllocationWithCalibration(ledger, result.allocation, result.allocation.decidedAt, { HOZO_AUTONOMY_CALIBRATION: 'observe' });
  const holds = ledger.all().filter(e => e.kind === 'calibration_hold');
  assert.equal(holds.length, 1);
  assert.equal((holds[0] as any).requestId, 'n4');
  assert.match((holds[0] as any).reason, /observe/);
  const before = semanticLedgerFingerprint(ledger.all());
  ledger.append({ kind: 'memory_exposure', at: '2026-12-10T03:00:01.000Z', requestId: 'n4', stage: 'judge', memoryIds: ['mem_x'] });
  assert.equal(semanticLedgerFingerprint(ledger.all()), before);
  ledger.append({ kind: 'ignore', at: '2026-12-10T03:00:02.000Z', requestId: 'n4' });
  assert.notEqual(semanticLedgerFingerprint(ledger.all()), before);
  assert.ok(deriveMemories(ledger.all(), now).length >= 0);
  assert.ok(calibrationHolds({ request: next, memories: deriveMemories(events, now), now }).length === 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});


test('calibration.held includes only holds that actually withheld an otherwise-allowed capability', () => {
  const events = heldEvents();
  const next = req('n5', { class: 'outcome', kind: 'error', rootCause: 'test root' });
  const lowFrame: Frame = { ...baseFrame, autonomy: { level: 1 } };
  const low = decideAllocation({ request: next, frame: lowFrame, events, now, env: { HOZO_AUTONOMY_CALIBRATION: 'hold' } });
  assert.equal(low.calibrationHolds.length, 1, 'hold memory still exists');
  assert.equal(low.allocation.autonomy?.allowed, false);
  assert.equal(low.allocation.calibration, undefined, 'capability was not allowed by level anyway -> not an effective hold');
  const held = decideAllocation({ request: next, frame: holdFrame, events, now, env: { HOZO_AUTONOMY_CALIBRATION: 'hold' } });
  assert.deepEqual(held.allocation.calibration?.held, ['low_risk_decide']);
  const observed = decideAllocation({ request: next, frame: holdFrame, events, now, env: { HOZO_AUTONOMY_CALIBRATION: 'observe' } });
  assert.deepEqual(observed.allocation.calibration?.held, ['low_risk_decide'], 'observe records only the effective would-hold for audit');
});
test('calibration defaults to hold (user actions adjust autonomy); explicit observe/off remain available', () => {
  assert.equal(calibrationMode({}), 'hold');
  assert.equal(calibrationMode({ HOZO_AUTONOMY_CALIBRATION: 'observe' }), 'observe');
  assert.equal(calibrationMode({ HOZO_AUTONOMY_CALIBRATION: 'off' }), 'off');
  assert.equal(calibrationMode({ HOZO_AUTONOMY_CALIBRATION: 'hold' }), 'hold');
  const events = heldEvents();
  const next = req('n6', { class: 'outcome', kind: 'error', rootCause: 'test root' });
  const defaulted = decideAllocation({ request: next, frame: holdFrame, events, now, env: {} });
  assert.equal(defaulted.allocation.disposition, 'accept', 'default hold withholds the matching low_risk_decide outcome');
  assert.ok(defaulted.allocation.calibration?.held.includes('low_risk_decide'));
});

test('allocation.priorRefs references only similar previously allocated requests', () => {
  const events: LedgerEvent[] = [];
  const prior = req('prior-1', { summary: '构建失败：日志 A' });
  events.push(event(prior, T));
  events.push(allocationEvent(alloc('prior-1', T), T));
  events.push(event(req('no-alloc', { summary: '构建失败：日志 C' }), T));
  const current = req('current-1', { summary: '构建失败：日志 B' });
  const result = decideAllocation({ request: current, frame: baseFrame, events, now, modelReady: true });
  assert.deepEqual(result.allocation.priorRefs, ['prior-1']);
  assert.equal(result.allocation.priorRefs.includes('no-alloc'), false, 'a request without a prior allocation is not a decision precedent');
  assert.equal(result.allocation.priorRefs.includes('current-1'), false);
  const none = decideAllocation({ request: current, frame: baseFrame, events: [], now, modelReady: true });
  assert.deepEqual(none.allocation.priorRefs, []);
});

test('priorRefs dedupes merged amendments and matches the latest snapshot with or without evidenceText', () => {
  const makeEvents = (evidenceText?: string): LedgerEvent[] => [
    event(req('prior-1', { summary: 'old alpha token' }), T),
    allocationEvent(alloc('prior-1', T), T),
    event(req('prior-2', { summary: 'other gamma' }), T),
    { kind: 'merge', at: T, requestIds: ['prior-1', 'prior-2'], into: 'prior-1' },
    event(req('prior-1', { summary: 'latest beta phrase', ...(evidenceText ? { evidenceText } : {}) }), '2026-12-10T00:02:00.000Z'),
  ];
  const current = req('current-1', { summary: 'latest beta phrase' });
  const withoutEvidence = decideAllocation({ request: current, frame: baseFrame, events: makeEvents(), now, modelReady: true });
  assert.deepEqual(withoutEvidence.allocation.priorRefs, ['prior-1'], 'amendment is not duplicated and the latest summary matches');
  const oldOnly = decideAllocation({ request: req('current-old', { summary: 'old alpha token' }), frame: baseFrame, events: makeEvents(), now, modelReady: true });
  assert.equal(oldOnly.allocation.priorRefs.includes('prior-1'), false, 'the superseded original snapshot is not used for priorRefs');
  const withEvidence = decideAllocation({ request: current, frame: baseFrame, events: makeEvents('E'.repeat(500) + ' EVIDENCE_TAIL'), now, modelReady: true });
  assert.deepEqual(withEvidence.allocation.priorRefs, ['prior-1'], 'evidenceText does not duplicate or change priorRefs');
});
