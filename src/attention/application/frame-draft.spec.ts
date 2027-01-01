import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { draftFrame as draftFrameImpl, fallbackFrameDraft, FrameDraftError, parseFrameContract as parseFrameContractImpl } from './frame-draft.js';
import { Ledger } from '../infrastructure/ledger.js';
const draftFrame = (frame: any, events: any, options: any) => draftFrameImpl(frame, events, { ledger: n3FrameDraftLedger, ...options });
const parseFrameContract = (text: any, frame: any, options: any) => parseFrameContractImpl(text, frame, { ledger: n3FrameDraftLedger, ...options });
import { tracesDir, usagePath } from '../infrastructure/home.js';
const n3FrameDraftLedger = new Ledger(join(mkdtempSync(join(tmpdir(), 'hozo-framedraft-ledger-')), 'l.jsonl'));
import { frameTemplate } from './bootstrap.js';
import { updateFrameContent } from './frame.js';
import type { Frame, LedgerEvent } from '../core/types.js';

const frame: Frame = { domain: 'work', version: 1, status: 'active', todo: [], goal: [{ id: 'g1', text: '（待填）我的第一个目标', doneWhen: '（待填）什么算完成' }], inScope: [], outOfScope: [], never: [], notManaged: [], windows: [], priorityRules: [], raw: {} };
const events: LedgerEvent[] = [{ kind: 'request_received', at: 't', request: { id: 'r1', source: 'claude', summary: '请确认上线', class: 'decide', priority: 2 } }];

test('A_attn fallback drafts a non-placeholder frame from recent evidence', () => {
  const d = fallbackFrameDraft(frame, events);
  assert.ok(d.goal.length > 0 && !d.goal.includes('待填'));
  assert.ok(d.doneWhen.length > 0 && !d.doneWhen.includes('待填'));
  assert.ok(d.never.length > 0);
  assert.match(d.rationale.join(' '), /读取了最近 1 条请求/);
  assert.equal(d.source, 'rule');
});

test('A_attn draft preserves an already defined contract', () => {
  const defined: Frame = { ...frame, goal: [{ id: 'g1', text: 'ship something', doneWhen: 'all green' }] };
  const d = fallbackFrameDraft(defined, events);
  assert.equal(d.goal, 'ship something');
  assert.equal(d.doneWhen, 'all green');
  assert.match(d.rationale.join(' '), /沿用当前 Frame/);
});

