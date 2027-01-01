import { useReadyTestModel } from '../test-ready-model.js';
useReadyTestModel();
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Ledger } from '../infrastructure/ledger.js';
import { ingestRequest } from './ingest.js';
import { decideAllocation } from './autonomy-decision.js';
import { isBootstrapFrame } from './bootstrap.js';
import { BOOTSTRAP_FRAME_REASON } from '../core/model-readiness.js';
import type { AttentionRequest, Frame, JudgeSnapshot } from '../core/types.js';

const bootstrapFrame: Frame = {
  domain: 'work', version: 1, status: 'active', todo: [],
  goal: [{ id: 'g1', text: '（待填）我的第一个目标', doneWhen: '（待填）什么算完成' }],
  inScope: [], outOfScope: ['纯通知'], never: ['未 @ 我 的群消息'], notManaged: [],
  windows: [{ id: 'w1', start: '09:30', end: '11:00', depth: 'deep' }], priorityRules: [],
  raw: { policies: ['P-ATTN-02', 'P-ATTN-03', 'P-ATTN-04', 'P-ATTN-06'] }, autonomy: { level: 3 },
};

function ledger(): Ledger {
  return new Ledger(join(mkdtempSync(join(tmpdir(), 'hozo-bootstrap-gate-')), 'ledger.jsonl'));
}

test('placeholder doneWhen is still a bootstrap frame; a defined goal is not', () => {
  assert.equal(isBootstrapFrame(bootstrapFrame), true);
  const halfFilled: Frame = { ...bootstrapFrame, goal: [{ id: 'g1', text: '真实目标', doneWhen: '（待填）什么算完成' }] };
  assert.equal(isBootstrapFrame(halfFilled), true, 'a filled goal with a placeholder success criterion is still undefined');
  assert.equal(isBootstrapFrame({ ...bootstrapFrame, goal: [{ id: 'g1', text: '真实目标', doneWhen: '可验收的结果' }], raw: {} }), false);
});

test('bootstrap frame: no judge call, no rule routing, no prepare; request is held, not presented', async () => {
  let judgeCalled = false;
  const model = {
    specificationVersion: 'v2', provider: 'fake', modelId: 'fake-judge', supportedUrls: {},
    doGenerate: async () => { judgeCalled = true; throw new Error('judge must not run on a placeholder Frame'); },
  } as any;
  const l = ledger();
  const request: AttentionRequest = { id: 'bg1', source: 'test', summary: '现在就要决定', class: 'decide', priority: 3 };
  const result = await ingestRequest(request, bootstrapFrame, l, { judge: true, model });
  assert.equal(judgeCalled, false);
  assert.equal(result.kind, 'held');
  assert.equal(result.reason, 'frame_not_defined');
  const events = l.all();
  assert.equal(events.filter(e => e.kind === 'judge').length, 0);
  assert.equal(events.filter(e => e.kind === 'prepared').length, 0);
  assert.equal(events.filter(e => e.kind === 'allocation').length, 0);
  assert.ok(events.some(e => e.kind === 'held' && e.requestId === 'bg1' && e.reason === 'frame_not_defined'));
});
test('bootstrap frame: direct allocation (e.g. judge upgrade) cannot apply windows, urgency or calibration', () => {
  const judged: JudgeSnapshot = {
    class: 'decide', priority: 0, kind: 'decision',
    v: { disagreement: 0.9, monitor: 0.9, option: 0.9, risk: 0.9 }, form: 'defer', rationale: 'does not matter yet',
  };
  const request: AttentionRequest = {
    id: 'bg2', source: 'test', summary: '随便', class: 'decide', priority: 0,
    deadline: new Date(Date.now() + 60_000).toISOString(), irreversible: true,
  };
  const result = decideAllocation({ request, frame: bootstrapFrame, events: [], judged, modelReady: true });
  assert.equal(result.allocation.reason, BOOTSTRAP_FRAME_REASON);
  assert.equal(result.allocation.form, 'now');
  assert.equal(result.allocation.disposition, 'accept');
  assert.equal(result.allocation.visibility, 'surfaced');
  assert.equal(result.allocation.urgent, undefined);
  assert.equal(result.allocation.v, undefined);
  assert.equal(result.allocation.autonomy, undefined);
  assert.deepEqual(result.escapes, []);
});
