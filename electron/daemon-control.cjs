'use strict';

const { spawn } = require('node:child_process');

/** Spawn options shared by the Electron main process daemon launcher. */
function daemonSpawnOptions(platform = process.platform) {
  return {
    windowsHide: true,
    // POSIX: make the daemon its own process-group leader so stopDaemon can signal the whole group.
    detached: platform !== 'win32',
  };
}

/**
 * Best-effort stop of the Electron-launched daemon. Windows keeps taskkill /T /F; POSIX signals
 * the detached process group first and falls back to the pid if the group no longer exists.
 * Returns true when a stop attempt was issued, false when the pid was invalid or signalling failed.
 */
function terminateDaemon(pid, platform = process.platform, spawnFn = spawn, killFn = process.kill) {
  const id = Number(pid);
  if (!Number.isInteger(id) || id <= 0) return false;
  try {
    if (platform === 'win32') {
      const child = spawnFn('taskkill', ['/pid', String(id), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
      if (child && typeof child.on === 'function') child.on('error', () => {});
      return true;
    }
    try {
      killFn(-id, 'SIGTERM');
    } catch (error) {
      if (error && error.code === 'ESRCH') killFn(id, 'SIGTERM');
      else throw error;
    }
    return true;
  } catch {
    return false;
  }
}

module.exports = { daemonSpawnOptions, terminateDaemon };