test('draftFrame routes the LLM branch through runtime with the real stage model id, usage and trace attribution', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-draft-llm-'));
  const prevDir = process.env.HOZO_ATTENTION_DIR;
  const prevConfig = process.env.HOZO_CONFIG;
  const prevRuntime = process.env.HOZO_ATTENTION_RUNTIME;
  process.env.HOZO_ATTENTION_DIR = dir;
  delete process.env.HOZO_ATTENTION_RUNTIME;
  const cfg = join(dir, 'hozo.config.json');
  writeFileSync(cfg, JSON.stringify({ model: { provider: 'deepseek', name: 'deepseek-flash' }, attention: { judge: { name: 'deepseek-flash' } } }));
  process.env.HOZO_CONFIG = cfg;
  try {
    let streamed = false;
    const text = JSON.stringify({ goal: 'LLM 目标', doneWhen: 'LLM 判据', never: ['n'], outOfScope: ['o'], rationale: ['r'], questions: ['q'] });
    const model = {
      specificationVersion: 'v2', provider: 'fake', modelId: 'deepseek-flash', supportedUrls: {},
      doGenerate: async () => { throw new Error('direct generateText must not be used'); },
      doStream: async () => {
        streamed = true;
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
    const d = await draftFrame(frame, events, { model, stage: 'judge' });
    assert.equal(d.source, 'llm');
    assert.equal(d.goal, 'LLM 目标');
    assert.equal(d.doneWhen, 'LLM 判据');
    assert.ok(streamed, 'runtime streaming path must be used');
    const usage = readFileSync(usagePath(), 'utf8').trim().split('\n').map(line => JSON.parse(line));
    const last = usage[usage.length - 1];
    assert.equal(last.model, 'deepseek-flash', 'usage must carry the real stage model id, not frame-draft');
    assert.ok(last.cost > 0, 'real stage model id is priced; old frame-draft fake id cost 0');
    const traceFile = readdirSync(tracesDir()).find(name => name.startsWith('attention-frame-draft'));
    assert.ok(traceFile, 'frame-draft trace is attributed to the attention-frame-draft session');
    const trace = readFileSync(join(tracesDir(), traceFile!), 'utf8');
    assert.match(trace, /"model":"deepseek-flash"/);
    assert.match(trace, /只读上下文：/);
  } finally {
    if (prevDir === undefined) delete process.env.HOZO_ATTENTION_DIR; else process.env.HOZO_ATTENTION_DIR = prevDir;
    if (prevConfig === undefined) delete process.env.HOZO_CONFIG; else process.env.HOZO_CONFIG = prevConfig;
    if (prevRuntime === undefined) delete process.env.HOZO_ATTENTION_RUNTIME; else process.env.HOZO_ATTENTION_RUNTIME = prevRuntime;
  }
});

test('draftFrame honors explicit runtime rollback with direct generateText and the real stage model id', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-draft-direct-'));
  const prevDir = process.env.HOZO_ATTENTION_DIR;
  const prevConfig = process.env.HOZO_CONFIG;
  const prevRuntime = process.env.HOZO_ATTENTION_RUNTIME;
  process.env.HOZO_ATTENTION_DIR = dir;
  const cfg = join(dir, 'hozo.config.json');
  writeFileSync(cfg, JSON.stringify({ model: { provider: 'deepseek', name: 'deepseek-flash' } }));
  process.env.HOZO_CONFIG = cfg;
  process.env.HOZO_ATTENTION_RUNTIME = '0';
  try {
    const text = JSON.stringify({ goal: 'direct 目标', doneWhen: 'direct 判据' });
    let generated = 0, streamed = 0;
    const model = {
      specificationVersion: 'v2', provider: 'fake', modelId: 'deepseek-flash', supportedUrls: {},
      doGenerate: async () => {
        generated++;
        return { content: [{ type: 'text', text }], finishReason: 'stop', usage: { inputTokens: 5, outputTokens: 3, totalTokens: 8 }, warnings: [] };
      },
      doStream: async () => { streamed++; throw new Error('stream must not be used on rollback'); },
    } as any;
    const d = await draftFrame(frame, events, { model, stage: 'judge' });
    assert.equal(d.source, 'llm');
    assert.equal(d.goal, 'direct 目标');
    assert.equal(streamed, 0);
    assert.ok(generated >= 1);
    const last = JSON.parse(readFileSync(usagePath(), 'utf8').trim().split('\n').at(-1)!);
    assert.equal(last.model, 'deepseek-flash');
    assert.ok(last.cost > 0);
  } finally {
    if (prevDir === undefined) delete process.env.HOZO_ATTENTION_DIR; else process.env.HOZO_ATTENTION_DIR = prevDir;
    if (prevConfig === undefined) delete process.env.HOZO_CONFIG; else process.env.HOZO_CONFIG = prevConfig;
    if (prevRuntime === undefined) delete process.env.HOZO_ATTENTION_RUNTIME; else process.env.HOZO_ATTENTION_RUNTIME = prevRuntime;
  }
});


