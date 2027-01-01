import { createDeepSeek } from '@ai-sdk/deepseek';
import { createOpenAI } from '@ai-sdk/openai';
import { createMockModel } from './mock-model.js';
import { protectedSecretPayload, supportedSecretPrefix, unprotectSecret } from './security/secret.js';
import { loadConfig } from './config/loader.js';
import { buildProviderOptions } from './config/model-options.js';
import type { HozoConfig } from './config/schema.js';

export type AttentionStage = 'judge' | 'prepare';

export function resolveApiKey(cfg: HozoConfig['model']): string {
  const protectedPayload = protectedSecretPayload(cfg.apiKey);
  if (protectedPayload !== undefined) {
    const prefix = supportedSecretPrefix();
    if (!prefix || !cfg.apiKey?.startsWith(prefix)) return '';
    try { return unprotectSecret(protectedPayload).trim(); } catch { return ''; }
  }
  const inline = typeof cfg.apiKey === 'string' ? cfg.apiKey.trim() : '';
  if (inline && !/^\$\{[A-Z0-9_]+\}$/.test(inline)) return inline;
  const envName = cfg.provider === 'deepseek'
    ? 'DEEPSEEK_API_KEY'
    : cfg.provider === 'dashscope'
      ? 'DASHSCOPE_API_KEY'
      : cfg.provider === 'openai'
        ? 'OPENAI_API_KEY'
        : '';
  return envName ? (process.env[envName] || '').trim() : '';
}

export function createModel(cfg: HozoConfig['model'], apiKey: string): any {
  if (cfg.provider === 'mock' || !apiKey) return createMockModel();

  if (cfg.provider === 'deepseek') {
    const provider = createDeepSeek({ baseURL: cfg.baseURL, apiKey });
    return provider.chat(cfg.name);
  }

  const provider = createOpenAI({ baseURL: cfg.baseURL, apiKey });
  return provider.chat(cfg.name);
}

/**
 * Attention-side model: reuse hozo.config.json when present, else env.
 * Returns null when no key exists; callers fall back to rules/templates.
 */
export function resolveAttentionStageConfig(cfg: HozoConfig, stage: AttentionStage): HozoConfig['model'] {
  const override = cfg.attention?.[stage] ?? {};
  const providerChanged = override.provider !== undefined && override.provider !== cfg.model.provider;
  const merged = { ...cfg.model, ...override } as HozoConfig['model'];
  if (providerChanged && override.apiKey === undefined) merged.apiKey = '';
  if (providerChanged && override.baseURL === undefined) delete (merged as any).baseURL;
  return merged;
}

/**
 * Per-stage provider options (DeepSeek thinking / reasoningEffort) for attention
 * runtime calls. Read from the stage's merged model config; does not rely on the
 * legacy bootstrap's process-wide setDefaultProviderOptions().
 */
export function attentionStageProviderOptions(stage: AttentionStage): Record<string, any> {
  try {
    const cfg = loadConfig();
    return buildProviderOptions(resolveAttentionStageConfig(cfg, stage));
  } catch {
    return {};
  }
}

function stageEnvModel(stage: AttentionStage): string | undefined {
  if (stage === 'prepare') return process.env.HOZO_PREPARE_MODEL ?? process.env.HOZO_MODEL ?? process.env.HOZO_JUDGE_MODEL;
  return process.env.HOZO_MODEL ?? process.env.HOZO_JUDGE_MODEL;
}

export function createAttentionModel(stage: AttentionStage = 'judge'): any | null {
  try {
    const cfg = loadConfig();
    const modelCfg = resolveAttentionStageConfig(cfg, stage);
    if (modelCfg.provider === 'mock') return createModel(modelCfg, '');
    const key = resolveApiKey(modelCfg);
    if (key) return createModel(modelCfg, key);
    return null;
  } catch {
    // no config file; fall through to env
  }

  const key = process.env.DEEPSEEK_API_KEY;
  if (!key) return null;
  const provider = createDeepSeek({
    baseURL: process.env.DEEPSEEK_BASE_URL ?? 'https://api.deepseek.com',
    apiKey: key,
  });
  return provider.chat(stageEnvModel(stage) ?? 'deepseek-flash');
}

export function attentionModelId(stage: AttentionStage = 'judge'): string {
  try {
    const cfg = loadConfig();
    const modelCfg = resolveAttentionStageConfig(cfg, stage);
    if (modelCfg.provider === 'mock') return 'mock-model';
    return modelCfg.name;
  } catch {}
  return stageEnvModel(stage) ?? 'deepseek-flash';
}

export function attentionKeyPresent(stage: AttentionStage = 'judge'): boolean {
  try {
    const cfg = loadConfig();
    const modelCfg = resolveAttentionStageConfig(cfg, stage);
    if (modelCfg.provider === 'mock') return true;
    return Boolean(resolveApiKey(modelCfg));
  } catch {}
  return Boolean((process.env.DEEPSEEK_API_KEY ?? '').trim());
}

function attentionStageProvider(stage: AttentionStage): string {
  try {
    const cfg = loadConfig();
    return resolveAttentionStageConfig(cfg, stage).provider;
  } catch {
    return 'deepseek';
  }
}

export function attentionStageStatus(): Record<AttentionStage, { id: string; key: boolean; provider: string }> {
  try {
    const cfg = loadConfig();
    const one = (stage: AttentionStage) => {
      const modelCfg = resolveAttentionStageConfig(cfg, stage);
      const mock = modelCfg.provider === 'mock';
      return { id: mock ? 'mock-model' : modelCfg.name, key: mock ? true : Boolean(resolveApiKey(modelCfg)), provider: modelCfg.provider };
    };
    return { judge: one('judge'), prepare: one('prepare') };
  } catch {
    const id = stageEnvModel('judge') ?? 'deepseek-flash';
    const key = Boolean((process.env.DEEPSEEK_API_KEY ?? '').trim());
    return { judge: { id, key, provider: 'deepseek' }, prepare: { id, key, provider: 'deepseek' } };
  }
}
