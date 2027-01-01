import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { configSourceCandidates, defaultConfigPath, ensureUserEnvTemplate, envSourceCandidates, loadEnvFiles, resolvedConfigSource } from './loader.js';

function envFor(dir: string): NodeJS.ProcessEnv {
  return { HOZO_HOME: join(dir, 'home') } as NodeJS.ProcessEnv;
}

test('config discovery: explicit HOZO_CONFIG > user home > install/exe dir > cwd', () => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'hozo-config-precedence-'));
  const home = join(dir, 'home'); const install = join(dir, 'install'); const cwd = join(dir, 'cwd');
  mkdirSync(home, { recursive: true }); mkdirSync(install, { recursive: true }); mkdirSync(cwd, { recursive: true });
  const explicit = join(dir, 'explicit.json');
  const env = { HOZO_HOME: home, HOZO_INSTALL_DIR: install, HOZO_CONFIG: explicit } as NodeJS.ProcessEnv;
  const candidates = configSourceCandidates(env, cwd);
  assert.deepEqual(candidates.map(c => c.kind), ['explicit', 'user', 'install', 'cwd']);
  const prevCwd = process.cwd();
  try {
    process.chdir(cwd);
    writeFileSync(join(cwd, 'hozo.config.json'), '{}');
    assert.equal(defaultConfigPath({ ...env, HOZO_CONFIG: undefined } as NodeJS.ProcessEnv), join(cwd, 'hozo.config.json'), 'cwd fallback when no higher file exists');
    writeFileSync(join(install, 'hozo.config.json'), '{}');
    assert.equal(defaultConfigPath({ ...env, HOZO_CONFIG: undefined } as NodeJS.ProcessEnv), join(install, 'hozo.config.json'), 'install dir beats cwd');
    writeFileSync(join(home, 'hozo.config.json'), '{}');
    assert.equal(defaultConfigPath({ ...env, HOZO_CONFIG: undefined } as NodeJS.ProcessEnv), join(home, 'hozo.config.json'), 'user home beats install dir');
    writeFileSync(explicit, '{}');
    assert.equal(defaultConfigPath(env), explicit, 'explicit HOZO_CONFIG wins');
    assert.equal(resolvedConfigSource(env)?.kind, 'explicit');
    assert.equal(resolvedConfigSource({ HOZO_HOME: home } as NodeJS.ProcessEnv)?.kind, 'user');
  } finally { process.chdir(prevCwd); }
});

test('explicit HOZO_CONFIG pins the path: a missing explicit file does not silently fall back to user/install/cwd config', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-config-explicit-missing-'));
  const home = join(dir, 'home'); const install = join(dir, 'install'); const cwd = join(dir, 'cwd');
  for (const d of [home, install, cwd]) mkdirSync(d, { recursive: true });
  writeFileSync(join(home, 'hozo.config.json'), '{}');
  writeFileSync(join(install, 'hozo.config.json'), '{}');
  writeFileSync(join(cwd, 'hozo.config.json'), '{}');
  const missing = join(dir, 'missing.json');
  const env = { HOZO_HOME: home, HOZO_INSTALL_DIR: install, HOZO_CONFIG: missing } as NodeJS.ProcessEnv;
  const prevCwd = process.cwd();
  try {
    process.chdir(cwd);
    assert.equal(defaultConfigPath(env), missing, 'explicit pointer stays authoritative');
    assert.deepEqual(resolvedConfigSource(env), { kind: 'explicit', path: missing, exists: false }, 'diagnostics show the missing explicit source, not a lower fallback');
  } finally { process.chdir(prevCwd); }
});

