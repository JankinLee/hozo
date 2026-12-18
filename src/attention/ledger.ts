import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import type { LedgerEvent } from './core/types.js';
import { ledgerPath } from './home.js';

export class Ledger {
  readonly filePath: string;
  readonly warnings: string[] = [];

  constructor(filePath = ledgerPath()) {
    this.filePath = resolve(filePath);
  }

  append(event: LedgerEvent): void {
    mkdirSync(dirname(this.filePath), { recursive: true });
    appendFileSync(this.filePath, JSON.stringify(event) + '\n', 'utf8');
  }

  all(): LedgerEvent[] {
    if (!existsSync(this.filePath)) return [];
    const events: LedgerEvent[] = [];
    for (const line of readFileSync(this.filePath, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try {
        events.push(JSON.parse(line) as LedgerEvent);
      } catch {
        this.warnings.push('skipped malformed line');
      }
    }
    return events;
  }
}
