import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(new URL('.', import.meta.url));
function walk(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full));
    else if (entry.name.endsWith('.ts')) out.push(full);
  }
  return out;
}
const production = walk(here).filter(f => !f.endsWith('.spec.ts')).map(f => relative(here, f).replaceAll('\\', '/'));

test('layer layout: production modules live in named layers; only cli and the test helper stay at root', () => {
  for (const dir of ['core', 'application', 'adapters', 'adapters/sources', 'adapters/integrations', 'adapters/replies', 'infrastructure', 'transport', 'integration']) {
    assert.ok(existsSync(join(here, dir)), 'missing attention directory: ' + dir);
  }
  const rootProduction = production.filter(p => !p.includes('/')).sort();
  assert.deepEqual(rootProduction, ['cli.ts', 'test-ready-model.ts']);
  const prodLayers = [...new Set(production.filter(p => p.includes('/')).map(p => p.split('/')[0]))].sort();
  assert.deepEqual(prodLayers, ['adapters', 'application', 'core', 'infrastructure', 'transport']);
  assert.ok(existsSync(join(here, 'core', 'fixtures', 'escape-cases.json')));
});

test('M7 core contract has no I/O/http/UI imports', () => {
  const files = walk(join(here, 'core')).filter(f => !f.endsWith('.spec.ts'));
  assert.ok(files.length >= 2);
  for (const f of files) {
    const src = readFileSync(f, 'utf8');
    assert.doesNotMatch(src, /node:fs|node:http|node:child_process/, f);
    assert.doesNotMatch(src, /from '\.\.\/(ui|daemon|cli)\.js'/, f);
  }
});

test('E5 shim cleanup: attention imports core contracts directly; no legacy re-export copies remain', () => {
  for (const name of ['autonomy', 'budget', 'delivery-window', 'distinction', 'escape', 'metrics', 'report', 'router', 'trace', 'types']) {
    assert.equal(existsSync(join(here, name + '.ts')), false, 'legacy re-export shim should be gone: ' + name + '.ts');
  }
  assert.ok(existsSync(join(here, 'core', 'types.ts')));
  assert.ok(existsSync(join(here, 'core', 'escape.ts')));
});

test('N3: only application/autonomy-decision.ts runtime-imports the core router; judge/prepare/runtime/tools do not ambient-read ledgerPath', () => {
  const hits: string[] = [];
  for (const rel of production) {
    const src = readFileSync(join(here, rel), 'utf8');
    for (const m of src.matchAll(/^import\s+([\s\S]*?)\s+from\s+['"]([^'"]+)['"];?/gm)) {
      const clause = m[1].trim();
      if (clause.startsWith('type ')) continue;
      if (m[2].endsWith('core/router.js')) hits.push(rel);
    }
  }
  assert.deepEqual([...new Set(hits)].sort(), ['application/autonomy-decision.ts']);
  for (const rel of ['application/judge.ts', 'application/prepare.ts', 'application/runtime.ts', 'application/tools.ts']) {
    const src = readFileSync(join(here, rel), 'utf8');
    assert.doesNotMatch(src, /new Ledger\(ledgerPath\(\)\)/, rel + ' must not ambient-read ledgerPath');
  }
});

test('G1 declared-end credibility: claimAssessment is presentation/audit only and has no authority consumer', () => {
  const allowed = new Set(['core/types.ts', 'core/claim-assessment.ts', 'application/judge.ts', 'transport/ui-read-model.ts', 'transport/ui-client.ts']);
  const consumers = production.filter(rel => !allowed.has(rel) && readFileSync(join(here, rel), 'utf8').includes('claimAssessment'));
  assert.deepEqual(consumers, [], 'claimAssessment must not be read by router/daemon/decision gates/actions/receipts');
});

