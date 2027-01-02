import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, linkSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Ledger } from '../infrastructure/ledger.js';
import { loadSources, saveSources, type SourceConfig } from '../infrastructure/sources.js';
import type { Allocation, AttentionRequest, Frame, JudgeSnapshot, LedgerEvent } from '../core/types.js';
import { attachDistinction } from '../core/distinction.js';
import { attachBridgeChoiceToDueItems, withBridgeChoiceViews } from '../transport/ui-read-model.js';
import {
  BRIDGE_CHOICE_ANSWER_SCHEMA,
  BRIDGE_CHOICE_CAPABILITY,
  bridgeChoiceViewMap,
  isBridgeChoiceSource,
  resolveBridgeChoice,
} from './bridge-choice.js';
import { sweepSubmittedResolutions } from './resolution-receipts.js';
import { pullSource } from './pull.js';

const SRC = 'agent-decisions';
const REQUEST_ID = 'agent-decisions:choice-1:pending';
const REQUEST: AttentionRequest = {
  id: REQUEST_ID,
  source: SRC,
  summary: 'Choose a path',
  class: 'decide',
  priority: 2,
  kind: 'decision',
  options: [{ id: 'a', label: '采纳方案 1' }, { id: 'b', label: '保留现状' }],
  noMerge: true,
  sourceRef: { dispatchId: 'choice-1', status: 'pending' },
  receivedAt: '2027-01-02T10:00:00.000Z',
};
const ALLOCATION: Allocation = {
  requestIds: [REQUEST_ID],
  disposition: 'accept',
  release: 'wait',
  execution: 'human',
  form: 'now',
  priority: 2,
  visibility: 'surfaced',
  mergedFrom: [],
  priorRefs: [],
  reason: 'judge now',
  revision: 1,
  decidedAt: '2027-01-02T10:00:01.000Z',
};
const TEST_FRAME: Frame = {
  domain: 'work', version: 1, status: 'active', todo: [], goal: [], inScope: [], outOfScope: [], never: [], notManaged: [],
  windows: [{ id: 'always', start: '00:00', end: '23:59', depth: 'deep' }],
  budget: { deepPerDay: 6, glancePerDay: 20, interruptionsPerHour: 3 },
  priorityRules: [], raw: {},
};
const M10_JUDGE: JudgeSnapshot = {
  class: 'decide', priority: 2, kind: 'decision',
  v: { disagreement: 0.5, monitor: 0.2, option: 0.2, risk: 0.2 },
  form: 'now', rationale: 'M10 value-tradeoff fixture', intent: 'decision',
  m10: {
    sufficiency: 'value_tradeoff',
    grounds: { analyzed: ['path A and path B analyzed'], impacts: ['impact A and impact B assessed'], missing: [] },
    paths: [
      { label: 'Path A', impact: 'Impact A', grounds: ['Ground A'], recommended: true },
      { label: 'Path B', impact: 'Impact B', grounds: ['Ground B'] },
    ],
    recommendation: 'Path A is recommended; the user still decides.',
    rationale: 'two reasonable value paths',
  },
};
const M10_JUDGE_REVISED: JudgeSnapshot = {
  ...M10_JUDGE,
  m10: {
    ...M10_JUDGE.m10!,
    paths: [
      { label: 'Path C', impact: 'Impact C', grounds: ['Ground C'], recommended: true },
      { label: 'Path D', impact: 'Impact D', grounds: ['Ground D'] },
    ],
    recommendation: 'Path C is recommended; the user still decides.',
  },
};

