import { z } from 'zod';
import { generateAttentionTextResult } from './llm.js';
import { computeCost, hasPrice } from '../usage/tracker.js';
import { appendJudgeSpan, classifyJudgeError, cutHashFor, type JudgeSpan } from './spans.js';
import { attentionStageProviderOptions, attentionStageStatus } from '../model.js';
import type { AttentionRequest, Frame, JudgeSnapshot, RequestClass, VFactors } from './core/types.js';
import type { Ledger } from './ledger.js';
import { recordMemoryExposure, resolveAutonomyContext } from './autonomy-decision.js';
import type { AttentionRuntimeError as RuntimeFailure } from './runtime.js';

export const JudgeSchema = z.object({
  class: z.enum(['decide', 'deadline', 'signal', 'outcome']),
  priority: z.number().int().min(0).max(3),
  kind: z.enum(['decision', 'task', 'status', 'error']).optional(),
  v: z.object({
    disagreement: z.number().min(0).max(1),
    monitor: z.number().min(0).max(1),
    option: z.number().min(0).max(1),
    risk: z.number().min(0).max(1),
  }),
  form: z.enum(['now', 'batch', 'defer']),
  rationale: z.string().max(300),
  confidence: z.number().min(0).max(1).optional(),
});

export type JudgeResult = JudgeSnapshot;

const TASK_RE = /截图|点击|填表|下载|登录|复制|粘贴|打开页面|执行命令/;
const ERROR_RE = /失败|异常|报错|崩溃|中断/;
const STATUS_RE = /进度|状态|已完成|已落地|汇报/;
const DECIDE_RE = /选择|决定|是否|批准|要不要|方案/;

function inferClass(text: string): RequestClass {
  if (TASK_RE.test(text)) return 'signal';
  if (/截止|今天|明天|小时内/.test(text)) return 'deadline';
  if (DECIDE_RE.test(text)) return 'decide';
  if (ERROR_RE.test(text) || /变更|风险|依赖/.test(text)) return 'signal';
  return 'outcome';
}

export function ruleJudge(request: AttentionRequest): JudgeResult {
  const text = request.summary ?? '';
  const cls = request.class ?? inferClass(text);
  const kind = request.kind ?? (TASK_RE.test(text) ? 'task' : ERROR_RE.test(text) ? 'error' : STATUS_RE.test(text) ? 'status' : 'decision');
  const priority = request.priority ?? (cls === 'deadline' ? 3 : cls === 'decide' ? 2 : 1);
  const v: VFactors = {
    disagreement: cls === 'decide' ? 0.6 : 0.2,
    monitor: cls === 'outcome' ? 0.5 : 0.2,
    option: 0.2,
    risk: request.irreversible ? 0.8 : 0.2,
  };
  const form = cls === 'decide' || cls === 'deadline' ? 'now' : cls === 'signal' ? 'batch' : 'defer';
  return { class: cls, priority, kind, v, form, rationale: 'rule judge' };
}

export function buildJudgePrompt(request: AttentionRequest, frame: Frame, memoryBlock = ''): string {
  const goals = JSON.stringify(frame.goal).slice(0, 600);
  const lines = [
    '你是 hozo 的注意力判断器。根据人的帧与一条请求，输出一个 JSON 对象，不要输出其他文字。',
    '可用只读工具：frame_context / ledger_similar / pack_summary；需要时先查，不要假设。',
    '字段：class=decide|deadline|signal|outcome；priority=0..3；kind=decision|task|status|error；',
    'v={disagreement,monitor,option,risk} 各 0..1；form=now|batch|defer；rationale=一句话。',
    '重要：请求 source 的 class（尤其 DSH turn_end / Claude Stop 默认的 outcome）只是来源分类的弱先验，不是判官结论；请按文本语义重新判断 class，不要只按关键词。',
    '只要文本在请用户确认 / 接受 / 退回 / 批准 / 决定 / 选择 / 回复（例如「等待你的最终验收」「接受，Goal 完成 / 退回」），class 必须是 decide（若 deadline 已到期或临近，则用 deadline），绝不能判为 outcome；即使它同时在汇报进度。',
    '这类请求若要用户现在答复，form 用 now（否则按帧窗口给 batch/defer）；不要用 outcome 把它吸收掉。',
    '帧 goals: ' + goals,
    '帧 never: ' + JSON.stringify(frame.never),
    '帧 outOfScope: ' + JSON.stringify(frame.outOfScope),
    '帧 inScope: ' + JSON.stringify(frame.inScope),
    '帧 oracle: ' + JSON.stringify(frame.raw.oracle ?? null),
    '帧 windows: ' + JSON.stringify(frame.windows),
    '请求 summary: ' + request.summary,
    '请求 source: ' + request.source,
    '请求 deadline: ' + (request.deadline ?? 'none'),
    '请求 irreversible: ' + String(request.irreversible ?? false),
  ];
  if (memoryBlock) lines.push(memoryBlock);
  return lines.join('\n');
}

export function parseJudge(text: string): JudgeResult {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) throw new Error('judge output has no JSON object');
  let raw: unknown;
  try {
    raw = JSON.parse(text.slice(start, end + 1));
  } catch {
    throw new Error('judge output is not valid JSON');
  }
  const parsed = JudgeSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error('judge output invalid: ' + parsed.error.issues.map(i => i.path.join('.') + ' ' + i.message).join('; '));
  }
  return parsed.data;
}

function recordSpan(input: Omit<JudgeSpan, 'at' | 'stage'>): void {
  try {
    const costKnown = input.costKnown !== undefined
      ? input.costKnown
      : (input.engine === 'rule' ? true : hasPrice(input.modelId));
    appendJudgeSpan({ at: new Date().toISOString(), stage: 'judge', ...input, costKnown });
  } catch {
    // observability must not fail judging
  }
}

