#!/usr/bin/env node
/**
 * Cross-platform CLI + local HTTP UI first-run smoke (used by Windows/Linux/macOS CI).
 *
 * - runs the real CLI (`tsx src/attention/cli.ts start --no-open --port 0 --ui-port 0`)
 * - uses only HOZO_HOME / HOZO_ATTENTION_DIR / HOZO_CONFIG in a temp directory (never live data)
 * - resolves the model key from DEEPSEEK_API_KEY (env key; no DPAPI needed)
 * - checks /api/status readiness and the UI HTML, then stops with SIGTERM on POSIX (graceful close)
 * - verifies the daemon process is gone and no temp leftovers remain
 * - no PowerShell / platform shell scripts are involved
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const temp = mkdtempSync(join(tmpdir(), 'hozo-first-run-smoke-'));
const homeDir = join(temp, 'hozo-home');
const attentionDir = join(temp, 'attention');
const configPath = join(temp, 'hozo.config.json');
mkdirSync(homeDir, { recursive: true });
writeFileSync(configPath, JSON.stringify({
  model: { provider: 'deepseek', name: 'deepseek-chat', apiKey: '${DEEPSEEK_API_KEY}', baseURL: 'http://127.0.0.1:9' },
}, null, 2));
const realHook = join(process.env.USERPROFILE || process.env.HOME || tmpdir(), '.hozo', 'hook.json');
const realHookBefore = existsSync(realHook) ? statSync(realHook).mtimeMs : null;
const env = { ...process.env };
for (const key of ['HOZO_FRAME', 'HOZO_LEDGER', 'HOZO_POLICIES', 'HOZO_DOMAIN', 'HOZO_TEST_REAL_ENV', 'HOZO_TEST_ISOLATED_ROOT']) delete env[key];
Object.assign(env, {
  HOZO_HOME: homeDir,
  HOZO_ATTENTION_DIR: attentionDir,
  HOZO_CONFIG: configPath,
  HOZO_ENV_FILE: join(temp, 'absent.env'),
  HOZO_UI_PORT: '0',
  HOZO_HOOK_PORT: '0',
  DEEPSEEK_API_KEY: 'sk-smoke-test-not-real',
  CLAUDE_CONFIG_DIR: join(temp, 'claude-config'),
  DSH_HOME: join(temp, 'dsh-home'),
  CODEX_HOME: join(temp, 'codex-home'),
});

let child;
let exited = false;
let exitInfo = '';
const cleanupTemp = async () => {
  for (let i = 0; i < 40; i += 1) {
    try { rmSync(temp, { recursive: true, force: true }); return; } catch { await delay(150); }
  }
};
try {
  child = spawn(process.execPath, ['--import', 'tsx', 'src/attention/cli.ts', 'start', '--no-open', '--port', '0', '--ui-port', '0'], {
    cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const pid = child.pid;
  if (!pid) throw new Error('CLI child pid missing');
  child.on('exit', (code, signal) => { exited = true; exitInfo = 'exit=' + String(code) + ' signal=' + String(signal); });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (d) => { stdout += String(d); });
  child.stderr.on('data', (d) => { stderr += String(d); });
  const deadline = Date.now() + 60_000;
  let url;
  while (Date.now() < deadline) {
    const m = /hozo:\s*(http:\/\/[^\s]+)/.exec(stdout);
    if (m) { url = m[1].replace(/\/$/, '') + '/'; break; }
    if (exited) throw new Error('CLI exited before printing UI URL: ' + exitInfo + '\nstdout=' + stdout.slice(-800) + '\nstderr=' + stderr.slice(-800));
    await delay(100);
  }
  if (!url) throw new Error('timeout waiting for CLI UI URL\nstdout=' + stdout.slice(-800) + '\nstderr=' + stderr.slice(-800));
  const html = await (await fetch(url)).text();
  if (!/<meta name="hozo-token"/.test(html) || !/Hozo/.test(html)) throw new Error('UI HTML did not look like Hozo');
  const tokenMatch = /<meta name="hozo-token" content="([^"]+)">/.exec(html);
  if (!tokenMatch) throw new Error('UI HTML did not embed the local token meta');
  const token = tokenMatch[1];
  const getStatus = async () => {
    const r = await fetch(url + 'api/status');
    if (!r.ok) throw new Error('GET /api/status failed: HTTP ' + r.status);
    return r.json();
  };
  let status = await getStatus();
  const readiness0 = status.modelReadiness || {};
  const judgeReady = readiness0.judge?.ready === true && readiness0.judge?.key === true;
  const prepareReady = readiness0.prepare?.ready === true && readiness0.prepare?.key === true;
  if (!judgeReady || !prepareReady) {
    throw new Error('judge/prepare are not ready from DEEPSEEK_API_KEY env key: ' + JSON.stringify(readiness0).slice(0, 600));
  }
  // First-run step 2: save the general Frame through the same authenticated UI API the page uses;
  // readiness is gated on a defined Frame (a fresh HOZO_HOME starts with the bootstrap Frame).
  const initRes = await fetch(url + 'api/frame/init', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-hozo-token': token },
    body: JSON.stringify({ preset: 'general' }),
  });
  if (!initRes.ok) throw new Error('POST /api/frame/init (general preset) failed: HTTP ' + initRes.status + ' ' + (await initRes.text()).slice(0, 300));
  status = await getStatus();
  const readiness = status.modelReadiness || {};
  if (readiness.ready !== true) throw new Error('model/A_attn readiness not true after saving general frame: ' + JSON.stringify(readiness).slice(0, 600));
  if (!status.frame || typeof status.frame !== 'object') throw new Error('/api/status missing frame');
  const heartbeatPath = join(attentionDir, 'workspace', 'state', 'daemon.json');
  const runningBefore = JSON.parse(readFileSync(heartbeatPath, 'utf8')).running;
  if (runningBefore !== true) throw new Error('daemon heartbeat did not report running=true');
  // Graceful stop on POSIX (Mac CI). Windows cannot deliver SIGTERM to a Node child reliably;
  // there we validate process termination only and CI is not the Mac acceptance target.
  if (process.platform === 'win32') child.kill();
  else child.kill('SIGTERM');
  const stopDeadline = Date.now() + 15_000;
  while (!exited && Date.now() < stopDeadline) await delay(100);
  if (!exited) { try { child.kill('SIGKILL'); } catch {} throw new Error('CLI did not exit after stop signal'); }
  await delay(250);
  let alive = false;
  try { process.kill(pid, 0); alive = true; } catch { alive = false; }
  if (alive) throw new Error('CLI daemon process still alive after exit wait');
  if (process.platform !== 'win32') {
    const hbAfter = JSON.parse(readFileSync(heartbeatPath, 'utf8'));
    if (hbAfter.running !== false) throw new Error('graceful stop did not write running=false heartbeat: ' + JSON.stringify(hbAfter).slice(0, 300));
  }
  const realHookAfter = existsSync(realHook) ? statSync(realHook).mtimeMs : null;
  if (realHookBefore !== realHookAfter) throw new Error('smoke touched the real user ~/.hozo/hook.json');
  if (process.env.HOZO_SMOKE_KEEP !== '1') await cleanupTemp();
  console.log('FIRST_RUN_SMOKE_OK platform=' + process.platform + ' arch=' + process.arch + ' ui=' + url + ' modelReadiness=ready graceful=' + (process.platform !== 'win32'));
  process.exit(0);
} catch (error) {
  try { if (child && !exited) { if (process.platform === 'win32') child.kill(); else child.kill('SIGTERM'); await delay(400); if (!exited) child.kill('SIGKILL'); } } catch {}
  try { await cleanupTemp(); } catch {}
  console.error('FIRST_RUN_SMOKE_FAILED: ' + (error && error.stack ? error.stack : String(error)));
  process.exit(1);
}
