/** Test-only helper: point HOZO_CONFIG at a temp config with both attention LLMs 'configured'. */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

export function useReadyTestModel(): string {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-ready-model-'));
  const path = join(dir, 'hozo.config.json');
  writeFileSync(path, JSON.stringify({
    model: { provider: 'deepseek', name: 'deepseek-flash', apiKey: 'sk-test-ready' },
  }));
  process.env.HOZO_CONFIG = path;
  return path;
}