function mergeUsage(
  runtime: RuntimeFailure['usage'] | undefined,
  direct: { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number },
) {
  return {
    inputTokens: (runtime?.inputTokens ?? 0) + direct.inputTokens,
    outputTokens: (runtime?.outputTokens ?? 0) + direct.outputTokens,
    cacheReadTokens: (runtime?.cacheReadTokens ?? 0) + direct.cacheReadTokens,
    cacheWriteTokens: (runtime?.cacheWriteTokens ?? 0) + direct.cacheWriteTokens,
  };
}

export async function judgeRequest(model: any, request: AttentionRequest, frame: Frame, modelId: string | undefined, ledger: Ledger): Promise<JudgeResult> {
  modelId = modelId ?? 'unknown';
  const cutHash = cutHashFor(request, frame);
  let provider = 'unknown';
  try { provider = attentionStageStatus().judge.provider; } catch {}
  if (!model) {
    const judged = { ...ruleJudge(request), origin: 'rule' as const };
    recordSpan({ requestId: request.id, engine: 'rule', provider: 'rule', modelId: 'rule', classification: judged.class, form: judged.form, latencyMs: 0, inputTokens: 0, outputTokens: 0, cost: 0, cutHash });
    return judged;
  }
  const now = new Date();
  const context = resolveAutonomyContext({ request, events: ledger.all(), now, frame });
  recordMemoryExposure(ledger, request.id, 'judge', context.memoryIds, now);
  let fallback: string | undefined;
  let runtimeError: string | undefined;
  let runtimeFailure: RuntimeFailure | undefined;
  const startedAll = Date.now();
  const runtimeModule = await import('./runtime.js');
  if (runtimeModule.attentionRuntimeEnabled()) {
    try {
      const started = Date.now();
      const result = await runtimeModule.judgeWithRuntime(model, request, frame, modelId, context.evidenceBlock, ledger);
      const cacheReadTokens = result.usage.cacheReadTokens ?? 0;
      const cacheWriteTokens = result.usage.cacheWriteTokens ?? 0;
      const judged = { ...result.output, origin: 'llm' as const };
      recordSpan({
        requestId: request.id, engine: 'runtime', provider, modelId, classification: judged.class, form: judged.form, confidence: judged.confidence, latencyMs: Date.now() - started,
        inputTokens: result.usage.inputTokens, outputTokens: result.usage.outputTokens,
        cost: computeCost(modelId, { inputTokens: result.usage.inputTokens, outputTokens: result.usage.outputTokens, cacheReadTokens, cacheWriteTokens }),
        cutHash, traceId: result.traceId, stopReason: result.stopReason,
      });
      return judged;
    } catch (error) {
      fallback = 'runtime-error';
      if (error instanceof runtimeModule.AttentionRuntimeError) runtimeFailure = error;
      runtimeError = String((error as Error)?.message ?? error).slice(0, 300);
    }
  }
  try {
    const llm = await generateAttentionTextResult({
      model, modelId, prompt: buildJudgePrompt(request, frame, context.evidenceBlock), kind: 'judge', requestId: request.id,
      providerOptions: attentionStageProviderOptions('judge'),
    });
    const judged = { ...parseJudge(llm.text), origin: 'llm' as const };
    const combined = mergeUsage(runtimeFailure?.usage, llm.usage);
    const runtimeUsageComplete = runtimeFailure?.usageComplete !== false;
    recordSpan({
      requestId: request.id, engine: 'direct', provider, modelId, classification: judged.class, form: judged.form, confidence: judged.confidence, latencyMs: Date.now() - startedAll,
      inputTokens: combined.inputTokens, outputTokens: combined.outputTokens,
      cost: computeCost(modelId, combined), cutHash, traceId: llm.traceId, fallback,
      ...(runtimeUsageComplete ? {} : { costKnown: false, usageIncomplete: true }),
      ...(runtimeFailure ? {
        runtimeTraceId: runtimeFailure.traceId,
        runtimeStopReason: runtimeFailure.stopReason,
        runtimeError: runtimeError ?? 'runtime failed',
        runtimeInputTokens: runtimeFailure.usage.inputTokens,
        runtimeOutputTokens: runtimeFailure.usage.outputTokens,
      } : {}),
    });
    return judged;
  } catch (error) {
    const message = (runtimeError ? 'runtime: ' + runtimeError + ' | direct: ' : '') + String((error as Error).message ?? error).slice(0, 300);
    const partial = runtimeFailure?.usage;
    const partialCacheRead = partial?.cacheReadTokens ?? 0;
    const partialCacheWrite = partial?.cacheWriteTokens ?? 0;
    recordSpan({
      requestId: request.id, engine: 'direct', provider, modelId, classification: 'error', form: 'error', latencyMs: Date.now() - startedAll,
      inputTokens: partial?.inputTokens ?? 0, outputTokens: partial?.outputTokens ?? 0,
      cost: partial ? computeCost(modelId, { inputTokens: partial.inputTokens, outputTokens: partial.outputTokens, cacheReadTokens: partialCacheRead, cacheWriteTokens: partialCacheWrite }) : 0,
      // direct failed before reporting usage; even partial runtime tokens must not claim a known total cost.
      costKnown: false, usageIncomplete: true, cutHash, fallback, error: message, errorKind: classifyJudgeError(message),
      ...(runtimeFailure ? {
        runtimeTraceId: runtimeFailure.traceId,
        runtimeStopReason: runtimeFailure.stopReason,
        runtimeError: runtimeError ?? 'runtime failed',
        runtimeInputTokens: runtimeFailure.usage.inputTokens,
        runtimeOutputTokens: runtimeFailure.usage.outputTokens,
      } : {}),
    });
    throw error;
  }
}
