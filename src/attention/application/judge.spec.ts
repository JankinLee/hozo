import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildJudgePrompt, judgeRequest as judgeRequestImpl, parseJudge } from './judge.js';
import { Ledger } from '../infrastructure/ledger.js';
import { ledgerPath } from '../infrastructure/home.js';
const judgeRequest = (model: any, request: any, frame: any, modelId?: any) => judgeRequestImpl(model, request, frame, modelId, new Ledger(ledgerPath()));
import { readJudgeSpans } from '../infrastructure/spans.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { AttentionRequest, Frame } from '../core/types.js';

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
  } finally {
    if (prevDir === undefined) delete process.env.HOZO_ATTENTION_DIR; else process.env.HOZO_ATTENTION_DIR = prevDir;
    if (prevRuntime === undefined) delete process.env.HOZO_ATTENTION_RUNTIME; else process.env.HOZO_ATTENTION_RUNTIME = prevRuntime;
  }
});
const valid = {
  class: 'decide', priority: 2, kind: 'decision',
  v: { disagreement: 0.7, monitor: 0.1, option: 0.2, risk: 0.3 },
  form: 'now', rationale: 'ok', intent: 'decision',
  m10: { sufficiency: 'sufficient', grounds: { analyzed: ['x'], impacts: ['y'], missing: [] }, rationale: 'ok' },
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

test('judgeRequest refuses when no model is configured', async () => {
  await assert.rejects(() => judgeRequest(null, req({ summary: '选择方案 A' }), frame), /judge model unavailable/);
});

test('judge result and span carry the ContextPack audit manifest', async () => {
  const prevDir = process.env.HOZO_ATTENTION_DIR;
  const prevRuntime = process.env.HOZO_ATTENTION_RUNTIME;
  process.env.HOZO_ATTENTION_DIR = mkdtempSync(join(tmpdir(), 'hozo-judge-context-'));
  process.env.HOZO_ATTENTION_RUNTIME = '0';
  try {
    const hugeFrame: Frame = {
      ...frame,
      goal: [{ id: 'g1', text: 'G'.repeat(5000), doneWhen: 'D'.repeat(1000) }],
      never: ['N'.repeat(1000)],
      outOfScope: ['O'.repeat(1000)],
      inScope: Array.from({ length: 10 }, (_, i) => ({ id: 'i' + i, text: 'I'.repeat(300) })),
      raw: { ...frame.raw, oracle: { checks: ['O'.repeat(1000)] } },
      windows: Array.from({ length: 20 }, (_, i) => ({ id: 'w' + i, start: '09:00', end: '10:00', depth: 'deep' })),
      budget: Object.fromEntries(Array.from({ length: 80 }, (_, i) => ['budgetKey' + i, i])),
    };
    const payload = { class: 'decide', priority: 1, kind: 'decision', v: { disagreement: 0.2, monitor: 0.2, option: 0.2, risk: 0.2 }, form: 'now', rationale: 'ok', intent: 'decision', m10: { sufficiency: 'sufficient', grounds: { analyzed: ['x'], impacts: ['y'], missing: [] }, rationale: 'ok' } };
    const model = { specificationVersion: 'v2', provider: 'fake', modelId: 'fake', supportedUrls: {}, doGenerate: async () => ({ content: [{ type: 'text', text: JSON.stringify(payload) }], finishReason: 'stop', usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5 }, warnings: [] }) } as any;
    const judged = await judgeRequestImpl(model, req({ summary: '需要判断的上下文' }), hugeFrame, 'fake', new Ledger(ledgerPath()));
    assert.ok(judged.context, 'judged snapshot carries the ContextPack audit');
    assert.ok(judged.context!.sections.some(s => s.id === 'frame' && s.truncated && s.omittedChars > 0));
    assert.ok(judged.context!.sections.some(s => s.id === 'request' && s.truncated === false));
    const span = readJudgeSpans(5).at(-1);
    assert.ok(span?.context, 'judge span records the same manifest');
    assert.deepEqual(span?.context, judged.context);
  } finally {
    if (prevDir === undefined) delete process.env.HOZO_ATTENTION_DIR; else process.env.HOZO_ATTENTION_DIR = prevDir;
    if (prevRuntime === undefined) delete process.env.HOZO_ATTENTION_RUNTIME; else process.env.HOZO_ATTENTION_RUNTIME = prevRuntime;
  }
});

