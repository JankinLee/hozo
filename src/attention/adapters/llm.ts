import { generateText } from 'ai';
import { UsageTracker, normalizeUsage } from '../../usage/tracker.js';
import { LocalTraceRecorder } from '../../trace/recorder.js';
import { tracesDir, usagePath } from '../infrastructure/home.js';

export interface AttentionLlmCall {
  model: any;
  modelId: string;
  prompt: string;
  kind: 'judge' | 'prepare';
  requestId?: string;
  /** Stage provider options (thinking / reasoningEffort); the direct rollback must honor the same stage settings as agentLoop. */
  providerOptions?: Record<string, any>;
}

export interface AttentionLlmResult {
  text: string;
  usage: ReturnType<typeof normalizeUsage>;
  traceId?: string;
  latencyMs: number;
  modelId: string;
}

/**
 * Single-shot generateText path. The default attention path is runtime.ts (agentLoop);
 * this is the explicit rollback (attention.runtime=false / HOZO_ATTENTION_RUNTIME=0)
 * and the fallback used when a stage's runtime call fails.
 */
export async function generateAttentionTextResult(call: AttentionLlmCall): Promise<AttentionLlmResult> {
  const started = Date.now();
  let trace: LocalTraceRecorder | undefined;
  try {
    trace = await LocalTraceRecorder.start({
      directory: tracesDir(),
      sessionId: 'attention-' + (call.requestId ?? call.kind),
      model: call.modelId,
    });
    await trace.recordStepStarted({ step: 1, system: call.kind, messages: [] });
  } catch {
    trace = undefined;
  }

  try {
    const { text, usage } = await generateText({
      model: call.model,
      prompt: call.prompt,
      ...(call.providerOptions ? { providerOptions: call.providerOptions } : {}),
    });
    const norm = normalizeUsage(usage);
    try {
      new UsageTracker(usagePath()).record(call.modelId, norm);
    } catch {
      // usage logging must not fail the call
    }
    try {
      await trace?.recordStepCompleted({ step: 1, text, outputMessages: [], usage: norm });
      await trace?.finish('completed');
    } catch {
      // trace logging must not fail the call
    }
    return { text, usage: norm, traceId: trace?.traceId, latencyMs: Date.now() - started, modelId: call.modelId };
  } catch (error) {
    try {
      await trace?.recordAttemptError(1, 1, error);
      await trace?.finish('failed', error);
    } catch {
      // ignore
    }
    throw error;
  }
}

export async function generateAttentionText(call: AttentionLlmCall): Promise<string> {
  return (await generateAttentionTextResult(call)).text;
}
