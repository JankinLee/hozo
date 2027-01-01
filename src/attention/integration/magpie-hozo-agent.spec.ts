import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { HozoConfigSchema } from '../../config/schema.js';
import { resolveAttentionStageConfig } from '../../model.js';

const pluginDir = join('integrations', 'magpie-hozo-agent');

function setPath(obj: any, path: string, value: unknown): void {
  const parts = path.split('.');
  let cur = obj;
  for (let i = 0; i < parts.length - 1; i += 1) {
    if (!cur[parts[i]] || typeof cur[parts[i]] !== 'object' || Array.isArray(cur[parts[i]])) cur[parts[i]] = {};
    cur = cur[parts[i]];
  }
  cur[parts[parts.length - 1]] = value;
}

test('Magpie Hozo Agent plugin metadata follows the documented agent contract and stays model-config-only', async () => {
  // @ts-expect-error Magpie agent plugin is plain JS and has no declaration file
  const plugin: any = await import('../../../integrations/magpie-hozo-agent/agent.js');
  assert.deepEqual(Object.keys(plugin).sort(), ['agent', 'connect', 'default', 'providerForModel'].sort());
  assert.equal(plugin.agent.id, 'hozo');
  assert.equal(plugin.agent.config, '~/.hozo/hozo.config.json');
  assert.equal(plugin.agent.format, 'json');
  assert.equal(plugin.agent.model, 'model.name', 'Magpie writes the selected model id into Hozo model.name');
  assert.match(plugin.agent.notice, /重启|restart/i);
  assert.match(plugin.agent.notice, /Judge.*Prepare|模型选择器/);
  assert.equal(typeof plugin.connect, 'function');
  assert.equal(plugin.agent.tools, undefined, 'not a tools plugin');
  assert.equal(plugin.agent.provider, undefined, 'not a provider plugin');
  assert.equal(plugin.agent.middleware, undefined, 'not a gateway middleware');
  const pkg = JSON.parse(readFileSync(join(pluginDir, 'package.json'), 'utf8'));
  assert.equal(pkg.magpie.agent, './agent.js');
  assert.equal(pkg.main, undefined, 'pure Agent plugin must not declare an OpenCode main entry');
  assert.equal(pkg.exports, undefined, 'pure Agent plugin must not declare OpenCode exports');
  assert.equal(pkg.repository?.url, 'https://github.com/JankinLee/hozo.git');
  assert.equal(pkg.repository?.directory, 'integrations/magpie-hozo-agent');
  const rootManifest = JSON.parse(readFileSync('magpie-plugin.json', 'utf8'));
  assert.equal(rootManifest.path, 'integrations/magpie-hozo-agent');
  assert.equal(existsSync(join(rootManifest.path, 'package.json')), true, 'root magpie-plugin.json path resolves to the plugin package');
  assert.equal(pkg.license, 'Apache-2.0', 'package license matches the repository root');
  assert.ok(pkg.files.includes('LICENSE'), 'LICENSE is packaged');
  assert.equal(existsSync(join(pluginDir, 'agent.js')), true);
  assert.ok(pkg.files.includes('agent.js'));
  const src = readFileSync(join(pluginDir, 'agent.js'), 'utf8');
  assert.equal(/from\s+['"]/.test(src), false, 'agent module is self-contained (no imports)');
  assert.equal(/fetch\(|node:fs|node:http|attention\//.test(src), false, 'plugin does not call fetch/read files or touch Hozo attention');
});

test('Magpie Hozo Agent connect() writes only model/attention keys with the Magpie gateway and never a real upstream key', async () => {
  // @ts-expect-error plain JS plugin
  const { agent, connect, providerForModel }: any = await import('../../../integrations/magpie-hozo-agent/agent.js');
  assert.equal(providerForModel('deepseek/deepseek-flash'), 'deepseek');
  assert.equal(providerForModel('openai/gpt-5'), 'openai');
  assert.equal(providerForModel('anthropic/claude-sonnet'), 'openai');
  const gateway = { url: 'http://127.0.0.1:3425', v1: 'http://127.0.0.1:3425/v1', key: 'magpie-agent-hozo-gw-key-123' };
  const model = { id: 'deepseek/deepseek-flash', name: 'DeepSeek Flash' };
  const keys = connect({ gateway, model, models: [model], agent: { id: agent.id, config: agent.config } });
  assert.equal('model.name' in keys, false, 'Magpie manages the model.name key via agent.model; connect must not duplicate it');
  assert.equal(keys['model.provider'], 'deepseek');
  assert.equal(keys['model.baseURL'], gateway.v1);
  assert.equal(keys['model.apiKey'], gateway.key);
  for (const stage of ['judge', 'prepare']) {
    assert.equal(keys['attention.' + stage + '.provider'], 'deepseek');
    assert.equal(keys['attention.' + stage + '.name'], model.id);
    assert.equal(keys['attention.' + stage + '.baseURL'], gateway.v1);
    assert.equal(keys['attention.' + stage + '.apiKey'], gateway.key);
  }
  for (const [k, v] of Object.entries(keys)) { assert.equal(k.startsWith('model.') || k.startsWith('attention.judge.') || k.startsWith('attention.prepare.'), true, k); assert.equal(typeof v, 'string'); }
  assert.equal(JSON.stringify(keys).includes('sk-'), false, 'no real provider key is written');
  const other = connect({ gateway, model: { id: 'openai/gpt-5' } });
  assert.equal(other['model.provider'], 'openai');
  assert.equal(other['attention.judge.provider'], 'openai');
  assert.equal(other['attention.prepare.name'], 'openai/gpt-5');
  assert.throws(() => connect({ gateway: { ...gateway, v1: '' }, model }), /gateway v1 URL/);
  assert.throws(() => connect({ gateway: { ...gateway, key: '' }, model }), /gateway key/);
  assert.throws(() => connect({ gateway, model: { id: '' } }), /model id/);
});

test('Hozo config schema accepts the Magpie-written key paths and both stages resolve to the selected Magpie model; restoring the original config restores the original model', async () => {
  // @ts-expect-error plain JS plugin
  const { connect }: any = await import('../../../integrations/magpie-hozo-agent/agent.js');
  const gateway = { url: 'http://127.0.0.1:3425', v1: 'http://127.0.0.1:3425/v1', key: 'magpie-agent-hozo-gw-key-123' };
  const original = {
    version: '1.0',
    model: { provider: 'openai', name: 'my-old-model', baseURL: 'https://old.example/v1', apiKey: 'dpapi:OLD-CIPHER' },
    attention: { judge: { provider: 'openai', name: 'my-old-judge', baseURL: 'https://old.example/v1', apiKey: 'dpapi:OLD-CIPHER' }, prepare: { provider: 'openai', name: 'my-old-prepare', baseURL: 'https://old.example/v1', apiKey: 'dpapi:OLD-CIPHER' } },
  };
  const selectedModel = { id: 'deepseek/deepseek-flash', name: 'DeepSeek Flash' };
  const keys = connect({ gateway, model: selectedModel });
  const applied = structuredClone(original);
  // Magpie writes the model key itself (agent.model = model.name), then connect's key paths.
  setPath(applied, 'model.name', selectedModel.id);
  for (const [k, v] of Object.entries(keys)) setPath(applied, k, v);
  const parsed = HozoConfigSchema.parse(applied);
  for (const stage of ['judge', 'prepare'] as const) {
    const resolved = resolveAttentionStageConfig(parsed, stage);
    assert.equal(resolved.provider, 'deepseek', stage + ' provider');
    assert.equal(resolved.name, selectedModel.id, stage + ' model id');
    assert.equal(resolved.baseURL, gateway.v1, stage + ' baseURL');
    assert.equal(resolved.apiKey, gateway.key, stage + ' uses Magpie gateway key');
  }
  assert.equal(JSON.stringify(parsed).includes('dpapi:OLD-CIPHER'), false, 'connected config no longer uses the old DPAPI key');
  // Disconnect: Magpie restores each original key (and removes keys that did not exist). The
  // restored config is the original one, so Hozo resolves the original Judge/Prepare model again.
  const restored = HozoConfigSchema.parse(structuredClone(original));
  for (const stage of ['judge', 'prepare'] as const) {
    const resolved = resolveAttentionStageConfig(restored, stage);
    assert.equal(resolved.name, stage === 'judge' ? 'my-old-judge' : 'my-old-prepare');
    assert.equal(resolved.apiKey, 'dpapi:OLD-CIPHER');
  }
});