test('judge prompt asks for semantic boundary classification and carries notManaged from the Frame', () => {
  const withBoundaries: Frame = { ...frame, notManaged: ['家人 / 朋友私聊'] };
  const prompt = buildJudgePrompt(req({ summary: '妈妈问你周末回家吗' }), withBoundaries);
  assert.match(prompt, /boundary=never\|outOfScope\|notManaged/);
  assert.match(prompt, /boundaryItem/);
  assert.match(prompt, /家人 \/ 朋友私聊/);
  assert.match(prompt, /不要仅因字面关键词相同就命中/);
});

test('parseJudge accepts boundary and boundaryItem', () => {
  const parsed = parseJudge(JSON.stringify({ class: 'signal', priority: 1, v: { disagreement: 0.2, monitor: 0.2, option: 0.2, risk: 0.2 }, form: 'defer', rationale: 'private chat', intent: 'status_sync', boundary: 'notManaged', boundaryItem: '家人 / 朋友私聊' }));
  assert.equal(parsed.boundary, 'notManaged');
  assert.equal(parsed.boundaryItem, '家人 / 朋友私聊');
  assert.equal(parsed.form, 'defer');
});

test('judgeRequest M10 self-gather: exactly one bounded second pass with Hozo-owned facts', async () => {
  const prevDir = process.env.HOZO_ATTENTION_DIR;
  process.env.HOZO_ATTENTION_DIR = mkdtempSync(join(tmpdir(), 'hozo-judge-m10-'));
  try {
    const ledger = new Ledger(join(process.env.HOZO_ATTENTION_DIR, 'ledger.jsonl'));
    const prior = req({ id: 'priorr1', source: 'claude', summary: 'prior', sourceRef: { toolName: 'Bash' } });
    ledger.append({ kind: 'request_received', at: '2026-12-15T00:00:00Z', request: prior });
    ledger.append({ kind: 'allocation', at: '2026-12-15T00:00:01Z', allocation: { requestIds: ['priorr1'], disposition: 'accept', release: 'wait', execution: 'n/a', form: 'defer', priority: 2, visibility: 'absorbed', mergedFrom: [], priorRefs: [], reason: 'judge defer', decidedAt: '2026-12-15T00:00:01Z' } as any });
    const base = { class: 'decide', priority: 2, kind: 'decision', v: { disagreement: 0.5, monitor: 0.2, option: 0.2, risk: 0.2 }, form: 'now', rationale: 'needs local facts', intent: 'decision', urgency: { immediate: false, evidence: [] as string[] } };
    const firstPayload = { ...base, m10: { sufficiency: 'self_gather_required', grounds: { analyzed: ['known path'], impacts: ['impact'], missing: ['prior outcome'] }, gather: { need: ['prior outcome'] }, rationale: 'can gather locally' } };
    const secondPayload = { ...base, m10: { sufficiency: 'sufficient', grounds: { analyzed: ['known path', 'gathered prior'], impacts: ['impact'], missing: [] }, rationale: 'now sufficient' } };
    const prompts: string[] = [];
    let calls = 0;
    const model = {
      specificationVersion: 'v2', provider: 'fake', modelId: 'fake', supportedUrls: {},
      doGenerate: async (opts: any) => {
        calls++;
        prompts.push(JSON.stringify(opts?.prompt ?? opts));
        const payload = calls === 1 ? firstPayload : secondPayload;
        return { content: [{ type: 'text', text: JSON.stringify(payload) }], finishReason: 'stop', usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5 }, warnings: [] };
      },
    } as any;
    const exposureCalls: Array<{ memoryIds: string[]; at: string }> = [];
    const judged = await judgeRequestImpl(model, req({ id: 'r-m10', source: 'claude', summary: 'decide with local evidence', sourceRef: { toolName: 'Bash', reasonKind: 'approval' } }), frame, 'fake', ledger, { deferExposure: (memoryIds, at) => exposureCalls.push({ memoryIds, at }) });
    assert.equal(calls, 2, 'one bounded self-gather pass only');
    assert.equal(exposureCalls.length, 1, 'deferred callers receive one consolidated exposure across both passes (no pass-1 loss)');
    assert.equal(judged.m10?.sufficiency, 'sufficient');
    assert.equal(judged.m10?.round, 1);
    const gathered = judged.m10?.gathered ?? [];
    assert.ok(gathered.some(g => /sourceRef\.toolName=Bash/.test(g)), 'source facts already present are gathered');
    assert.ok(gathered.some(g => /priorr1/.test(g)), 'same-source ledger history is gathered');
    assert.ok(gathered.length <= 8, 'gather is bounded');
    assert.match(prompts[1], /Hozo gathered/, 'second pass sees the gathered facts');
    assert.match(prompts[1], /sourceRef\.toolName=Bash/);
    // Even a second assessment that still asks for gathering never loops again.
    let againCalls = 0;
    const stillInsufficient = { ...firstPayload };
    const again = await judgeRequestImpl({ ...model, doGenerate: async () => { againCalls++; return { content: [{ type: 'text', text: JSON.stringify(stillInsufficient) }], finishReason: 'stop', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }, warnings: [] }; } } as any, req({ id: 'r-m10-2', source: 'claude', summary: 'still insufficient', sourceRef: { toolName: 'Bash' } }), frame, 'fake', ledger);
    assert.equal(againCalls, 2, 'self-gather runs at most once even if the model asks again');
    assert.equal(again.m10?.sufficiency, 'self_gather_required');
  } finally {
    if (prevDir === undefined) delete process.env.HOZO_ATTENTION_DIR; else process.env.HOZO_ATTENTION_DIR = prevDir;
  }
});

