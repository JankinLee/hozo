import { generateAttentionTextResult } from './llm.js';
import { parseGoals, packSummaryForGoal } from './pack.js';
import { planTransform } from './transform.js';
import type { Allocation, AttentionRequest, Frame, PackSummary, PreparedAction } from './core/types.js';
import type { Ledger } from './ledger.js';
import { recordMemoryExposure, resolveAutonomyContext } from './autonomy-decision.js';
import { computeCost, hasPrice } from '../usage/tracker.js';
import { attentionStageProviderOptions, attentionStageStatus } from '../model.js';
import { appendStageSpan, classifyJudgeError, type AttentionStageSpan } from './spans.js';
import type { AttentionRuntimeError as RuntimeFailure } from './runtime.js';
import { reasonLabel } from './reason-label.js';

function short(text: string, max = 160): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length > max ? clean.slice(0, max) + '…' : clean;
}

function reasonText(allocation: Allocation): string {
  return reasonLabel(allocation.reason) || allocation.disposition;
}

const packCache = new Map<string, { at: number; summary: PackSummary | undefined }>();

function packSummary(frame: Frame): PackSummary | undefined {
  const goal = parseGoals(frame)[0];
  if (!goal) return undefined;
  const key = goal.id + '|' + JSON.stringify(goal.resources ?? {});
  const cached = packCache.get(key);
  if (cached && Date.now() - cached.at < 300_000) return cached.summary;
  const summary = packSummaryForGoal(goal);
  packCache.set(key, { at: Date.now(), summary });
  return summary;
}

export function prepareRequest(request: AttentionRequest, allocation: Allocation, frame: Frame, level: 'signal' | 'summary' | 'detail' = 'signal'): PreparedAction {
  const createdAt = new Date().toISOString();
  const transform = planTransform(request, allocation) ?? undefined;
  const base = { requestId: request.id, createdAt, policyRef: allocation.policyRef, engine: 'template' as const, pack: packSummary(frame), transform };

  if (allocation.disposition === 'reject') {
    return {
      ...base,
      kind: 'reject_note',
      content: [
        '【拒绝】' + short(request.summary),
        '【原因】' + reasonText(allocation),
        '【请求方】按默认继续，不再占用注意力',
      ].join('\n'),
    };
  }

  if (allocation.disposition === 'absorb') {
    return {
      ...base,
      kind: 'digest_line',
      content: '【摘要】' + short(request.summary) + '（' + reasonText(allocation) + '）',
    };
  }

  if (allocation.disposition === 'return') {
    return {
      ...base,
      kind: 'return_note',
      content: [
        '【打回】' + short(request.summary),
        '【缺什么】依据不足：未提供路径 / 影响 / 选项，或未满足决策充分性',
        '【请求方】按默认继续；补足依据后重新提交',
      ].join('\n'),
    };
  }

  if (transform?.kind === 'progressive' && level === 'signal') {
    return {
      ...base,
      kind: 'signal_line',
      content: ['【信号】' + short(request.summary), '【下一步】展开摘要（已 withheld：摘要/细节/依据）'].join('\n'),
    };
  }

  const disclosure = transform?.kind === 'progressive' && transform.disclosure
    ? { ...transform.disclosure, level: level === 'detail' ? 'detail' as const : 'summary' as const, withheld: level === 'detail' ? [] : ['细节', '依据'], next: level === 'detail' ? undefined : 'detail' as const }
    : undefined;
  const effectiveTransform = transform ? { ...transform, disclosure, ...(disclosure ? { withheld: disclosure.withheld } : {}) } : undefined;
  const grounds = request.grounds;
  const analyzed = grounds?.analyzed?.length ? grounds.analyzed.join('；') : '未提供';
  const impacts = grounds?.impacts?.length ? grounds.impacts.join('；') : '未提供';
  const options = grounds?.options ?? 0;

  if (transform?.kind === 'progressive' && level === 'summary') {
    return {
      ...base,
      transform: effectiveTransform,
      kind: 'decision_brief',
      content: [
        '【摘要】' + short(request.summary),
        '【选项】' + (options > 0 ? options + ' 条' : '未提供'),
        '【下一步】展开细节（已 withheld：细节/依据）',
      ].join('\n'),
    };
  }

  return {
    ...base,
    transform: effectiveTransform,
    kind: 'decision_brief',
    content: [
      '【请求】' + short(request.summary),
      '【为什么现在】' + reasonText(allocation),
      '【已知依据】' + analyzed + ' / ' + impacts,
      '【选项】' + (options > 0 ? options + ' 条' : '未提供'),
      '【建议】' + (options >= 2 ? '在选项中拍板；对照依据取舍' : '先补依据，或按默认推进'),
      '【不回复默认】' + allocation.release + ' / ' + allocation.form,
    ].join('\n'),
  };
}