function fixture(t: { after: (fn: () => void) => void }, sourceOverrides: Partial<SourceConfig> = {}, withDelivery = true, requestOverrides: Partial<AttentionRequest> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-bridge-choice-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ledger = new Ledger(join(dir, 'ledger.jsonl'));
  const readPath = join(dir, 'bridge.jsonl');
  const replyPath = join(dir, 'replies.jsonl');
  writeFileSync(readPath, '');
  const sourcesPath = join(dir, 'sources.yaml');
  saveSources({
    version: 1,
    sources: {
      [SRC]: {
        enabled: true,
        consentAt: '2027-01-02T00:00:00.000Z',
        mode: 'read_only',
        paths: [readPath],
        backfill: false,
        adapter: 'jsonl',
        key: 'attentionId',
        fields: { summary: 'summary', status: 'status' },
        reply: { path: replyPath },
        ...sourceOverrides,
      },
    },
  }, sourcesPath);
  const request: AttentionRequest = { ...REQUEST, ...requestOverrides };
  ledger.append({ kind: 'request_received', at: '2027-01-02T10:00:00.000Z', request });
  const allocation: Allocation = { ...ALLOCATION };
  const distinction = attachDistinction(request, TEST_FRAME, allocation);
  ledger.append({ kind: 'allocation', at: allocation.decidedAt, allocation });
  ledger.append({ kind: 'distinction', at: allocation.decidedAt, distinction });
  if (withDelivery) ledger.append({ kind: 'delivery', at: '2027-01-02T10:00:02.000Z', requestId: REQUEST_ID, form: 'now', windowArrival: true });
  return { dir, ledger, readPath, replyPath, sourcesPath, request };
}

test('bridge choice: due view exposes source options and resolution writes an explicit local answer without touching the read file', (t) => {
  const f = fixture(t);
  assert.equal(isBridgeChoiceSource(REQUEST, f.sourcesPath), true);
  const view = bridgeChoiceViewMap(f.ledger, f.sourcesPath).get(REQUEST_ID);
  assert.equal(view?.capability, BRIDGE_CHOICE_CAPABILITY);
  assert.deepEqual(view?.options, [
    { verb: 'a', label: '采纳方案 1' },
    { verb: 'b', label: '保留现状' },
  ]);

  const result = resolveBridgeChoice({
    ledger: f.ledger, sourcesPath: f.sourcesPath, requestId: REQUEST_ID, frame: TEST_FRAME, verb: 'a',
    now: new Date('2027-01-02T10:01:00.000Z'),
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.capability, BRIDGE_CHOICE_CAPABILITY);
  assert.equal(result.verb, 'a');
  assert.equal(result.written, true);
  assert.equal(result.answer.sourceKey, 'choice-1');
  assert.equal(result.answer.requestId, REQUEST_ID);

  const lines = readFileSync(f.replyPath, 'utf8').trim().split(/\r?\n/);
  assert.equal(lines.length, 1);
  const answer = JSON.parse(lines[0]) as Record<string, unknown>;
  assert.equal(answer.schema, BRIDGE_CHOICE_ANSWER_SCHEMA);
  assert.equal(answer.requestId, REQUEST_ID);
  assert.equal(answer.optionId, 'a');
  assert.equal(answer.label, '采纳方案 1');
  assert.equal('receipt' in answer, false);

  const events = f.ledger.all();
  const resolutions = events.filter((e): e is Extract<LedgerEvent, { kind: 'resolution' }> => e.kind === 'resolution');
  assert.equal(resolutions.length, 1);
  assert.equal(resolutions[0].resolution.capability, BRIDGE_CHOICE_CAPABILITY);
  assert.equal(resolutions[0].resolution.status, 'submitted');
  assert.equal(resolutions[0].resolution.receipt, undefined, 'a local file write is never a source receipt');
  assert.equal(events.filter(e => e.kind === 'acted').length, 1);
  assert.equal(readFileSync(f.readPath, 'utf8'), '', 'source read file stays untouched');
  assert.equal(bridgeChoiceViewMap(f.ledger, f.sourcesPath).has(REQUEST_ID), false, 'answered request no longer shows choice buttons');
});

test('bridge choice: A_hozo M10 paths become returnable choices when the source supplied none', (t) => {
  const f = fixture(t, {}, true, { options: undefined });
  f.ledger.append({ kind: 'judge', at: '2027-01-02T10:00:01.500Z', requestId: REQUEST_ID, judged: M10_JUDGE });
  const view = bridgeChoiceViewMap(f.ledger, f.sourcesPath).get(REQUEST_ID);
  assert.equal(view?.capability, BRIDGE_CHOICE_CAPABILITY);
  assert.equal(view?.origin, 'hozo.m10');
  assert.deepEqual(view?.options.map(o => o.label), ['Path A', 'Path B']);
  assert.equal(view?.options[0].recommended, true);
  assert.equal(view?.options[0].description, 'Impact A');
  const first = view!.options[0];
  const result = resolveBridgeChoice({ ledger: f.ledger, sourcesPath: f.sourcesPath, requestId: REQUEST_ID, frame: TEST_FRAME, verb: first.verb });
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.answer.optionSource, 'hozo.m10');
    assert.equal(result.answer.optionId, first.verb);
    assert.equal(result.answer.label, 'Path A');
    assert.equal(result.answer.description, 'Impact A');
    assert.equal(result.answer.recommended, true);
  }
  const answerLine = JSON.parse(readFileSync(f.replyPath, 'utf8').trim().split(/\r?\n/)[0]) as Record<string, unknown>;
  assert.equal(answerLine.optionSource, 'hozo.m10');
  assert.equal(answerLine.optionId, first.verb);
  assert.equal(answerLine.label, 'Path A');
  assert.equal(answerLine.recommended, true);
  const resolution = f.ledger.all().find((e): e is Extract<LedgerEvent, { kind: 'resolution' }> => e.kind === 'resolution' && e.resolution.requestId === REQUEST_ID);
  assert.equal(resolution?.resolution.verbLabel, 'Path A');
  assert.equal(resolution?.resolution.status, 'submitted');
  // A later rejudge must not make an idempotent retry with the already-recorded choice fail.
  f.ledger.append({ kind: 'judge', at: '2027-01-02T10:05:00.000Z', requestId: REQUEST_ID, judged: M10_JUDGE_REVISED });
  const again = resolveBridgeChoice({ ledger: f.ledger, sourcesPath: f.sourcesPath, requestId: REQUEST_ID, frame: TEST_FRAME, verb: first.verb });
  assert.equal(again.ok, true);
  if (again.ok) {
    assert.equal(again.idempotent, true);
    assert.equal(again.answer.label, 'Path A');
  }
  assert.equal(readFileSync(f.replyPath, 'utf8').trim().split(/\r?\n/).length, 1);
  assert.equal(f.ledger.all().filter(e => e.kind === 'resolution' && e.resolution.requestId === REQUEST_ID).length, 1);
});

