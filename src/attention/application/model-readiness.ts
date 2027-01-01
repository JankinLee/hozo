import { statSync } from 'node:fs';
import { attentionStageStatus } from '../../model.js';
import { defaultConfigPath } from '../../config/loader.js';
import { isBootstrapFrame } from './bootstrap.js';
import type { AttentionModelReadiness, AttentionStageReadiness } from '../core/types.js';
import type { Frame } from '../core/types.js';
import { ATTN_UNAVAILABLE_REASON, BOOTSTRAP_FRAME_REASON } from '../core/model-readiness.js';

export { ATTN_UNAVAILABLE_REASON, BOOTSTRAP_FRAME_REASON };

let readinessCache: { key: string; value: AttentionModelReadiness } | undefined;

export function invalidateModelReadinessCache(): void { readinessCache = undefined; }

/** A_attn needs both LLM stages AND a defined (non-bootstrap) Frame. */
export function attentionReadyForFrame(frame: Frame, modelReady: boolean = attentionModelReadiness().ready): boolean {
  return modelReady && !isBootstrapFrame(frame);
}

/** Overall readiness for APIs/UI: model stages are only usable when a defined Frame exists. */
export function attentionReadinessForFrame(frame: Frame | null | undefined, modelReadiness: AttentionModelReadiness = attentionModelReadiness()): AttentionModelReadiness {
  if (!frame || isBootstrapFrame(frame)) return { ...modelReadiness, ready: false, reason: BOOTSTRAP_FRAME_REASON };
  return modelReadiness;
}

function readinessCacheKey(): string {
  let path = '';
  try { path = defaultConfigPath(); } catch {}
  let stat = 'missing';
  try { const st = statSync(path); stat = st.mtimeMs + ':' + st.size; } catch {}
  const env = ['DEEPSEEK_API_KEY', 'OPENAI_API_KEY', 'DASHSCOPE_API_KEY'].map(k => process.env[k] ?? '').join('\u0000');
  return [path, stat, env, process.env.HOZO_CONFIG ?? '', process.env.HOZO_HOME ?? ''].join('\u0000');
}

/**
 * Owner alignment (2026-12-18): when Judge or Prepare is unconfigured/mock/key-missing, no A_attn
 * capability is offered. Mock is deliberately NOT a usable LLM here; both stages must be real.
 * Cached by config path+mtime+size and relevant env keys so hook/decision paths do not reload config 6x.
 */
export function attentionModelReadiness(): AttentionModelReadiness {
  const key = readinessCacheKey();
  if (readinessCache?.key === key) return readinessCache.value;
  const stages = attentionStageStatus();
  const one = (stage: 'judge' | 'prepare', s: { id: string; key: boolean; provider: string }): AttentionStageReadiness => {
    const mock = s.provider === 'mock' || s.id === 'mock-model';
    const hasModel = typeof s.id === 'string' && s.id.trim().length > 0;
    const ready = !mock && s.key === true && hasModel;
    const reason = mock ? 'mock provider is not a usable configured LLM' : !s.key ? 'missing API key' : !hasModel ? 'model name missing' : undefined;
    return { stage, ready, provider: s.provider, modelId: s.id, key: s.key, ...(reason ? { reason } : {}) };
  };
  const judge = one('judge', stages.judge);
  const prepare = one('prepare', stages.prepare);
  const ready = judge.ready && prepare.ready;
  const value: AttentionModelReadiness = { judge, prepare, ready, ...(ready ? {} : { reason: ATTN_UNAVAILABLE_REASON }) };
  readinessCache = { key, value };
  return value;
}