export function buildPreparePrompt(request: AttentionRequest, allocation: Allocation, frame: Frame, memoryBlock = ''): string {
  const goals = JSON.stringify(frame.goal).slice(0, 800);
  const oracle = frame.raw.oracle ? JSON.stringify(frame.raw.oracle).slice(0, 400) : '未提供';
  const grounds = request.grounds ? JSON.stringify(request.grounds).slice(0, 800) : '未提供';
  const lines = [
    '你是 hozo 的注意力转化器。把一条需要人处理的请求，压缩成一份可决策的草稿，不要复述原文。',
    '可用只读工具：frame_context / ledger_similar / pack_summary；需要时先查。',
    '请求：' + request.summary,
    '类型：' + request.class + ' / ' + (request.kind ?? 'unknown'),
    '来源：' + request.source,
    '处置：' + allocation.disposition + ' / ' + allocation.release + ' / ' + allocation.form,
    '为什么现在：' + allocation.reason,
    '请求方依据：' + grounds,
    '帧目标：' + goals,
    '帧判据：' + oracle,
    '输出 6 行以内：',
    '【结论】...',
    '【关键依据】...',
    '【选项与取舍】...',
    '【风险 / 不可逆】...',
    '【建议】...',
    '【不回复默认】' + allocation.release + ' / ' + allocation.form,
    '要求：依据不足就直说缺什么，不要编造；总长不超过 400 字。',
  ];
  if (memoryBlock) lines.push(memoryBlock);
  return lines.join('\n');
}

function errorText(error: unknown, max = 300): string {
  const text = error instanceof Error ? error.message : String(error);
  return text.length > max ? text.slice(0, max) : text;
}

function prepareProvider(): string {
  try { return attentionStageStatus().prepare.provider; } catch { return 'unknown'; }
}

function recordStageSpan(span: AttentionStageSpan): void {
  try { appendStageSpan(span); } catch { /* telemetry must not fail prepare */ }
}

