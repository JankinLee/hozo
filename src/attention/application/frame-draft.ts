import type { AttentionRequest, Frame, LedgerEvent } from '../core/types.js';
import type { Ledger } from '../infrastructure/ledger.js';
import { normalizeAutonomy } from '../core/autonomy.js';
import { distinctRequestReceipts, requestSnapshots } from '../core/archive.js';
import { attentionModelId, attentionStageProviderOptions, createAttentionModel, type AttentionStage } from '../../model.js';
import { attentionRuntimeEnabled, AttentionRuntimeError, runAttentionStage } from './runtime.js';
import { generateAttentionText } from '../adapters/llm.js';

export interface FrameDraft {
  goal: string;
  doneWhen: string;
  never: string[];
  outOfScope: string[];
  windows: Frame['windows'];
  priorityRules: Frame['priorityRules'];
  budget: Frame['budget'];
  quiet: Frame['quiet'];
  allocation: Frame['allocation'];
  rationale: string[];
  questions: string[];
  source: 'llm' | 'rule';
}

/** Current unsaved form values sent by the UI. These are the primary input for a model draft. */
export interface FrameDraftInput {
  goal?: string;
  doneWhen?: string;
  never?: string[];
  outOfScope?: string[];
  /** Raw advanced-contract text: JSON, Markdown or plain language. */
  advanced?: string;
}

/** Structured advanced contract, in the same shape the advanced textarea edits. */
export interface FrameContract {
  windows: Frame['windows'];
  budget: Record<string, number>;
  priorityRules: Frame['priorityRules'];
  quiet: NonNullable<Frame['quiet']>;
  allocation: NonNullable<Frame['allocation']>;
  autonomy: Frame['autonomy'] | null;
}

export type FrameDraftErrorCode = 'invalid-input' | 'no-model' | 'model-failed' | 'invalid-model-output';

/** A user-visible draft/parse failure. Never swallowed into a fallback template. */
export class FrameDraftError extends Error {
  constructor(message: string, readonly code: FrameDraftErrorCode = 'model-failed') {
    super(message);
    this.name = 'FrameDraftError';
  }
}

export interface FrameDraftOptions {
  /** Explicit ledger threaded into the runtime context/tools (never read ledgerPath() ambiently in runtime). */
  ledger: Ledger;
  /** Stage model (judge, or prepare when judge has no model); also drives modelId / provider options. */
  stage?: AttentionStage;
  /** Injected model for tests/callers; default creates the stage model. */
  model?: any;
  modelId?: string;
  providerOptions?: Record<string, any>;
  /** Current unsaved UI form values; when any is non-empty they are the primary draft input. */
  input?: FrameDraftInput;
  /** Optional injected stage models (undefined = resolve from config; null = explicitly no model). */
  judgeModel?: any;
  prepareModel?: any;
}

const MALFORMED_DRAFT_MESSAGE = 'The configured model did not return a usable Frame draft (expected JSON with goal and doneWhen). Nothing was changed. Please try again.';
const DRAFT_FAILED_PREFIX = 'Drafting with the configured model failed. Nothing was changed: ';
export const NO_MODEL_PARSE_MESSAGE = 'Advanced contract JSON is invalid, and no judge/prepare model is configured to parse plain text or Markdown. Fix the JSON, or configure a judge or prepare model in Settings → Model.';
const MALFORMED_CONTRACT_MESSAGE = 'The configured model did not return a valid advanced contract JSON. Nothing was changed. Please try again.';
const INVALID_CONTRACT_PREFIX = 'The configured model returned an invalid advanced contract. Nothing was changed: ';
const EMPTY_CONTRACT_MESSAGE = 'The configured model returned no recognizable advanced contract fields. Nothing was changed. Please rephrase the text or use JSON.';
const PARSE_FAILED_PREFIX = 'Parsing the advanced contract with the configured model failed. Nothing was changed: ';

const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

function goalText(frame: Frame): string {
  const g = frame.goal[0] as Record<string, unknown> | undefined;
  return g && typeof g === 'object' ? String(g.text ?? '') : '';
}
function doneWhenText(frame: Frame): string {
  const g = frame.goal[0] as Record<string, unknown> | undefined;
  return g && typeof g === 'object' ? String(g.doneWhen ?? '') : '';
}

