import { streamText, type ModelMessage } from 'ai';
import { ToolRegistry } from '../tools/registry.js';
import { LoopDetector } from './loop-detection.js';
import { isRetryable, calculateDelay, sleep } from './retry.js';
import { type UsageTracker, normalizeUsage } from '../usage/tracker.js';
import type { LocalTraceRecorder } from '../trace/recorder.js';
import { getDefaultProviderOptions } from '../config/model-options.js';

const MAX_STEPS = 30;
const MAX_RETRIES = 3;
const TOKEN_BUDGET = 1_000_000;

export type StopReason = 'completed' | 'no_tool_call' | 'step_limit' | 'budget' | 'loop_detected' | 'aborted' | 'error';

export interface RunUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
}

export interface RunResult {
  stopReason: StopReason;
  steps: number;
  text: string;
  usage: RunUsage;
  messages: ModelMessage[];
}

export interface LoopObserver {
  onStepStart?(step: number, limit: number): void;
  onToolCall?(name: string, input: unknown): void;
  onToolResult?(name: string, output: unknown): void;
  onStepEnd?(step: number, text: string, usage: { inputTokens: number; outputTokens: number }): void;
  onStop?(reason: StopReason): void;
}

export interface AgentLoopOptions {
  observer?: LoopObserver;
  detector?: LoopDetector;
  silent?: boolean;
  /** Per-call provider options; when omitted, the process-wide legacy default is used. */
  providerOptions?: Record<string, any>;
}