function streamReply(text: string, onCall?: (call: any) => void) {
  return {
    specificationVersion: 'v2', provider: 'fake', modelId: 'fake-frame', supportedUrls: {},
    doGenerate: async () => { throw new Error('direct generateText must not be used'); },
    doStream: async (call: any) => {
      onCall?.(call);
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

function withDraftEnv(dir: string): () => void {
  const prevDir = process.env.HOZO_ATTENTION_DIR;
  const prevConfig = process.env.HOZO_CONFIG;
  const prevRuntime = process.env.HOZO_ATTENTION_RUNTIME;
  process.env.HOZO_ATTENTION_DIR = dir;
  delete process.env.HOZO_ATTENTION_RUNTIME;
  const cfg = join(dir, 'hozo.config.json');
  writeFileSync(cfg, JSON.stringify({ model: { provider: 'deepseek', name: 'deepseek-flash' }, attention: { judge: { name: 'deepseek-flash' } } }));
  process.env.HOZO_CONFIG = cfg;
  return () => {
    if (prevDir === undefined) delete process.env.HOZO_ATTENTION_DIR; else process.env.HOZO_ATTENTION_DIR = prevDir;
    if (prevConfig === undefined) delete process.env.HOZO_CONFIG; else process.env.HOZO_CONFIG = prevConfig;
    if (prevRuntime === undefined) delete process.env.HOZO_ATTENTION_RUNTIME; else process.env.HOZO_ATTENTION_RUNTIME = prevRuntime;
  };
}

const contractFrame: Frame = {
  ...frame,
  goal: [{ id: 'g1', text: '写完书', doneWhen: '初稿完成' }],
  windows: [{ id: 'always', start: '00:00', end: '23:59', depth: 'deep', days: ['all'] }],
  budget: { deepPerDay: 3, glancePerDay: 6, interruptionsPerHour: 1 },
  priorityRules: [{ class: 'signal', minPriority: 2 }],
  quiet: [],
  allocation: { reserve: { deep: 1 }, borrow: false },
};

test('draftFrame feeds the current unsaved form values and advanced raw text to the model as primary input', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-draft-input-'));
  const restore = withDraftEnv(dir);
  try {
    const input = { goal: '把书写完：先完成第 3 章', doneWhen: '第 3 章的 5 节都有初稿', never: ['群聊里没有 @ 我的消息'], outOfScope: ['例行状态播报'], advanced: '- 工作日 09:00-12:00 深度写作\n- 每天最多 2 次打断\n- 只在上午处理写作' };
    let promptText = '';
    const reply = JSON.stringify({ goal: '完成《注意力》第 3 章初稿', doneWhen: '第 3 章 5 节初稿完成并自读一遍', rationale: ['保留了你的第 3 章目标'], questions: [] });
    const model = streamReply(reply, call => { promptText = JSON.stringify(call.prompt ?? call); });
    const d = await draftFrame(frame, events, { model, stage: 'judge', modelId: 'deepseek-flash', input });
    assert.equal(d.source, 'llm');
    assert.equal(d.goal, '完成《注意力》第 3 章初稿');
    for (const needle of ['把书写完：先完成第 3 章', '第 3 章的 5 节都有初稿', '群聊里没有 @ 我的消息', '例行状态播报', '工作日 09:00-12:00 深度写作', '每天最多 2 次打断', '只在上午处理写作']) {
      assert.ok(promptText.includes(needle), 'model prompt must carry the current form value: ' + needle);
    }
    assert.match(promptText, /用户当前表单输入/);
    assert.match(promptText, /不要用通用模板替换用户已经表达的内容/);
    assert.match(promptText, /advanced 原文可能是 JSON、Markdown 或自然语言/);
    assert.deepEqual(d.never, ['群聊里没有 @ 我的消息'], 'fields the model omitted fall back to the current form, not a generic template');
    assert.deepEqual(d.outOfScope, ['例行状态播报']);
    assert.match(d.rationale.join(' '), /保留了你的第 3 章目标/);
  } finally { restore(); }
});

test('draftFrame with no configured model keeps the deterministic fixed example and never calls a model', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-draft-rule-'));
  const restore = withDraftEnv(dir);
  try {
    const d = await draftFrame(frame, events, { judgeModel: null, prepareModel: null, input: { goal: '我当前填的目标', never: ['我填的噪音'], advanced: JSON.stringify({ windows: [{ id: 'focus', start: '09:00', end: '12:00', depth: 'deep' }] }) } });
    assert.equal(d.source, 'rule');
    assert.equal(d.goal, '我当前填的目标');
    assert.match(d.doneWhen, /注意力窗口/);
    assert.deepEqual(d.never, ['我填的噪音']);
    assert.equal(d.windows[0]?.id, 'focus');
    assert.match(d.rationale.join(' '), /未配置 judge\/prepare 模型/);
    assert.match(d.rationale.join(' '), /固定示例/);
    const raw = await draftFrame(frame, events, { judgeModel: null, prepareModel: null, input: { advanced: '工作日早上九点到十二点深度工作' } });
    assert.equal(raw.source, 'rule');
    assert.match(raw.rationale.join(' '), /无法解析/);
    assert.match(raw.rationale.join(' '), /保留你输入的高级契约原文/);
  } finally { restore(); }
});

test('draftFrame with a configured model throws clear errors instead of returning the fallback template', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-draft-fail-'));
  const restore = withDraftEnv(dir);
  try {
    await assert.rejects(
      () => draftFrame(frame, events, { model: streamReply('not a draft JSON'), stage: 'judge', modelId: 'deepseek-flash', input: { goal: '我的目标' } }),
      (error: any) => error instanceof FrameDraftError && error.code === 'invalid-model-output' && /did not return a usable Frame draft/.test(error.message),
    );
    const failing = { specificationVersion: 'v2', provider: 'fake', modelId: 'fake-frame', supportedUrls: {}, doGenerate: async () => { throw new Error('direct generateText must not be used'); }, doStream: async () => { throw new Error('fake provider down'); } } as any;
    await assert.rejects(
      () => draftFrame(frame, events, { model: failing, stage: 'judge', modelId: 'deepseek-flash', input: { goal: '我的目标' } }),
      (error: any) => error instanceof FrameDraftError && error.code === 'model-failed' && /Drafting with the configured model failed/.test(error.message) && /fake provider down/.test(error.message),
    );
  } finally { restore(); }
});