function normalizeInput(input?: FrameDraftInput): Required<FrameDraftInput> {
  const list = (v: unknown): string[] => Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string').map(x => x.trim()).filter(Boolean) : [];
  const text = (v: unknown): string => typeof v === 'string' ? v.trim() : '';
  return {
    goal: text(input?.goal),
    doneWhen: text(input?.doneWhen),
    never: list(input?.never),
    outOfScope: list(input?.outOfScope),
    advanced: text(input?.advanced),
  };
}

/** The advanced contract fields of an existing Frame, including empty defaults for editing. */
export function contractFromFrame(frame: Frame): FrameContract {
  return {
    windows: frame.windows ?? [],
    budget: frame.budget ?? {},
    priorityRules: frame.priorityRules ?? [],
    quiet: frame.quiet ?? [],
    allocation: frame.allocation ?? { reserve: {}, borrow: false },
    autonomy: frame.autonomy ?? null,
  };
}

/** Distinct requests by original receipt (latest snapshot each), newest last, bounded by limit. */
export function recentRequestSamples(events: LedgerEvent[], limit: number): AttentionRequest[] {
  const capped = Math.max(0, Math.floor(limit));
  if (capped === 0) return [];
  const latest = requestSnapshots(events);
  return distinctRequestReceipts(events).slice(-capped).map(e => latest.get(e.request.id) ?? e.request);
}

export function fallbackFrameDraft(frame: Frame, events: LedgerEvent[], input?: FrameDraftInput): FrameDraft {
  const recent = recentRequestSamples(events, 20);
  const counts: Record<string, number> = {};
  for (const request of recent) counts[request.source] = (counts[request.source] ?? 0) + 1;
  const sourceLine = Object.keys(counts).length ? Object.entries(counts).map(([k, v]) => k + ' ' + v).join(' · ') : '还没有请求样本';
  const entered = normalizeInput(input);
  const hasInput = Boolean(entered.goal || entered.doneWhen || entered.never.length || entered.outOfScope.length || entered.advanced);
  let contract = contractFromFrame(frame);
  let advancedUnparsed = false;
  if (entered.advanced) {
    try {
      const raw = JSON.parse(entered.advanced) as unknown;
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) contract = mergeContract(contract, normalizeContract(raw as Record<string, unknown>));
      else advancedUnparsed = true;
    } catch { advancedUnparsed = true; }
  }
  const currentGoal = goalText(frame);
  const currentDone = doneWhenText(frame);
  const isPlaceholder = !currentGoal.trim() || currentGoal.includes('待填') || !currentDone.trim() || currentDone.includes('待填');
  const topSources = Object.keys(counts).join('、') || '真实请求';
  const exampleGoal = '在 ' + topSources + ' 里，只把会改变我 48 小时决定的事交给我；其余吸收或延后。';
  const exampleDone = '我能在注意力窗口内确认或否决最重要的事项，并且低价值输入不会反复打断我。';
  if (!hasInput && !isPlaceholder) {
    return {
      goal: currentGoal, doneWhen: currentDone, never: frame.never, outOfScope: frame.outOfScope,
      windows: contract.windows, priorityRules: contract.priorityRules, budget: contract.budget, quiet: contract.quiet, allocation: contract.allocation,
      rationale: ['沿用当前 Frame 的 goal / doneWhen / never；其余契约字段保持当前值。', '请求样本：' + sourceLine],
      questions: ['这些仍然是你当前最想守住的事吗？'], source: 'rule',
    };
  }
  if (!hasInput) {
    const never = frame.never.length ? frame.never : ['群聊中没有 @ 我的消息', '自动状态播报'];
    const outOfScope = frame.outOfScope.length ? frame.outOfScope : ['纯通知', '已结束且无需动作的进度'];
    return {
      goal: exampleGoal, doneWhen: exampleDone, never, outOfScope,
      windows: contract.windows, priorityRules: contract.priorityRules, budget: contract.budget, quiet: contract.quiet, allocation: contract.allocation,
      rationale: ['读取了最近 ' + recent.length + ' 条请求（' + sourceLine + '），据此起草。', '这是 Hozo 的暂定草案，不是你的 Frame；只有你确认后才会写入。'],
      questions: ['这个目标是否覆盖你接下来两周最在意的事？', '有没有哪些类别应该永不打断，或直接吸收？'], source: 'rule',
    };
  }
  // No judge/prepare model configured: deterministic fixed examples complete the user's current form.
  // Nothing here interprets natural language; valid advanced JSON is merged, invalid JSON is kept as-is by the UI.
  const goal = entered.goal || (!currentGoal.trim() || currentGoal.includes('待填') ? exampleGoal : currentGoal);
  const doneWhen = entered.doneWhen || (!currentDone.trim() || currentDone.includes('待填') ? exampleDone : currentDone);
  const never = entered.never.length ? entered.never : (frame.never.length ? frame.never : ['群聊中没有 @ 我的消息', '自动状态播报']);
  const outOfScope = entered.outOfScope.length ? entered.outOfScope : (frame.outOfScope.length ? frame.outOfScope : ['纯通知', '已结束且无需动作的进度']);
  const rationale = ['未配置 judge/prepare 模型：用固定示例补全你当前填写的表单内容，只预填表单、不会保存。', '请求样本：' + sourceLine];
  if (advancedUnparsed) rationale.push('高级契约原文不是有效 JSON，未配置模型时无法解析；已保留你输入的高级契约原文。');
  return {
    goal, doneWhen, never, outOfScope,
    windows: contract.windows, priorityRules: contract.priorityRules, budget: contract.budget, quiet: contract.quiet, allocation: contract.allocation,
    rationale,
    questions: ['确认这些内容后再保存；保存前不会写入 Frame。'],
    source: 'rule',
  };
}

