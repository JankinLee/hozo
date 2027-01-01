#!/usr/bin/env node
/**
 * macOS packaged-Electron smoke (used by macos-15 arm64 CI).
 * Launches Hozo.app/Contents/MacOS/Hozo --smoke with an isolated HOME and Hozo data directory,
 * waits for the real Electron window to load and capture a screenshot, then verifies the
 * daemon stopped and the user's real ~/.hozo/hook.json was untouched. It does not replace
 * a real-Mac interactive GUI/CUA acceptance run.
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
if (process.platform !== 'darwin') throw new Error('electron-mac-smoke requires macOS');

function findApp(dir) {
  if (!existsSync(dir)) return null;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const full = join(dir, entry.name);
    if (entry.name === 'Hozo.app') return full;
    const nested = findApp(full);
    if (nested) return nested;
  }
  return null;
}
const explicitApp = process.argv.slice(2).find((arg) => !arg.startsWith('-'));
const appPath = explicitApp || findApp(join(root, 'release', 'mac-alpha'));
if (!appPath) throw new Error('Hozo.app not found under release/mac-alpha (run pnpm package:mac-alpha first)');
const executable = join(appPath, 'Contents', 'MacOS', 'Hozo');
if (!existsSync(executable)) throw new Error('app executable missing: ' + executable);
const info = join(appPath, 'Contents', 'Info.plist');
if (!existsSync(info)) throw new Error('Info.plist missing: ' + info);

const temp = mkdtempSync(join(tmpdir(), 'hozo-electron-mac-smoke-'));
const homeDir = join(temp, 'home');
const attentionDir = join(temp, 'attention');
mkdirSync(homeDir, { recursive: true });
const configPath = join(temp, 'hozo.config.json');
writeFileSync(configPath, JSON.stringify({
  model: { provider: 'deepseek', name: 'deepseek-chat', apiKey: '${DEEPSEEK_API_KEY}', baseURL: 'http://127.0.0.1:9' },
}, null, 2) + '\n', 'utf8');
const realHook = join(homedir(), '.hozo', 'hook.json');
const realHookBefore = existsSync(realHook) ? statSync(realHook).mtimeMs : null;
const env = { ...process.env };
for (const key of ['ELECTRON_RUN_AS_NODE', 'HOZO_FRAME', 'HOZO_LEDGER', 'HOZO_POLICIES', 'HOZO_DOMAIN', 'HOZO_SMOKE', 'HOZO_ACCEPTANCE', 'HOZO_TEST_REAL_ENV', 'HOZO_TEST_ISOLATED_ROOT']) delete env[key];
Object.assign(env, {
  HOME: homeDir,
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
let stdout = '';
let stderr = '';
const cleanupTemp = async () => {
  for (let i = 0; i < 40; i += 1) {
    try { rmSync(temp, { recursive: true, force: true }); return true; } catch { await delay(150); }
  }
  return false;
};
try {
  child = spawn(executable, ['--smoke'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  child.on('exit', (code, signal) => { exited = true; exitInfo = 'exit=' + String(code) + ' signal=' + String(signal); });
  child.stdout.on('data', (d) => { stdout += String(d); });
  child.stderr.on('data', (d) => { stderr += String(d); });
  const deadline = Date.now() + 120_000;
  while (!exited && Date.now() < deadline) await delay(100);
  if (!exited) { try { child.kill('SIGKILL'); } catch {} throw new Error('Electron smoke timed out after 120s'); }
  if (child.exitCode !== 0) throw new Error('Electron smoke exited non-zero: ' + exitInfo + '\nstdout=' + stdout.slice(-1200) + '\nstderr=' + stderr.slice(-2000));
  const stateDir = join(attentionDir, 'workspace', 'state');
  const screenshotPath = join(attentionDir, 'workspace', 'app-smoke.png');
  if (!existsSync(screenshotPath)) throw new Error('smoke screenshot missing: ' + screenshotPath + '\nlog tail:\n' + readFileSafe(join(stateDir, 'app-main.log')));
  const png = readFileSync(screenshotPath);
  if (png.length < 5000 || png.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') throw new Error('smoke screenshot is not a valid PNG: ' + png.length + ' bytes');
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  if (width < 900 || height < 600) throw new Error('smoke screenshot unexpectedly small: ' + width + 'x' + height);
  const logText = readFileSync(join(stateDir, 'app-main.log'), 'utf8');
  for (const bad of ['smoke capture failed', 'ready error', 'uncaught', 'unhandledRejection']) {
    if (logText.includes(bad)) throw new Error('app log contains ' + bad + ':\n' + logText.slice(-3000));
  }
  if (!logText.includes('smoke screenshot')) throw new Error('app log did not record a smoke screenshot:\n' + logText.slice(-3000));
  if (!/daemon entry bundle/.test(logText)) throw new Error('packaged app did not start the bundled daemon:\n' + logText.slice(-3000));
  const heartbeatPath = join(stateDir, 'daemon.json');
  let heartbeat = null;
  const stopDeadline = Date.now() + 15_000;
  while (Date.now() < stopDeadline) {
    try { heartbeat = JSON.parse(readFileSync(heartbeatPath, 'utf8')); } catch { heartbeat = null; }
    if (heartbeat && heartbeat.running === false) break;
    await delay(150);
  }
  if (!heartbeat || heartbeat.running !== false) throw new Error('daemon did not write running=false after Electron quit: ' + JSON.stringify(heartbeat));
  const daemonPid = Number(heartbeat.pid);
  if (Number.isInteger(daemonPid) && daemonPid > 0) {
    const pidDeadline = Date.now() + 10_000;
    let alive = true;
    while (Date.now() < pidDeadline) {
      try { process.kill(daemonPid, 0); alive = true; } catch { alive = false; }
      if (!alive) break;
      await delay(150);
    }
    if (alive) throw new Error('daemon pid still alive after Electron quit: ' + daemonPid);
  }
  const realHookAfter = existsSync(realHook) ? statSync(realHook).mtimeMs : null;
  if (realHookBefore !== realHookAfter) throw new Error('smoke touched the real user ~/.hozo/hook.json');
  console.log('ELECTRON_MAC_SMOKE_OK app=' + appPath + ' arch=' + process.arch + ' screenshot=' + screenshotPath + ' size=' + width + 'x' + height + ' daemonStopped=true signing=ad-hoc');
  console.log('app log tail:\n' + logText.split('\n').slice(-8).join('\n'));
  if (process.env.HOZO_SMOKE_KEEP !== '1') {
    const cleaned = await cleanupTemp();
    if (!cleaned) throw new Error('could not remove temp directory: ' + temp);
  }
  process.exit(0);
} catch (error) {
  try { if (child && !exited) { child.kill('SIGKILL'); await delay(400); } } catch {}
  if (process.env.HOZO_SMOKE_KEEP === '1') console.error('kept temp dir: ' + temp);
  else { try { await cleanupTemp(); } catch {} }
  console.error('ELECTRON_MAC_SMOKE_FAILED: ' + (error && error.stack ? error.stack : String(error)));
  process.exit(1);
}

function readFileSafe(path) {
  try { return readFileSync(path, 'utf8'); } catch { return '(missing)'; }
}