test('bridge choice: explicit source options take precedence over Hozo-generated M10 paths', (t) => {
  const f = fixture(t);
  f.ledger.append({ kind: 'judge', at: '2027-01-02T10:00:01.500Z', requestId: REQUEST_ID, judged: M10_JUDGE });
  const view = bridgeChoiceViewMap(f.ledger, f.sourcesPath).get(REQUEST_ID);
  assert.equal(view?.origin, 'source');
  assert.deepEqual(view?.options.map(o => o.verb), ['a', 'b']);
});

test('bridge choice: reply-capable generic sources stay unmerged even when the source supplied no options', (t) => {
  const f = fixture(t, {}, true, { options: undefined });
  writeFileSync(f.readPath, JSON.stringify({ attentionId: 'choice-1', status: 'pending', summary: 'Choose a path' }) + '\n');
  const cfg = loadSources(f.sourcesPath).sources[SRC];
  const pulled = pullSource(SRC, cfg, {}, { backfill: true });
  assert.equal(pulled.requests.length, 1);
  assert.equal(pulled.requests[0].noMerge, true);
  assert.equal(pulled.requests[0].options, undefined);
});

test('bridge choice: retry is idempotent and a different option conflicts without a second answer line', (t) => {
  const f = fixture(t);
  const first = resolveBridgeChoice({ ledger: f.ledger, sourcesPath: f.sourcesPath, requestId: REQUEST_ID, frame: TEST_FRAME, verb: 'a' });
  assert.equal(first.ok, true);
  const again = resolveBridgeChoice({ ledger: f.ledger, sourcesPath: f.sourcesPath, requestId: REQUEST_ID, frame: TEST_FRAME, verb: 'a' });
  assert.equal(again.ok, true);
  if (again.ok) {
    assert.equal(again.idempotent, true);
    assert.equal(again.written, false);
  }
  const conflict = resolveBridgeChoice({ ledger: f.ledger, sourcesPath: f.sourcesPath, requestId: REQUEST_ID, frame: TEST_FRAME, verb: 'b' });
  assert.equal(conflict.ok, false);
  if (!conflict.ok) {
    assert.equal(conflict.status, 409);
    assert.equal(conflict.code, 'already_answered');
  }
  assert.equal(readFileSync(f.replyPath, 'utf8').trim().split(/\r?\n/).length, 1);
  assert.equal(f.ledger.all().filter(e => e.kind === 'resolution').length, 1);
  assert.equal(f.ledger.all().filter(e => e.kind === 'acted').length, 1);
});