function validWindows(v: unknown): Frame['windows'] | undefined {
  if (!Array.isArray(v)) return undefined;
  const out: Frame['windows'] = [];
  for (const item of v) {
    if (!item || typeof item !== 'object') return undefined;
    const w = item as Record<string, unknown>;
    if (typeof w.id !== 'string' || !w.id.trim()) return undefined;
    if (typeof w.start !== 'string' || typeof w.end !== 'string' || !TIME.test(w.start) || !TIME.test(w.end) || w.start >= w.end) return undefined;
    if (w.depth !== 'deep' && w.depth !== 'medium' && w.depth !== 'glance') return undefined;
    if (w.days !== undefined && (!Array.isArray(w.days) || w.days.some(d => typeof d !== 'string'))) return undefined;
    out.push({ id: w.id, start: w.start, end: w.end, depth: w.depth, days: w.days as string[] | undefined });
  }
  return out;
}

function mergeContract(base: FrameContract, parsed: Partial<FrameContract>): FrameContract {
  const allocation = parsed.allocation === undefined
    ? base.allocation
    : {
        ...base.allocation,
        ...parsed.allocation,
        reserve: { ...(base.allocation.reserve ?? {}), ...(parsed.allocation.reserve ?? {}) },
        borrow: parsed.allocation.borrow !== undefined ? parsed.allocation.borrow : base.allocation.borrow,
      };
  return {
    windows: parsed.windows ?? base.windows,
    budget: { ...base.budget, ...(parsed.budget ?? {}) },
    priorityRules: parsed.priorityRules ?? base.priorityRules,
    quiet: parsed.quiet ?? base.quiet,
    allocation,
    autonomy: parsed.autonomy !== undefined ? parsed.autonomy : base.autonomy,
  };
}

/**
 * Validate the fields the model returned for the advanced contract. There is no natural-language
 * parsing here: the configured model turns prose/Markdown into this shape; this only checks types.
 */
