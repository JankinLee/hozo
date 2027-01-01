import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';

function processingPrefix(spoolPath: string): string {
  return basename(spoolPath) + '.processing-';
}

/** Re-append lines left in a processing file by a crashed drain. Processing is at-least-once; callers must be idempotent. */
export function recoverSpoolFragments(spoolPath: string): void {
  const dir = dirname(spoolPath);
  let names: string[] = [];
  try { names = readdirSync(dir).filter(name => name.startsWith(processingPrefix(spoolPath))); } catch { return; }
  for (const name of names) {
    const fragment = join(dir, name);
    try {
      const lines = readFileSync(fragment, 'utf8').split('\n').filter(Boolean);
      if (lines.length > 0) {
        mkdirSync(dir, { recursive: true });
        appendFileSync(spoolPath, lines.join('\n') + '\n', 'utf8');
      }
      unlinkSync(fragment);
    } catch (error) {
      console.error('[attentiond] spool recovery failed: ' + (error as Error).message);
    }
  }
}

/**
 * Drain a hook retry spool without overwriting events appended while it is being processed.
 * The receiving file is atomically renamed to a processing file; failed lines are appended back
 * to the (new) receiving file instead of rewriting a stale snapshot over concurrent arrivals.
 */
export async function drainSpool(spoolPath: string, handleLine: (line: string) => Promise<void>): Promise<void> {
  recoverSpoolFragments(spoolPath);
  if (!existsSync(spoolPath)) return;
  const processingPath = spoolPath + '.processing-' + process.pid + '-' + randomUUID();
  try { renameSync(spoolPath, processingPath); } catch { return; }
  // Recreate the receiving file immediately: appends and observers must never see it missing while we work.
  appendFileSync(spoolPath, '', 'utf8');
  const lines = readFileSync(processingPath, 'utf8').split('\n').filter(Boolean);
  const remaining: string[] = [];
  for (const line of lines) {
    try { await handleLine(line); } catch { remaining.push(line); }
  }
  // Append failed lines to the live receiving file; never overwrite events that arrived meanwhile.
  if (remaining.length > 0) appendFileSync(spoolPath, remaining.join('\n') + '\n', 'utf8');
  unlinkSync(processingPath);
}