test('judgeRequest self-gather follows decision shape even when the intent label is non-decision', async () => {
  const prevDir = process.env.HOZO_ATTENTION_DIR;
  process.env.HOZO_ATTENTION_DIR = mkdtempSync(join(tmpdir(), 'hozo-judge-m10-shape-'));
  try {
    const ledger = new Ledger(join(process.env.HOZO_ATTENTION_DIR, 'ledger.jsonl'));
    const prior = req({ id: 'priorr2', source: 'claude', summary: 'prior', sourceRef: { toolName: 'Bash' } });
    ledger.append({ kind: 'request_received', at: '2026-12-15T00:00:00Z', request: prior });
    ledger.append({ kind: 'allocation', at: '2026-12-15T00:00:01Z', allocation: { requestIds: ['priorr2'], disposition: 'accept', release: 'wait', execution: 'n/a', form: 'defer', priority: 2, visibility: 'absorbed', mergedFrom: [], priorRefs: [], reason: 'judge defer', decidedAt: '2026-12-15T00:00:01Z' } as any });
    const base = { class: 'decide', priority: 2, kind: 'decision', intent: 'status_sync', v: { disagreement: 0.5, monitor: 0.2, option: 0.2, risk: 0.2 }, form: 'now', rationale: 'decision-shaped despite intent label', urgency: { immediate: false, evidence: [] as string[] } };
    const firstPayload = { ...base, m10: { sufficiency: 'self_gather_required', grounds: { analyzed: ['known path'], impacts: ['impact'], missing: ['prior outcome'] }, gather: { need: ['prior outcome'] }, rationale: 'can gather locally' } };
    const secondPayload = { ...base, m10: { sufficiency: 'sufficient', grounds: { analyzed: ['known path', 'gathered prior'], impacts: ['impact'], missing: [] }, rationale: 'now sufficient' } };
    let calls = 0;
    const model = { specificationVersion: 'v2', provider: 'fake', modelId: 'fake', supportedUrls: {}, doGenerate: async () => { calls++; const payload = calls === 1 ? firstPayload : secondPayload; return { content: [{ type: 'text', text: JSON.stringify(payload) }], finishReason: 'stop', usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5 }, warnings: [] }; } } as any;
    const judged = await judgeRequestImpl(model, req({ id: 'r-shape', source: 'claude', summary: 'shape gather', sourceRef: { toolName: 'Bash', reasonKind: 'approval' } }), frame, 'fake', ledger);
    assert.equal(calls, 2, 'M10 self-gather follows the decision shape, not only the intent label');
    assert.equal(judged.m10?.round, 1);
    assert.equal(judged.m10?.sufficiency, 'sufficient');
  } finally {
    if (prevDir === undefined) delete process.env.HOZO_ATTENTION_DIR; else process.env.HOZO_ATTENTION_DIR = prevDir;
  }
});

