import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(new URL('.', import.meta.url));

test('M7 core contract has no I/O/http/UI imports', () => {
  const dir = join(here, 'core');
  const files = readdirSync(dir).filter(f => f.endsWith('.ts'));
  assert.ok(files.length >= 2);
  for (const f of files) {
    const src = readFileSync(join(dir, f), 'utf8');
    assert.doesNotMatch(src, /node:fs|node:http|node:child_process/, f);
    assert.doesNotMatch(src, /from '\.\.\/(ui|cli|daemon)\.js'/, f);
  }
});

test('E5 shim cleanup: attention imports core contracts directly; no legacy re-export copies remain', () => {
  for (const name of ['autonomy', 'budget', 'delivery-window', 'distinction', 'escape', 'metrics', 'report', 'router', 'trace', 'types']) {
    assert.equal(existsSync(join(here, name + '.ts')), false, 'legacy re-export shim should be gone: ' + name + '.ts');
  }
  assert.ok(existsSync(join(here, 'core', 'types.ts')));
  assert.ok(existsSync(join(here, 'core', 'escape.ts')));
});

test('N3: only autonomy-decision.ts (runtime) imports core router/escape; judge/prepare/runtime do not ambient-read ledgerPath', () => {
  const files = readdirSync(here).filter(f => f.endsWith('.ts') && !f.endsWith('.spec.ts'));
  const hits: string[] = [];
  for (const f of files) {
    const src = readFileSync(join(here, f), 'utf8');
    if (/^import\s+(?!type\s)[^;]*from '\.\/core\/router\.js';/m.test(src)) hits.push(f);
    if (/^import\s+(?!type\s)[^;]*\bapplyEscapes\b[^;]*from '\.\/core\/escape\.js';/m.test(src)) hits.push(f);
  }
  assert.deepEqual([...new Set(hits)].sort(), ['autonomy-decision.ts']);
  for (const f of ['judge.ts', 'prepare.ts', 'runtime.ts', 'tools.ts']) {
    const src = readFileSync(join(here, f), 'utf8');
    assert.doesNotMatch(src, /new Ledger\(ledgerPath\(\)\)/, f + ' must not ambient-read ledgerPath');
  }
});