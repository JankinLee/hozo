'use strict';

/**
 * Platform-specific Electron shell settings kept pure so they can be unit-tested
 * without launching Electron.
 */

/** Login-item options: Windows keeps the hidden-start args; macOS/Linux use the native login item only. */
function loginItemSettings(enabled, platform = process.platform, execPath = process.execPath) {
  if (platform === 'win32') {
    return { openAtLogin: enabled === true, path: execPath, args: ['--hidden'] };
  }
  return { openAtLogin: enabled === true };
}

/** macOS needs a real application menu (Cmd+C/V/Q etc.); other platforms keep the chromeless window. */
function applicationMenuTemplate(platform = process.platform) {
  if (platform !== 'darwin') return null;
  return [
    { role: 'appMenu' },
    { role: 'editMenu' },
    { role: 'viewMenu' },
    { role: 'windowMenu' },
  ];
}

module.exports = { applicationMenuTemplate, loginItemSettings };