test('parseFrameContract turns Markdown into a structured contract with the configured model and merges current values', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-contract-md-'));
  const restore = withDraftEnv(dir);
  try {
    const md = '## 我的节奏\n- 工作日 9:00 到 12:00 是深度写作时间\n- 每天最多 2 次打断\n- 周一至周五';
    let promptText = '';
    const reply = JSON.stringify({ windows: [{ id: 'deep-writing', start: '09:00', end: '12:00', depth: 'deep', days: ['mon', 'tue', 'wed', 'thu', 'fri'] }], budget: { interruptionsPerHour: 2 }, priorityRules: [{ class: 'decide', minPriority: 3 }], quiet: [{ start: '22:00', end: '07:00', days: ['all'] }] });
    const contract = await parseFrameContract(md, contractFrame, { model: streamReply(reply, call => { promptText = JSON.stringify(call.prompt ?? call); }), stage: 'judge', modelId: 'deepseek-flash' });
    assert.match(promptText, /工作日 9:00 到 12:00 是深度写作时间/);
    assert.match(promptText, /原文可能是 Markdown 或自然语言/);
    assert.equal(contract.windows[0]?.id, 'deep-writing');
    assert.equal(contract.windows[0]?.start, '09:00');
    assert.deepEqual(contract.budget, { deepPerDay: 3, glancePerDay: 6, interruptionsPerHour: 2 }, 'untouched budget keys keep the current frame value');
    assert.deepEqual(contract.priorityRules, [{ class: 'decide', minPriority: 3 }]);
    assert.equal(contract.quiet[0]?.start, '22:00');
    assert.deepEqual(contract.allocation, { reserve: { deep: 1 }, borrow: false });
    assert.equal(contract.autonomy, null);
  } finally { restore(); }
});

test('parseFrameContract needs a configured model for prose, accepts JSON, and rejects malformed model output', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-contract-fail-'));
  const restore = withDraftEnv(dir);
  try {
    await assert.rejects(
      () => parseFrameContract('工作日早上九点到十二点深度工作', contractFrame, { judgeModel: null, prepareModel: null }),
      (error: any) => error instanceof FrameDraftError && error.code === 'no-model' && /no judge\/prepare model is configured to parse plain text or Markdown/.test(error.message),
    );
    const fromJson = await parseFrameContract(JSON.stringify({ budget: { deepPerDay: 2 } }), contractFrame, { judgeModel: null, prepareModel: null });
    assert.equal(fromJson.budget.deepPerDay, 2);
    assert.equal(fromJson.budget.glancePerDay, 6);
    await assert.rejects(
      () => parseFrameContract('随便写写', contractFrame, { model: streamReply('not json'), stage: 'judge', modelId: 'deepseek-flash' }),
      (error: any) => error instanceof FrameDraftError && error.code === 'invalid-model-output' && /did not return a valid advanced contract JSON/.test(error.message),
    );
    await assert.rejects(
      () => parseFrameContract('随便写写', contractFrame, { model: streamReply(JSON.stringify({ windows: [{ id: 'x', start: '9:00', end: '12:00', depth: 'deep' }] })), stage: 'judge', modelId: 'deepseek-flash' }),
      (error: any) => error instanceof FrameDraftError && error.code === 'invalid-model-output' && /windows must be a non-empty array/.test(error.message),
    );
    await assert.rejects(
      () => parseFrameContract('随便写写', contractFrame, { model: streamReply('{}'), stage: 'judge', modelId: 'deepseek-flash' }),
      (error: any) => error instanceof FrameDraftError && error.code === 'invalid-model-output' && /no recognizable advanced contract fields/.test(error.message),
    );
  } finally { restore(); }
});


const borrowFrame: Frame = { ...contractFrame, allocation: { reserve: { deep: 1, monitor: 0.25 }, borrow: true } };

