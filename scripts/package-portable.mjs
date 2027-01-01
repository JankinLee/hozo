import { copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { build } from 'esbuild';

function findRcedit(root) {
  const pnpm = join(root, 'node_modules', '.pnpm');
  if (!existsSync(pnpm)) return null;
  for (const name of readdirSync(pnpm)) {
    if (!name.startsWith('electron-winstaller@')) continue;
    const exe = join(pnpm, name, 'node_modules', 'electron-winstaller', 'vendor', 'rcedit.exe');
    if (existsSync(exe)) return exe;
  }
  return null;
}

function findElectronDist(root) {
  const direct = join(root, 'node_modules', 'electron', 'dist');
  if (existsSync(join(direct, 'electron.exe'))) return direct;
  const pnpm = join(root, 'node_modules', '.pnpm');
  if (existsSync(pnpm)) {
    for (const name of readdirSync(pnpm)) {
      if (!name.startsWith('electron@')) continue;
      const dist = join(pnpm, name, 'node_modules', 'electron', 'dist');
      if (existsSync(join(dist, 'electron.exe'))) return dist;
    }
  }
  throw new Error('Electron dist not found; run node node_modules/electron/install.js');
}

function findElectronPackage(root) {
  const direct = join(root, 'node_modules', 'electron');
  if (existsSync(join(direct, 'install.js'))) return direct;
  const pnpm = join(root, 'node_modules', '.pnpm');
  if (existsSync(pnpm)) {
    for (const name of readdirSync(pnpm)) {
      if (!name.startsWith('electron@')) continue;
      const dir = join(pnpm, name, 'node_modules', 'electron');
      if (existsSync(join(dir, 'install.js'))) return dir;
    }
  }
  return null;
}

function ensureElectronDist(root) {
  try {
    return findElectronDist(root);
  } catch (error) {
    const electronDir = findElectronPackage(root);
    if (!electronDir) throw error;
    // pnpm does not run electron's binary download automatically (it is not a lifecycle script).
    // Fetch the runtime on demand so a clean checkout can still run package:portable / package:nsis.
    console.log('Electron dist missing; installing runtime via ' + join(electronDir, 'install.js'));
    execFileSync(process.execPath, [join(electronDir, 'install.js')], { cwd: root, stdio: 'inherit', env: process.env });
    return findElectronDist(root);
  }
}

const root = process.cwd();
const rootPackage = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const out = join(root, 'release', 'Hozo');
const app = join(out, 'resources', 'app');
const electronDist = ensureElectronDist(root);

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

for (const entry of readdirSync(electronDist)) {
  cpSync(join(electronDist, entry), join(out, entry), { recursive: true });
}
renameSync(join(out, 'electron.exe'), join(out, 'Hozo.exe'));
rmSync(join(out, 'resources', 'default_app.asar'), { force: true });
const rcedit = findRcedit(root);
if (rcedit) {
  try {
    execFileSync(rcedit, ['--set-icon', join(root, 'build', 'icon.ico'), join(out, 'Hozo.exe')], { stdio: 'ignore' });
  } catch (error) {
    console.warn('rcedit failed:', error && error.message ? error.message : error);
  }
}

mkdirSync(join(app, 'electron'), { recursive: true });
for (const name of readdirSync(join(root, 'electron'))) {
  if (name.endsWith('.cjs')) copyFileSync(join(root, 'electron', name), join(app, 'electron', name));
}
copyFileSync(join(root, 'build', 'icon.png'), join(app, 'icon.png'));
mkdirSync(join(app, 'integrations'), { recursive: true });
cpSync(join(root, 'integrations', 'dsh-plugin'), join(app, 'integrations', 'dsh-plugin'), { recursive: true });

await build({
  entryPoints: [join(root, 'src', 'attention', 'cli.ts')],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node20',
  outfile: join(app, 'attention.cjs'),
  logLevel: 'warning',
});

writeFileSync(
  join(app, 'package.json'),
  JSON.stringify({
    name: 'hozo',
    version: rootPackage.version,
    private: true,
    description: 'Hozo — attention management, local-first',
    author: 'hozo',
    main: 'electron/main.cjs',
  }, null, 2) + String.fromCharCode(10),
  'utf8',
);

for (const name of ['README.txt', 'Install-Hozo.ps1', 'Uninstall-Hozo.ps1', 'Hozo.cmd']) {
  copyFileSync(join(root, 'packaging', name), join(out, name));
}
copyFileSync(join(root, 'docs', 'USER-GUIDE.md'), join(out, 'USER-GUIDE.md'));
copyFileSync(join(root, '.env.example'), join(out, '.env.example'));

const staged = join(root, 'release', 'app');
rmSync(staged, { recursive: true, force: true });
mkdirSync(join(staged, 'electron'), { recursive: true });
copyFileSync(join(app, 'attention.cjs'), join(staged, 'attention.cjs'));
for (const name of readdirSync(join(app, 'electron'))) {
  if (name.endsWith('.cjs')) copyFileSync(join(app, 'electron', name), join(staged, 'electron', name));
}
copyFileSync(join(app, 'package.json'), join(staged, 'package.json'));
copyFileSync(join(root, '.env.example'), join(staged, '.env.example'));
copyFileSync(join(root, 'build', 'icon.png'), join(staged, 'icon.png'));
cpSync(join(root, 'integrations', 'dsh-plugin'), join(staged, 'integrations', 'dsh-plugin'), { recursive: true });

console.log('portable app:', out);
console.log('nsis app stage:', staged);
