// Claude Code command-hook stdin capture helper for the real-host E2E fixture (test infrastructure only).
import { readFileSync, writeFileSync } from 'node:fs';
const out = process.argv[2];
if (!out) process.exit(1);
writeFileSync(out, readFileSync(0, 'utf8'), 'utf8');