test('draftFrame never leaks rule/no-model rationale into an LLM draft that omits rationale', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-draft-no-rationale-'));
  const restore = withDraftEnv(dir);
  try {
    const reply = JSON.stringify({ goal: '模型目标', doneWhen: '模型判据' });
    const d = await draftFrame(frame, events, { model: streamReply(reply), stage: 'judge', modelId: 'deepseek-flash', input: { goal: '用户填写目标' } });
    assert.equal(d.source, 'llm');
    assert.equal(d.goal, '模型目标');
    const rationale = d.rationale.join(' ');
    assert.ok(rationale.length > 0, 'LLM drafts still get an honest rationale');
    assert.equal(/未配置|固定示例|judge\/prepare 模型/.test(rationale), false, 'must not claim the model is unconfigured');
    assert.match(rationale, /草案/);
    assert.deepEqual(d.questions, [], 'rule questions are not reused for LLM source');
  } finally { restore(); }
});

test('fallbackFrameDraft and the LLM base honor budget edits in valid advanced JSON', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-draft-advanced-budget-'));
  const restore = withDraftEnv(dir);
  try {
    const advanced = JSON.stringify({ budget: { deepPerDay: 9 } });
    const fallback = fallbackFrameDraft(contractFrame, events, { goal: '当前目标', advanced });
    assert.equal(fallback.source, 'rule');
    assert.equal(fallback.budget?.deepPerDay, 9);
    assert.equal(fallback.budget?.glancePerDay, 6);
    assert.equal(fallback.budget?.interruptionsPerHour, 1);
    const d = await draftFrame(contractFrame, events, { model: streamReply(JSON.stringify({ goal: '细化后的目标', doneWhen: '细化后的判据', rationale: ['r'] })), stage: 'judge', modelId: 'deepseek-flash', input: { goal: '当前目标', advanced } });
    assert.equal(d.source, 'llm');
    assert.equal(d.budget?.deepPerDay, 9, 'model draft base carries the advanced JSON budget, not the saved frame budget');
    assert.equal(d.budget?.glancePerDay, 6);
    assert.equal(d.windows[0]?.id, 'always');
  } finally { restore(); }
});

test('a draft with a partial budget is merged to a saveable budget, while invalid contract fields fail as invalid-model-output', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-draft-partial-'));
  const restore = withDraftEnv(dir);
  try {
    const reply = JSON.stringify({ goal: '合并后的目标', doneWhen: '合并后的判据', budget: { deepPerDay: 9 }, rationale: ['r'] });
    const d = await draftFrame(contractFrame, events, { model: streamReply(reply), stage: 'judge', modelId: 'deepseek-flash', input: { goal: '当前目标' } });
    assert.deepEqual(d.budget, { deepPerDay: 9, glancePerDay: 6, interruptionsPerHour: 1 });
    const content = frameTemplate({ goal: d.goal, doneWhen: d.doneWhen, never: d.never.length ? d.never : undefined, outOfScope: d.outOfScope });
    assert.doesNotThrow(() => updateFrameContent(content, { windows: d.windows, budget: d.budget, priorityRules: d.priorityRules, quiet: d.quiet, allocation: d.allocation }), 'merged draft must pass the same validator as /api/frame/update');
    const badReply = (fields: Record<string, unknown>) => draftFrame(contractFrame, events, { model: streamReply(JSON.stringify({ goal: 'g', doneWhen: 'd', ...fields })), stage: 'judge', modelId: 'deepseek-flash', input: { goal: '当前目标' } });
    const isInvalidOutput = (error: any) => error instanceof FrameDraftError && error.code === 'invalid-model-output';
    await assert.rejects(() => badReply({ windows: [] }), isInvalidOutput);
    await assert.rejects(() => badReply({ priorityRules: [{ class: 'urgent', minPriority: 2 }] }), isInvalidOutput);
    await assert.rejects(() => badReply({ budget: { deepPerDay: -1 } }), isInvalidOutput);
  } finally { restore(); }
});

test('mergeContract keeps allocation borrow and untouched reserves when the model returns only a partial reserve', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-draft-allocation-merge-'));
  const restore = withDraftEnv(dir);
  try {
    const contract = await parseFrameContract('工作日 09:00-12:00 深度写作，其余按当前节奏', borrowFrame, { model: streamReply(JSON.stringify({ allocation: { reserve: { deep: 2 } } })), stage: 'judge', modelId: 'deepseek-flash' });
    assert.deepEqual(contract.allocation, { reserve: { deep: 2, monitor: 0.25 }, borrow: true });
    const d = await draftFrame(borrowFrame, events, { model: streamReply(JSON.stringify({ goal: 'g', doneWhen: 'd', allocation: { reserve: { deep: 2 } }, rationale: ['r'] })), stage: 'judge', modelId: 'deepseek-flash', input: { goal: '当前目标' } });
    assert.deepEqual(d.allocation, { reserve: { deep: 2, monitor: 0.25 }, borrow: true });
  } finally { restore(); }
});