export async function prepareWithModel(
  request: AttentionRequest,
  allocation: Allocation,
  frame: Frame,
  model: any,
  modelId: string | undefined,
  ledger: Ledger,
): Promise<PreparedAction> {
  modelId = modelId ?? 'unknown';
  const now = new Date();
  const context = resolveAutonomyContext({ request, events: ledger.all(), now, frame });
  recordMemoryExposure(ledger, request.id, 'prepare', context.memoryIds, now);
  const prompt = buildPreparePrompt(request, allocation, frame, context.evidenceBlock);
  const provider = prepareProvider();
  const started = Date.now();
  let text: string | undefined;
  let runtimeFailure: RuntimeFailure | undefined;
  const runtimeModule = await import('./runtime.js');
  const runtimeOn = runtimeModule.attentionRuntimeEnabled();
  if (runtimeOn) {
    try {
      const result = await runtimeModule.prepareTextWithRuntime(model, request, allocation, frame, modelId, context.evidenceBlock, ledger);
      text = result.content;
      const cacheReadTokens = result.usage.cacheReadTokens ?? 0;
      const cacheWriteTokens = result.usage.cacheWriteTokens ?? 0;
      recordStageSpan({
        at: new Date().toISOString(), stage: 'prepare', requestId: request.id, engine: 'runtime', provider, modelId,
        latencyMs: Date.now() - started,
        inputTokens: result.usage.inputTokens, outputTokens: result.usage.outputTokens, cacheReadTokens, cacheWriteTokens,
        cost: computeCost(modelId, { inputTokens: result.usage.inputTokens, outputTokens: result.usage.outputTokens, cacheReadTokens, cacheWriteTokens }),
        costKnown: hasPrice(modelId), traceId: result.traceId, stopReason: result.stopReason,
      });
    } catch (error) {
      // Observable fallback: a provider without stream/tool support must not break prepare.
      if (error instanceof runtimeModule.AttentionRuntimeError) runtimeFailure = error;
      console.warn('[attention] prepare runtime failed; falling back to direct generateText: ' + errorText(error));
    }
  }
  if (!text) {
    try {
      const llm = await generateAttentionTextResult({
        model, modelId, prompt, kind: 'prepare', requestId: request.id,
        providerOptions: attentionStageProviderOptions('prepare'),
      });
      const directContent = llm.text.trim().slice(0, 1200);
      if (!directContent) throw new Error('empty prepare output');
      text = directContent;
      const runtimeUsage = runtimeFailure?.usage;
      const inputTokens = (runtimeUsage?.inputTokens ?? 0) + llm.usage.inputTokens;
      const outputTokens = (runtimeUsage?.outputTokens ?? 0) + llm.usage.outputTokens;
      const cacheReadTokens = (runtimeUsage?.cacheReadTokens ?? 0) + llm.usage.cacheReadTokens;
      const cacheWriteTokens = (runtimeUsage?.cacheWriteTokens ?? 0) + llm.usage.cacheWriteTokens;
      const runtimeUsageComplete = runtimeFailure?.usageComplete !== false;
      recordStageSpan({
        at: new Date().toISOString(), stage: 'prepare', requestId: request.id, engine: 'direct', provider, modelId,
        latencyMs: Date.now() - started,
        inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens,
        cost: computeCost(modelId, { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens }),
        costKnown: runtimeUsageComplete ? hasPrice(modelId) : false, traceId: llm.traceId,
        ...(runtimeUsageComplete ? {} : { usageIncomplete: true }),
        fallback: runtimeFailure ? 'runtime-error' : undefined,
        ...(runtimeFailure ? {
          runtimeTraceId: runtimeFailure.traceId,
          runtimeStopReason: runtimeFailure.stopReason,
          runtimeError: errorText(runtimeFailure),
          runtimeInputTokens: runtimeUsage?.inputTokens ?? 0,
          runtimeOutputTokens: runtimeUsage?.outputTokens ?? 0,
        } : {}),
      });
    } catch (error) {
      const message = errorText(error);
      const runtimeUsage = runtimeFailure?.usage;
      recordStageSpan({
        at: new Date().toISOString(), stage: 'prepare', requestId: request.id, engine: 'direct', provider, modelId,
        latencyMs: Date.now() - started,
        inputTokens: runtimeUsage?.inputTokens ?? 0, outputTokens: runtimeUsage?.outputTokens ?? 0,
        cacheReadTokens: runtimeUsage?.cacheReadTokens ?? 0, cacheWriteTokens: runtimeUsage?.cacheWriteTokens ?? 0,
        cost: runtimeUsage ? computeCost(modelId, { inputTokens: runtimeUsage.inputTokens, outputTokens: runtimeUsage.outputTokens, cacheReadTokens: runtimeUsage.cacheReadTokens ?? 0, cacheWriteTokens: runtimeUsage.cacheWriteTokens ?? 0 }) : 0,
        // direct failed before reporting usage; even partial runtime usage must not claim a known total cost.
        costKnown: false,
        usageIncomplete: true,
        error: message, errorKind: classifyJudgeError(message),
        fallback: runtimeFailure ? 'runtime-error' : undefined,
        ...(runtimeFailure ? {
          runtimeTraceId: runtimeFailure.traceId,
          runtimeStopReason: runtimeFailure.stopReason,
          runtimeError: errorText(runtimeFailure),
          runtimeInputTokens: runtimeUsage?.inputTokens ?? 0,
          runtimeOutputTokens: runtimeUsage?.outputTokens ?? 0,
        } : {}),
      });
      throw error;
    }
  }
  const content = text.trim().slice(0, 1200);
  if (!content) throw new Error('empty prepare output');
  let effectiveTransform = planTransform(request, allocation) ?? undefined;
  // Transform LLM runs through the same agentLoop runtime; attention.runtime=false must gate it too.
  if (process.env.HOZO_ATTENTION_TRANSFORM_LLM === '1' && runtimeOn) {
    const transformStarted = Date.now();
    try {
      const result = await runtimeModule.transformWithRuntime(model, request, allocation, frame, modelId, ledger);
      const cacheReadTokens = result.usage.cacheReadTokens ?? 0;
      const cacheWriteTokens = result.usage.cacheWriteTokens ?? 0;
      recordStageSpan({
        at: new Date().toISOString(), stage: 'transform', requestId: request.id, engine: 'runtime', provider, modelId,
        latencyMs: Date.now() - transformStarted,
        inputTokens: result.usage.inputTokens, outputTokens: result.usage.outputTokens, cacheReadTokens, cacheWriteTokens,
        cost: computeCost(modelId, { inputTokens: result.usage.inputTokens, outputTokens: result.usage.outputTokens, cacheReadTokens, cacheWriteTokens }),
        costKnown: hasPrice(modelId), traceId: result.traceId, stopReason: result.stopReason,
      });
      effectiveTransform = result.plan;
    } catch (error) {
      // Keep the rule-based transform, but make the failed LLM attempt observable.
      const failure = error instanceof runtimeModule.AttentionRuntimeError ? error : undefined;
      const message = errorText(error);
      console.warn('[attention] transform runtime failed; keeping rule-based transform: ' + message);
      const usage = failure?.usage;
      recordStageSpan({
        at: new Date().toISOString(), stage: 'transform', requestId: request.id, engine: 'runtime', provider, modelId,
        latencyMs: Date.now() - transformStarted,
        inputTokens: usage?.inputTokens ?? 0, outputTokens: usage?.outputTokens ?? 0,
        cacheReadTokens: usage?.cacheReadTokens ?? 0, cacheWriteTokens: usage?.cacheWriteTokens ?? 0,
        cost: usage ? computeCost(modelId, { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, cacheReadTokens: usage.cacheReadTokens ?? 0, cacheWriteTokens: usage.cacheWriteTokens ?? 0 }) : 0,
        costKnown: false, traceId: failure?.traceId, stopReason: failure?.stopReason,
        usageIncomplete: failure ? !failure.usageComplete : true,
        error: message, errorKind: classifyJudgeError(message), fallback: 'rule-transform',
      });
    }
  }
  if (effectiveTransform?.kind === 'progressive') {
    const template = prepareRequest(request, allocation, frame, 'signal');
    return {
      ...template,
      engine: 'llm',
      transform: {
        ...effectiveTransform,
        withheld: template.transform?.withheld ?? effectiveTransform.withheld,
        disclosure: template.transform?.disclosure ?? effectiveTransform.disclosure,
      },
    };
  }
  return {
    requestId: request.id,
    kind: 'decision_brief',
    content,
    createdAt: new Date().toISOString(),
    policyRef: allocation.policyRef,
    engine: 'llm',
    pack: packSummary(frame),
    transform: effectiveTransform,
  };
}
