import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as ts from 'typescript';

// E5: real TypeScript AST import graph, not only a text/doc statement.
const SRC = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ROOT = resolve(SRC, '..');
const ATTENTION = join(SRC, 'attention');
const LEGACY = join(ROOT, 'legacy');

type ModuleUse = { spec: string; typeOnly: boolean };
function walk(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full));
    else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.spec.ts')) out.push(full);
  }
  return out;
}

function moduleUses(file: string): ModuleUse[] {
  const sf = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const out: ModuleUse[] = [];
  const stringArg = (n: ts.Node | undefined) => n && ts.isStringLiteralLike(n) ? n.text : undefined;
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const clause = node.importClause;
      let typeOnly = !!clause?.isTypeOnly;
      if (clause && !clause.isTypeOnly) {
        if (clause.name) typeOnly = false;
        else if (clause.namedBindings && ts.isNamedImports(clause.namedBindings)) typeOnly = clause.namedBindings.elements.length > 0 && clause.namedBindings.elements.every(e => e.isTypeOnly);
        else typeOnly = false;
      }
      out.push({ spec: node.moduleSpecifier.text, typeOnly });
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      let typeOnly = node.isTypeOnly;
      if (!typeOnly && node.exportClause && ts.isNamedExports(node.exportClause)) typeOnly = node.exportClause.elements.length > 0 && node.exportClause.elements.every(e => e.isTypeOnly);
      out.push({ spec: node.moduleSpecifier.text, typeOnly });
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference) && ts.isStringLiteral(node.moduleReference.expression)) {
      out.push({ spec: node.moduleReference.expression.text, typeOnly: !!node.isTypeOnly });
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const spec = stringArg(node.arguments[0]); out.push({ spec: spec ?? '<computed import>', typeOnly: false });
    } else if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'require') {
      const spec = stringArg(node.arguments[0]); out.push({ spec: spec ?? '<computed require>', typeOnly: false });
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

const sharedKernel = new Set(['model.js', 'agent/loop.js', 'tools/registry.js', 'trace/recorder.js', 'usage/tracker.js', 'config/loader.js']);
const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { dependencies?: Record<string, string>; devDependencies?: Record<string, string>; scripts: Record<string, string>; bin: Record<string, string> };
const declared = new Set([...Object.keys(pkg.dependencies ?? {}), ...Object.keys(pkg.devDependencies ?? {})]);

function resolvedTarget(file: string, spec: string): string {
  const m = ts.resolveModuleName(spec, file, { moduleResolution: ts.ModuleResolutionKind.Node16 }, ts.sys).resolvedModule;
  const resolved = m?.resolvedFileName ? resolve(m.resolvedFileName) : (() => { const raw = resolve(dirname(file), spec); return raw.endsWith('.js') ? raw.slice(0, -3) + '.ts' : raw; })();
  // Windows is case-insensitive: ../MAIN.js is the same module as ../main.js. Canonicalize before the allow/deny check.
  try { return realpathSync.native(resolved); } catch { return resolved; }
}

function boundaryViolation(file: string, spec: string): string | undefined {
  const relFile = relative(SRC, file).replaceAll('\\', '/');
  if (spec.startsWith('.')) {
    const target = resolvedTarget(file, spec);
    if (target.startsWith(ATTENTION + '/') || target.startsWith(ATTENTION + '\\')) return undefined;
    if (target.startsWith(LEGACY + '/') || target.startsWith(LEGACY + '\\')) return relFile + ' -> frozen legacy: ' + relative(ROOT, target).replaceAll('\\', '/');
    if (target.startsWith(SRC + '/') || target.startsWith(SRC + '\\')) {
      const rel = relative(SRC, target).replaceAll('\\', '/');
      if (rel.startsWith('experiments/')) return relFile + ' -> frozen experiment: ' + rel;
      return undefined; // v13: other src modules are collaboration targets, not an island violation.
    }
    return relFile + ' -> outside src: ' + spec;
  }
  if (spec.startsWith('node:')) return undefined;
  const root = spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0];
  return declared.has(root) ? undefined : relFile + ' -> undeclared package: ' + spec;
}

test('E5 collaboration boundary: src/attention is Hozo core and may collaborate with other src modules (not an island); frozen legacy / undeclared packages blocked', () => {
  const violations: string[] = [];
  for (const file of walk(ATTENTION)) for (const use of moduleUses(file)) { const v = boundaryViolation(file, use.spec); if (v) violations.push(v); }
  assert.deepEqual(violations, []);
  // shared kernel modules remain real collaboration contracts (not an island allowlist)
  for (const kernel of sharedKernel) assert.ok(existsSync(join(SRC, kernel.replace(/\.js$/, '.ts'))), 'shared kernel target missing: ' + kernel);
});

test('N9 boundary: non-attention src must not import attention (one-way collaboration; route/core stay in attention)', () => {
  const violations: string[] = [];
  for (const file of walk(SRC)) {
    const rel = relative(SRC, file).replaceAll('\\', '/');
    if (rel.startsWith('attention/')) continue;
    for (const use of moduleUses(file)) {
      if (!use.spec.startsWith('.')) continue;
      const target = resolvedTarget(file, use.spec);
      if (target.startsWith(ATTENTION + '/') || target.startsWith(ATTENTION + '\\')) violations.push(rel + ' -> attention: ' + use.spec);
    }
  }
  assert.deepEqual(violations, []);
});

