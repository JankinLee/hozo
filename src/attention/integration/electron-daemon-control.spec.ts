import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { daemonSpawnOptions, terminateDaemon }: any = require('../../../electron/daemon-control.cjs');
const { applicationMenuTemplate, loginItemSettings }: any = require('../../../electron/platform.cjs');

test('Electron daemon control: POSIX spawn detaches for process-group stop; Windows keeps taskkill semantics', () => {
  assert.deepEqual(daemonSpawnOptions('darwin'), { windowsHide: true, detached: true });
  assert.deepEqual(daemonSpawnOptions('linux'), { windowsHide: true, detached: true });
  assert.deepEqual(daemonSpawnOptions('win32'), { windowsHide: true, detached: false });
});

test('Electron daemon control: terminateDaemon issues taskkill on Windows, group SIGTERM on POSIX, and pid fallback on ESRCH', () => {
  let taskkill: string[] = [];
  const fakeChild = { on() {} };
  assert.equal(terminateDaemon(4321, 'win32', (cmd: string, args: string[]) => { taskkill = [cmd, ...args]; return fakeChild; }, () => { throw new Error('kill should not be used on win32'); }), true);
  assert.deepEqual(taskkill, ['taskkill', '/pid', '4321', '/T', '/F']);
  const signals: Array<[number, string]> = [];
  assert.equal(terminateDaemon(4321, 'darwin', () => { throw new Error('spawn should not be used on POSIX'); }, (pid: number, signal: string) => { signals.push([pid, signal]); }), true);
  assert.deepEqual(signals, [[-4321, 'SIGTERM']]);
  const fallback: Array<[number, string]> = [];
  assert.equal(terminateDaemon(77, 'linux', () => { throw new Error('spawn should not be used on POSIX'); }, (pid: number, signal: string) => {
    fallback.push([pid, signal]);
    if (pid < 0) { const error: any = new Error('no such process group'); error.code = 'ESRCH'; throw error; }
  }), true);
  assert.deepEqual(fallback, [[-77, 'SIGTERM'], [77, 'SIGTERM']]);
  assert.equal(terminateDaemon(0), false);
  assert.equal(terminateDaemon(-5), false);
  assert.equal(terminateDaemon('not-a-pid'), false);
});

test('Electron daemon control: terminateDaemon actually stops a child spawned with the shared options on this platform', async () => {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    stdio: 'ignore',
    ...daemonSpawnOptions(process.platform),
  });
  try {
    await once(child, 'spawn');
    const pid = child.pid;
    assert.ok(pid && pid > 0, 'child pid');
    const exited = once(child, 'exit').then(() => true);
    assert.equal(terminateDaemon(pid), true);
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), 5000); });
    const stopped = await Promise.race([exited, timeout]);
    if (timer) clearTimeout(timer);
    assert.equal(stopped, true, 'daemon child exited after terminateDaemon');
  } finally {
    if (child.exitCode === null) { try { child.kill('SIGKILL'); } catch {} }
  }
});

test('Electron platform: login items keep Windows hidden-start args and use native macOS settings', () => {
  assert.deepEqual(loginItemSettings(true, 'win32', 'C:\\Apps\\Hozo\\Hozo.exe'), {
    openAtLogin: true,
    path: 'C:\\Apps\\Hozo\\Hozo.exe',
    args: ['--hidden'],
  });
  assert.deepEqual(loginItemSettings(false, 'win32', 'C:\\Apps\\Hozo\\Hozo.exe'), {
    openAtLogin: false,
    path: 'C:\\Apps\\Hozo\\Hozo.exe',
    args: ['--hidden'],
  });
  assert.deepEqual(loginItemSettings(true, 'darwin', '/Applications/Hozo.app/Contents/MacOS/Hozo'), { openAtLogin: true });
  assert.deepEqual(loginItemSettings(false, 'darwin'), { openAtLogin: false });
  assert.deepEqual(loginItemSettings(true, 'linux'), { openAtLogin: true });
});

test('Electron platform: macOS gets a standard application menu and other platforms keep the chromeless window', () => {
  assert.equal(applicationMenuTemplate('win32'), null);
  assert.equal(applicationMenuTemplate('linux'), null);
  assert.deepEqual(applicationMenuTemplate('darwin').map((entry: any) => entry.role), [
    'appMenu',
    'editMenu',
    'viewMenu',
    'windowMenu',
  ]);
});

test('Electron main: force restart and login/menu use platform helpers, with no direct taskkill fallback', () => {
  const source = readFileSync(new URL('../../../electron/main.cjs', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /\btaskkill\b/);
  const forceRestart = source.slice(source.indexOf('function forceDaemonRestart'));
  assert.match(forceRestart, /terminateDaemon\(proc\.pid\)/);
  const terminateAt = forceRestart.indexOf('terminateDaemon(proc.pid)');
  assert.ok(terminateAt > forceRestart.indexOf('const proc = daemon'));
  assert.ok(forceRestart.indexOf('scheduleDaemonRestart()', terminateAt) > terminateAt);
  assert.match(source, /applicationMenuTemplate\(process\.platform\)/);
  assert.match(source, /loginItemSettings\(item\.checked, process\.platform\)/);
});