function normalizeContract(raw: Record<string, unknown>, requireAny = true): Partial<FrameContract> {
  const out: Partial<FrameContract> = {};
  let any = false;
  if (raw.windows !== undefined) {
    const w = validWindows(raw.windows);
    if (!w || w.length === 0) throw new FrameDraftError(INVALID_CONTRACT_PREFIX + 'windows must be a non-empty array of {id, start HH:MM, end HH:MM, depth deep|medium|glance, days?}', 'invalid-model-output');
    out.windows = w; any = true;
  }
  if (raw.budget !== undefined) {
    if (!raw.budget || typeof raw.budget !== 'object' || Array.isArray(raw.budget)) throw new FrameDraftError(INVALID_CONTRACT_PREFIX + 'budget must be an object of non-negative numbers', 'invalid-model-output');
    const b: Record<string, number> = {};
    for (const k of ['deepPerDay', 'glancePerDay', 'interruptionsPerHour']) {
      const value = (raw.budget as Record<string, unknown>)[k];
      if (value === undefined) continue;
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) throw new FrameDraftError(INVALID_CONTRACT_PREFIX + 'budget.' + k + ' must be a finite number >= 0', 'invalid-model-output');
      b[k] = value;
    }
    if (!Object.keys(b).length) throw new FrameDraftError(INVALID_CONTRACT_PREFIX + 'budget has no recognized key (deepPerDay, glancePerDay, interruptionsPerHour)', 'invalid-model-output');
    out.budget = b; any = true;
  }
  if (raw.priorityRules !== undefined) {
    if (!Array.isArray(raw.priorityRules)) throw new FrameDraftError(INVALID_CONTRACT_PREFIX + 'priorityRules must be an array', 'invalid-model-output');
    const rules: Frame['priorityRules'] = [];
    for (const r of raw.priorityRules) {
      if (!r || typeof r !== 'object' || Array.isArray(r)) throw new FrameDraftError(INVALID_CONTRACT_PREFIX + 'priorityRules entries must be {class, minPriority}', 'invalid-model-output');
      const x = r as Record<string, unknown>;
      if (x.class !== 'decide' && x.class !== 'deadline' && x.class !== 'signal' && x.class !== 'outcome') throw new FrameDraftError(INVALID_CONTRACT_PREFIX + 'priorityRules class must be decide|deadline|signal|outcome', 'invalid-model-output');
      if (typeof x.minPriority !== 'number' || !Number.isFinite(x.minPriority) || x.minPriority < 0) throw new FrameDraftError(INVALID_CONTRACT_PREFIX + 'priorityRules minPriority must be a finite number >= 0', 'invalid-model-output');
      rules.push({ class: x.class, minPriority: x.minPriority });
    }
    out.priorityRules = rules; any = true;
  }
  if (raw.quiet !== undefined) {
    if (!Array.isArray(raw.quiet)) throw new FrameDraftError(INVALID_CONTRACT_PREFIX + 'quiet must be an array', 'invalid-model-output');
    const quiet: NonNullable<Frame['quiet']> = [];
    for (const q of raw.quiet) {
      if (!q || typeof q !== 'object' || Array.isArray(q)) throw new FrameDraftError(INVALID_CONTRACT_PREFIX + 'quiet entries must be {start HH:MM, end HH:MM, days?}', 'invalid-model-output');
      const x = q as Record<string, unknown>;
      if (typeof x.start !== 'string' || typeof x.end !== 'string' || !TIME.test(x.start) || !TIME.test(x.end)) throw new FrameDraftError(INVALID_CONTRACT_PREFIX + 'quiet start/end must be HH:MM', 'invalid-model-output');
      if (x.days !== undefined && (!Array.isArray(x.days) || x.days.some(d => typeof d !== 'string'))) throw new FrameDraftError(INVALID_CONTRACT_PREFIX + 'quiet days must be strings', 'invalid-model-output');
      quiet.push({ start: x.start, end: x.end, days: x.days as string[] | undefined });
    }
    out.quiet = quiet; any = true;
  }
  if (raw.allocation !== undefined) {
    if (!raw.allocation || typeof raw.allocation !== 'object' || Array.isArray(raw.allocation)) throw new FrameDraftError(INVALID_CONTRACT_PREFIX + 'allocation must be an object', 'invalid-model-output');
    const x = raw.allocation as Record<string, unknown>;
    const a: NonNullable<Frame['allocation']> = {};
    if (x.reserve !== undefined) {
      if (!x.reserve || typeof x.reserve !== 'object' || Array.isArray(x.reserve)) throw new FrameDraftError(INVALID_CONTRACT_PREFIX + 'allocation.reserve must be an object of numbers', 'invalid-model-output');
      const reserve: Record<string, number> = {};
      for (const [k, v] of Object.entries(x.reserve as Record<string, unknown>)) {
        if (typeof v !== 'number' || !Number.isFinite(v)) throw new FrameDraftError(INVALID_CONTRACT_PREFIX + 'allocation.reserve numbers must be finite', 'invalid-model-output');
        reserve[k] = v;
      }
      a.reserve = reserve;
    }
    if (x.borrow !== undefined) {
      if (typeof x.borrow !== 'boolean') throw new FrameDraftError(INVALID_CONTRACT_PREFIX + 'allocation.borrow must be a boolean', 'invalid-model-output');
      a.borrow = x.borrow;
    }
    out.allocation = a; any = true;
  }
  if (raw.autonomy !== undefined) {
    if (raw.autonomy === null) { out.autonomy = null; any = true; }
    else {
      const a = normalizeAutonomy(raw.autonomy);
      if (!a) throw new FrameDraftError(INVALID_CONTRACT_PREFIX + 'autonomy must be {level: 0..3, evidence?, actionGrants?}', 'invalid-model-output');
      out.autonomy = a; any = true;
    }
  }
  if (!any && requireAny) throw new FrameDraftError(EMPTY_CONTRACT_MESSAGE, 'invalid-model-output');
  return out;
}

