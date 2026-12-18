import { readFileSync } from 'node:fs';
import { join } from 'node:path';

let cached: string | null = null;

export function hozoVersion(): string {
  if (process.env.HOZO_VERSION) return process.env.HOZO_VERSION;
  if (cached) return cached;
  try {
    const pkg = JSON.parse(readFileSync(join(process.cwd(), 'package.json'), 'utf8')) as { version?: string };
    if (typeof pkg.version === 'string' && pkg.version.length > 0) {
      cached = pkg.version;
      return cached;
    }
  } catch {}
  cached = 'dev';
  return cached;
}