test('bridge choice: invalid choice writes nothing and a missing allocation fails closed', (t) => {
  const f = fixture(t);
  const bad = resolveBridgeChoice({ ledger: f.ledger, sourcesPath: f.sourcesPath, requestId: REQUEST_ID, frame: TEST_FRAME, verb: 'nope' });
  assert.equal(bad.ok, false);
  if (!bad.ok) assert.equal(bad.code, 'invalid_choice');
  assert.equal(existsSync(f.replyPath), false);
  assert.equal(f.ledger.all().filter(e => e.kind === 'resolution' || e.kind === 'acted').length, 0);

  const dir2 = mkdtempSync(join(tmpdir(), 'hozo-bridge-noalloc-'));
  t.after(() => rmSync(dir2, { recursive: true, force: true }));
  const ledger2 = new Ledger(join(dir2, 'ledger.jsonl'));
  writeFileSync(join(dir2, 'bridge.jsonl'), '');
  const sourcesPath2 = join(dir2, 'sources.yaml');
  saveSources({
    version: 1,
    sources: {
      [SRC]: { enabled: true, consentAt: null, mode: 'read_only', paths: [join(dir2, 'bridge.jsonl')], adapter: 'jsonl', key: 'attentionId', reply: { path: join(dir2, 'replies.jsonl') } },
    },
  }, sourcesPath2);
  ledger2.append({ kind: 'request_received', at: '2027-01-02T10:00:00.000Z', request: REQUEST });
  const noAlloc = resolveBridgeChoice({ ledger: ledger2, sourcesPath: sourcesPath2, requestId: REQUEST_ID, frame: TEST_FRAME, verb: 'a' });
  assert.equal(noAlloc.ok, false);
  if (!noAlloc.ok) assert.equal(noAlloc.code, 'not_allocated');
});