test('env-file discovery precedence: explicit env file > user home > install > cwd; process env always wins', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-env-precedence-'));
  const home = join(dir, 'home'); const install = join(dir, 'install'); const cwd = join(dir, 'cwd');
  mkdirSync(home, { recursive: true }); mkdirSync(install, { recursive: true }); mkdirSync(cwd, { recursive: true });
  writeFileSync(join(home, '.env'), 'HOZO_TEST_PRECEDENCE=home\n');
  writeFileSync(join(install, '.env'), 'HOZO_TEST_PRECEDENCE=install\n');
  writeFileSync(join(cwd, '.env'), 'HOZO_TEST_PRECEDENCE=cwd\n');
  const explicitEnv = join(dir, 'explicit.env');
  writeFileSync(explicitEnv, 'HOZO_TEST_PRECEDENCE=explicit-file\n');
  const env = { HOZO_HOME: home, HOZO_INSTALL_DIR: install } as NodeJS.ProcessEnv;
  const before = process.env.HOZO_TEST_PRECEDENCE;
  try {
    delete process.env.HOZO_TEST_PRECEDENCE;
    const sources = envSourceCandidates(env, cwd);
    assert.deepEqual(sources.map(s => s.kind), ['user', 'install', 'cwd']);
    assert.equal(sources.every(s => s.exists), true);
    loadEnvFiles(env, cwd);
    assert.equal(process.env.HOZO_TEST_PRECEDENCE, 'home', 'user home .env is primary');
    process.env.HOZO_TEST_PRECEDENCE = 'explicit-process-env';
    loadEnvFiles({ ...env, HOZO_ENV_FILE: explicitEnv } as NodeJS.ProcessEnv, cwd);
    assert.equal(process.env.HOZO_TEST_PRECEDENCE, 'explicit-process-env', 'explicit process env is never overridden');
    delete process.env.HOZO_TEST_PRECEDENCE;
    loadEnvFiles({ ...env, HOZO_ENV_FILE: explicitEnv } as NodeJS.ProcessEnv, cwd);
    assert.equal(process.env.HOZO_TEST_PRECEDENCE, 'explicit-file', 'HOZO_ENV_FILE wins over home/install/cwd');
    delete process.env.HOZO_TEST_PRECEDENCE;
    loadEnvFiles({ ...env, HOZO_ENV_FILE: join(dir, 'missing.env') } as NodeJS.ProcessEnv, cwd);
    assert.equal(process.env.HOZO_TEST_PRECEDENCE, undefined, 'an explicit HOZO_ENV_FILE pins discovery even when it is missing');
  } finally {
    if (before === undefined) delete process.env.HOZO_TEST_PRECEDENCE; else process.env.HOZO_TEST_PRECEDENCE = before;
  }
});

test('user-home config survives an install-directory rebuild; install is only a fallback', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-config-update-'));
  const home = join(dir, 'home'); const install = join(dir, 'install'); const cwd = join(dir, 'cwd');
  for (const d of [home, install, cwd]) mkdirSync(d, { recursive: true });
  writeFileSync(join(home, 'hozo.config.json'), '{"marker":"user"}');
  writeFileSync(join(install, 'hozo.config.json'), '{"marker":"install"}');
  writeFileSync(join(cwd, 'hozo.config.json'), '{"marker":"cwd"}');
  const env = { HOZO_HOME: home, HOZO_INSTALL_DIR: install } as NodeJS.ProcessEnv;
  const prevCwd = process.cwd();
  try {
    process.chdir(cwd);
    assert.equal(resolvedConfigSource(env)?.path, join(home, 'hozo.config.json'), 'user config wins before rebuild');
    rmSync(install, { recursive: true, force: true }); // simulate replacing the program directory on update
    assert.equal(resolvedConfigSource(env)?.kind, 'user', 'user config still resolves after the install dir is removed');
    mkdirSync(install, { recursive: true });
    writeFileSync(join(install, 'hozo.config.json'), '{"marker":"install-new"}');
    assert.equal(resolvedConfigSource(env)?.path, join(home, 'hozo.config.json'), 'a rebuilt fallback cannot override user config');
  } finally { process.chdir(prevCwd); }
});

test('user .env template is scaffolded empty once and never overwrites existing content', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-env-template-'));
  const env = { HOZO_HOME: join(dir, 'home') } as NodeJS.ProcessEnv;
  const file = ensureUserEnvTemplate(env);
  assert.equal(file, join(dir, 'home', '.env'));
  const created = readFileSync(file!, 'utf8');
  assert.match(created, /DEEPSEEK_API_KEY=\n/);
  assert.equal(created.includes('sk-'), false, 'no key value is written');
  writeFileSync(file!, 'DEEPSEEK_API_KEY=keep-me\n');
  assert.equal(ensureUserEnvTemplate(env), null);
  assert.equal(readFileSync(file!, 'utf8'), 'DEEPSEEK_API_KEY=keep-me\n', 'an existing user .env is never overwritten');
});

test('a blank user .env template assignment does not mask a real install fallback key', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-env-blank-fallback-'));
  const home = join(dir, 'home'); const install = join(dir, 'install'); const cwd = join(dir, 'cwd');
  for (const d of [home, install, cwd]) mkdirSync(d, { recursive: true });
  writeFileSync(join(home, '.env'), 'HOZO_TEST_BLANK_KEY=\n');
  writeFileSync(join(install, '.env'), 'HOZO_TEST_BLANK_KEY=install-real\n');
  const env = { HOZO_HOME: home, HOZO_INSTALL_DIR: install } as NodeJS.ProcessEnv;
  const before = process.env.HOZO_TEST_BLANK_KEY;
  try {
    delete process.env.HOZO_TEST_BLANK_KEY;
    loadEnvFiles(env, cwd);
    assert.equal(process.env.HOZO_TEST_BLANK_KEY, 'install-real', 'blank higher-precedence file does not claim the key');
    process.env.HOZO_TEST_BLANK_KEY = '';
    loadEnvFiles(env, cwd);
    assert.equal(process.env.HOZO_TEST_BLANK_KEY, '', 'an explicitly present process env key is preserved even when blank');
  } finally {
    if (before === undefined) delete process.env.HOZO_TEST_BLANK_KEY; else process.env.HOZO_TEST_BLANK_KEY = before;
  }
});
