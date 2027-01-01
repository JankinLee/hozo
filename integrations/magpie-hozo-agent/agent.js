/**
 * Magpie Agent plugin for Hozo (verified against Magpie 0.1.8185 via CLI and the Agents UI).
 *
 * Magpie's Agent plugin contract: `agent` describes where the agent keeps its model config,
 * and `connect({gateway, model})` returns key paths written next to the selected model.
 * Magpie backs up each key's original value and restores it when the user selects Hozo's own
 * model again or turns the switch off. Hozo's config is JSON, so key paths use dots.
 *
 * Scope: this plugin only manages Hozo's Judge/Prepare model configuration. It does not
 * receive or forward Hozo attention events, approvals, questions, replies or receipts.
 */

export const agent = {
  id: 'hozo',
  name: 'Hozo',
  bin: 'hozo',
  config: '~/.hozo/hozo.config.json',
  format: 'json',
  // Magpie writes the selected model id into model.name; connect() writes the rest.
  model: 'model.name',
  ua: ['hozo'],
  notice: 'Hozo 只在启动时读取模型配置：请在切换后重启 Hozo daemon/CLI（bin/hozo start 或已安装应用）。Magpie 为 Hozo 提供一个模型选择器，Judge 与 Prepare 共用所选项；Hozo 的 Frame、判断、窗口、来源与回执仍完全留在 Hozo。',
};

/** Keep provider=deepseek for DeepSeek models so Hozo keeps sending thinking/reasoningEffort; other Magpie models use the OpenAI-compatible gateway path. */
export function providerForModel(modelId) {
  return /^deepseek\//.test(String(modelId || '')) ? 'deepseek' : 'openai';
}

export function connect({ gateway, model }) {
  const modelId = String((model && model.id) || '');
  const baseURL = String((gateway && gateway.v1) || '');
  const apiKey = String((gateway && gateway.key) || '');
  if (!modelId) throw new Error('Magpie did not provide a model id for Hozo');
  if (!baseURL) throw new Error('Magpie did not provide a gateway v1 URL for Hozo');
  if (!apiKey) throw new Error('Magpie did not provide a gateway key for Hozo');
  const provider = providerForModel(modelId);
  // Magpie writes the selected model into `model.name` (see agent.model) and restores it itself;
  // connect() writes the remaining keys next to it. The key is the Magpie-assigned per-agent
  // gateway key; never a real upstream provider key.
  const out = {
    'model.provider': provider,
    'model.baseURL': baseURL,
    'model.apiKey': apiKey,
  };
  // Hozo's Settings -> Model stores per-stage overrides in attention.judge / attention.prepare;
  // write both stages so the Magpie selection actually takes effect, and let Magpie restore the
  // original values (including an existing DPAPI-protected key) when disconnected.
  for (const stage of ['judge', 'prepare']) {
    out['attention.' + stage + '.provider'] = provider;
    out['attention.' + stage + '.name'] = modelId;
    out['attention.' + stage + '.baseURL'] = baseURL;
    out['attention.' + stage + '.apiKey'] = apiKey;
  }
  for (const [key, value] of Object.entries(out)) {
    if (typeof value !== 'string' || !value) throw new Error('missing value for ' + key);
  }
  return out;
}

export default { agent, connect, providerForModel };
