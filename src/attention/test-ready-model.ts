/** Test-only helper: point HOZO_CONFIG at a temp config with both attention LLMs 'configured'. */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const cleanupDirs: string[] = [];
let exitHookRegistered = false;

export function useReadyTestModel(): string {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-ready-model-'));
  cleanupDirs.push(dir);
  if (!exitHookRegistered) {
    exitHookRegistered = true;
    process.once('exit', () => {
      for (const pending of cleanupDirs) {
        try { rmSync(pending, { recursive: true, force: true }); } catch { /* best-effort process-exit cleanup */ }
      }
    });
  }
  const path = join(dir, 'hozo.config.json');
  writeFileSync(path, JSON.stringify({
    model: { provider: 'deepseek', name: 'deepseek-flash', apiKey: 'sk-test-ready' },
  }));
  process.env.HOZO_CONFIG = path;
  return path;
}