function parseDraftText(text: string): Partial<FrameDraft> | null {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    const raw = JSON.parse(text.slice(start, end + 1)) as Record<string, unknown>;
    const arr = (v: unknown): string[] => Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
    if (typeof raw.goal !== 'string' || !raw.goal.trim() || typeof raw.doneWhen !== 'string' || !raw.doneWhen.trim()) return null;
    const parsed: Partial<FrameDraft> = { goal: raw.goal, doneWhen: raw.doneWhen, never: arr(raw.never), outOfScope: arr(raw.outOfScope), rationale: arr(raw.rationale), questions: arr(raw.questions), source: 'llm' };
    const contractRaw: Record<string, unknown> = {};
    for (const key of ['windows', 'budget', 'priorityRules', 'quiet', 'allocation']) {
      if (raw[key] !== undefined) contractRaw[key] = raw[key];
    }
    // Reuse the same shape validation as parseFrameContract. Partial budget/allocation are merged with
    // the base in draftFrame so a 200 draft is always saveable; invalid fields become invalid-model-output.
    const contract = normalizeContract(contractRaw, false);
    Object.assign(parsed, contract);
    return parsed;
  } catch (error) {
    if (error instanceof FrameDraftError) throw error;
    return null;
  }
}

function stageModel(stage: AttentionStage, options: FrameDraftOptions): any | null {
  if (stage === 'judge') {
    if (options.judgeModel !== undefined) return options.judgeModel ?? null;
    return createAttentionModel('judge');
  }
  if (options.prepareModel !== undefined) return options.prepareModel ?? null;
  return createAttentionModel('prepare');
}

function resolveStageModel(options: FrameDraftOptions): { model: any; stage: AttentionStage } | null {
  if (options.model) return { model: options.model, stage: options.stage ?? 'judge' };
  if (options.stage) {
    const model = stageModel(options.stage, options);
    return model ? { model, stage: options.stage } : null;
  }
  const judge = stageModel('judge', options);
  if (judge) return { model: judge, stage: 'judge' };
  const prepare = stageModel('prepare', options);
  if (prepare) return { model: prepare, stage: 'prepare' };
  return null;
}

function errorMessage(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text.length > 500 ? text.slice(0, 500) + '…' : text;
}

function draftPrompt(frame: Frame, events: LedgerEvent[], input: Required<FrameDraftInput>): string {
  const sample = recentRequestSamples(events, 15).map(request => ({ source: request.source, class: request.class, priority: request.priority, summary: String(request.summary).slice(0, 200) }));
  const saved = { goal: goalText(frame), doneWhen: doneWhenText(frame), never: frame.never, outOfScope: frame.outOfScope, windows: frame.windows, budget: frame.budget, priorityRules: frame.priorityRules, quiet: frame.quiet, allocation: frame.allocation };
  const current = { goal: input.goal, doneWhen: input.doneWhen, never: input.never, outOfScope: input.outOfScope, advanced: input.advanced };
  return [
    '你现在是 Hozo，正在帮助用户起草 Frame（他的注意力契约）。',
    '只输出 JSON，不要其他文字或 Markdown 代码块。字段：goal, doneWhen, never[], outOfScope[], windows[], budget{deepPerDay,glancePerDay,interruptionsPerHour}, priorityRules[{class,minPriority}], quiet[{start,end,days[]}], allocation{reserve{},borrow}, rationale[], questions[]。',
    'window 格式 {id,start HH:MM,end HH:MM,depth deep|medium|glance,days[]}；priorityRules class=decide|deadline|signal|outcome，minPriority 0..3。',
    '起草规则：',
    '1. 用户当前表单输入是本次起草的主要依据：已填写的 goal / doneWhen / never / outOfScope 必须保留原意，并在其上补全、澄清或细化；不要用通用模板替换用户已经表达的内容。',
    '2. advanced 原文可能是 JSON、Markdown 或自然语言；请理解其含义，把其中的规则转换为结构化字段（windows / budget / priorityRules / quiet / allocation）。不能确定的地方写进 questions，不要编造。',
    '3. 如果用户当前表单为空，再结合当前 Frame 与最近请求样本起草；依据只能来自用户当前输入、当前 Frame 与最近请求样本，不要虚构用户未表达的个人事实，也不要替用户做默认决定。',
    '4. 这是给用户确认的草案，不得声称已经保存；不确定的写进 questions。',
    '用户当前表单输入：' + JSON.stringify(current),
    '当前已保存的 Frame：' + JSON.stringify(saved),
    '最近请求样本：' + JSON.stringify(sample),
  ].join('\n');
}

