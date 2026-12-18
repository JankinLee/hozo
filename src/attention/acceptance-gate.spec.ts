import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(new URL('../../scripts/acceptance-gate.mjs', import.meta.url));
const run = (cwd: string, args: string[]) => spawnSync(process.execPath, [SCRIPT, ...args], { cwd, encoding: 'utf8' });
const dir = () => mkdtempSync(join(tmpdir(), 'hozo-acceptance-gate-'));
const writeTranscript = (d: string, name: string, opts: { verdict?: string; m10?: string; extra?: string; gate?: string; kind?: string } = {}) => {
  const gate = opts.gate || 'G'; const kind = opts.kind || (name.includes('delivery') ? 'delivery' : 'batch');
  const mf = JSON.parse(readFileSync(join(d, 'attention', 'workspace', 'gates', gate, 'manifest.json'), 'utf8'));
  const text = 'GATE: ' + gate + '\nKIND: ' + kind + '\nFINGERPRINT: ' + mf.fingerprint + '\nVERDICT: ' + (opts.verdict || 'VERIFIED') + '\nEVIDENCE: probe ' + name + '\nFINDINGS: none\n' + (opts.m10 === undefined ? 'M10_AUDIT: none' : 'M10_AUDIT: ' + opts.m10) + '\n' + (opts.extra || '');
  writeFileSync(join(d, name), text); return name;
};
const pass = (d: string, gate: string, tag = '') => {
  const bt = writeTranscript(d, 'batch' + tag + '.txt', { gate, kind: 'batch', extra: 'batch ' + tag }); const dt = writeTranscript(d, 'delivery' + tag + '.txt', { gate, kind: 'delivery', extra: 'delivery ' + tag });
  for (const [kind, reviewer, transcript] of [['batch', 'fresh-batch-' + tag, bt], ['delivery', 'fresh-delivery-' + tag, dt]] as const) {
    assert.equal(run(d, ['record', '--gate', gate, '--kind', kind, '--verdict', 'VERIFIED', '--reviewer', reviewer, '--evidence', 'e', '--transcript', transcript]).status, 0);
  }
};
test('§7.2 gate: requires two fresh reviewer verdicts; content change invalidates it', () => {
  const d = dir(); writeFileSync(join(d, 'a.txt'), 'alpha'); assert.equal(run(d, ['manifest', '--gate', 'G', '--files', 'a.txt']).status, 0);
  let r = run(d, ['check', '--gate', 'G']); assert.notEqual(r.status, 0); assert.match(r.stderr, /missing batch verdict/);
  const bt = writeTranscript(d, 'batch.txt'); assert.equal(run(d, ['record', '--gate', 'G', '--kind', 'batch', '--verdict', 'VERIFIED', '--reviewer', 'fresh-1', '--evidence', 'e', '--transcript', bt]).status, 0);
  r = run(d, ['check', '--gate', 'G']); assert.notEqual(r.status, 0); assert.match(r.stderr, /missing delivery verdict/);
  const dt = writeTranscript(d, 'delivery.txt'); assert.equal(run(d, ['record', '--gate', 'G', '--kind', 'delivery', '--verdict', 'VERIFIED', '--reviewer', 'fresh-2', '--evidence', 'e', '--transcript', dt]).status, 0);
  r = run(d, ['check', '--gate', 'G']); assert.equal(r.status, 0, r.stderr); assert.match(r.stdout, /VERIFIED/);
  writeFileSync(join(d, 'a.txt'), 'changed'); r = run(d, ['check', '--gate', 'G']); assert.notEqual(r.status, 0); assert.match(r.stderr, /fingerprint|manifest file metadata/);
});

test('§7.2 gate: FALSIFIED is locked for the same fingerprint; new manifest + re-review may pass', () => {
  const d = dir(); writeFileSync(join(d, 'a.txt'), 'a'); assert.equal(run(d, ['manifest', '--gate', 'G', '--files', 'a.txt']).status, 0);
  const ft = writeTranscript(d, 'fail.txt', { verdict: 'FALSIFIED' });
  assert.equal(run(d, ['record', '--gate', 'G', '--kind', 'batch', '--verdict', 'FALSIFIED', '--reviewer', 'fresh-1', '--evidence', 'e', '--transcript', ft]).status, 0);
  let r = run(d, ['check', '--gate', 'G']); assert.notEqual(r.status, 0);
  assert.notEqual(run(d, ['record', '--gate', 'G', '--kind', 'batch', '--verdict', 'VERIFIED', '--reviewer', 'fresh-2', '--evidence', 'e', '--transcript', writeTranscript(d, 'ok.txt')]).status, 0);
  assert.equal(run(d, ['manifest', '--gate', 'G', '--files', 'a.txt']).status, 0); r = run(d, ['check', '--gate', 'G']); assert.notEqual(r.status, 0); assert.match(r.stderr, /FALSIFIED record exists/);
  writeFileSync(join(d, 'a.txt'), 'fixed'); assert.equal(run(d, ['manifest', '--gate', 'G', '--files', 'a.txt']).status, 0);
  pass(d, 'G'); r = run(d, ['check', '--gate', 'G']); assert.equal(r.status, 0, r.stderr);
});