test('E5 boundary: .js specifiers resolve to .ts before checking frozen-legacy ban; cross-src collaboration stays allowed', () => {
  const file = join(ATTENTION, 'synthetic-probe.ts');
  for (const spec of ['../../legacy/harness/main.js', '../../legacy/harness/repl.js', '../../legacy/harness/index.js', '../../legacy/harness/MAIN.js']) assert.match(boundaryViolation(file, spec) ?? '', /frozen legacy/);
  assert.equal(boundaryViolation(file, '../context/defense.js'), undefined);
  assert.equal(boundaryViolation(file, '../model.js'), undefined);
  assert.match(boundaryViolation(file, '../../experiments/x.js') ?? '', /outside src/);
});

test('E5 core boundary: runtime imports from core/* stay inside core; type-only references allowed', () => {
  const core = join(ATTENTION, 'core');
  const violations: string[] = [];
  for (const file of walk(core)) for (const use of moduleUses(file)) {
    if (use.typeOnly) continue;
    if (!use.spec.startsWith('.')) { violations.push(relative(SRC, file) + ' -> ' + use.spec); continue; }
    const target = resolve(dirname(file), use.spec);
    if (target === core || target.startsWith(core + '/') || target.startsWith(core + '\\')) continue;
    violations.push(relative(SRC, file).replaceAll('\\', '/') + ' -> ' + relative(core, target).replaceAll('\\', '/'));
  }
  assert.deepEqual(violations, []);
});

test('layer boundaries: dependencies point inward; production never imports the CLI or test helpers', () => {
  const layers = ['core', 'application', 'adapters', 'infrastructure', 'transport'] as const;
  const allowed: Record<(typeof layers)[number], Set<string>> = {
    core: new Set(['core']),
    infrastructure: new Set(['core', 'infrastructure']),
    adapters: new Set(['core', 'infrastructure', 'adapters']),
    application: new Set(['core', 'infrastructure', 'adapters', 'application']),
    transport: new Set(['core', 'infrastructure', 'adapters', 'application', 'transport']),
  };
  const violations: string[] = [];
  for (const layer of layers) {
    for (const file of walk(join(ATTENTION, layer)).filter(f => !f.endsWith('.spec.ts'))) {
      const relFile = relative(ATTENTION, file).replaceAll('\\', '/');
      for (const use of moduleUses(file)) {
        if (!use.spec.startsWith('.')) continue;
        const target = resolvedTarget(file, use.spec);
        const rel = relative(ATTENTION, target).replaceAll('\\', '/');
        if (rel.startsWith('..')) {
          if (layer === 'core') violations.push(relFile + ' -> outside core: ' + use.spec);
          continue; // shared src modules are allowed outside core
        }
        const targetLayer = rel.split('/')[0];
        if (!allowed[layer].has(targetLayer)) violations.push(relFile + ' -> ' + rel);
      }
    }
  }
  assert.deepEqual(violations, []);
});

test('E5 default entry: start/bin route to Hozo; frozen legacy REPL exits unless explicitly opted in', () => {
  assert.equal(pkg.scripts.start, 'tsx src/attention/cli.ts start');
  assert.equal(pkg.bin.hozo, 'scripts/hozo-entry.cjs');
  // the bin wrapper uses the tsx loader at runtime, so tsx must ship as a production dependency
  assert.ok(Object.keys(pkg.dependencies ?? {}).includes('tsx'));
  assert.equal(Object.keys(pkg.devDependencies ?? {}).includes('tsx'), false);
  assert.equal(pkg.scripts['start:legacy'], 'tsx legacy/harness/index.ts --legacy');
  assert.equal(pkg.scripts['smoke:bootstrap'], 'tsx legacy/harness/bootstrap.smoke.ts');
  assert.equal(pkg.scripts.init, 'tsx src/init.ts');
  assert.equal(pkg.scripts.continue, 'tsx legacy/harness/index.ts --continue --legacy');
  assert.ok(existsSync(join(SRC, 'init.ts')));
  for (const old of ['index.ts', 'main.ts', 'repl.ts', 'bootstrap.ts', 'bootstrap.smoke.ts']) {
    assert.equal(existsSync(join(SRC, old)), false, 'old harness file still in src: ' + old);
  }
  assert.ok(existsSync(join(SRC, 'attention', 'application', 'bootstrap.ts')));
  const legacyIndex = join(ROOT, 'legacy', 'harness', 'index.ts');
  const index = readFileSync(legacyIndex, 'utf8');
  assert.match(index, /HOZO_LEGACY_REPL/);
  assert.match(index, /legacy REPL harness is frozen/);
  try {
    execFileSync(process.execPath, ['--import', 'tsx', legacyIndex], { cwd: ROOT, stdio: 'pipe', encoding: 'utf8' });
    assert.fail('frozen legacy REPL must not start');
  } catch (error: any) {
    assert.equal(error.status, 1);
    assert.match(String(error.stderr), /legacy REPL harness is frozen/);
  }
  try {
    execFileSync(process.execPath, [join(ROOT, 'scripts', 'hozo-entry.cjs'), '__audit_invalid__'], { cwd: ROOT, stdio: 'pipe', encoding: 'utf8' });
    assert.fail('bin should have reached CLI dispatch and rejected unknown command');
  } catch (error: any) {
    assert.match(String(error.stdout) + String(error.stderr), /unknown command: __audit_invalid__/);
  }
});

test('E5 boundary AST also sees empty export-from and computed dynamic imports', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-ast-scan-'));
  const file = join(dir, 'synthetic.ts');
  writeFileSync(file, "export {} from '../outside.js';\nconst name = '../outside2.js';\nawait import(name);\nrequire(name);\n");
  const uses = moduleUses(file);
  assert.ok(uses.some(u => u.spec === '../outside.js' && !u.typeOnly));
  assert.ok(uses.some(u => u.spec.includes('computed import')));
  assert.ok(uses.some(u => u.spec.includes('computed require')));
});