test('judgeRequest self-gather runs for an explicit M10 request even on a non-decision-shaped verdict', async () => {
  const prevDir = process.env.HOZO_ATTENTION_DIR;
  process.env.HOZO_ATTENTION_DIR = mkdtempSync(join(tmpdir(), 'hozo-judge-m10-explicit-'));
  try {
    const ledger = new Ledger(join(process.env.HOZO_ATTENTION_DIR, 'ledger.jsonl'));
    const base = { class: 'outcome', priority: 1, kind: 'status', intent: 'status_sync', v: { disagreement: 0.5, monitor: 0.2, option: 0.2, risk: 0.2 }, form: 'defer', rationale: 'explicit M10 on non-decision shape', urgency: { immediate: false, evidence: [] as string[] } };
    const firstPayload = { ...base, m10: { sufficiency: 'self_gather_required', grounds: { analyzed: ['known path'], impacts: ['impact'], missing: ['prior outcome'] }, gather: { need: ['prior outcome'] }, rationale: 'can gather locally' } };
    const secondPayload = { ...base, m10: { sufficiency: 'sufficient', grounds: { analyzed: ['known path', 'gathered prior'], impacts: ['impact'], missing: [] }, rationale: 'now sufficient' } };
    let calls = 0;
    const model = { specificationVersion: 'v2', provider: 'fake', modelId: 'fake', supportedUrls: {}, doGenerate: async () => { calls++; const payload = calls === 1 ? firstPayload : secondPayload; return { content: [{ type: 'text', text: JSON.stringify(payload) }], finishReason: 'stop', usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5 }, warnings: [] }; } } as any;
    const judged = await judgeRequestImpl(model, req({ id: 'r-explicit', source: 'claude', summary: 'explicit gather', sourceRef: { toolName: 'Bash', reasonKind: 'approval' } }), frame, 'fake', ledger);
    assert.equal(calls, 2, 'an explicit M10.self_gather_required always gets the one bounded local gather');
    assert.equal(judged.m10?.round, 1);
    assert.equal(judged.m10?.sufficiency, 'sufficient');
  } finally {
    if (prevDir === undefined) delete process.env.HOZO_ATTENTION_DIR; else process.env.HOZO_ATTENTION_DIR = prevDir;
  }
});

test('judge instructions define claimAssessment for source completion claims without verification authority', () => {
  const p = buildJudgePrompt(req({ summary: '已完成全部修改，测试通过，已交付', sourceRef: { reasonKind: 'completed' } }), frame);
  assert.match(p, /claimAssessment=\{asserted,basis,evidenceRefs\?,note\?\}/);
  assert.match(p, /request\.sourceReason: completed/);
  assert.match(p, /只是来源声明，不是已验证交付，也不是来源回执/);
  assert.match(p, /source_assertion/);
  assert.match(p, /context_evidence/);
  assert.match(p, /contradicted/);
  assert.match(p, /不改变 class\/M10\/urgency/);
  assert.match(p, /也不据此授权 allow\/execute\/回源/);
  assert.match(p, /evidenceRefs 只能逐字复制请求摘要或来源证据/);
  assert.match(p, /不能是请求 id、sourceRef、evidenceRefs 指针 ID 或编造的字符串/);
  assert.match(p, /不能引用 Frame\/memory/);
  assert.match(p, /无法给出可核对原文时只能用 source_assertion/);
  assert.match(p, /不要输出未知字段/);
});

test('parseJudge keeps claimAssessment optional, strict and structurally evidence-backed', () => {
  const claimAssessment = {
    asserted: 'completed',
    basis: 'context_evidence',
    evidenceRefs: ['测试日志显示全部通过'],
    note: '日志佐证',
  };
  const parsed = parseJudge(JSON.stringify({ ...valid, claimAssessment }));
  assert.deepEqual(parsed.claimAssessment, claimAssessment);
  assert.deepEqual(parseJudge(JSON.stringify({ ...valid, claimAssessment: { asserted: 'completed', basis: 'source_assertion' } })).claimAssessment, { asserted: 'completed', basis: 'source_assertion' });
  assert.equal(parseJudge(JSON.stringify(valid)).claimAssessment, undefined, 'ordinary verdict without a claim stays valid');
  const bads: unknown[] = [
    { asserted: 'done', basis: 'source_assertion' },
    { asserted: 'completed', basis: 'verified' },
    { asserted: 'completed' },
    { basis: 'source_assertion' },
    { asserted: 'completed', basis: 'context_evidence' },
    { asserted: 'completed', basis: 'contradicted' },
    { asserted: 'completed', basis: 'context_evidence', evidenceRefs: [] },
    { asserted: 'completed', basis: 'contradicted', evidenceRefs: ['   '] },
    { asserted: 'completed', basis: 'source_assertion', evidenceRefs: 'request:r1' },
    { asserted: 'completed', basis: 'source_assertion', evidenceRefs: Array.from({ length: 9 }, (_, i) => 'ref-' + i) },
    { asserted: 'completed', basis: 'source_assertion', evidenceRefs: ['x'.repeat(301)] },
    { asserted: 'completed', basis: 'source_assertion', note: 'x'.repeat(301) },
    { asserted: 'completed', basis: 'source_assertion', extra: true },
    { asserted: 'completed', basis: 'context_evidence', evidenceRefs: ['测试通过'], extra: true },
    'not-an-object',
    [],
    null,
  ];
  for (const bad of bads) {
    assert.throws(() => parseJudge(JSON.stringify({ ...valid, claimAssessment: bad })), /invalid/, JSON.stringify(bad));
  }
});

