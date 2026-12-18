import type { HozoConfig } from './schema.js';

/**
 * 运行时默认 providerOptions。
 * DeepSeek 思考模式默认开启、effort 默认 high；这里显式化，避免依赖供应商默认值。
 */
export function buildProviderOptions(
  model: HozoConfig['model'],
): Record<string, any> {
  if (model.provider !== 'deepseek') return {};

  return {
    deepseek: {
      thinking: { type: model.thinking ? 'enabled' : 'disabled' },
      reasoningEffort: model.reasoningEffort,
    },
  };
}

let defaultProviderOptions: Record<string, any> = {};

export function setDefaultProviderOptions(options: Record<string, any>): void {
  defaultProviderOptions = options;
}

export function getDefaultProviderOptions(): Record<string, any> {
  return defaultProviderOptions;
}
