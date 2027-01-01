import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { saveSources, type SourceConfig } from '../infrastructure/sources.js';

const root = resolve('.');

function runCli(env: NodeJS.ProcessEnv, ...cliArgs: string[]) {
  return spawnSync(process.execPath, ['--import', 'tsx', 'src/attention/cli.ts', ...cliArgs], { cwd: root, env, encoding: 'utf8', timeout: 60000 });
}

function writeSources(dir: string, sources: Record<string, { enabled: boolean; paths: string[] }>) {
  const src = (enabled: boolean, paths: string[]): SourceConfig => ({ enabled, consentAt: null, mode: 'read_only', paths });
  const normalized: Record<string, SourceConfig> = {};
  for (const [id, value] of Object.entries(sources)) normalized[id] = src(value.enabled, value.paths);
  saveSources({ version: 1, sources: normalized }, join(dir, 'sources.yaml'));
}

function installDshFixtures(home: string, optIns?: unknown) {
  const plugin = join(home, 'plugins', 'dsh-hozo-attention');
  mkdirSync(plugin, { recursive: true });
  writeFileSync(join(plugin, 'package.json'), JSON.stringify({ name: 'dsh-hozo-attention' }), 'utf8');
  const profile = join(home, 'profiles', 'desktop');
  mkdirSync(profile, { recursive: true });
  writeFileSync(join(profile, 'package.json'), JSON.stringify({ name: 'profile', dependencies: { 'dsh-hozo-attention': '1.0.0' } }), 'utf8');
  if (optIns !== undefined) writeFileSync(join(home, 'hozo-attention.json'), JSON.stringify(optIns), 'utf8');
}

function writeSetup(dir: string) {
  const transcriptDir = join(dir, 'claude-projects');
  const codexDir = join(dir, 'codex-sessions');
  const settingsDir = join(dir, 'claude-config');
  mkdirSync(transcriptDir, { recursive: true });
  mkdirSync(codexDir, { recursive: true });
  mkdirSync(settingsDir, { recursive: true });
  const hozoHook = { type: 'http', url: 'http://127.0.0.1:9/hook/claude', headers: { Authorization: 'Bearer secret-token-must-not-leak' } };
  writeFileSync(join(settingsDir, 'settings.json'), JSON.stringify({
    hooks: {
      PermissionRequest: [{ matcher: '', hooks: [hozoHook] }],
      PreToolUse: [{ matcher: 'AskUserQuestion', hooks: [hozoHook] }],
      PostToolUse: [{ matcher: 'AskUserQuestion', hooks: [hozoHook] }],
    },
  }), 'utf8');
  const dshHome = join(dir, 'dsh-home');
  installDshFixtures(dshHome, { approvals: true, questions: true, replies: true, secret: 'config-secret-must-not-leak' });
  const missingExe = join(dir, 'missing-claude.exe');
  writeSources(dir, {
    claude: { enabled: true, paths: [transcriptDir] },
    codex: { enabled: true, paths: [codexDir] },
    dsh: { enabled: true, paths: [] },
  });
  return { transcriptDir, codexDir, settingsDir, dshHome, missingExe };
}

