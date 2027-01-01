import { readFileSync } from 'node:fs';
import type { AttentionRequest } from '../../core/types.js';

export interface SourceResult {
  requests: AttentionRequest[];
  warnings: string[];
}

export function readJsonlSource(path: string): SourceResult {
  const requests: AttentionRequest[] = [];
  const warnings: string[] = [];
  const lines = readFileSync(path, 'utf8').split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    try {
      const obj = JSON.parse(line) as AttentionRequest;
      if (!obj.id || !obj.summary) {
        warnings.push('line ' + (i + 1) + ': missing id/summary');
        continue;
      }
      requests.push(obj);
    } catch {
      warnings.push('line ' + (i + 1) + ': invalid JSON');
    }
  }
  return { requests, warnings };
}
