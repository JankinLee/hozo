import { createInterface } from 'node:readline';
import fs from 'node:fs';
import { CONFIG_FILE } from './loader.js';

export async function runInit() {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const ask = (q: string): Promise<string> =>
    new Promise((resolve) => {
      console.log(q);
      rl.question('  > ', resolve);
    });

  console.log('\n  Hozo 初始化向导\n');

  if (fs.existsSync(CONFIG_FILE)) {
    const overwrite = await ask(`  ${CONFIG_FILE} 已存在，覆盖? (y/N): `);
    if (overwrite.toLowerCase() !== 'y') {
      console.log('  已取消\n');
      rl.close();
      return;
    }
  }

  console.log('  选择模型:\n');
  console.log('    1. deepseek-flash     (默认，快/便宜，1M 上下文)');
  console.log('    2. deepseek-v4-pro   (更强推理)');
  console.log('    3. qwen-plus-latest  (DashScope，均衡)');
  console.log('    4. qwen-max-latest   (DashScope，最强)\n');

  const presets: Record<string, { provider: string; name: string; baseURL: string; keyEnv: string }> = {
    '1': { provider: 'deepseek', name: 'deepseek-flash', baseURL: 'https://api.deepseek.com', keyEnv: 'DEEPSEEK_API_KEY' },
    '2': { provider: 'deepseek', name: 'deepseek-v4-pro', baseURL: 'https://api.deepseek.com', keyEnv: 'DEEPSEEK_API_KEY' },
    '3': { provider: 'dashscope', name: 'qwen-plus-latest', baseURL: 'https://dashscope.aliyuncs.com/compatible-mode/v1', keyEnv: 'DASHSCOPE_API_KEY' },
    '4': { provider: 'dashscope', name: 'qwen-max-latest', baseURL: 'https://dashscope.aliyuncs.com/compatible-mode/v1', keyEnv: 'DASHSCOPE_API_KEY' },
  };
  const modelChoice = (await ask('  模型 [1]: ')) || '1';
  const preset = presets[modelChoice] || presets['1'];

  const apiKey = await ask(`\n  ${preset.provider === 'deepseek' ? 'DeepSeek' : 'DashScope'} API Key (留空则从环境变量 ${preset.keyEnv} 读取): `);

  const enableFeishu = (await ask('\n  启用飞书 Channel? (y/N): ')).toLowerCase() === 'y';
  let feishuAppId = '';
  let feishuAppSecret = '';
  if (enableFeishu) {
    feishuAppId = await ask('  飞书 App ID: ');
    feishuAppSecret = await ask('  飞书 App Secret: ');
  }

  const concurrentStr = await ask('\n  子 Agent 最大并发数 [3]: ');
  const maxConcurrent = parseInt(concurrentStr) || 3;

  const config = {
    version: '1.0',
    model: {
      provider: preset.provider,
      name: preset.name,
      baseURL: preset.baseURL,
      apiKey: `\${${preset.keyEnv}}`,
      thinking: true,
      reasoningEffort: 'high',
      contextWindow: 1_000_000,
    },
    plugins: [{ name: 'supabase', enabled: false, config: {} }],
    channels: {
      feishu: {
        enabled: enableFeishu,
        appId: '${FEISHU_APP_ID}',
        appSecret: '${FEISHU_APP_SECRET}',
        port: 3000,
      },
    },
    agents: { maxSpawnDepth: 1, maxConcurrent, defaultTimeout: 60000 },
    security: { defaultRole: 'owner', auditLog: true, bashTimestamp: true },
    memory: { dataDir: '.' },
    rag: { enabled: true, docsDir: 'docs' },
    cron: { enabled: true, dataDir: '.' },
    session: { id: 'default' },
    usage: { trackingFile: '.usage/today.jsonl' },
  };

  fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2) + '\n');
  console.log(`\n  ✓ ${CONFIG_FILE} 已生成`);

  const envUpdates: Record<string, string> = {};
  if (apiKey) envUpdates[preset.keyEnv] = apiKey;
  if (enableFeishu && feishuAppId) {
    envUpdates.FEISHU_APP_ID = feishuAppId;
    envUpdates.FEISHU_APP_SECRET = feishuAppSecret;
  }
  if (Object.keys(envUpdates).length > 0) {
    upsertEnv(envUpdates);
    console.log('  ✓ .env 已更新（保留其他变量）');
  }

  console.log('\n  启动 Hozo: pnpm start 或 pnpm app（旧 REPL 仅显式 pnpm start:legacy）\n');
  rl.close();
}

function upsertEnv(updates: Record<string, string>): void {
  const path = '.env';
  const lines = fs.existsSync(path) ? fs.readFileSync(path, 'utf-8').split(/\r?\n/) : [];
  const seen = new Set<string>();
  const out = lines.map(line => {
    const match = line.match(/^([A-Z0-9_]+)=/);
    if (!match) return line;
    const key = match[1];
    if (updates[key] !== undefined) {
      seen.add(key);
      return `${key}=${updates[key]}`;
    }
    return line;
  });

  for (const [key, value] of Object.entries(updates)) {
    if (!seen.has(key)) out.push(`${key}=${value}`);
  }
  while (out.length > 0 && out[out.length - 1] === '') out.pop();
  fs.writeFileSync(path, out.join('\n') + '\n');
}