test('CLI sources capabilities --json and human output report the matrix without leaking paths or tokens', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-cli-capabilities-'));
  try {
    const setup = writeSetup(dir);
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOZO_ATTENTION_DIR: dir,
      CLAUDE_CONFIG_DIR: setup.settingsDir,
      DSH_HOME: setup.dshHome,
      CODEX_HOME: join(dir, 'empty-codex-home'),
      HOZO_CLAUDE_BIN: setup.missingExe,
      HOZO_CONFIG: join(dir, 'absent-config.json'),
      HOZO_ENV_FILE: join(dir, 'absent.env'),
    };
    const json = runCli(env, 'sources', 'capabilities', '--json');
    assert.equal(json.status, 0, json.stderr);
    const view = JSON.parse(json.stdout) as { sources: Array<{ source: string; enabled: boolean; capabilities: Array<{ capability: string; support: string; state: string; evidence: string; evidenceNote: string; requirements: Array<{ code: string; met: boolean }>; limits: string[] }> }> };
    assert.deepEqual(view.sources.map(s => s.source), ['claude', 'codex', 'dsh']);
    const cell = (source: string, capability: string) => {
      const entry = view.sources.find(s => s.source === source)!;
      return entry.capabilities.find(c => c.capability === capability)!;
    };
    assert.equal(view.sources.every(s => s.enabled), true);
    assert.equal(cell('claude', 'observe').state, 'available');
    assert.equal(cell('claude', 'approval').state, 'available');
    assert.equal(cell('claude', 'question').support, 'supported');
    assert.equal(cell('claude', 'question').state, 'available');
    assert.equal(cell('claude', 'question').evidence, 'tool-executed');
    assert.deepEqual(cell('claude', 'question').requirements.map(r => ({ code: r.code, met: r.met })), [
      { code: 'source-enabled', met: true },
      { code: 'claude-question-hooks', met: true },
    ]);
    for (const limit of ['claude-question-host-permission-mode', 'claude-question-no-subagents', 'claude-question-native-fallback', 'claude-question-tool-executed-only']) {
      assert.ok(cell('claude', 'question').limits.includes(limit), 'question limit ' + limit);
    }
    assert.match(cell('claude', 'question').evidenceNote, /not an explicit approval acknowledgement, model adoption/);
    assert.equal(cell('claude', 'receipt').support, 'partial');
    assert.equal(cell('claude', 'approval').evidence, 'hook-response');
    assert.equal(cell('claude', 'reply').evidence, 'validated-run');
    // HOZO_CLAUDE_BIN points to a nonexistent path: reply/receipt must be needs_setup, not available.
    assert.equal(cell('claude', 'reply').state, 'needs_setup');
    assert.equal(cell('claude', 'receipt').state, 'needs_setup');
    assert.deepEqual(cell('claude', 'reply').requirements.map(r => ({ code: r.code, met: r.met })), [
      { code: 'source-enabled', met: true },
      { code: 'claude-transcript-or-hooks', met: true },
      { code: 'claude-cli', met: false },
    ]);
    assert.deepEqual(cell('claude', 'receipt').requirements.map(r => ({ code: r.code, met: r.met })), [
      { code: 'source-enabled', met: true },
      { code: 'claude-transcript-or-hooks', met: true },
      { code: 'claude-cli', met: false },
    ]);
    assert.equal(cell('codex', 'observe').state, 'available');
    assert.deepEqual(cell('codex', 'observe').requirements.map(r => ({ code: r.code, met: r.met })), [
      { code: 'source-enabled', met: true },
      { code: 'codex-transcript', met: true },
    ]);
    assert.equal(cell('codex', 'approval').support, 'partial');
    assert.equal(cell('codex', 'approval').state, 'needs_setup', 'CLI alone is never attached to the shared app-server');
    assert.equal(cell('codex', 'approval').evidence, 'item-outcome');
    assert.deepEqual(cell('codex', 'approval').requirements.map(r => ({ code: r.code, met: r.met })), [
      { code: 'source-enabled', met: true },
      { code: 'codex-app-server-control-socket', met: false },
      { code: 'codex-app-server-attached', met: false },
    ]);
    for (const limit of ['codex-experimental-api-declared', 'codex-approval-command-file-change-only', 'codex-approval-attach-only', 'codex-approval-first-responder-wins', 'codex-approval-resolved-not-success', 'codex-approval-item-outcome-not-delivery']) {
      assert.ok(cell('codex', 'approval').limits.includes(limit), 'approval limit ' + limit);
    }
    assert.equal(cell('codex', 'question').support, 'partial');
    assert.equal(cell('codex', 'question').state, 'needs_setup', 'CLI alone is never attached to the shared app-server');
    assert.equal(cell('codex', 'question').evidence, 'request-resolved');
    assert.deepEqual(cell('codex', 'question').requirements.map(r => ({ code: r.code, met: r.met })), [
      { code: 'source-enabled', met: true },
      { code: 'codex-app-server-control-socket', met: false },
      { code: 'codex-app-server-attached', met: false },
    ]);
    for (const limit of ['codex-experimental-api-declared', 'codex-question-mode-unsupported', 'codex-question-attach-only', 'codex-question-first-responder-wins', 'codex-question-secret-not-claimed', 'codex-question-single-answer', 'codex-question-no-adoption-proof']) {
      assert.ok(cell('codex', 'question').limits.includes(limit), 'question limit ' + limit);
    }
    assert.equal(cell('codex', 'reply').support, 'partial');
    assert.equal(cell('codex', 'reply').state, 'needs_setup', 'CLI alone is never attached to the shared app-server');
    assert.equal(cell('codex', 'reply').evidence, 'turn-outcome');
    assert.deepEqual(cell('codex', 'reply').requirements.map(r => ({ code: r.code, met: r.met })), [
      { code: 'source-enabled', met: true },
      { code: 'codex-app-server-control-socket', met: false },
      { code: 'codex-app-server-attached', met: false },
    ]);
    for (const limit of ['codex-reply-transcript-turn-end-only', 'codex-reply-existing-thread-only', 'codex-reply-explicit-user-action', 'codex-reply-idle-check-not-atomic', 'codex-reply-no-auto-retry', 'codex-reply-unconfirmed-on-uncertainty', 'codex-reply-turn-outcome-not-delivery']) {
      assert.ok(cell('codex', 'reply').limits.includes(limit), 'reply limit ' + limit);
    }
    assert.equal(cell('codex', 'receipt').support, 'unsupported');
    assert.equal(cell('codex', 'receipt').state, 'unsupported');
    assert.equal(cell('codex', 'receipt').evidence, 'none');
    for (const cap of ['observe', 'approval', 'question', 'reply', 'receipt']) assert.equal(cell('dsh', cap).state, 'available', 'dsh ' + cap);
    assert.deepEqual(cell('dsh', 'approval').requirements.map(r => [r.code, r.met]), [
      ['source-enabled', true], ['dsh-plugin-installed', true], ['dsh-plugin-registered', true], ['dsh-approvals-opt-in', true],
    ]);
    assert.deepEqual(cell('dsh', 'question').requirements.map(r => r.code).at(-1), 'dsh-questions-opt-in');
    assert.deepEqual(cell('dsh', 'reply').requirements.map(r => r.code).at(-1), 'dsh-replies-opt-in');
    assert.deepEqual(cell('dsh', 'receipt').requirements.map(r => r.code).filter(code => code.includes('opt-in')), ['dsh-receipt-channel-opt-in']);
    assert.equal(cell('dsh', 'reply').evidence, 'turn-end');
    assert.equal(cell('dsh', 'receipt').evidence, 'source-ack-or-turn-end');
    assert.match(cell('dsh', 'receipt').evidenceNote ?? '', /depends on the enabled DSH channel/);
    assert.ok(cell('dsh', 'reply').limits.includes('dsh-accepted-not-complete'));
    assert.ok(cell('dsh', 'receipt').limits.includes('turn-or-run-ended-not-delivery'));
    for (const raw of [json.stdout]) {
      for (const needle of [dir, setup.transcriptDir, setup.codexDir, setup.settingsDir, setup.dshHome, setup.missingExe, 'secret-token-must-not-leak', 'config-secret-must-not-leak', 'Bearer', 'hozo-attention.json']) {
        assert.equal(raw.includes(needle), false, 'CLI JSON must not leak ' + needle);
      }
    }

    const human = runCli(env, 'sources', 'capabilities');
    assert.equal(human.status, 0, human.stderr);
    assert.match(human.stdout, /claude \| enabled/);
    assert.match(human.stdout, /observe \| supported \| available \| evidence=source-event/);
    assert.match(human.stdout, /question \| supported \| available \| evidence=tool-executed/);
    assert.match(human.stdout, /requires: source-enabled=ok, claude-question-hooks=ok/);
    assert.match(human.stdout, /approval \| supported \| available \| evidence=hook-response/);
    assert.match(human.stdout, /reply \| supported \| needs_setup \| evidence=validated-run/);
    assert.match(human.stdout, /requires: source-enabled=ok, claude-transcript-or-hooks=ok, claude-cli=missing/);
    assert.match(human.stdout, /requires: source-enabled=ok, codex-transcript=ok/);
    assert.match(human.stdout, /approval \| partial \| needs_setup \| evidence=item-outcome/);
    assert.match(human.stdout, /question \| partial \| needs_setup \| evidence=request-resolved/);
    assert.match(human.stdout, /reply \| partial \| needs_setup \| evidence=turn-outcome/);
    assert.match(human.stdout, /requires: source-enabled=ok, codex-app-server-control-socket=missing, codex-app-server-attached=missing/);
    assert.match(human.stdout, /codex-approval-attach-only — /);
    assert.match(human.stdout, /codex-question-no-adoption-proof — /);
    assert.match(human.stdout, /receipt \| supported \| available \| evidence=source-ack-or-turn-end/);
    assert.match(human.stdout, /dsh-approvals-opt-in=ok/);
    assert.match(human.stdout, /requires: source-enabled=ok, dsh-plugin-installed=ok, dsh-plugin-registered=ok, dsh-receipt-channel-opt-in=ok/);
    assert.match(human.stdout, /dsh-accepted-not-complete — /);
    assert.match(human.stdout, /turn-or-run-ended-not-delivery — /);
    assert.equal(human.stdout.includes('secret-token-must-not-leak'), false);
    assert.match(human.stdout, /note: evidence= is the static evidence\/receipt type a capability can produce when available, not proof that a receipt exists/);
    assert.equal(human.stdout.includes('config-secret-must-not-leak'), false);
    assert.equal(human.stdout.includes(dir), false);
    for (const line of human.stdout.split('\n')) assert.ok(line.length < 2000, 'human output stays readable line by line');

    const help = runCli(env, 'sources', 'capabilities', '--help');
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, /usage: sources capabilities \[--json\]/);
    assert.match(help.stdout, /evidence= is the static evidence\/receipt type a capability can produce when available, not proof that a receipt exists/);

    const legacy = runCli(env, 'sources');
    assert.equal(legacy.status, 0, legacy.stderr);
    assert.match(legacy.stdout, /claude \| detected \| enabled/);
    assert.match(legacy.stdout, /codex \| detected \| enabled/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI sources capabilities reports needs_setup/disabled/unsupported from current setup and fails closed on broken config', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-cli-capabilities-setup-'));
  try {
    const missingTranscript = join(dir, 'no-transcript');
    const emptySettings = join(dir, 'empty-settings');
    const emptyDsh = join(dir, 'empty-dsh');
    mkdirSync(emptySettings, { recursive: true });
    mkdirSync(emptyDsh, { recursive: true });
    writeSources(dir, {
      claude: { enabled: true, paths: [missingTranscript] },
      codex: { enabled: false, paths: [] },
      dsh: { enabled: true, paths: [] },
    });
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOZO_ATTENTION_DIR: dir,
      CLAUDE_CONFIG_DIR: emptySettings,
      DSH_HOME: emptyDsh,
      CODEX_HOME: join(dir, 'empty-codex-home'),
      HOZO_CLAUDE_BIN: join(dir, 'missing-claude.exe'),
      HOZO_CONFIG: join(dir, 'absent-config.json'),
      HOZO_ENV_FILE: join(dir, 'absent.env'),
    };
    const res = runCli(env, 'sources', 'capabilities', '--json');
    assert.equal(res.status, 0, res.stderr);
    const view = JSON.parse(res.stdout) as { sources: Array<{ source: string; enabled: boolean; capabilities: Array<{ capability: string; support: string; state: string; requirements: Array<{ code: string; met: boolean }> }> }> };
    const cell = (source: string, capability: string) => {
      const entry = view.sources.find(s => s.source === source)!;
      return entry.capabilities.find(c => c.capability === capability)!;
    };
    assert.equal(cell('claude', 'observe').state, 'needs_setup');
    assert.deepEqual(cell('claude', 'observe').requirements.map(r => ({ code: r.code, met: r.met })), [
      { code: 'source-enabled', met: true },
      { code: 'claude-transcript-or-hooks', met: false },
    ]);
    assert.equal(cell('claude', 'approval').state, 'needs_setup');
    assert.equal(cell('claude', 'question').state, 'needs_setup');
    assert.deepEqual(cell('claude', 'question').requirements.map(r => ({ code: r.code, met: r.met })), [
      { code: 'source-enabled', met: true },
      { code: 'claude-question-hooks', met: false },
    ]);
    assert.equal(cell('codex', 'observe').state, 'disabled');
    assert.equal(cell('codex', 'approval').state, 'disabled');
    for (const cap of ['observe', 'approval', 'question', 'reply', 'receipt']) assert.equal(cell('dsh', cap).state, 'needs_setup', 'dsh ' + cap);

    const broken = join(dir, 'sources.yaml');
    writeFileSync(broken, 'version: 1\nsources: [\n', 'utf8');
    const brokenRes = runCli(env, 'sources', 'capabilities', '--json');
    assert.equal(brokenRes.status, 0, 'broken sources.yaml must not crash the CLI: ' + brokenRes.stderr);
    const brokenView = JSON.parse(brokenRes.stdout) as { sources: Array<{ source: string; enabled: boolean; capabilities: Array<{ capability: string; support: string; state: string }> }> };
    assert.equal(brokenView.sources.length, 3);
    for (const source of brokenView.sources) {
      assert.equal(source.enabled, false);
      for (const c of source.capabilities) {
        if (c.support === 'unsupported') assert.equal(c.state, 'unsupported');
        else assert.equal(c.state, 'disabled');
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI sources capabilities: DSH default-off opt-ins, per-channel unlock and Codex transcript path detection', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-cli-capabilities-optin-'));
  try {
    const codexMissing = join(dir, 'codex-missing');
    const emptySettings = join(dir, 'empty-settings');
    mkdirSync(emptySettings, { recursive: true });
    const dshHome = join(dir, 'dsh-home');
    installDshFixtures(dshHome);
    writeSources(dir, {
      claude: { enabled: false, paths: [] },
      codex: { enabled: true, paths: [codexMissing] },
      dsh: { enabled: true, paths: [] },
    });
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOZO_ATTENTION_DIR: dir,
      CLAUDE_CONFIG_DIR: emptySettings,
      DSH_HOME: dshHome,
      CODEX_HOME: join(dir, 'empty-codex-home'),
      HOZO_CLAUDE_BIN: join(dir, 'missing-claude.exe'),
      HOZO_CONFIG: join(dir, 'absent-config.json'),
      HOZO_ENV_FILE: join(dir, 'absent.env'),
    };
    const readView = (...args: string[]) => {
      const res = runCli(env, 'sources', 'capabilities', ...args);
      assert.equal(res.status, 0, res.stderr);
      return res.stdout;
    };
    const parse = (text: string) => JSON.parse(text) as { sources: Array<{ source: string; enabled: boolean; capabilities: Array<{ capability: string; support: string; state: string; requirements: Array<{ code: string; met: boolean }> }> }> };
    const cell = (view: ReturnType<typeof parse>, source: string, capability: string) => {
      const entry = view.sources.find(s => s.source === source)!;
      return entry.capabilities.find(c => c.capability === capability)!;
    };

    // Installed + registered, no hozo-attention.json: observe available, write/reply/receipt all default-off needs_setup.
    let view = parse(readView('--json'));
    assert.equal(cell(view, 'codex', 'observe').state, 'needs_setup', 'missing Codex transcript path');
    assert.deepEqual(cell(view, 'codex', 'observe').requirements.map(r => ({ code: r.code, met: r.met })), [
      { code: 'source-enabled', met: true },
      { code: 'codex-transcript', met: false },
    ]);
    assert.equal(cell(view, 'codex', 'approval').state, 'needs_setup', 'no shared app-server control socket in this temp CODEX_HOME');
    assert.equal(cell(view, 'dsh', 'observe').state, 'available');
    for (const cap of ['approval', 'question', 'reply', 'receipt']) assert.equal(cell(view, 'dsh', cap).state, 'needs_setup', 'dsh default-off ' + cap);
    assert.equal(cell(view, 'dsh', 'approval').requirements.find(r => r.code === 'dsh-approvals-opt-in')!.met, false);
    assert.equal(cell(view, 'dsh', 'question').requirements.find(r => r.code === 'dsh-questions-opt-in')!.met, false);
    assert.equal(cell(view, 'dsh', 'reply').requirements.find(r => r.code === 'dsh-replies-opt-in')!.met, false);
    assert.equal(cell(view, 'dsh', 'receipt').requirements.find(r => r.code === 'dsh-receipt-channel-opt-in')!.met, false);
    const humanDefault = readView();
    assert.match(humanDefault, /dsh-approvals-opt-in=missing/);
    assert.match(humanDefault, /dsh-questions-opt-in=missing/);
    assert.match(humanDefault, /dsh-replies-opt-in=missing/);
    assert.match(humanDefault, /dsh-receipt-channel-opt-in=missing/);
    assert.match(humanDefault, /codex-transcript=missing/);

    // Single opt-in unlock: approvals only -> approval + OR receipt available, question/reply still needs_setup.
    writeFileSync(join(dshHome, 'hozo-attention.json'), JSON.stringify({ approvals: true }), 'utf8');
    view = parse(readView('--json'));
    assert.equal(cell(view, 'dsh', 'approval').state, 'available');
    assert.equal(cell(view, 'dsh', 'receipt').state, 'available');
    assert.equal(cell(view, 'dsh', 'question').state, 'needs_setup');
    assert.equal(cell(view, 'dsh', 'reply').state, 'needs_setup');
    assert.deepEqual(cell(view, 'dsh', 'receipt').requirements.filter(r => r.code.includes('opt-in')).map(r => ({ code: r.code, met: r.met })), [{ code: 'dsh-receipt-channel-opt-in', met: true }]);

    writeFileSync(join(dshHome, 'hozo-attention.json'), JSON.stringify({ questions: true }), 'utf8');
    view = parse(readView('--json'));
    assert.equal(cell(view, 'dsh', 'question').state, 'available');
    assert.equal(cell(view, 'dsh', 'receipt').state, 'available');
    assert.equal(cell(view, 'dsh', 'approval').state, 'needs_setup');
    assert.equal(cell(view, 'dsh', 'reply').state, 'needs_setup');

    writeFileSync(join(dshHome, 'hozo-attention.json'), JSON.stringify({ replies: true }), 'utf8');
    view = parse(readView('--json'));
    assert.equal(cell(view, 'dsh', 'reply').state, 'available');
    assert.equal(cell(view, 'dsh', 'receipt').state, 'available');
    assert.equal(cell(view, 'dsh', 'approval').state, 'needs_setup');
    assert.equal(cell(view, 'dsh', 'question').state, 'needs_setup');

    // Non-boolean values and malformed JSON are not opt-ins.
    writeFileSync(join(dshHome, 'hozo-attention.json'), JSON.stringify({ approvals: 'true', questions: 1, replies: null }), 'utf8');
    view = parse(readView('--json'));
    for (const cap of ['approval', 'question', 'reply', 'receipt']) assert.equal(cell(view, 'dsh', cap).state, 'needs_setup', 'non-boolean opt-in ' + cap);
    writeFileSync(join(dshHome, 'hozo-attention.json'), '{ not json', 'utf8');
    view = parse(readView('--json'));
    for (const cap of ['approval', 'question', 'reply', 'receipt']) assert.equal(cell(view, 'dsh', cap).state, 'needs_setup', 'malformed opt-in ' + cap);
    assert.equal(cell(view, 'dsh', 'observe').state, 'available');

    // All opt-ins on + an existing Codex transcript path => everything available.
    writeFileSync(join(dshHome, 'hozo-attention.json'), JSON.stringify({ approvals: true, questions: true, replies: true }), 'utf8');
    const codexDir = join(dir, 'codex-sessions');
    mkdirSync(codexDir, { recursive: true });
    writeSources(dir, {
      claude: { enabled: false, paths: [] },
      codex: { enabled: true, paths: [codexDir] },
      dsh: { enabled: true, paths: [] },
    });
    view = parse(readView('--json'));
    assert.equal(cell(view, 'codex', 'observe').state, 'available');
    for (const cap of ['observe', 'approval', 'question', 'reply', 'receipt']) assert.equal(cell(view, 'dsh', cap).state, 'available', 'all opt-ins ' + cap);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
