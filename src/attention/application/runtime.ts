import { agentLoop, type RunUsage, type StopReason } from '../../agent/loop.js';
import type { Ledger } from '../infrastructure/ledger.js';
import { attentionContext, buildAttentionToolRegistry, SOURCE_EVIDENCE_DEFAULT_LIMIT, SOURCE_EVIDENCE_RUNTIME_MAX_CHARS } from './tools.js';
import { UsageTracker, type StepRecord, type StepUsage } from '../../usage/tracker.js';
import { LocalTraceRecorder } from '../../trace/recorder.js';
import { buildJudgeInstructions, parseJudge, type JudgeResult } from './judge.js';
import { buildPrepareInstructions } from './prepare.js';
import { buildStageContextPack } from './context-pack.js';
import { assertTransformProposal, buildTransformPrompt, TransformProposalSchema } from './transform.js';
import { tracesDir, usagePath } from '../infrastructure/home.js';
import { loadConfig } from '../../config/loader.js';
import { attentionStageProviderOptions } from '../../model.js';
import type { Allocation, AttentionRequest, Frame, TransformPlan } from '../core/types.js';


function attentionTools(frame: Frame, request: AttentionRequest | undefined, ledger: Ledger, stage: AttentionStage) {
  return buildAttentionToolRegistry({ frame, request, ledger, stage });
}

function attentionContextFor(frame: Frame, request: AttentionRequest | undefined, ledger: Ledger): string {
  return attentionContext({ frame, request, ledger });
}

/**
 * Single source of truth for the attention LLM path: `attention.runtime` in config.
 * `HOZO_ATTENTION_RUNTIME=0|1` is the explicit per-process override (rollback / diagnosis);
 * env wins over config so an operator can always force the old path for one process.
 * Default is runtime (agentLoop + read-only ToolRegistry + context + trace/usage).
 */
export function attentionRuntimeEnabled(): boolean {
  const raw = (process.env.HOZO_ATTENTION_RUNTIME ?? '').trim().toLowerCase();
  if (raw === '1' || raw === 'true') return true;
  if (raw === '0' || raw === 'false') return false;
  try {
    return loadConfig().attention.runtime;
  } catch {
    return true;
  }
}

export interface AttentionRuntimeResult<T> {
  output: T;
  usage: RunUsage;
  traceId: string;
  stopReason: StopReason;
}

export type AttentionStage = 'judge' | 'prepare' | 'transform' | 'frame-draft';

/**
 * Judge/Prepare runtime step budget for complete source evidence: one source_evidence page step
 * per retrievable 6000-char page plus the final JSON/answer step, with the same hard cap as the
 * tool (6 pages / 36000 chars → at most 7 steps). Without evidence (or other stages) the legacy
 * 2-step budget is unchanged.
 */
export function evidenceRuntimeMaxSteps(stage: AttentionStage, request?: AttentionRequest): number {
  if (stage !== 'judge' && stage !== 'prepare') return 2;
  const evidence = typeof request?.evidenceText === 'string' ? request.evidenceText : '';
  if (!evidence.trim()) return 2;
  const retrievable = Math.min(evidence.length, SOURCE_EVIDENCE_RUNTIME_MAX_CHARS);
  const pages = Math.max(1, Math.ceil(retrievable / SOURCE_EVIDENCE_DEFAULT_LIMIT));
  return 1 + pages;
}

export interface AttentionStageInput {
  stage: AttentionStage;
  model: any;
  request?: AttentionRequest;
  frame: Frame;
  /** Explicit authoritative ledger (same instance as the caller/decision). Never read ledgerPath() ambiently here. */
  ledger: Ledger;
  modelId?: string;
  /** Domain-owned system prompt, before the shared read-only context snapshot. */
  system: string;
  /** Explicit shared context snapshot (e.g. stage ContextPack); default keeps the legacy frame context. */
  context?: string;
  /** Domain-owned user instruction. */
  instruction: string;
  maxSteps?: number;
  /** Stage model provider options (thinking / reasoningEffort), passed through to agentLoop. */
  providerOptions?: Record<string, any>;
}