test('bridge choice: hard-link and cross-source read-path aliases are rejected without touching read files', (t) => {
  const hard = fixture(t);
  const hardlink = join(hard.dir, 'replies-hardlink.jsonl');
  linkSync(hard.readPath, hardlink);
  saveSources({
    version: 1,
    sources: {
      [SRC]: {
        enabled: true, consentAt: null, mode: 'read_only', paths: [hard.readPath], adapter: 'jsonl', key: 'attentionId',
        reply: { path: hardlink },
      },
    },
  }, hard.sourcesPath);
  assert.equal(bridgeChoiceViewMap(hard.ledger, hard.sourcesPath).size, 0);
  const hardResult = resolveBridgeChoice({ ledger: hard.ledger, sourcesPath: hard.sourcesPath, requestId: REQUEST_ID, frame: TEST_FRAME, verb: 'a' });
  assert.equal(hardResult.ok, false);
  if (!hardResult.ok) assert.match(hardResult.error, /reply path must differ from every source read path/);
  assert.equal(readFileSync(hard.readPath, 'utf8'), '');

  const cross = fixture(t);
  const otherRead = join(cross.dir, 'other-source.jsonl');
  writeFileSync(otherRead, '');
  saveSources({
    version: 1,
    sources: {
      [SRC]: {
        enabled: true, consentAt: null, mode: 'read_only', paths: [cross.readPath], adapter: 'jsonl', key: 'attentionId',
        reply: { path: otherRead },
      },
      'other-source': { enabled: true, consentAt: null, mode: 'read_only', paths: [otherRead], adapter: 'jsonl', key: 'id' },
    },
  }, cross.sourcesPath);
  assert.equal(bridgeChoiceViewMap(cross.ledger, cross.sourcesPath).size, 0);
  const crossResult = resolveBridgeChoice({ ledger: cross.ledger, sourcesPath: cross.sourcesPath, requestId: REQUEST_ID, frame: TEST_FRAME, verb: 'a' });
  assert.equal(crossResult.ok, false);
  if (!crossResult.ok) assert.match(crossResult.error, /reply path must differ from every source read path/);
  assert.equal(readFileSync(otherRead, 'utf8'), '', 'the other source read file stays untouched');
});

test('bridge choice: built-in sources never gain the channel even with a stray reply config', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-bridge-builtin-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const readPath = join(dir, 'dsh.jsonl');
  const replyPath = join(dir, 'dsh-replies.jsonl');
  writeFileSync(readPath, '');
  const sourcesPath = join(dir, 'sources.yaml');
  saveSources({
    version: 1,
    sources: {
      dsh: { enabled: true, consentAt: null, mode: 'read_only', paths: [readPath], adapter: 'jsonl', key: 'attentionId', reply: { path: replyPath } },
    },
  }, sourcesPath);
  const ledger = new Ledger(join(dir, 'ledger.jsonl'));
  const id = 'dsh:choice-1:pending';
  ledger.append({ kind: 'request_received', at: '2027-01-02T10:00:00.000Z', request: { ...REQUEST, id, source: 'dsh' } });
  ledger.append({ kind: 'allocation', at: '2027-01-02T10:00:01.000Z', allocation: { ...ALLOCATION, requestIds: [id] } });
  assert.equal(bridgeChoiceViewMap(ledger, sourcesPath).size, 0);
  const result = resolveBridgeChoice({ ledger, sourcesPath, requestId: id, frame: TEST_FRAME, verb: 'a' });
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.code, 'reply_channel_not_configured');
});

test('bridge choice: reply path must be absolute and distinct from the read path, and disabled sources are inert', (t) => {
  const f = fixture(t, { reply: { path: 'relative-replies.jsonl' } });
  assert.equal(bridgeChoiceViewMap(f.ledger, f.sourcesPath).size, 0);
  const relative = resolveBridgeChoice({ ledger: f.ledger, sourcesPath: f.sourcesPath, requestId: REQUEST_ID, frame: TEST_FRAME, verb: 'a' });
  assert.equal(relative.ok, false);
  if (!relative.ok) {
    assert.equal(relative.status, 409);
    assert.equal(relative.code, 'reply_channel_unavailable');
    assert.match(relative.error, /absolute/);
  }

  const same = fixture(t, { reply: { path: '' } });
  // A second fixture is separate; replace its source config with reply==read path.
  saveSources({
    version: 1,
    sources: {
      [SRC]: {
        enabled: true, consentAt: null, mode: 'read_only', paths: [same.readPath], adapter: 'jsonl', key: 'attentionId',
        reply: { path: same.readPath },
      },
    },
  }, same.sourcesPath);
  const collision = resolveBridgeChoice({ ledger: same.ledger, sourcesPath: same.sourcesPath, requestId: REQUEST_ID, frame: TEST_FRAME, verb: 'a' });
  assert.equal(collision.ok, false);
  if (!collision.ok) {
    assert.equal(collision.code, 'reply_channel_unavailable');
    assert.match(collision.error, /differ/);
  }

  const disabled = fixture(t, { enabled: false });
  assert.equal(bridgeChoiceViewMap(disabled.ledger, disabled.sourcesPath).size, 0);
  const rejected = resolveBridgeChoice({ ledger: disabled.ledger, sourcesPath: disabled.sourcesPath, requestId: REQUEST_ID, frame: TEST_FRAME, verb: 'a' });
  assert.equal(rejected.ok, false);
  if (!rejected.ok) assert.equal(rejected.code, 'reply_channel_unavailable');
});

