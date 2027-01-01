import fs from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import dotenv from 'dotenv';
import { HozoConfigSchema, type HozoConfig } from './schema.js';

export const CONFIG_FILE = 'hozo.config.json';
const quietConfigLog = process.env.HOZO_TEST_QUIET_CONFIG_LOG === '1';

export type ConfigSourceKind = 'explicit' | 'user' | 'install' | 'cwd';
export interface ConfigSource {
  kind: ConfigSourceKind;
  path: string;
  exists: boolean;
}

function installDirs(env: NodeJS.ProcessEnv): string[] {
  const dirs: string[] = [];
  const explicit = (env.HOZO_INSTALL_DIR ?? '').trim();
  if (explicit) dirs.push(explicit);
  // Packaged daemon: process.execPath is Hozo.exe; its resources/app is the daemon cwd.
  if (basename(process.execPath).toLowerCase() === 'hozo.exe') {
    const exeDir = dirname(process.execPath);
    if (!dirs.includes(exeDir)) dirs.push(exeDir);
    const appDir = join(exeDir, 'resources', 'app');
    if (!dirs.includes(appDir)) dirs.push(appDir);
  }
  return dirs;
}

function homeDir(env: NodeJS.ProcessEnv): string {
  return (env.HOZO_HOME ?? '').trim() || join(homedir(), '.hozo');
}

/** Configuration candidates in precedence order (highest first). */
export function configSourceCandidates(env: NodeJS.ProcessEnv = process.env, cwd: string = process.cwd()): ConfigSource[] {
  const out: ConfigSource[] = [];
  const push = (kind: ConfigSourceKind, file: string) => {
    if (!file) return;
    const path = resolve(file);
    if (out.some(source => source.path === path)) return;
    out.push({ kind, path, exists: fs.existsSync(path) });
  };
  if ((env.HOZO_CONFIG ?? '').trim()) push('explicit', env.HOZO_CONFIG as string);
  push('user', join(homeDir(env), CONFIG_FILE));
  for (const dir of installDirs(env)) push('install', join(dir, CONFIG_FILE));
  push('cwd', join(cwd, CONFIG_FILE));
  return out;
}

/** Explicit HOZO_CONFIG pins the config even if missing (a typo must not silently load another config). Otherwise the first existing candidate wins. */
export function defaultConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  const candidates = configSourceCandidates(env);
  const explicit = candidates.find(source => source.kind === 'explicit');
  if (explicit) return explicit.path;
  const found = candidates.find(source => source.exists);
  return found?.path ?? candidates[0]?.path ?? CONFIG_FILE;
}

/** The config source actually selected by defaultConfigPath, for diagnostics; null when no candidate exists. */
export function resolvedConfigSource(env: NodeJS.ProcessEnv = process.env): ConfigSource | null {
  const candidates = configSourceCandidates(env);
  const explicit = candidates.find(source => source.kind === 'explicit');
  if (explicit) return explicit;
  return candidates.find(source => source.exists) ?? null;
}

export const USER_ENV_TEMPLATE = [
  '# Hozo user environment template (created by Hozo setup; fill values locally, never commit).',
  '# This file is loaded before install-directory/cwd .env fallbacks; explicit process env still wins.',
      '# Fill the real API key here (or use Hozo Settings -> Model, which stores it platform-protected in hozo.config.json: Windows DPAPI or macOS Keychain).',
  '',
  'DEEPSEEK_API_KEY=',
  '',
  '# Optional other providers (leave blank unless used):',
  '# OPENAI_API_KEY=',
  '# DASHSCOPE_API_KEY=',
  '# QWEN3.7_TEXT_EMBEDDING_API_KEY=',
  '',
].join(String.fromCharCode(10));

export interface EnvSource { kind: ConfigSourceKind | 'explicit-env-file'; path: string; exists: boolean; loaded: boolean; }

/**
 * Load .env files in explicit precedence order: process env already set wins (dotenv never overrides),
 * then explicit HOZO_ENV_FILE, user home (HOZO_HOME or ~/.hozo), install/exe dirs, and cwd fallback.
 * Returns the scanned sources for diagnostics (no values).
 */
export function envSourceCandidates(env: NodeJS.ProcessEnv = process.env, cwd: string = process.cwd()): Array<{ kind: EnvSource['kind']; path: string; exists: boolean }> {
  const candidates: Array<{ kind: EnvSource['kind']; path: string }> = [];
  const push = (kind: EnvSource['kind'], file: string) => {
    if (!file) return;
    const path = resolve(file);
    if (candidates.some(candidate => candidate.path === path)) return;
    candidates.push({ kind, path });
  };
  if ((env.HOZO_ENV_FILE ?? '').trim()) push('explicit-env-file', env.HOZO_ENV_FILE as string);
  push('user', join(homeDir(env), '.env'));
  for (const dir of installDirs(env)) push('install', join(dir, '.env'));
  push('cwd', join(cwd, '.env'));
  return candidates.map(candidate => ({ ...candidate, exists: fs.existsSync(candidate.path) }));
}

export function loadEnvFiles(env: NodeJS.ProcessEnv = process.env, cwd: string = process.cwd()): EnvSource[] {
  // A blank assignment in a higher-precedence file (for example the scaffolded user .env template)
  // must not claim a key and mask a real value in an install/cwd fallback. Process env present before
  // loading always wins, even if explicitly blank.
  const processKeys = new Set(Object.keys(process.env));
  const candidates = envSourceCandidates(env, cwd);
  const explicit = candidates.find(candidate => candidate.kind === 'explicit-env-file');
  // An explicit HOZO_ENV_FILE pins the file (even if missing) so ambient cwd/user files cannot leak into a controlled run.
  const selected = explicit ? new Set([explicit.path]) : new Set(candidates.map(candidate => candidate.path));
  return candidates.map(candidate => {
    let loaded = false;
    if (selected.has(candidate.path) && candidate.exists) {
      try {
        const parsed = dotenv.parse(fs.readFileSync(candidate.path, 'utf8'));
        for (const [key, value] of Object.entries(parsed)) {
          if (processKeys.has(key)) continue;
          if (value === '') continue;
          if (process.env[key] === undefined || process.env[key] === '') process.env[key] = value;
        }
        loaded = true;
      } catch {
        loaded = false;
      }
    }
    return { ...candidate, loaded };
  });
}

/** Create an empty, non-secret user .env template once; never overwrite an existing file. */
export function ensureUserEnvTemplate(env: NodeJS.ProcessEnv = process.env): string | null {
  const file = join(homeDir(env), '.env');
  try {
    if (fs.existsSync(file)) return null;
    fs.mkdirSync(dirname(file), { recursive: true });
    fs.writeFileSync(file, USER_ENV_TEMPLATE, { encoding: 'utf8', flag: 'wx' });
    return file;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') return null;
    return null;
  }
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
    if (!quietConfigLog) {
      console.log(`  未找到 ${file}，使用默认配置`);
      console.log('  运行 pnpm run init 生成配置文件\n');
    }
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

  if (!quietConfigLog) console.log(`  ✓ 已加载 ${file}`);
  return result.data;
}