/**
 * A runtime-stage failure that still carries what the failed attempt actually consumed.
 * `usage` is the sum of usage recorded by agentLoop for completed steps before the failure;
 * a failed stream step that never reported usage cannot be counted (callers must treat it as unknown).
 * `usageComplete` is false whenever the failure may have consumed unreported usage (e.g. agentLoop
 * threw mid-step): callers must not present that accumulated lower bound as a known total/cost.
 */
export class AttentionRuntimeError extends Error {
  readonly stage: AttentionStage;
  readonly traceId: string;
  readonly stopReason: StopReason;
  readonly usage: RunUsage;
  readonly usageComplete: boolean;
  readonly runtimeCause: unknown;

  constructor(stage: AttentionStage, traceId: string, stopReason: StopReason, usage: RunUsage, usageComplete: boolean, cause: unknown) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    super('attention runtime ' + stage + ' failed (' + stopReason + '): ' + detail);
    this.name = 'AttentionRuntimeError';
    this.stage = stage;
    this.traceId = traceId;
    this.stopReason = stopReason;
    this.usage = { ...usage };
    this.usageComplete = usageComplete;
    this.runtimeCause = cause;
  }
}

/** UsageTracker wrapper that retains the partial sum even when agentLoop throws mid-run. */
class StageUsageTracker extends UsageTracker {
  readonly accumulated: RunUsage = { inputTokens: 0, outputTokens: 0, totalTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };

  override record(model: string, usage: StepUsage): StepRecord {
    this.accumulated.inputTokens += usage.inputTokens;
    this.accumulated.outputTokens += usage.outputTokens;
    this.accumulated.cacheReadTokens = (this.accumulated.cacheReadTokens ?? 0) + usage.cacheReadTokens;
    this.accumulated.cacheWriteTokens = (this.accumulated.cacheWriteTokens ?? 0) + usage.cacheWriteTokens;
    this.accumulated.totalTokens = this.accumulated.inputTokens + this.accumulated.outputTokens + (this.accumulated.cacheReadTokens ?? 0) + (this.accumulated.cacheWriteTokens ?? 0);
    return super.record(model, usage);
  }
}

/**
 * The one wrapped entry for attention LLM stages: trace + ToolRegistry + context
 * snapshot + agentLoop. Stage wrappers own only their prompt and output parsing.
 */
export async function runAttentionStage<T>(
  input: AttentionStageInput,
  parse: (text: string) => T,
): Promise<AttentionRuntimeResult<T>> {
  const trace = await LocalTraceRecorder.start({
    directory: tracesDir(),
    sessionId: 'attention-' + input.stage + (input.request ? '-' + input.request.id : ''),
    model: input.modelId ?? 'unknown',
  });
  const tracker = new StageUsageTracker(usagePath());
  let usageComplete = true;
  try {
    usageComplete = false;
    const sharedContext = input.context !== undefined
      ? input.context
      : attentionContextFor(input.frame, input.request, input.ledger);
    const result = await agentLoop(
      input.model,
      attentionTools(input.frame, input.request, input.ledger, input.stage),
      [{ role: 'user', content: input.instruction }] as any,
      input.system + (sharedContext ? '\n\n只读上下文：\n' + sharedContext : ''),
      tracker,
      'attention-' + input.stage,
      input.maxSteps ?? evidenceRuntimeMaxSteps(input.stage, input.request),
      undefined,
      trace,
      { silent: true, providerOptions: input.providerOptions },
    );
    usageComplete = true;
    if (result.stopReason !== 'completed') {
      throw new AttentionRuntimeError(
        input.stage,
        trace.traceId,
        result.stopReason,
        result.usage,
        true,
        new Error('attention runtime stopped without a completed answer: ' + result.stopReason),
      );
    }
    let output: T;
    try {
      output = parse(result.text);
    } catch (error) {
      throw new AttentionRuntimeError(input.stage, trace.traceId, result.stopReason, result.usage, true, error);
    }
    try { await trace.finish('completed'); } catch { /* trace logging must not fail the stage */ }
    return { output, usage: result.usage, traceId: trace.traceId, stopReason: result.stopReason };
  } catch (error) {
    if (error instanceof AttentionRuntimeError) {
      try { await trace.finish('failed', error.runtimeCause ?? error); } catch {}
      throw error;
    }
    try { await trace.finish('failed', error); } catch {}
    throw new AttentionRuntimeError(input.stage, trace.traceId, 'error', tracker.accumulated, usageComplete, error);
  }
}