test('G1 source capability matrix is read-only presentation: no router/authority/judge/prepare/daemon consumer', () => {
  const allowedConsumers = ['application/source-capabilities.ts', 'cli.ts', 'transport/ui-read-model.ts', 'transport/ui.ts'];
  const hits: string[] = [];
  for (const rel of production) {
    if (rel === 'core/source-capabilities.ts') continue;
    const src = readFileSync(join(here, rel), 'utf8');
    if (/from\s+['"][^'"]*source-capabilities(?:\.js)?['"]/.test(src) || /import\(\s*['"][^'"]*source-capabilities(?:\.js)?['"]/.test(src)) hits.push(rel);
  }
  assert.deepEqual(hits.sort(), allowedConsumers.slice().sort(), 'only the read-only view, status payload, UI route option plumbing and CLI may consume the manifest/view');
  for (const gating of ['core/router.ts', 'core/decision-sufficiency.ts', 'core/capability-grants.ts', 'application/judge.ts', 'application/prepare.ts', 'application/ingest.ts', 'application/runtime.ts', 'application/tools.ts', 'application/autonomy-decision.ts', 'adapters/approval-bridge.ts', 'transport/daemon.ts']) {
    assert.ok(production.includes(gating), 'gating module exists: ' + gating);
    assert.equal(hits.includes(gating), false, gating + ' must not consume the capability matrix as a semantic/authority gate');
  }
  const coreSrc = readFileSync(join(here, 'core/source-capabilities.ts'), 'utf8');
  assert.doesNotMatch(coreSrc, /from\s+['"]/, 'core manifest is pure data with no imports');
  assert.doesNotMatch(coreSrc, /node:fs|node:http|node:child_process|readFileSync|writeFileSync|fetch\(/, 'core manifest performs no I/O');
  const appSrc = readFileSync(join(here, 'application/source-capabilities.ts'), 'utf8');
  assert.doesNotMatch(appSrc, /from\s+['"][^'"]*(?:router|decision-sufficiency|capability-grants|judge|prepare|daemon|ingest|autonomy-decision|approval-bridge)\.js['"]/, 'application view never composes routing/authority/judge/prepare/daemon modules');
  assert.equal(/writeFileSync|appendFileSync|ledger\.append|mkdirSync|rmSync|unlinkSync/.test(appSrc), false, 'application view performs no writes');
});

test('G1 shared source-action contract is descriptive only: helper consumers are bounded-act/daemon/UI/adapters/recovery; authority paths never import it', () => {
  const allowedConsumers = ['core/bounded-act.ts', 'transport/ui.ts', 'transport/daemon.ts', 'adapters/integrations/codex-approval.ts', 'adapters/integrations/codex-question.ts', 'application/orphan-source-decisions.ts'];
  const hits: string[] = [];
  for (const rel of production) {
    if (rel === 'core/source-action-contract.ts') continue;
    const src = readFileSync(join(here, rel), 'utf8');
    if (/from\s+['"][^'"]*source-action-contract(?:\.js)?['"]/.test(src) || /import\(\s*['"][^'"]*source-action-contract(?:\.js)?['"]/.test(src)) hits.push(rel);
  }
  assert.deepEqual(hits.sort(), allowedConsumers.slice().sort(), 'only the documented helper consumers may import the shared contract');
  for (const gating of ['core/router.ts', 'core/decision-sufficiency.ts', 'core/capability-grants.ts', 'application/judge.ts', 'application/prepare.ts', 'application/ingest.ts', 'application/runtime.ts', 'application/tools.ts', 'application/autonomy-decision.ts', 'adapters/approval-bridge.ts', 'transport/ui-read-model.ts']) {
    assert.ok(production.includes(gating), 'gating module exists: ' + gating);
    assert.equal(hits.includes(gating), false, gating + ' must not consume the shared source-action contract');
  }
  const contractSrc = readFileSync(join(here, 'core/source-action-contract.ts'), 'utf8');
  assert.doesNotMatch(contractSrc, /from\s+['"]/, 'contract table/helpers are pure data with no imports');
  assert.doesNotMatch(contractSrc, /node:fs|node:http|node:child_process|readFileSync|writeFileSync|fetch\(/, 'contract module performs no I/O');
});
