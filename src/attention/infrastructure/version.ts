import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

let cached: string | null = null;

/** Read a version only from a Hozo package manifest; another cwd's package.json must not leak in. */
export function readHozoPackageVersion(path: string): string | undefined {
  try {
    const pkg = JSON.parse(readFileSync(path, 'utf8')) as { name?: unknown; version?: unknown };
    if (pkg.name !== 'hozo') return undefined;
    if (typeof pkg.version === 'string' && pkg.version.length > 0) return pkg.version;
  } catch {}
  return undefined;
}

export function hozoVersion(): string {
  if (process.env.HOZO_VERSION) return process.env.HOZO_VERSION;
  if (cached) return cached;
  const candidates: string[] = [];
  // Packaged/dist CLI: the Hozo package.json sits next to the launched script, regardless of cwd.
  if (process.argv[1]) candidates.push(join(dirname(process.argv[1]), 'package.json'));
  // Repo/source checkout: cwd is the Hozo package root (name must be hozo).
  candidates.push(join(process.cwd(), 'package.json'));
  for (const candidate of candidates) {
    const version = readHozoPackageVersion(candidate);
    if (version) { cached = version; return cached; }
  }
  cached = 'dev';
  return cached;
}