test('bridge choice: local submitted state is not swept into a fake source-ack timeout', (t) => {
  const f = fixture(t);
  assert.equal(resolveBridgeChoice({ ledger: f.ledger, sourcesPath: f.sourcesPath, requestId: REQUEST_ID, frame: TEST_FRAME, verb: 'a' }).ok, true);
  const swept = sweepSubmittedResolutions(f.ledger, Date.parse('2027-01-05T00:00:00.000Z'));
  assert.equal(swept, 0);
  assert.equal(f.ledger.all().filter(e => e.kind === 'resolution').length, 1);
  const resolution = f.ledger.all().find((e): e is Extract<LedgerEvent, { kind: 'resolution' }> => e.kind === 'resolution');
  assert.equal(resolution?.resolution.status, 'submitted');
});

test('bridge choice: a later rejected allocation removes the choice view and blocks resolution', (t) => {
  const f = fixture(t);
  f.ledger.append({
    kind: 'allocation', at: '2027-01-02T10:00:02.000Z',
    allocation: { ...ALLOCATION, disposition: 'reject', revision: 2, visibility: 'listed', decidedAt: '2027-01-02T10:00:02.000Z' },
  });
  assert.equal(bridgeChoiceViewMap(f.ledger, f.sourcesPath).size, 0);
  const result = resolveBridgeChoice({ ledger: f.ledger, sourcesPath: f.sourcesPath, requestId: REQUEST_ID, frame: TEST_FRAME, verb: 'a' });
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.status, 409);
    assert.equal(result.code, 'not_allocated');
  }
  assert.equal(existsSync(f.replyPath), false);
});

test('bridge choice: an undelivered choice uses the delivery budget gate; explicit override records delivery and acted', (t) => {
  const f = fixture(t, {}, false);
  const frame: Frame = {
    domain: 'work', version: 1, status: 'active', todo: [], goal: [], inScope: [], outOfScope: [], never: [], notManaged: [],
    windows: [{ id: 'always', start: '00:00', end: '23:59', depth: 'deep' }],
    budget: { deepPerDay: 0, glancePerDay: 20, interruptionsPerHour: 3 },
    priorityRules: [], raw: {},
  };
  const blocked = resolveBridgeChoice({ ledger: f.ledger, sourcesPath: f.sourcesPath, requestId: REQUEST_ID, frame, verb: 'a' });
  assert.equal(blocked.ok, false);
  if (!blocked.ok) {
    assert.equal(blocked.status, 409);
    assert.equal(blocked.code, 'budget_exhausted');
    assert.match(blocked.error, /budget exhausted/);
  }
  assert.equal(existsSync(f.replyPath), false, 'budget refusal writes no answer');
  const blockedEvent = f.ledger.all().find((e): e is Extract<LedgerEvent, { kind: 'delivery_blocked' }> => e.kind === 'delivery_blocked' && e.requestId === REQUEST_ID);
  assert.ok(blockedEvent, 'a budget refusal is audited like /api/act');
  assert.equal(blockedEvent?.form, 'now');
  assert.match(blockedEvent?.reason ?? '', /budget/);
  assert.equal(f.ledger.all().filter(e => e.kind === 'resolution' || e.kind === 'acted' || e.kind === 'delivery').length, 0, 'budget refusal records no lifecycle events');
  const overridden = resolveBridgeChoice({ ledger: f.ledger, sourcesPath: f.sourcesPath, requestId: REQUEST_ID, frame, verb: 'a', override: true });
  assert.equal(overridden.ok, true);
  assert.equal(existsSync(f.replyPath), true);
  const events = f.ledger.all();
  const delivery = events.find((e): e is Extract<LedgerEvent, { kind: 'delivery' }> => e.kind === 'delivery' && e.requestId === REQUEST_ID);
  assert.equal(delivery?.form, 'now');
  assert.equal(delivery?.override, true);
  const acted = events.find((e): e is Extract<LedgerEvent, { kind: 'acted' }> => e.kind === 'acted' && e.requestId === REQUEST_ID);
  assert.equal(acted?.override, true);
  assert.equal(events.filter(e => e.kind === 'resolution').length, 1);
});