test('judgeRequest lands claimAssessment with verbatim-evidence verification and no class/M10/urgency change', async () => {
  const prevDir = process.env.HOZO_ATTENTION_DIR;
  const prevRuntime = process.env.HOZO_ATTENTION_RUNTIME;
  const dir = mkdtempSync(join(tmpdir(), 'hozo-judge-claim-'));
  process.env.HOZO_ATTENTION_DIR = dir;
  process.env.HOZO_ATTENTION_RUNTIME = '0';
  try {
    const run = async (claimAssessment: unknown, request: AttentionRequest) => {
      const payload = { ...valid, urgency: { immediate: false, evidence: [] as string[] }, claimAssessment };
      const model = {
        specificationVersion: 'v2', provider: 'fake', modelId: 'fake', supportedUrls: {},
        doGenerate: async () => ({ content: [{ type: 'text', text: JSON.stringify(payload) }], finishReason: 'stop', usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5 }, warnings: [] }),
      } as any;
      return judgeRequestImpl(model, request, frame, 'fake', new Ledger(join(dir, 'ledger.jsonl')));
    };
    const request = req({ id: 'r-claim', source: 'dsh', summary: '已完成并测试通过', evidenceText: '完整日志：测试全部通过，12/12', sourceRef: { reasonKind: 'completed' } });
    const forged = await run({ asserted: 'completed', basis: 'context_evidence', evidenceRefs: ['dsh:s1:1'], note: '伪造引用' }, request);
    assert.deepEqual(forged.claimAssessment, { asserted: 'completed', basis: 'source_assertion' }, 'forged/non-verbatim ref downgrades to source_assertion and clears refs/note');
    assert.equal(forged.class, 'decide');
    assert.equal(forged.form, 'now');
    assert.equal(forged.m10?.sufficiency, 'sufficient');
    assert.deepEqual(forged.urgency, { immediate: false, evidence: [] });
    const validExcerpt = await run({ asserted: 'completed', basis: 'context_evidence', evidenceRefs: ['测试全部通过'], note: '日志佐证' }, request);
    assert.deepEqual(validExcerpt.claimAssessment, { asserted: 'completed', basis: 'context_evidence', evidenceRefs: ['测试全部通过'], note: '日志佐证' });
    const idAsEvidence = await run({ asserted: 'completed', basis: 'context_evidence', evidenceRefs: ['r-claim-id'], note: 'id 不是证据' }, req({ id: 'r-claim-id', source: 'dsh', summary: 'r-claim-id 已完成', sourceRef: { reasonKind: 'completed' } }));
    assert.deepEqual(idAsEvidence.claimAssessment, { asserted: 'completed', basis: 'source_assertion' }, 'request id is rejected even if it appears in the summary');
    const selfOnly = await run({ asserted: 'completed', basis: 'source_assertion', evidenceRefs: ['dsh:s1:1'], note: '来源只给出自述' }, request);
    assert.deepEqual(selfOnly.claimAssessment, { asserted: 'completed', basis: 'source_assertion', note: '来源只给出自述' }, 'source_assertion never carries evidenceRefs');
  } finally {
    if (prevDir === undefined) delete process.env.HOZO_ATTENTION_DIR; else process.env.HOZO_ATTENTION_DIR = prevDir;
    if (prevRuntime === undefined) delete process.env.HOZO_ATTENTION_RUNTIME; else process.env.HOZO_ATTENTION_RUNTIME = prevRuntime;
    rmSync(dir, { recursive: true, force: true });
  }
});