export async function draftFrame(frame: Frame, events: LedgerEvent[], options: FrameDraftOptions): Promise<FrameDraft> {
  const input = normalizeInput(options.input);
  const base = fallbackFrameDraft(frame, events, options.input);
  const resolved = resolveStageModel(options);
  if (!resolved) return base;
  const { model, stage } = resolved;
  const modelId = options.modelId ?? attentionModelId(stage);
  const prompt = draftPrompt(frame, events, input);
  const providerOptions = options.providerOptions ?? attentionStageProviderOptions(stage);
  let parsed: Partial<FrameDraft> | null = null;
  try {
    if (attentionRuntimeEnabled()) {
      const result = await runAttentionStage({
        stage: 'frame-draft', model, frame, modelId, providerOptions, ledger: options.ledger,
        system: prompt,
        instruction: '请按上面的要求输出 Frame 草案 JSON。',
      }, text => {
        const next = parseDraftText(text);
        if (!next) throw new FrameDraftError(MALFORMED_DRAFT_MESSAGE, 'invalid-model-output');
        return next;
      });
      parsed = result.output;
    } else {
      // Explicit rollback (attention.runtime=false / HOZO_ATTENTION_RUNTIME=0).
      const text = await generateAttentionText({ model, modelId, prompt, kind: 'prepare', requestId: 'frame-draft', providerOptions });
      parsed = parseDraftText(text);
      if (!parsed) throw new FrameDraftError(MALFORMED_DRAFT_MESSAGE, 'invalid-model-output');
    }
  } catch (error) {
    if (error instanceof FrameDraftError) throw error;
    const runtimeCause = error instanceof AttentionRuntimeError ? error.runtimeCause : undefined;
    if (runtimeCause instanceof FrameDraftError) throw runtimeCause;
    throw new FrameDraftError(DRAFT_FAILED_PREFIX + errorMessage(runtimeCause ?? error), 'model-failed');
  }
  const parsedContract: Partial<FrameContract> = {};
  if (parsed.windows !== undefined) parsedContract.windows = parsed.windows;
  if (parsed.budget !== undefined) parsedContract.budget = parsed.budget;
  if (parsed.priorityRules !== undefined) parsedContract.priorityRules = parsed.priorityRules;
  if (parsed.quiet !== undefined) parsedContract.quiet = parsed.quiet;
  if (parsed.allocation !== undefined) parsedContract.allocation = parsed.allocation;
  const mergedContract = mergeContract({
    windows: base.windows ?? [],
    budget: base.budget ?? {},
    priorityRules: base.priorityRules ?? [],
    quiet: base.quiet ?? [],
    allocation: base.allocation ?? { reserve: {}, borrow: false },
    autonomy: frame.autonomy ?? null,
  }, parsedContract);
  const llmRationale = parsed.rationale?.length
    ? parsed.rationale
    : ['这是 Hozo 根据你当前填写的内容、当前 Frame 与最近请求样本生成的草案；尚未保存，请确认后再保存。'];
  return {
    ...base,
    ...parsed,
    never: parsed.never?.length ? parsed.never : base.never,
    outOfScope: parsed.outOfScope?.length ? parsed.outOfScope : base.outOfScope,
    windows: mergedContract.windows,
    budget: mergedContract.budget,
    priorityRules: mergedContract.priorityRules,
    quiet: mergedContract.quiet,
    allocation: mergedContract.allocation,
    rationale: llmRationale,
    questions: parsed.questions?.length ? parsed.questions : [],
    source: 'llm',
  };
}