test('§7.2 gate: requires M10_AUDIT none and exact verdict line; no template-only or contradictory transcript', () => {
  const d = dir(); writeFileSync(join(d, 'a.txt'), 'a'); assert.equal(run(d, ['manifest', '--gate', 'G', '--files', 'a.txt']).status, 0);
  const noM10 = writeTranscript(d, 'nom10.txt', { m10: '' }); assert.notEqual(run(d, ['record', '--gate', 'G', '--kind', 'batch', '--verdict', 'VERIFIED', '--reviewer', 'fresh-1', '--evidence', 'e', '--transcript', noM10]).status, 0);
  const lie = writeTranscript(d, 'lie.txt', { extra: 'quoted VERDICT: VERIFIED\nVERDICT: FALSIFIED\n' });
  assert.notEqual(run(d, ['record', '--gate', 'G', '--kind', 'batch', '--verdict', 'VERIFIED', '--reviewer', 'fresh-1', '--evidence', 'e', '--transcript', lie]).status, 0);
  const badFind = writeTranscript(d, 'badfind.txt', { extra: 'FINDINGS: P0 blocker remains' }); assert.notEqual(run(d, ['record', '--gate', 'G', '--kind', 'batch', '--verdict', 'VERIFIED', '--reviewer', 'fresh-1', '--evidence', 'e', '--transcript', badFind]).status, 0);
  const b = writeTranscript(d, 'b.txt'); const dly = writeTranscript(d, 'd.txt', { kind: 'delivery', extra: 'delivery' });
  assert.equal(run(d, ['record', '--gate', 'G', '--kind', 'batch', '--verdict', 'VERIFIED', '--reviewer', 'same', '--evidence', 'e', '--transcript', b]).status, 0);
  assert.equal(run(d, ['record', '--gate', 'G', '--kind', 'delivery', '--verdict', 'VERIFIED', '--reviewer', 'same', '--evidence', 'e', '--transcript', dly]).status, 0);
  let r = run(d, ['check', '--gate', 'G']); assert.notEqual(r.status, 0); assert.match(r.stderr, /distinct fresh reviewers/);
});

test('§7.2 gate: manifest fields and file metadata are fingerprint-bound, gate ids cannot traverse', () => {
  const d = dir(); writeFileSync(join(d, 'a.txt'), 'a'); assert.equal(run(d, ['manifest', '--gate', 'G', '--files', 'a.txt']).status, 0); pass(d, 'G'); assert.equal(run(d, ['check', '--gate', 'G']).status, 0);
  const mp = join(d, 'attention', 'workspace', 'gates', 'G', 'manifest.json'); const before = JSON.parse(readFileSync(mp, 'utf8'));
  const m = { ...before, coverage: 'tampered' }; writeFileSync(mp, JSON.stringify(m)); let r = run(d, ['check', '--gate', 'G']); assert.notEqual(r.status, 0); assert.match(r.stderr, /manifest fingerprint mismatch/);
  writeFileSync(mp, JSON.stringify(before)); m.files[0].sha256 = 'f'.repeat(64); writeFileSync(mp, JSON.stringify(m)); r = run(d, ['check', '--gate', 'G']); assert.notEqual(r.status, 0);
  assert.notEqual(run(d, ['manifest', '--gate', '../escaped', '--files', 'a.txt']).status, 0);
});

test('§7.2 gate: --changed rejects newly added unlisted files; audit uses index and fails if a gate is missing', () => {
  const d = dir(); const git = (args: string[]) => spawnSync('git', args, { cwd: d, encoding: 'utf8' });
  assert.equal(git(['init']).status, 0); git(['config', 'user.email', 'a@b.c']); git(['config', 'user.name', 't']);
  writeFileSync(join(d, 'a.txt'), 'a'); assert.equal(git(['add', 'a.txt']).status, 0); assert.equal(git(['commit', '-m', 'init']).status, 0);
  writeFileSync(join(d, '.gitignore'), 'batch*.txt\ndelivery*.txt\n'); assert.equal(git(['add', '.gitignore']).status, 0); assert.equal(git(['commit', '-m', 'transcript ignore']).status, 0);
  writeFileSync(join(d, 'a.txt'), 'a2'); writeFileSync(join(d, 'b.txt'), 'b'); assert.equal(run(d, ['manifest', '--gate', 'G', '--changed']).status, 0); pass(d, 'G');
  writeFileSync(join(d, 'c.txt'), 'new'); let r = run(d, ['check', '--gate', 'G']); assert.notEqual(r.status, 0); assert.match(r.stderr, /changed files not covered by manifest: c\.txt/);
  assert.equal(run(d, ['manifest', '--gate', 'G', '--changed']).status, 0); pass(d, 'G', 'again');
  assert.equal(run(d, ['manifest', '--gate', 'G2', '--changed']).status, 0); pass(d, 'G2', '2'); assert.equal(run(d, ['audit']).status, 0);
  const ip = join(d, 'attention', 'workspace', 'gates', 'index.json'); const saved = readFileSync(ip, 'utf8'); writeFileSync(ip, '{"gates":[]}'); r = run(d, ['audit']); assert.notEqual(r.status, 0); assert.match(r.stderr, /missing or empty/); writeFileSync(ip, saved);
  rmSync(join(d, 'attention', 'workspace', 'gates', 'G2'), { recursive: true, force: true }); r = run(d, ['audit']); assert.notEqual(r.status, 0); assert.match(r.stdout, /FAIL G2/);
});
