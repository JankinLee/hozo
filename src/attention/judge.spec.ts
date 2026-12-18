import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildJudgePrompt, judgeRequest as judgeRequestImpl, parseJudge, ruleJudge } from './judge.js';
import { Ledger } from './ledger.js';
import { ledgerPath } from './home.js';
const judgeRequest = (model: any, request: any, frame: any, modelId?: any) => judgeRequestImpl(model, request, frame, modelId, new Ledger(ledgerPath()));
import { readJudgeSpans } from './spans.js';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { AttentionRequest, Frame } from './core/types.js';

const frame: Frame = {
  domain: 'work', version: 1, status: 'active', todo: [], goal: [{ id: 'g1', text: 'x' }],
  inScope: [], outOfScope: ['纯通知'], never: ['未 @ 我 的群消息'], notManaged: [],
  windows: [{ id: 'w1', start: '09:30', end: '11:00', depth: 'deep' }], priorityRules: [], raw: {},
};

function req(partial: Partial<AttentionRequest>): AttentionRequest {
  return { id: 'r1', source: 'test', summary: 'x', class: 'decide', priority: 2, ...partial };
}


test('judge failure writes an error span', async () => {
  const prevDir = process.env.HOZO_ATTENTION_DIR;
  const prevRuntime = process.env.HOZO_ATTENTION_RUNTIME;
  process.env.HOZO_ATTENTION_DIR = mkdtempSync(join(tmpdir(), 'hozo-judge-'));
  delete process.env.HOZO_ATTENTION_RUNTIME;
  try {
    const model = {
      specificationVersion: 'v2', provider: 'fake', modelId: 'fake', supportedUrls: {},
      doGenerate: async () => { throw new Error('boom'); },
      doStream: async () => { throw new Error('boom'); },
    } as any;
    await assert.rejects(() => judgeRequest(model, req({}), frame, 'deepseek-flash'));
    const last = readJudgeSpans(5).at(-1);
    assert.equal(last?.classification, 'error');
    assert.match(last?.error ?? '', /boom/);
    assert.equal(last?.cost, 0);
    assert.equal(last?.costKnown, false, 'a failed priced-model call did not measure cost: unknown, not a known zero');
    await judgeRequest(null, req({ id: 'rule-zero' }), frame);
    const ruleSpan = readJudgeSpans(2).at(-1);
    assert.equal(ruleSpan?.engine, 'rule');
    assert.equal(ruleSpan?.costKnown, true, 'rule engine truly has zero model cost');
  } finally {
    if (prevDir === undefined) delete process.env.HOZO_ATTENTION_DIR; else process.env.HOZO_ATTENTION_DIR = prevDir;
    if (prevRuntime === undefined) delete process.env.HOZO_ATTENTION_RUNTIME; else process.env.HOZO_ATTENTION_RUNTIME = prevRuntime;
  }
});
const valid = {
  class: 'decide', priority: 2, kind: 'decision',
  v: { disagreement: 0.7, monitor: 0.1, option: 0.2, risk: 0.3 },
  form: 'now', rationale: 'ok',
};

test('parseJudge accepts fenced JSON', () => {
  const out = parseJudge('here\n' + '```json\n' + JSON.stringify(valid) + '\n```');
  assert.equal(out.class, 'decide');
  assert.equal(out.form, 'now');
});

test('parseJudge rejects non-JSON', () => {
  assert.throws(() => parseJudge('no json here'), /JSON/);
});

test('parseJudge rejects invalid shape', () => {
  assert.throws(() => parseJudge(JSON.stringify({ class: 'bogus' })), /invalid/);
});

test('ruleJudge classifies decide / task / status', () => {
  assert.equal(ruleJudge(req({ summary: '选择方案 A', class: undefined })).class, 'decide');
  const task = ruleJudge(req({ summary: '帮我截图', class: undefined }));
  assert.equal(task.kind, 'task');
  assert.equal(task.class, 'signal');
  const status = ruleJudge(req({ summary: '进度汇报', class: undefined }));
  assert.equal(status.kind, 'status');
  assert.equal(status.class, 'outcome');
});

test('buildJudgePrompt includes request and frame', () => {
  const p = buildJudgePrompt(req({ summary: '选择方案 A' }), frame);
  assert.match(p, /选择方案 A/);
  assert.match(p, /never/);
  assert.match(p, /inScope/);
  assert.match(p, /oracle/);
  assert.match(p, /JSON/);
});

test('buildJudgePrompt says source class is only a weak prior and explicit asks are decide not outcome', () => {
  const p = buildJudgePrompt(req({ summary: '等待你的最终验收' }), frame);
  assert.match(p, /弱先验/);
  assert.match(p, /确认 \/ 接受/);
  assert.match(p, /决定 \/ 选择 \/ 回复/);
  assert.match(p, /必须是 decide/);
  assert.match(p, /deadline/);
});

test('judgeRequest(model=null) returns a rule-origin snapshot so it cannot authorize outcome auto-absorb', async () => {
  const prevDir = process.env.HOZO_ATTENTION_DIR;
  process.env.HOZO_ATTENTION_DIR = mkdtempSync(join(tmpdir(), 'hozo-judge-rule-origin-'));
  try {
    const ruled = await judgeRequest(null, req({ id: 'rule-origin', class: 'outcome', priority: 1 }), frame);
    assert.equal(ruled.class, 'outcome');
    assert.equal(ruled.origin, 'rule');
  } finally {
    if (prevDir === undefined) delete process.env.HOZO_ATTENTION_DIR; else process.env.HOZO_ATTENTION_DIR = prevDir;
  }
});