function contractPrompt(frame: Frame, text: string): string {
  return [
    '你是 Hozo，正在把用户填写的「高级契约」原文解析为 Frame 的结构化字段。',
    '只输出一个 JSON 对象，不要其他文字或 Markdown 代码块。可用字段：windows[], budget{deepPerDay,glancePerDay,interruptionsPerHour}, priorityRules[{class,minPriority}], quiet[{start,end,days[]}], allocation{reserve{},borrow}, autonomy{level,evidence?,actionGrants?}。',
    'window 格式 {id,start HH:MM,end HH:MM,depth deep|medium|glance,days[]}；priorityRules class=decide|deadline|signal|outcome，minPriority 0..3。',
    '规则：原文可能是 Markdown 或自然语言；请忠实理解并转换，不要新增用户没写的要求。只返回原文明确提到（或可直接推出）的字段，没有提到的字段请省略，不要猜测，也不要把当前 Frame 的内容当作用户原文。',
    '不要从原文推断 autonomy，除非原文明确写出 level（0..3）及证据；不确定的不要编造。原文不含任何契约字段时输出 {}。',
    '用户高级契约原文：',
    text,
    '当前 Frame 的高级契约（仅供理解字段含义与取值参考，不代表用户本次修改）：',
    JSON.stringify(contractFromFrame(frame)),
  ].join('\n');
}

function parseContractText(text: string): Partial<FrameContract> | null {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    const raw = JSON.parse(text.slice(start, end + 1)) as unknown;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const x = raw as Record<string, unknown>;
    if (typeof x.error === 'string') throw new FrameDraftError(INVALID_CONTRACT_PREFIX + x.error.slice(0, 300), 'invalid-model-output');
    return normalizeContract(x);
  } catch (error) {
    if (error instanceof FrameDraftError) throw error;
    return null;
  }
}

/**
 * Turn the advanced-contract textarea into a structured contract. Valid JSON is validated directly;
 * anything else is interpreted by the configured judge/prepare model (no rule-based NLP parser).
 * Fields the text does not mention keep their current Frame value. The result is not saved here.
 */
export async function parseFrameContract(text: string, frame: Frame, options: FrameDraftOptions): Promise<FrameContract> {
  const trimmed = text.trim();
  if (!trimmed) throw new FrameDraftError('Advanced contract text is empty.', 'invalid-input');
  const base = contractFromFrame(frame);
  let direct: Partial<FrameContract> | null = null;
  try {
    const raw = JSON.parse(trimmed) as unknown;
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) direct = normalizeContract(raw as Record<string, unknown>);
  } catch (error) {
    if (error instanceof FrameDraftError) throw new FrameDraftError('No valid advanced contract fields were found in the JSON.', 'invalid-input');
  }
  if (direct) return mergeContract(base, direct);
  const resolved = resolveStageModel(options);
  if (!resolved) throw new FrameDraftError(NO_MODEL_PARSE_MESSAGE, 'no-model');
  const { model, stage } = resolved;
  const modelId = options.modelId ?? attentionModelId(stage);
  const prompt = contractPrompt(frame, trimmed.slice(0, 20000));
  const providerOptions = options.providerOptions ?? attentionStageProviderOptions(stage);
  let parsed: Partial<FrameContract> | null = null;
  try {
    if (attentionRuntimeEnabled()) {
      const result = await runAttentionStage({
        stage: 'frame-draft', model, frame, modelId, providerOptions, ledger: options.ledger,
        system: prompt,
        instruction: '请按上面的要求输出高级契约 JSON。',
      }, value => {
        const next = parseContractText(value);
        if (!next) throw new FrameDraftError(MALFORMED_CONTRACT_MESSAGE, 'invalid-model-output');
        return next;
      });
      parsed = result.output;
    } else {
      const value = await generateAttentionText({ model, modelId, prompt, kind: 'prepare', requestId: 'frame-contract-parse', providerOptions });
      parsed = parseContractText(value);
      if (!parsed) throw new FrameDraftError(MALFORMED_CONTRACT_MESSAGE, 'invalid-model-output');
    }
  } catch (error) {
    if (error instanceof FrameDraftError) throw error;
    const runtimeCause = error instanceof AttentionRuntimeError ? error.runtimeCause : undefined;
    if (runtimeCause instanceof FrameDraftError) throw runtimeCause;
    throw new FrameDraftError(PARSE_FAILED_PREFIX + errorMessage(runtimeCause ?? error), 'model-failed');
  }
  return mergeContract(base, parsed);
}
