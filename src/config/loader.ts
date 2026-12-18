import fs from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { HozoConfigSchema, type HozoConfig } from './schema.js';

export const CONFIG_FILE = 'hozo.config.json';

export function defaultConfigPath(): string {
  if (process.env.HOZO_CONFIG) return process.env.HOZO_CONFIG;
  if (fs.existsSync(CONFIG_FILE)) return CONFIG_FILE;
  const home = join(process.env.HOZO_HOME ?? join(homedir(), '.hozo'), CONFIG_FILE);
  if (fs.existsSync(home)) return home;
  return CONFIG_FILE;
}

const ENV_VAR_RE = /\$\{([A-Z_][A-Z0-9_]*)\}/g;

function substituteEnvVars(obj: unknown): unknown {
  if (typeof obj === 'string') {
    return obj.replace(ENV_VAR_RE, (match, name) => {
      const val = process.env[name];
      if (val === undefined) {
        console.warn(`  ⚠ 环境变量 ${name} 未设置，保留原值`);
        return match;
      }
      return val;
    });
  }
  if (Array.isArray(obj)) return obj.map(substituteEnvVars);
  if (obj !== null && typeof obj === 'object') {
    const result: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(obj as Record<string, unknown>)) {
      result[key] = substituteEnvVars(value);
    }
    return result;
  }
  return obj;
}

export function loadConfig(path?: string): HozoConfig {
  const file = path ?? defaultConfigPath();
  if (!fs.existsSync(file)) {
    console.log(`  未找到 ${file}，使用默认配置`);
    console.log('  运行 pnpm run init 生成配置文件\n');
    return HozoConfigSchema.parse({});
  }

  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf-8'));
  } catch (err) {
    console.error(`  ✗ 解析 ${file} 失败: ${(err as Error).message}`);
    process.exit(1);
  }

  const substituted = substituteEnvVars(raw);

  const result = HozoConfigSchema.safeParse(substituted);
  if (!result.success) {
    console.error('  ✗ 配置文件校验失败:');
    for (const issue of result.error.issues) {
      console.error(`    ${issue.path.join('.')}: ${issue.message}`);
    }
    process.exit(1);
  }

  console.log(`  ✓ 已加载 ${file}`);
  return result.data;
}