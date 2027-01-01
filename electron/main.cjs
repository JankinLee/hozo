const { app, BrowserWindow, Menu, Tray, nativeImage, Notification, dialog } = require('electron');
const { spawn } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const { daemonSpawnOptions, terminateDaemon } = require('./daemon-control.cjs');
const { applicationMenuTemplate, loginItemSettings } = require('./platform.cjs');

const ROOT = path.resolve(__dirname, '..');
const DEV_ATTENTION = path.join(ROOT, 'attention');
const HAS_DEV_DATA = fs.existsSync(path.join(DEV_ATTENTION, 'ledger.jsonl')) || fs.existsSync(path.join(DEV_ATTENTION, 'frames', 'work.md'));
const ATTENTION_DIR = process.env.HOZO_ATTENTION_DIR
  || (HAS_DEV_DATA ? DEV_ATTENTION : path.join(os.homedir(), '.hozo', 'attention'));
const STATE_DIR = path.join(ATTENTION_DIR, 'workspace', 'state');
const HOOK_STATE = path.join(os.homedir(), '.hozo', 'hook.json');
let VERSION = 'dev';
try {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  if (pkg && typeof pkg.version === 'string') VERSION = pkg.version;
} catch {}
const SMOKE = process.argv.includes('--smoke') || process.env.HOZO_SMOKE === '1';
const ACCEPTANCE = process.env.HOZO_ACCEPTANCE === '1';

function ensureUserEnvTemplate() {
  try {
    const home = String(process.env.HOZO_HOME || '').trim() || path.join(os.homedir(), '.hozo');
    const file = path.join(home, '.env');
    if (fs.existsSync(file)) return;
    fs.mkdirSync(home, { recursive: true });
    const template = [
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
    ].join('\n');
    fs.writeFileSync(file, template, { encoding: 'utf8', flag: 'wx' });
  } catch {}
}

let daemon = null;
let daemonPid = null;
let win = null;
let tray = null;
let uiUrlGlobal = null;
let lastPending = null;
let notifyTimer = null;
let daemonHookPort = null;
let daemonUiPort = null;
let daemonUiUrl = null;
let restartTimer = null;
let restartAttempts = 0;
let unhealthyTicks = 0;
let hookBackedUp = false;
let quitting = false;
let hookBackup = null;
const HIDDEN = process.argv.includes('--hidden') && !SMOKE;
const ICON = [path.join(ROOT, 'icon.png'), path.join(ROOT, 'build', 'icon.png')].find(p => fs.existsSync(p)) || path.join(ROOT, 'icon.png');
const TRAY_ICON = process.platform === 'darwin'
  ? ([path.join(ROOT, 'trayTemplate.png'), path.join(ROOT, 'build', 'trayTemplate.png')].find(p => fs.existsSync(p)) || ICON)
  : ICON;
app.setAppUserModelId('app.hozo.attention');

const LOG = path.join(STATE_DIR, 'app-main.log');
fs.mkdirSync(STATE_DIR, { recursive: true });
function log(...args) {
  try { fs.appendFileSync(LOG, new Date().toISOString() + ' ' + args.map(String).join(' ') + '\n'); } catch {}
}
process.on('uncaughtException', error => log('uncaught', error && error.stack ? error.stack : String(error)));
process.on('unhandledRejection', error => log('unhandledRejection', error && error.stack ? error.stack : String(error)));

app.disableHardwareAcceleration();
app.commandLine.appendSwitch('no-sandbox');
// Expose the renderer DOM to Windows UI Automation / screen readers (and CUA product observation).
app.commandLine.appendSwitch('force-renderer-accessibility');

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      server.close(() => resolve(port));
    });
  });
}

function ping(url) {
  return new Promise(resolve => {
    const req = http.get(url, res => { res.resume(); resolve(res.statusCode === 200); });
    req.on('error', () => resolve(false));
    req.setTimeout(500, () => { req.destroy(); resolve(false); });
  });
}

