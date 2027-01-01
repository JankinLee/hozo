#!/usr/bin/env node
/**
 * Build the unsigned/ad-hoc-signed macOS arm64 Electron alpha (dir target + zip).
 * Runs on macOS (including GitHub-hosted macos-15 arm64 CI). It is NOT a Developer ID-signed
 * or notarized build, and passing CI packaging/smoke is not a substitute for real-Mac GUI acceptance.
 * `--stage-only` builds release/mac-app without electron-builder so non-macOS hosts can inspect the layout.
 */
import { copyFileSync, cpSync, createReadStream, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { basename, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { build } from 'esbuild';

const root = process.cwd();
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const version = String(pkg.version);
const stageDir = join(root, 'release', 'mac-app');
const outputDir = join(root, 'release', 'mac-alpha');
const stageOnly = process.argv.includes('--stage-only');

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { cwd: root, stdio: 'inherit', ...options });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(command + ' failed with exit ' + String(result.status));
}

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

async function stageApp() {
  rmSync(stageDir, { recursive: true, force: true });
  mkdirSync(join(stageDir, 'electron'), { recursive: true });
  await build({
    entryPoints: [join(root, 'src', 'attention', 'cli.ts')],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node20',
    outfile: join(stageDir, 'attention.cjs'),
    logLevel: 'warning',
  });
  for (const name of readdirSync(join(root, 'electron'))) {
    if (name.endsWith('.cjs')) copyFileSync(join(root, 'electron', name), join(stageDir, 'electron', name));
  }
  for (const name of ['icon.png', 'trayTemplate.png', 'trayTemplate@2x.png']) {
    copyFileSync(join(root, 'build', name), join(stageDir, name));
  }
  copyFileSync(join(root, '.env.example'), join(stageDir, '.env.example'));
  if (existsSync(join(root, 'LICENSE'))) copyFileSync(join(root, 'LICENSE'), join(stageDir, 'LICENSE'));
  cpSync(join(root, 'integrations', 'dsh-plugin'), join(stageDir, 'integrations', 'dsh-plugin'), { recursive: true });
  writeFileSync(join(stageDir, 'package.json'), JSON.stringify({
    name: 'hozo',
    version,
    private: true,
    description: 'Hozo — attention management, local-first',
    author: 'hozo',
    license: 'Apache-2.0',
    main: 'electron/main.cjs',
  }, null, 2) + '\n', 'utf8');
  console.log('mac app stage: ' + stageDir);
}

async function sha256(file) {
  const hash = createHash('sha256');
  await new Promise((resolveHash, rejectHash) => {
    const stream = createReadStream(file);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', resolveHash);
    stream.on('error', rejectHash);
  });
  return hash.digest('hex');
}

await stageApp();
if (stageOnly) {
  console.log('mac app stage complete (stage-only; no app bundle built)');
  process.exit(0);
}
if (process.platform !== 'darwin') {
  throw new Error('macOS Electron alpha packaging requires macOS; use --stage-only on other hosts');
}
const builderCli = join(root, 'node_modules', 'electron-builder', 'out', 'cli', 'cli.js');
if (!existsSync(builderCli)) throw new Error('electron-builder CLI not found; run pnpm install');
if (!existsSync(join(root, 'build', 'icon.icns'))) throw new Error('build/icon.icns missing');
run(process.execPath, [builderCli, '--mac', 'dir', '--arm64', '--publish', 'never', '--config', join(root, 'electron-builder.mac.yml')], {
  env: { ...process.env, CSC_IDENTITY_AUTO_DISCOVERY: 'false' },
});
const appPath = findApp(outputDir);
if (!appPath) throw new Error('Hozo.app was not produced under ' + outputDir);
const executable = join(appPath, 'Contents', 'MacOS', 'Hozo');
if (!existsSync(executable)) throw new Error('app executable missing: ' + executable);
if (!existsSync(join(appPath, 'Contents', 'Resources', 'app', 'attention.cjs'))) throw new Error('bundled daemon missing from app resources');
if (!existsSync(join(appPath, 'Contents', 'Resources', 'app', 'trayTemplate.png'))) throw new Error('macOS tray template missing from app resources');
// Ad-hoc signing lets the arm64 bundle launch locally; it is not a Developer ID signature and is not notarized.
run('codesign', ['--force', '--deep', '--sign', '-', appPath]);
run('codesign', ['--verify', '--deep', '--strict', appPath]);
const zipName = 'Hozo-' + version + '-mac-arm64-alpha.zip';
const zipPath = join(root, 'release', zipName);
rmSync(zipPath, { force: true });
run('ditto', ['-c', '-k', '--keepParent', appPath, zipPath]);
run('unzip', ['-t', zipPath]);
const digest = await sha256(zipPath);
const sumsPath = join(root, 'release', 'SHA256SUMS-mac-alpha.txt');
writeFileSync(sumsPath, digest + '  ' + zipName + '\n', 'utf8');
console.log('mac electron alpha app: ' + appPath);
console.log('mac electron alpha zip: ' + zipPath + ' (' + statSync(zipPath).size + ' bytes, sha256 ' + digest + ')');
console.log('mac electron alpha checksum: ' + sumsPath);
console.log('signing=ad-hoc developer-id=false notarized=false — CI packaging/smoke only; real-Mac acceptance pending');