export async function judgeWithRuntime(
  model: any,
  request: AttentionRequest,
  frame: Frame,
  modelId: string,
  memoryBlock: string,
  ledger: Ledger,
): Promise<AttentionRuntimeResult<JudgeResult>> {
  const context = buildStageContextPack({ stage: 'judge', request, frame, memoryBlock });
  return runAttentionStage({
    stage: 'judge',
    model,
    request,
    frame,
    modelId,
    ledger,
    providerOptions: attentionStageProviderOptions('judge'),
    system: buildJudgeInstructions(),
    context: context.text,
    instruction: '判断这条请求，只输出 JSON。',
  }, parseJudge);
}

export interface PrepareRuntimeResult {
  content: string;
  usage: RunUsage;
  traceId: string;
  stopReason: StopReason;
}

export async function prepareTextWithRuntime(
  model: any,
  request: AttentionRequest,
  allocation: Allocation,
  frame: Frame,
  modelId: string,
  memoryBlock: string,
  ledger: Ledger,
  cardsBlock = '',
): Promise<PrepareRuntimeResult> {
  const context = buildStageContextPack({ stage: 'prepare', request, frame, memoryBlock, cardsBlock });
  const result = await runAttentionStage({
    stage: 'prepare',
    model,
    request,
    frame,
    modelId,
    ledger,
    providerOptions: attentionStageProviderOptions('prepare'),
    system: buildPrepareInstructions(allocation),
    context: context.text,
    instruction: '把这条请求压缩成决策草稿。',
  }, text => {
    const content = text.trim().slice(0, 1200);
    if (!content) throw new Error('empty prepare output');
    return content;
  });
  return { content: result.output, usage: result.usage, traceId: result.traceId, stopReason: result.stopReason };
}

export interface TransformRuntimeResult {
  plan: TransformPlan;
  usage: RunUsage;
  traceId: string;
  stopReason: StopReason;
}

export async function transformWithRuntime(
  model: any,
  request: AttentionRequest,
  allocation: Allocation,
  frame: Frame,
  modelId: string,
  ledger: Ledger,
): Promise<TransformRuntimeResult> {
  const result = await runAttentionStage({
    stage: 'transform',
    model,
    request,
    frame,
    modelId,
    ledger,
    // transform runs on the caller's prepare-stage model (see prepareWithModel).
    providerOptions: attentionStageProviderOptions('prepare'),
    system: buildTransformPrompt(request, allocation, frame),
    instruction: '只输出变换计划 JSON。',
  }, (text): TransformPlan => {
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start < 0 || end <= start) throw new Error('transform output has no JSON object');
    const proposal = TransformProposalSchema.parse(JSON.parse(text.slice(start, end + 1)));
    assertTransformProposal(proposal, request, allocation);
    return {
      kind: proposal.kind,
      source: 'llm',
      reason: proposal.reason,
      withheld: proposal.withheld,
      mergedFrom: proposal.kind === 'merge' ? [...allocation.mergedFrom] : undefined,
      windowId: proposal.kind === 'defer' ? allocation.windowId : undefined,
      disclosure: proposal.disclosure ? { ...proposal.disclosure, withheld: proposal.withheld } : undefined,
    };
  });
  return { plan: result.output, usage: result.usage, traceId: result.traceId, stopReason: result.stopReason };
}