export async function agentLoop(
  model: any,
  registry: ToolRegistry,
  messages: ModelMessage[],
  system: string,
  tracker?: UsageTracker,
  tag?: string,
  maxSteps?: number,
  signal?: AbortSignal,
  trace?: LocalTraceRecorder,
  options: AgentLoopOptions = {},
): Promise<RunResult> {
  let step = 0;
  let totalTokens = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  let finalText = '';
  let stopReason: StopReason = 'step_limit';

  const detector = options.detector ?? new LoopDetector();
  detector.reset();
  const observer = options.observer;
  const silent = options.silent === true;
  const out = (...args: unknown[]): void => {
    if (!silent) console.log(...args);
  };

  const prefix = tag ? '  ' + tag + ' ' : '';
  const stepLimit = maxSteps ?? MAX_STEPS;

  while (step < stepLimit) {
    if (signal?.aborted) {
      if (tag) out(prefix + '已取消');
      stopReason = 'aborted';
      break;
    }
    step++;
    if (tag) {
      out(prefix + 'Step ' + step + '/' + stepLimit);
    } else {
      out('\n--- Step ' + step + ' ---');
    }
    observer?.onStepStart?.(step, stepLimit);

    await trace?.recordStepStarted({ step, system, messages });

    let hasToolCall = false;
    let fullText = '';
    let shouldBreak = false;
    let lastToolCall: { name: string; input: unknown } | null = null;
    let stepResponse: any;
    let stepUsage: any;

    for (let attempt = 1; ; attempt++) {
      let streamFailure: unknown;
      try {
        const result = streamText({
          model,
          system,
          tools: registry.toAISDKFormat(),
          messages,
          maxRetries: 0,
          abortSignal: signal,
          providerOptions: {
            ...(options.providerOptions ?? getDefaultProviderOptions()),
            openai: { parallelToolCalls: true },
          },
          onError: (error: unknown) => { streamFailure = error; },
        });

        for await (const part of result.fullStream) {
          switch (part.type) {
            case 'error':
              streamFailure = part.error;
              break;

            case 'text-delta':
              if (!silent) process.stdout.write(part.text);
              fullText += part.text;
              break;

            case 'tool-call': {
              hasToolCall = true;
              lastToolCall = { name: part.toolName, input: part.input };
              if (tag) {
                out(prefix + '调用 ' + part.toolName);
              } else {
                out('  [调用: ' + part.toolName + '(' + JSON.stringify(part.input) + ')]');
              }
              observer?.onToolCall?.(part.toolName, part.input);

              const detection = detector.detect(part.toolName, part.input);
              if (detection.stuck) {
                out('  ' + detection.message);
                if (detection.level === 'critical') {
                  shouldBreak = true;
                } else {
                  messages.push({
                    role: 'user' as const,
                    content: '[系统提醒] ' + detection.message + '。请换一个思路解决问题，不要重复同样的操作。',
                  });
                }
              }
              detector.recordCall(part.toolName, part.input);
              break;
            }

            case 'tool-result': {
              const output = typeof part.output === 'string' ? part.output : JSON.stringify(part.output);
              const isSubAgent = part.toolName === 'spawn_agent';
              const preview = isSubAgent ? output : (output.length > 120 ? output.slice(0, 120) + '...' : output);
              if (!tag) out('  [结果: ' + part.toolName + '] ' + preview);
              observer?.onToolResult?.(part.toolName, part.output);
              if (lastToolCall) {
                detector.recordResult(lastToolCall.name, lastToolCall.input, part.output);
              }
              break;
            }
          }
        }

        if (streamFailure) throw streamFailure;
        stepResponse = await result.response;
        stepUsage = await result.usage;
        break;
      } catch (error) {
        await trace?.recordAttemptError(step, attempt, error);
        if (attempt > MAX_RETRIES || !isRetryable(error as Error)) {
          stopReason = 'error';
          observer?.onStop?.('error');
          throw error;
        }
        const delay = calculateDelay(attempt);
        out('  [重试] 第 ' + attempt + '/' + MAX_RETRIES + ' 次，' + delay + 'ms 后...');
        await sleep(delay);
        hasToolCall = false;
        fullText = '';
        shouldBreak = false;
        lastToolCall = null;
      }
    }

    if (shouldBreak) {
      if (!tag) out('\n[循环检测触发，Agent 已停止]');
    }

    messages.push(...stepResponse!.messages);
    finalText += fullText;

    const norm = normalizeUsage(stepUsage);
    inputTokens += norm.inputTokens;
    outputTokens += norm.outputTokens;
    cacheReadTokens += norm.cacheReadTokens;
    cacheWriteTokens += norm.cacheWriteTokens;
    await trace?.recordStepCompleted({
      step,
      text: fullText,
      outputMessages: stepResponse!.messages,
      usage: norm,
    });
    const stepRecord = tracker?.record(model?.modelId || 'mock-model', norm);
    totalTokens += norm.inputTokens + norm.outputTokens + norm.cacheReadTokens + norm.cacheWriteTokens;
    observer?.onStepEnd?.(step, fullText, { inputTokens: norm.inputTokens, outputTokens: norm.outputTokens });

    // Loop detection stops after this step's response/usage were already fetched and reported.
    // Accumulate that usage before breaking; otherwise the last step's tokens are lost to the
    // caller and UsageTracker (and attention fallback accounting would treat 0 as complete).
    if (shouldBreak) {
      stopReason = 'loop_detected';
      break;
    }

    if (!tag && stepRecord && (norm.cacheReadTokens > 0 || norm.cacheWriteTokens > 0)) {
      const cacheTag = norm.cacheReadTokens > 0 ? '\x1b[38;5;36m✓ cache hit\x1b[0m' : '\x1b[38;5;220m✎ cache write\x1b[0m';
      const detail = norm.cacheReadTokens > 0 ? 'read ' + norm.cacheReadTokens : 'write ' + norm.cacheWriteTokens;
      out('  [' + cacheTag + '] ' + detail + ' tokens · 本步 $' + stepRecord.cost.toFixed(5));
    }

    if (!tag && totalTokens > TOKEN_BUDGET * 0.9) {
      out('  [Token] ' + totalTokens + '/' + TOKEN_BUDGET + ' (' + Math.round(totalTokens / TOKEN_BUDGET * 100) + '%)');
    }
    if (totalTokens > TOKEN_BUDGET) {
      if (!tag) out('\n[Token 预算耗尽]');
      stopReason = 'budget';
      break;
    }

    if (!hasToolCall) {
      if (!tag && fullText) out();
      stopReason = fullText ? 'completed' : 'no_tool_call';
      break;
    }

    if (!tag) out('  → 继续下一步...');
  }

  if (step >= stepLimit && stopReason === 'step_limit') {
    if (tag) {
      out(prefix + '达到步数上限 (' + stepLimit + ')');
    } else {
      out('\n[达到最大步数]');
    }
  }

  observer?.onStop?.(stopReason);
  return {
    stopReason,
    steps: step,
    text: finalText,
    usage: { inputTokens, outputTokens, totalTokens, cacheReadTokens, cacheWriteTokens },
    messages,
  };
}