function getJson(url) {
  return new Promise(resolve => {
    const req = http.get(url, res => {
      let body = '';
      res.on('data', chunk => { body += chunk; });
      res.on('end', () => { try { resolve(JSON.parse(body)); } catch { resolve(null); } });
    });
    req.on('error', () => resolve(null));
    req.setTimeout(1000, () => { req.destroy(); resolve(null); });
  });
}

async function waitForDaemon(uiUrl, pid, ms = 30000) {
  const start = Date.now();
  while (Date.now() - start < ms) {
    if (daemon && daemon.exitCode !== null) return false;
    if (await ping(uiUrl + '/api/status')) {
      const status = await getJson(uiUrl + '/api/status');
      if (status && status.health && status.health.pid === pid && status.health.healthy === true) return true;
    }
    await new Promise(resolve => setTimeout(resolve, 300));
  }
  return false;
}

function startDaemon(hookPort, uiPort) {
  ensureUserEnvTemplate();
  const bundledCli = path.join(ROOT, 'attention.cjs');
  const builtCli = path.join(ROOT, 'dist', 'attention', 'cli.js');
  const srcCli = path.join(ROOT, 'src', 'attention', 'cli.ts');
  const useBundle = fs.existsSync(bundledCli);
  const useBuilt = !useBundle && fs.existsSync(builtCli);
  const entry = useBundle ? bundledCli : useBuilt ? builtCli : srcCli;
  const entryArgs = useBundle || useBuilt ? [entry] : ['--import', 'tsx', entry];
  log('daemon entry', useBundle ? 'bundle' : useBuilt ? 'dist' : 'tsx', entry);
  if (!hookBackedUp) {
    try { hookBackup = fs.readFileSync(HOOK_STATE, 'utf8'); } catch { hookBackup = null; }
    hookBackedUp = true;
  }
  const logPath = path.join(STATE_DIR, 'app-daemon.log');
  const logFd = fs.openSync(logPath, 'a');
  daemon = spawn(process.execPath, [...entryArgs, 'start', '--no-open', '--port', String(hookPort), '--ui-port', String(uiPort)], {
    cwd: ROOT,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', HOZO_ATTENTION_DIR: ATTENTION_DIR, HOZO_VERSION: VERSION, HOZO_INSTALL_DIR: path.dirname(process.execPath) },
    ...daemonSpawnOptions(process.platform),
    stdio: ['ignore', logFd, logFd],
  });
  daemonPid = daemon.pid;
  fs.closeSync(logFd);
  const proc = daemon;
  proc.on('exit', code => {
    if (daemon !== proc) return;
    const pid = daemonPid;
    daemon = null;
    daemonPid = null;
    if (quitting) return;
    log('daemon exited', code, 'pid', pid);
    scheduleDaemonRestart();
  });
}

function scheduleDaemonRestart() {
  if (quitting || SMOKE || restartTimer) return;
  const attempt = restartAttempts++;
  const delay = Math.min(30000, 2000 * Math.pow(2, Math.min(attempt, 4)));
  log('daemon restart scheduled', delay, 'attempt', attempt + 1);
  restartTimer = setTimeout(async () => {
    restartTimer = null;
    if (quitting) return;
    try {
      log('daemon restart', daemonHookPort, daemonUiPort);
      startDaemon(daemonHookPort, daemonUiPort);
      const ok = await waitForDaemon(daemonUiUrl, daemonPid);
      if (ok) {
        restartAttempts = 0;
        log('daemon restarted', daemonPid);
        if (win) win.loadURL(daemonUiUrl);
        return;
      }
      log('daemon restart failed');
    } catch (error) {
      log('daemon restart error', error && error.message ? error.message : error);
    }
    if (daemon) {
      const failed = daemon.pid;
      daemon = null;
      terminateDaemon(failed);
    }
    scheduleDaemonRestart();
  }, delay);
}

function logTail() {
  try {
    return fs.readFileSync(path.join(STATE_DIR, 'app-daemon.log'), 'utf8').split('\n').slice(-8).join('\n');
  } catch {
    return '';
  }
}

