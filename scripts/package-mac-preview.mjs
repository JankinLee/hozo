#!/usr/bin/env node
/**
 * Build the macOS arm64 CLI + local Web developer preview tarball.
 * No Electron GUI, no PowerShell scripts; model key comes from env/.env (experimental Keychain backend is not verified on a physical Mac).
 * Intended to run on the macos-15 arm64 CI runner, but the script itself is cross-platform for local checks.
 */
import { chmodSync, copyFileSync, cpSync, createReadStream, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { build } from 'esbuild';

const root = process.cwd();
const rootPackage = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const version = String(rootPackage.version);
const name = 'Hozo-' + version + '-preview-mac-arm64';
const stageRoot = join(root, 'release', 'mac-preview');
const stageDir = join(stageRoot, name);
const releaseDir = join(root, 'release');
rmSync(stageRoot, { recursive: true, force: true });
mkdirSync(join(stageDir, 'app'), { recursive: true });
mkdirSync(join(stageDir, 'bin'), { recursive: true });

// Single self-contained CLI bundle (same approach as the portable app); requires Node.js 22+ on the Mac.
await build({
  entryPoints: [join(root, 'src', 'attention', 'cli.ts')],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node20',
  outfile: join(stageDir, 'app', 'attention.cjs'),
  logLevel: 'warning',
});

const launcher = [
  '#!/bin/sh',
  'set -eu',
  'ROOT="$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)"',
  ': "${HOZO_HOME:=$HOME/.hozo}"',
  'export HOZO_HOME',
  'cd "$ROOT"',
  'exec node "$ROOT/app/attention.cjs" "$@"',
  '',
].join('\n');
const launcherPath = join(stageDir, 'bin', 'hozo');
writeFileSync(launcherPath, launcher, 'utf8');
try { chmodSync(launcherPath, 0o755); } catch { /* non-POSIX local build; tar on macOS preserves the mode */ }

const docs = [
  ['README.md', 'README.md'],
  ['README.zh-CN.md', 'README.zh-CN.md'],
  ['CHANGELOG.md', 'CHANGELOG.md'],
  ['docs/MAC-PREVIEW.md', 'MAC-PREVIEW.md'],
  ['docs/USER-GUIDE.md', 'USER-GUIDE.md'],
  ['docs/ALIGNMENT.md', 'ALIGNMENT.md'],
  ['docs/ARCHITECTURE.md', 'ARCHITECTURE.md'],
  ['.env.example', '.env.example'],
];
for (const [from, to] of docs) {
  if (existsSync(join(root, from))) copyFileSync(join(root, from), join(stageDir, to));
}
if (existsSync(join(root, 'integrations', 'dsh-plugin'))) {
  mkdirSync(join(stageDir, 'integrations'), { recursive: true });
  cpSync(join(root, 'integrations', 'dsh-plugin'), join(stageDir, 'integrations', 'dsh-plugin'), { recursive: true });
}
writeFileSync(join(stageDir, 'package.json'), JSON.stringify({
  name: 'hozo-mac-preview',
  version,
  private: true,
  description: 'Hozo macOS developer preview (CLI + local Web); not an Electron app',
  bin: { hozo: 'bin/hozo' },
  engines: { node: '>=22' },
}, null, 2) + '\n', 'utf8');

const tarball = join(releaseDir, name + '.tar.gz');
rmSync(tarball, { force: true });
const tar = spawnSync('tar', ['-czf', tarball, '-C', stageRoot, name], { stdio: 'inherit' });
if (tar.error || tar.status !== 0) {
  throw new Error('tar failed: ' + (tar.error ? tar.error.message : 'exit ' + String(tar.status)));
}
const hash = createHash('sha256');
await new Promise((resolveHash, rejectHash) => {
  const s = createReadStream(tarball);
  s.on('data', (chunk) => hash.update(chunk));
  s.on('end', resolveHash);
  s.on('error', rejectHash);
});
const sumsPath = join(releaseDir, 'SHA256SUMS-macos.txt');
writeFileSync(sumsPath, hash.digest('hex') + '  ' + name + '.tar.gz\n', 'utf8');
console.log('mac preview tarball: ' + tarball);
console.log('mac preview checksums: ' + sumsPath);
console.log('preview note: developer preview only; CLI + local Web; env-key auth recommended (experimental Keychain, no DPAPI/Electron GUI); unverified until real macOS CI + Mac acceptance');
