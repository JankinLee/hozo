import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import type { LedgerEvent } from '../core/types.js';
import { ledgerPath } from './home.js';

export class Ledger {
  readonly filePath: string;
  readonly warnings: string[] = [];

  constructor(filePath = ledgerPath()) {
    this.filePath = resolve(filePath);
  }

  append(event: LedgerEvent): void {
    this.appendAll([event]);
  }

  /** Write a logical batch in one append so a crash cannot leave half of a request's event chain. */
  appendAll(events: LedgerEvent[]): void {
    if (events.length === 0) return;
    mkdirSync(dirname(this.filePath), { recursive: true });
    appendFileSync(this.filePath, events.map(event => JSON.stringify(event)).join('\n') + '\n', 'utf8');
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