function stopDaemon() {
  if (restartTimer) {
    clearTimeout(restartTimer);
    restartTimer = null;
  }
  if (daemon) {
    const pid = daemon.pid;
    daemon = null;
    terminateDaemon(pid);
  }
  try {
    if (hookBackup === null) fs.rmSync(HOOK_STATE, { force: true });
    else fs.writeFileSync(HOOK_STATE, hookBackup, 'utf8');
  } catch {}
}

function showWindow() {
  if (!win && uiUrlGlobal) {
    createWindow(uiUrlGlobal);
    return;
  }
  if (!win) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

function createTray() {
  if (SMOKE) return;
  try {
    const image = nativeImage.createFromPath(TRAY_ICON);
    if (image.isEmpty()) {
      log('tray icon missing', TRAY_ICON);
      return;
    }
    if (process.platform === 'darwin' && TRAY_ICON !== ICON) {
      image.setTemplateImage(true);
      tray = new Tray(image);
    } else {
      tray = new Tray(image.resize({ width: 16, height: 16 }));
    }
    tray.setToolTip('Hozo');
    const menu = Menu.buildFromTemplate([
      { label: 'Open Hozo', click: showWindow },
      { type: 'separator' },
      {
        label: 'Start at login',
        type: 'checkbox',
        checked: app.getLoginItemSettings().openAtLogin,
        click: item => {
          try {
            app.setLoginItemSettings(loginItemSettings(item.checked, process.platform));
            log('start at login', item.checked);
          } catch (error) {
            log('login item failed', error && error.message ? error.message : error);
          }
        },
      },
      { type: 'separator' },
      { label: 'Quit', click: () => { quitting = true; app.quit(); } },
    ]);
    tray.setContextMenu(menu);
    tray.on('double-click', showWindow);
    tray.on('click', showWindow);
    log('tray ready');
  } catch (error) {
    log('tray failed', error && error.message ? error.message : error);
  }
}

function forceDaemonRestart(reason) {
  if (quitting || SMOKE) return;
  unhealthyTicks = 0;
  log('daemon force restart', reason);
  if (!daemon) {
    scheduleDaemonRestart();
    return;
  }
  const proc = daemon;
  daemon = null;
  daemonPid = null;
  if (!terminateDaemon(proc.pid)) log('daemon force terminate failed', proc.pid);
  scheduleDaemonRestart();
}

function startNotifier(uiUrl) {
  if (SMOKE) return;
  const tick = async () => {
    const status = await getJson(uiUrl + '/api/status');
    if (!status) {
      unhealthyTicks += 1;
      log('daemon status failed', unhealthyTicks);
      if (unhealthyTicks >= 3) forceDaemonRestart('status unresponsive');
      return;
    }
    unhealthyTicks = 0;
    if (!status.health || status.health.healthy !== true) log('daemon heartbeat stale');
    const urgentPrefs = status.urgentNotifications || {};
    const focusGroup = status.surface && Array.isArray(status.surface.groups) ? status.surface.groups.find(g => g.id === 'focus') : null;
    const urgentItems = focusGroup && Array.isArray(focusGroup.items) ? focusGroup.items.filter(i => i.deliveryState && i.deliveryState.kind === 'urgent') : null;
    const pending = urgentPrefs.enabled === false ? null : (urgentItems ? urgentItems.length : (status.funnel && typeof status.funnel.urgentDue === 'number' ? status.funnel.urgentDue : null));
    if (pending === null) return;
    if (lastPending === null) {
      lastPending = pending;
      return;
    }
    if (Notification.isSupported() && pending > lastPending && (!win || !win.isVisible())) {
      try {
        const samples = urgentItems ? urgentItems.slice(0, 3).map(i => (i.request && i.request.summary) || i.id) : (Array.isArray(status.urgentSamples) ? status.urgentSamples : []);
        const body = urgentPrefs.granularity === 'detail' && samples.length
          ? samples.join(' · ').slice(0, 200)
          : pending + ' 条紧急请求待处理';
        const note = new Notification({ title: 'Hozo', body });
        note.on('click', showWindow);
        note.show();
      } catch (error) {
        log('notification failed', error && error.message ? error.message : error);
      }
    }
    lastPending = pending;
  };
  tick();
  notifyTimer = setInterval(tick, 15000);
}

function createWindow(uiUrl) {
  win = new BrowserWindow({
    width: 1180,
    height: 800,
    ...(ACCEPTANCE ? { frame: false } : {}),
    minWidth: 900,
    minHeight: 600,
    backgroundColor: '#12151c',
    title: 'hozo ' + VERSION,
    show: !HIDDEN,
    icon: fs.existsSync(ICON) ? ICON : undefined,
    autoHideMenuBar: true,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  win.loadURL(uiUrl);
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.on('close', event => {
    if (quitting || SMOKE || !tray) return;
    event.preventDefault();
    win.hide();
    log('window hidden to tray');
  });
  win.on('closed', () => { win = null; });

  if (SMOKE) {
    win.webContents.once('did-finish-load', async () => {
      try {
        await new Promise(resolve => setTimeout(resolve, 1800));
        let image;
        for (let i = 0; i < 3; i++) {
          try { image = await win.webContents.capturePage(); break; }
          catch (e) { if (i === 2) throw e; await new Promise(resolve => setTimeout(resolve, 400)); }
        }
        const out = path.join(ATTENTION_DIR, 'workspace', 'app-smoke.png');
        fs.mkdirSync(path.dirname(out), { recursive: true });
        fs.writeFileSync(out, image.toPNG());
        log('smoke screenshot', out);
        console.log('[hozo] smoke screenshot:', out);
      } catch (error) {
        log('smoke capture failed', error && error.stack ? error.stack : String(error));
        console.error('[hozo] smoke capture failed:', error && error.message ? error.message : error);
      } finally {
        app.quit();
      }
    });
  }
}

log('main start', process.argv.join(' '));
log('attention dir', ATTENTION_DIR);
log('version', VERSION);
const gotLock = app.requestSingleInstanceLock();
log('single instance lock', gotLock);
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => showWindow());
  app.on('activate', () => showWindow());

  app.on('before-quit', () => {
    quitting = true;
    if (notifyTimer) clearInterval(notifyTimer);
    notifyTimer = null;
    if (tray) {
      tray.destroy();
      tray = null;
    }
    stopDaemon();
  });
  app.on('window-all-closed', () => {
    if (SMOKE || !tray) app.quit();
  });

  app.whenReady().then(async () => {
    log('app ready');
    try { app.setAccessibilitySupportEnabled(true); } catch {}
    const menuTemplate = applicationMenuTemplate(process.platform);
    Menu.setApplicationMenu(menuTemplate ? Menu.buildFromTemplate(menuTemplate) : null);
    const hookPort = await freePort();
    let uiPort = await freePort();
    if (uiPort === hookPort) uiPort = await freePort();
    const uiUrl = 'http://127.0.0.1:' + uiPort;
    daemonHookPort = hookPort;
    daemonUiPort = uiPort;
    daemonUiUrl = uiUrl;
    log('ports', hookPort, uiPort);
    startDaemon(hookPort, uiPort);
    const ok = await waitForDaemon(uiUrl, daemonPid);
    if (!ok) {
      log('daemon did not become ready', uiUrl, daemonPid, '\n' + logTail());
      stopDaemon();
      if (!SMOKE) dialog.showErrorBox('hozo', 'local daemon did not start. See attention/workspace/state/app-daemon.log\n\n' + logTail());
      app.quit();
      return;
    }
    uiUrlGlobal = uiUrl;
    createWindow(uiUrl);
    log('window created', uiUrl);
    createTray();
    if (HIDDEN && !tray) showWindow();
    startNotifier(uiUrl);
  }).catch(error => {
    log('ready error', error && error.stack ? error.stack : String(error));
    if (!SMOKE) dialog.showErrorBox('hozo', String(error && error.message ? error.message : error));
    app.quit();
  });
}