test('bridge choice: a deferred/not-due request is rejected by the write API even with a valid reply channel', (t) => {
  const f = fixture(t);
  const deferred: Allocation = { ...ALLOCATION, form: 'defer', visibility: 'listed', revision: 2, decidedAt: '2027-01-02T10:05:00.000Z' };
  const distinction = attachDistinction(REQUEST, TEST_FRAME, deferred);
  f.ledger.append({ kind: 'allocation', at: deferred.decidedAt, allocation: deferred });
  f.ledger.append({ kind: 'distinction', at: deferred.decidedAt, distinction });
  const result = resolveBridgeChoice({ ledger: f.ledger, sourcesPath: f.sourcesPath, requestId: REQUEST_ID, frame: TEST_FRAME, verb: 'a' });
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.status, 409);
    assert.equal(result.code, 'not_due');
  }
  assert.equal(existsSync(f.replyPath), false, 'not-due refusal writes no answer');
});

test('bridge choice: surface helpers attach choice buttons only to due items (new surface and legacy arrays)', (t) => {
  const f = fixture(t);
  const due = { id: REQUEST_ID, deliveryState: { due: true } };
  const scheduled = { id: REQUEST_ID, deliveryState: { due: false } };
  const surface: any = { groups: [{ id: 'focus', items: [due] }, { id: 'upcoming', items: [scheduled] }] };
  withBridgeChoiceViews(surface, f.ledger, f.sourcesPath);
  assert.equal(surface.groups[0].items[0].pendingAction?.capability, 'bridge.choice');
  assert.equal(surface.groups[1].items[0].pendingAction, undefined);
  const legacy = attachBridgeChoiceToDueItems([due, scheduled], f.ledger, f.sourcesPath);
  assert.equal(legacy[0].pendingAction?.capability, 'bridge.choice');
  assert.equal(legacy[1].pendingAction, undefined);
});

test('bridge choice: a caller-selected glance delivery form matches /api/act budget accounting', (t) => {
  const now = new Date(2027, 0, 2, 12, 0, 0);
  const glanceFrame: Frame = {
    ...TEST_FRAME,
    windows: [{ id: 'g', start: '00:00', end: '23:59', depth: 'glance' }],
    budget: { deepPerDay: 0, glancePerDay: 1, interruptionsPerHour: 3 },
  };
  function prepare(f: ReturnType<typeof fixture>) {
    const glanceAlloc: Allocation = {
      ...ALLOCATION, form: 'defer', visibility: 'listed', windowId: 'g', windowDate: '2027-01-02',
      revision: 2, decidedAt: '2027-01-02T11:00:00.000Z',
    };
    const distinction = attachDistinction(REQUEST, TEST_FRAME, glanceAlloc);
    f.ledger.append({ kind: 'allocation', at: glanceAlloc.decidedAt, allocation: glanceAlloc });
    f.ledger.append({ kind: 'distinction', at: glanceAlloc.decidedAt, distinction });
  }
  const withForm = fixture(t, {}, false);
  prepare(withForm);
  const ok = resolveBridgeChoice({ ledger: withForm.ledger, sourcesPath: withForm.sourcesPath, requestId: REQUEST_ID, frame: glanceFrame, deliveryForm: 'batch', verb: 'a', now });
  assert.equal(ok.ok, true);
  const delivery = withForm.ledger.all().find((e): e is Extract<LedgerEvent, { kind: 'delivery' }> => e.kind === 'delivery' && e.requestId === REQUEST_ID);
  assert.equal(delivery?.form, 'batch', 'a due deferral in a glance window is charged as batch, not now');

  const withoutForm = fixture(t, {}, false);
  prepare(withoutForm);
  const blocked = resolveBridgeChoice({ ledger: withoutForm.ledger, sourcesPath: withoutForm.sourcesPath, requestId: REQUEST_ID, frame: glanceFrame, verb: 'a', now });
  assert.equal(blocked.ok, false);
  if (!blocked.ok) assert.equal(blocked.code, 'budget_exhausted');
  const blockedEvent = withoutForm.ledger.all().find((e): e is Extract<LedgerEvent, { kind: 'delivery_blocked' }> => e.kind === 'delivery_blocked' && e.requestId === REQUEST_ID);
  assert.equal(blockedEvent?.form, 'now');
});

test('bridge choice: one failed ledger batch leaves no partial delivery/resolution/acted, and retry repairs', (t) => {
  const f = fixture(t);
  const original = (f.ledger as any).appendAll;
  (f.ledger as any).appendAll = () => { throw new Error('disk full'); };
  const failed = resolveBridgeChoice({ ledger: f.ledger, sourcesPath: f.sourcesPath, requestId: REQUEST_ID, frame: TEST_FRAME, verb: 'a' });
  assert.equal(failed.ok, false);
  if (!failed.ok) assert.equal(failed.code, 'ledger_write_failed');
  assert.equal(readFileSync(f.replyPath, 'utf8').trim().split(/\r?\n/).length, 1, 'the answer line exists for repair');
  const before = f.ledger.all();
  assert.equal(before.filter(e => e.kind === 'delivery' && e.requestId === REQUEST_ID && !e.windowArrival).length, 0, 'no partial delivery');
  assert.equal(before.filter(e => e.kind === 'resolution' || e.kind === 'acted').length, 0, 'no partial resolution/acted');
  (f.ledger as any).appendAll = original;
  const retried = resolveBridgeChoice({ ledger: f.ledger, sourcesPath: f.sourcesPath, requestId: REQUEST_ID, frame: TEST_FRAME, verb: 'a' });
  assert.equal(retried.ok, true);
  const after = f.ledger.all();
  assert.equal(after.filter(e => e.kind === 'resolution' && e.resolution.requestId === REQUEST_ID).length, 1);
  assert.equal(after.filter(e => e.kind === 'acted' && e.requestId === REQUEST_ID).length, 1);
  assert.equal(readFileSync(f.replyPath, 'utf8').trim().split(/\r?\n/).length, 1, 'repair does not duplicate the answer');
});

test('bridge choice: an answer already in the reply file is reused and repairs a missing local resolution', (t) => {
  const f = fixture(t);
  writeFileSync(f.replyPath, JSON.stringify({
    schema: BRIDGE_CHOICE_ANSWER_SCHEMA,
    answerId: 'bridge-answer-existing',
    requestId: REQUEST_ID,
    source: SRC,
    sourceKey: 'choice-1',
    optionId: 'a',
    label: '采纳方案 1',
    decidedAt: '2027-01-02T10:02:00.000Z',
  }) + '\n', 'utf8');
  const result = resolveBridgeChoice({ ledger: f.ledger, sourcesPath: f.sourcesPath, requestId: REQUEST_ID, frame: TEST_FRAME, verb: 'a' });
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.written, false);
    assert.equal(result.answer.answerId, 'bridge-answer-existing');
  }
  assert.equal(readFileSync(f.replyPath, 'utf8').trim().split(/\r?\n/).length, 1);
  assert.equal(f.ledger.all().filter(e => e.kind === 'resolution').length, 1);
  assert.equal(f.ledger.all().filter(e => e.kind === 'acted').length, 1);
});
