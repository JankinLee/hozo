import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  discoverSourceCapabilityFacts,
  emptySourceCapabilityFacts,
  evaluateSourceCapabilities,
  renderSourceCapabilitiesText,
  resetSourceCapabilityCliProbeCache,
  sourceCapabilitiesView,
  type SourceCapabilitiesView,
  type SourceCapabilityFacts,
} from './source-capabilities.js';
import { saveSources, type SourceConfig } from '../infrastructure/sources.js';

function allOnFacts(overrides: Partial<SourceCapabilityFacts> = {}): SourceCapabilityFacts {
  return {
    enabled: { claude: true, codex: true, dsh: true },
    claudeObserveHooksInstalled: true,
    claudeApprovalHookInstalled: true,
    claudeQuestionHooksInstalled: true,
    claudeCliAvailable: true,
    claudeTranscriptDetected: true,
    codexTranscriptDetected: true,
    codexAppServerSocketPresent: true,
    codexAppServerAttached: true,
    dshPluginInstalled: true,
    dshPluginRegistered: true,
    dshApprovalsEnabled: true,
    dshQuestionsEnabled: true,
    dshRepliesEnabled: true,
    ...overrides,
  };
}

function cell(view: SourceCapabilitiesView, source: string, capability: string) {
  const entry = view.sources.find(s => s.source === source);
  assert.ok(entry, 'source present: ' + source);
  const found = entry!.capabilities.find(c => c.capability === capability);
  assert.ok(found, 'capability present: ' + source + '.' + capability);
  return found!;
}

function writeSourcesFile(file: string, opts: { claudeEnabled?: boolean; claudePath?: string; codexEnabled?: boolean; codexPath?: string; dshEnabled?: boolean } = {}) {
  const src = (enabled: boolean, paths: string[]): SourceConfig => ({ enabled, consentAt: null, mode: 'read_only', paths });
  saveSources({
    version: 1,
    sources: {
      claude: src(opts.claudeEnabled === true, opts.claudePath ? [opts.claudePath] : []),
      codex: src(opts.codexEnabled === true, opts.codexPath ? [opts.codexPath] : []),
      dsh: src(opts.dshEnabled === true, []),
    },
  }, file);
}

function writeClaudeHooks(settingsPath: string, opts: { hozo?: boolean; token?: string; event?: string; type?: string; question?: boolean } = {}) {
  const event = opts.event ?? 'PermissionRequest';
  const handlers = opts.hozo === false
    ? [{ type: 'http', url: 'http://127.0.0.1:9/not-hozo', headers: { Authorization: 'Bearer other' } }]
    : [{ type: opts.type ?? 'http', url: 'http://127.0.0.1:9/hook/claude', headers: { Authorization: 'Bearer ' + (opts.token ?? 'secret-token') } }];
  const hooks: Record<string, unknown> = { [event]: [{ matcher: '', hooks: handlers }] };
  if (opts.question) {
    const questionHandlers = opts.hozo === false
      ? [{ type: 'http', url: 'http://127.0.0.1:9/not-hozo', headers: { Authorization: 'Bearer other' } }]
      : [{ type: 'http', url: 'http://127.0.0.1:9/hook/claude', headers: { Authorization: 'Bearer ' + (opts.token ?? 'secret-token') } }];
    hooks.PreToolUse = [{ matcher: 'AskUserQuestion', hooks: questionHandlers }];
    hooks.PostToolUse = [{ matcher: 'AskUserQuestion', hooks: questionHandlers }];
  }
  writeFileSync(settingsPath, JSON.stringify({ hooks }), 'utf8');
}

function installDshPluginFixture(home: string) {
  const target = join(home, 'plugins', 'dsh-hozo-attention');
  mkdirSync(target, { recursive: true });
  writeFileSync(join(target, 'package.json'), JSON.stringify({ name: 'dsh-hozo-attention', version: '0.0.0' }), 'utf8');
}

function registerDshProfileFixture(home: string, profile = 'desktop') {
  const dir = join(home, 'profiles', profile);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'profile-' + profile, dependencies: { 'dsh-hozo-attention': 'file:../../plugins/dsh-hozo-attention' } }), 'utf8');
}

function writeDshOptIns(home: string, value: unknown) {
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, 'hozo-attention.json'), JSON.stringify(value), 'utf8');
}

test('evaluateSourceCapabilities honors manifest order and maps disabled/unsupported states', () => {
  const disabled = evaluateSourceCapabilities(emptySourceCapabilityFacts());
  assert.deepEqual(disabled.sources.map(s => s.source), ['claude', 'codex', 'dsh']);
  for (const source of disabled.sources) {
    assert.equal(source.enabled, false);
    assert.deepEqual(source.capabilities.map(c => c.capability), ['observe', 'approval', 'question', 'reply', 'receipt']);
    for (const c of source.capabilities) {
      if (c.support === 'unsupported') assert.equal(c.state, 'unsupported', source.source + '.' + c.capability);
      else assert.equal(c.state, 'disabled', source.source + '.' + c.capability);
      assert.deepEqual(c.requirements.map(r => [r.code, r.met]), c.requirements.map(r => [r.code, false]));
    }
  }
  assert.equal(cell(disabled, 'claude', 'question').state, 'disabled');
  assert.equal(cell(disabled, 'codex', 'approval').state, 'disabled');
  assert.equal(cell(disabled, 'codex', 'reply').state, 'disabled');
  assert.equal(cell(disabled, 'dsh', 'approval').state, 'disabled');
  // evidence is a static specification type even for disabled/unsupported cells, never a current receipt claim.
  const disabledObserve = cell(disabled, 'claude', 'observe');
  assert.equal(disabledObserve.evidence, 'source-event');
  assert.match(disabledObserve.evidenceNote, /Static evidence type when available/);
  assert.match(disabledObserve.evidenceNote, /Not a claim that an event or receipt has already been received/);
  const unsupportedReceipt = cell(disabled, 'codex', 'receipt');
  assert.equal(unsupportedReceipt.evidence, 'none');
  assert.match(unsupportedReceipt.evidenceNote, /static specification only/);
});

test('evaluateSourceCapabilities: enabled sources with all setup facts available become available', () => {
  const view = evaluateSourceCapabilities(allOnFacts());
  assert.deepEqual(view.sources.map(s => [s.source, s.enabled]), [['claude', true], ['codex', true], ['dsh', true]]);
  for (const cap of ['observe', 'approval', 'question', 'reply', 'receipt']) assert.equal(cell(view, 'claude', cap).state, 'available', 'claude ' + cap);
  assert.equal(cell(view, 'claude', 'receipt').support, 'partial');
  assert.equal(cell(view, 'codex', 'observe').state, 'available');
  assert.equal(cell(view, 'codex', 'approval').state, 'available');
  assert.equal(cell(view, 'codex', 'approval').support, 'partial');
  assert.equal(cell(view, 'codex', 'approval').evidence, 'item-outcome');
  assert.equal(cell(view, 'codex', 'question').state, 'available');
  assert.equal(cell(view, 'codex', 'question').support, 'partial');
  assert.equal(cell(view, 'codex', 'question').evidence, 'request-resolved');
  assert.equal(cell(view, 'codex', 'reply').state, 'available');
  assert.equal(cell(view, 'codex', 'reply').support, 'partial');
  assert.equal(cell(view, 'codex', 'reply').evidence, 'turn-outcome');
  assert.deepEqual(cell(view, 'codex', 'reply').requirements.map(r => [r.code, r.met]), [
    ['source-enabled', true],
    ['codex-app-server-control-socket', true],
    ['codex-app-server-attached', true],
  ]);
  assert.equal(cell(view, 'codex', 'receipt').state, 'unsupported');
  for (const cap of ['observe', 'approval', 'question', 'reply', 'receipt']) assert.equal(cell(view, 'dsh', cap).state, 'available', 'dsh ' + cap);
});

test('unsupported never becomes available, even with every setup fact true or malformed enabled data', () => {
  const facts = allOnFacts();
  for (const support of ['unsupported']) {
    for (const view of [evaluateSourceCapabilities(facts), evaluateSourceCapabilities({ ...facts, enabled: { claude: true, codex: true, dsh: true, extra: true } })]) {
      for (const source of view.sources) {
        for (const c of source.capabilities) {
          if (c.support === support) {
            assert.equal(c.state, 'unsupported', source.source + '.' + c.capability + ' must never be available');
            assert.equal(c.evidence, 'none');
            assert.notEqual(c.state as string, 'available');
          }
        }
      }
    }
  }
});

test('Claude setup requirements drive observe/approval/reply/receipt states honestly', () => {
  const enabledOnly = evaluateSourceCapabilities(allOnFacts({ claudeObserveHooksInstalled: false, claudeApprovalHookInstalled: false, claudeQuestionHooksInstalled: false, claudeCliAvailable: false, claudeTranscriptDetected: false }));
  assert.equal(cell(enabledOnly, 'claude', 'observe').state, 'needs_setup');
  assert.equal(cell(enabledOnly, 'claude', 'approval').state, 'needs_setup');
  assert.equal(cell(enabledOnly, 'claude', 'question').state, 'needs_setup');
  assert.equal(cell(enabledOnly, 'claude', 'reply').state, 'needs_setup');
  assert.equal(cell(enabledOnly, 'claude', 'receipt').state, 'needs_setup');
  assert.deepEqual(cell(enabledOnly, 'claude', 'observe').requirements.map(r => ({ code: r.code, met: r.met })), [
    { code: 'source-enabled', met: true },
    { code: 'claude-transcript-or-hooks', met: false },
  ]);

  // Stop-only observation hook: observe can use hooks but approval still needs PermissionRequest.
  const stopHookOnly = evaluateSourceCapabilities(allOnFacts({ claudeObserveHooksInstalled: true, claudeApprovalHookInstalled: false, claudeQuestionHooksInstalled: false, claudeCliAvailable: false, claudeTranscriptDetected: false }));
  assert.equal(cell(stopHookOnly, 'claude', 'observe').state, 'available', 'a supported observation hook enables observe');
  assert.equal(cell(stopHookOnly, 'claude', 'approval').state, 'needs_setup', 'non-PermissionRequest hook must not enable approval');
  assert.equal(cell(stopHookOnly, 'claude', 'approval').requirements.find(r => r.code === 'claude-hooks')!.met, false);
  assert.equal(cell(stopHookOnly, 'claude', 'question').state, 'needs_setup');
  assert.equal(cell(stopHookOnly, 'claude', 'reply').state, 'needs_setup');

  const approvalHookOnly = evaluateSourceCapabilities(allOnFacts({ claudeObserveHooksInstalled: true, claudeApprovalHookInstalled: true, claudeQuestionHooksInstalled: false, claudeCliAvailable: false, claudeTranscriptDetected: false }));
  assert.equal(cell(approvalHookOnly, 'claude', 'observe').state, 'available');
  assert.equal(cell(approvalHookOnly, 'claude', 'approval').state, 'available');
  assert.equal(cell(approvalHookOnly, 'claude', 'question').state, 'needs_setup', 'approval hooks do not enable question hooks');
  assert.equal(cell(approvalHookOnly, 'claude', 'reply').state, 'needs_setup');
  assert.equal(cell(approvalHookOnly, 'claude', 'receipt').state, 'needs_setup');

  const transcriptOnly = evaluateSourceCapabilities(allOnFacts({ claudeObserveHooksInstalled: false, claudeApprovalHookInstalled: false, claudeQuestionHooksInstalled: false, claudeCliAvailable: false, claudeTranscriptDetected: true }));
  assert.equal(cell(transcriptOnly, 'claude', 'observe').state, 'available', 'transcript polling observes');
  assert.equal(cell(transcriptOnly, 'claude', 'approval').state, 'needs_setup', 'approval needs hooks');
  assert.equal(cell(transcriptOnly, 'claude', 'question').state, 'needs_setup', 'question needs AskUserQuestion hooks');

  const transcriptAndCli = evaluateSourceCapabilities(allOnFacts({ claudeObserveHooksInstalled: false, claudeApprovalHookInstalled: false, claudeQuestionHooksInstalled: false, claudeCliAvailable: true, claudeTranscriptDetected: true }));
  assert.equal(cell(transcriptAndCli, 'claude', 'observe').state, 'available');
  assert.equal(cell(transcriptAndCli, 'claude', 'approval').state, 'needs_setup');
  assert.equal(cell(transcriptAndCli, 'claude', 'reply').state, 'available', 'reply needs observe precondition + CLI');
  assert.equal(cell(transcriptAndCli, 'claude', 'receipt').state, 'available');
  assert.deepEqual(cell(transcriptAndCli, 'claude', 'reply').requirements.map(r => ({ code: r.code, met: r.met })), [
    { code: 'source-enabled', met: true },
    { code: 'claude-transcript-or-hooks', met: true },
    { code: 'claude-cli', met: true },
  ]);

  const hookAndCli = evaluateSourceCapabilities(allOnFacts({ claudeObserveHooksInstalled: true, claudeApprovalHookInstalled: false, claudeCliAvailable: true, claudeTranscriptDetected: false }));
  assert.equal(cell(hookAndCli, 'claude', 'reply').state, 'available', 'a supported observation hook satisfies the reply observation precondition');
  assert.equal(cell(hookAndCli, 'claude', 'receipt').state, 'available');
  assert.equal(cell(hookAndCli, 'claude', 'question').state, 'available', 'question hooks are independent of approval hooks');

  // CLI without transcript or hooks: no replyable card can ever appear, so reply/receipt are not available.
  const cliOnly = evaluateSourceCapabilities(allOnFacts({ claudeObserveHooksInstalled: false, claudeApprovalHookInstalled: false, claudeQuestionHooksInstalled: false, claudeCliAvailable: true, claudeTranscriptDetected: false }));
  assert.equal(cell(cliOnly, 'claude', 'observe').state, 'needs_setup');
  assert.equal(cell(cliOnly, 'claude', 'question').state, 'needs_setup');
  assert.equal(cell(cliOnly, 'claude', 'reply').state, 'needs_setup', 'reply requires the observation precondition');
  assert.equal(cell(cliOnly, 'claude', 'receipt').state, 'needs_setup', 'receipt requires the observation precondition');
  assert.deepEqual(cell(cliOnly, 'claude', 'reply').requirements.map(r => [r.code, r.met]), [['source-enabled', true], ['claude-transcript-or-hooks', false], ['claude-cli', true]]);

  const disabled = evaluateSourceCapabilities(allOnFacts({ enabled: { claude: false, codex: true, dsh: true } }));
  for (const cap of ['observe', 'approval', 'question', 'reply', 'receipt']) assert.equal(cell(disabled, 'claude', cap).state, 'disabled');
  assert.equal(cell(disabled, 'claude', 'question').state, 'disabled');
  assert.deepEqual(cell(disabled, 'claude', 'reply').requirements.map(r => r.met), [false, true, true]);
});

test('Codex observe requires at least one existing configured transcript path', () => {
  const missing = evaluateSourceCapabilities(allOnFacts({ codexTranscriptDetected: false }));
  assert.equal(cell(missing, 'codex', 'observe').state, 'needs_setup');
  assert.deepEqual(cell(missing, 'codex', 'observe').requirements.map(r => ({ code: r.code, met: r.met })), [
    { code: 'source-enabled', met: true },
    { code: 'codex-transcript', met: false },
  ]);
  assert.equal(cell(missing, 'codex', 'approval').state, 'available', 'approval needs the running app-server, not a transcript path');
  assert.equal(cell(missing, 'codex', 'question').state, 'available', 'question needs the running app-server, not a transcript path');
  assert.equal(cell(missing, 'codex', 'reply').state, 'available', 'reply needs the running app-server, not a transcript path');
  assert.equal(cell(missing, 'codex', 'receipt').state, 'unsupported');
  const present = evaluateSourceCapabilities(allOnFacts({ codexTranscriptDetected: true }));
  assert.equal(cell(present, 'codex', 'observe').state, 'available');
  const disabled = evaluateSourceCapabilities(allOnFacts({ enabled: { claude: true, codex: false, dsh: true }, codexTranscriptDetected: false }));
  assert.equal(cell(disabled, 'codex', 'observe').state, 'disabled');
});

test('DSH requires installed AND registered plugin; default opt-ins are off and each channel gates its capability', () => {
  const facts = allOnFacts();
  const installedOnly = evaluateSourceCapabilities({ ...facts, dshPluginRegistered: false });
  for (const cap of ['observe', 'approval', 'question', 'reply', 'receipt']) {
    assert.equal(cell(installedOnly, 'dsh', cap).state, 'needs_setup', 'installed-only ' + cap);
    assert.equal(cell(installedOnly, 'dsh', cap).requirements.find(r => r.code === 'dsh-plugin-registered')!.met, false);
  }
  const registeredOnly = evaluateSourceCapabilities({ ...facts, dshPluginInstalled: false });
  for (const cap of ['observe', 'approval', 'question', 'reply', 'receipt']) {
    assert.equal(cell(registeredOnly, 'dsh', cap).state, 'needs_setup', 'registered-only ' + cap);
    assert.equal(cell(registeredOnly, 'dsh', cap).requirements.find(r => r.code === 'dsh-plugin-installed')!.met, false);
  }
  const both = evaluateSourceCapabilities(facts);
  for (const cap of ['observe', 'approval', 'question', 'reply', 'receipt']) assert.equal(cell(both, 'dsh', cap).state, 'available', 'all opted in ' + cap);

  const defaultOff = evaluateSourceCapabilities({ ...facts, dshApprovalsEnabled: false, dshQuestionsEnabled: false, dshRepliesEnabled: false });
  assert.equal(cell(defaultOff, 'dsh', 'observe').state, 'available', 'observe needs no write opt-in');
  assert.equal(cell(defaultOff, 'dsh', 'approval').state, 'needs_setup');
  assert.equal(cell(defaultOff, 'dsh', 'question').state, 'needs_setup');
  assert.equal(cell(defaultOff, 'dsh', 'reply').state, 'needs_setup');
  assert.equal(cell(defaultOff, 'dsh', 'receipt').state, 'needs_setup', 'receipt requires at least one channel');
  assert.equal(cell(defaultOff, 'dsh', 'approval').requirements.find(r => r.code === 'dsh-approvals-opt-in')!.met, false);
  assert.equal(cell(defaultOff, 'dsh', 'question').requirements.find(r => r.code === 'dsh-questions-opt-in')!.met, false);
  assert.equal(cell(defaultOff, 'dsh', 'reply').requirements.find(r => r.code === 'dsh-replies-opt-in')!.met, false);
  assert.equal(cell(defaultOff, 'dsh', 'receipt').requirements.find(r => r.code === 'dsh-receipt-channel-opt-in')!.met, false);

  const approvalsOnly = evaluateSourceCapabilities({ ...facts, dshApprovalsEnabled: true, dshQuestionsEnabled: false, dshRepliesEnabled: false });
  assert.equal(cell(approvalsOnly, 'dsh', 'approval').state, 'available');
  assert.equal(cell(approvalsOnly, 'dsh', 'question').state, 'needs_setup');
  assert.equal(cell(approvalsOnly, 'dsh', 'reply').state, 'needs_setup');
  assert.equal(cell(approvalsOnly, 'dsh', 'receipt').state, 'available', 'receipt OR satisfied by approvals only');

  const questionsOnly = evaluateSourceCapabilities({ ...facts, dshApprovalsEnabled: false, dshQuestionsEnabled: true, dshRepliesEnabled: false });
  assert.equal(cell(questionsOnly, 'dsh', 'question').state, 'available');
  assert.equal(cell(questionsOnly, 'dsh', 'approval').state, 'needs_setup');
  assert.equal(cell(questionsOnly, 'dsh', 'reply').state, 'needs_setup');
  assert.equal(cell(questionsOnly, 'dsh', 'receipt').state, 'available', 'receipt OR satisfied by questions only');

  const repliesOnly = evaluateSourceCapabilities({ ...facts, dshApprovalsEnabled: false, dshQuestionsEnabled: false, dshRepliesEnabled: true });
  assert.equal(cell(repliesOnly, 'dsh', 'reply').state, 'available');
  assert.equal(cell(repliesOnly, 'dsh', 'approval').state, 'needs_setup');
  assert.equal(cell(repliesOnly, 'dsh', 'question').state, 'needs_setup');
  assert.equal(cell(repliesOnly, 'dsh', 'receipt').state, 'available', 'receipt OR satisfied by replies only');

  const receiptOptIns = cell(approvalsOnly, 'dsh', 'receipt').requirements.filter(r => r.code.includes('opt-in'));
  assert.deepEqual(receiptOptIns.map(r => r.code), ['dsh-receipt-channel-opt-in'], 'receipt exposes one OR requirement, never three mandatory flags');
});

test('discoverSourceCapabilityFacts reads temp setup files, fails closed on broken config and never exposes paths/tokens', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-capability-discover-'));
  try {
    const sourcesPath = join(dir, 'sources.yaml');
    const transcriptDir = join(dir, 'claude-projects');
    mkdirSync(transcriptDir, { recursive: true });
    const codexDir = join(dir, 'codex-sessions');
    mkdirSync(codexDir, { recursive: true });
    const settings = join(dir, 'claude-settings.json');
    const dshHome = join(dir, 'dsh-home');
    const exe = join(dir, 'claude.exe');
    writeFileSync(exe, 'placeholder', 'utf8');
    writeClaudeHooks(settings, { hozo: true, token: 'secret-token-must-not-leak', question: true });
    installDshPluginFixture(dshHome);
    registerDshProfileFixture(dshHome);
    writeDshOptIns(dshHome, { approvals: true, questions: true, replies: true, secret: 'config-secret-must-not-leak' });
    writeSourcesFile(sourcesPath, { claudeEnabled: true, claudePath: transcriptDir, codexEnabled: true, codexPath: codexDir, dshEnabled: true });

    const opts = { sourcesPath, claudeSettingsPath: settings, dshHome, resolveClaudeExe: () => exe, claudeCliVersion: () => '2.1.283', codexControlSocketPresent: false };
    const facts = discoverSourceCapabilityFacts(opts);
    assert.deepEqual(facts.enabled, { claude: true, codex: true, dsh: true });
    assert.equal(facts.claudeObserveHooksInstalled, true);
    assert.equal(facts.claudeApprovalHookInstalled, true);
    assert.equal(facts.claudeQuestionHooksInstalled, true);
    assert.equal(facts.claudeCliAvailable, true);
    assert.equal(facts.claudeTranscriptDetected, true);
    assert.equal(facts.codexTranscriptDetected, true);
    assert.equal(facts.codexAppServerSocketPresent, false);
    assert.equal(facts.codexAppServerAttached, false);
    assert.equal(facts.dshPluginInstalled, true);
    assert.equal(facts.dshPluginRegistered, true);
    assert.equal(facts.dshApprovalsEnabled, true);
    assert.equal(facts.dshQuestionsEnabled, true);
    assert.equal(facts.dshRepliesEnabled, true);

    const view = sourceCapabilitiesView(opts);
    assert.equal(cell(view, 'claude', 'observe').state, 'available');
    assert.equal(cell(view, 'claude', 'approval').state, 'available');
    assert.equal(cell(view, 'claude', 'reply').state, 'available');
    assert.equal(cell(view, 'claude', 'question').state, 'available');
    assert.equal(cell(view, 'claude', 'receipt').state, 'available');
    assert.equal(cell(view, 'codex', 'observe').state, 'available');
  assert.equal(cell(view, 'codex', 'approval').state, 'needs_setup', 'socket presence alone or a transcript path never makes approval available');
  assert.equal(cell(view, 'codex', 'question').state, 'needs_setup', 'socket presence alone or a transcript path never makes question available');
    assert.deepEqual(cell(view, 'codex', 'approval').requirements.map(r => ({ code: r.code, met: r.met })), [
      { code: 'source-enabled', met: true },
      { code: 'codex-app-server-control-socket', met: false },
      { code: 'codex-app-server-attached', met: false },
    ]);
    assert.equal(cell(view, 'dsh', 'question').state, 'available');
    assert.equal(cell(view, 'dsh', 'receipt').evidence, 'source-ack-or-turn-end', 'receipt can be ack or turn-end depending on the enabled channel');
    assert.match(cell(view, 'dsh', 'receipt').evidenceNote, /source plugin ack/);
    assert.match(cell(view, 'dsh', 'receipt').evidenceNote, /correlated turn-end/);
    assert.match(cell(view, 'dsh', 'receipt').evidenceNote, /depends on the enabled DSH channel/);
    const receiptRequirement = cell(view, 'dsh', 'receipt').requirements.find(r => r.code === 'dsh-receipt-channel-opt-in');
    assert.ok(receiptRequirement);
    assert.match(receiptRequirement!.note, /at least one of approvals \/ questions \/ replies/);
    assert.match(receiptRequirement!.note, /this is an OR, not three separate requirements/);

    const serialized = JSON.stringify(view);
    const rendered = renderSourceCapabilitiesText(view);
    for (const needle of [dir, transcriptDir, codexDir, settings, dshHome, exe, 'secret-token-must-not-leak', 'config-secret-must-not-leak', 'Authorization', 'Bearer', 'hozo-attention.json']) {
      assert.equal(serialized.includes(needle), false, 'API view must not leak ' + needle);
      assert.equal(rendered.includes(needle), false, 'CLI text must not leak ' + needle);
    }
    assert.match(rendered, /claude \| enabled/);
    assert.match(rendered, /observe \| supported \| available \| evidence=source-event/);
    assert.match(rendered, /question \| supported \| available \| evidence=tool-executed/);
    assert.match(rendered, /requires: source-enabled=ok, claude-question-hooks=ok/);
    assert.match(rendered, /requires: source-enabled=ok, claude-transcript-or-hooks=ok, claude-cli=ok/);
    assert.match(rendered, /requires: source-enabled=ok, codex-transcript=ok/);
    assert.match(rendered, /requires: source-enabled=ok, dsh-plugin-installed=ok, dsh-plugin-registered=ok, dsh-approvals-opt-in=ok/);
    assert.match(rendered, /requires: source-enabled=ok, dsh-plugin-installed=ok, dsh-plugin-registered=ok, dsh-receipt-channel-opt-in=ok/);
    assert.match(rendered, /dsh-accepted-not-complete — /);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('discovery tolerates missing/malformed settings, absent DSH plugin, missing transcripts and resolver failures', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-capability-missing-'));
  try {
    const sourcesPath = join(dir, 'sources.yaml');
    writeSourcesFile(sourcesPath, {
      claudeEnabled: true,
      claudePath: join(dir, 'does-not-exist-claude'),
      codexEnabled: true,
      codexPath: join(dir, 'does-not-exist-codex'),
      dshEnabled: true,
    });
    const settings = join(dir, 'absent-settings.json');
    const dshHome = join(dir, 'dsh-home');
    const failing = () => { throw new Error('Claude CLI executable not found; set HOZO_CLAUDE_BIN'); };
    const facts = discoverSourceCapabilityFacts({ sourcesPath, claudeSettingsPath: settings, dshHome, resolveClaudeExe: failing, codexControlSocketPresent: false });
    assert.equal(facts.enabled.claude, true);
    assert.equal(facts.claudeTranscriptDetected, false);
    assert.equal(facts.codexTranscriptDetected, false);
    assert.equal(facts.claudeObserveHooksInstalled, false);
    assert.equal(facts.claudeApprovalHookInstalled, false);
    assert.equal(facts.claudeQuestionHooksInstalled, false);
    assert.equal(facts.claudeCliAvailable, false);
    assert.equal(facts.dshPluginInstalled, false);
    assert.equal(facts.dshPluginRegistered, false);
    assert.equal(facts.dshApprovalsEnabled, false);
    assert.equal(facts.dshQuestionsEnabled, false);
    assert.equal(facts.dshRepliesEnabled, false);
    const view = sourceCapabilitiesView({ sourcesPath, claudeSettingsPath: settings, dshHome, resolveClaudeExe: () => '', codexControlSocketPresent: false });
    for (const cap of ['observe', 'approval', 'question', 'reply', 'receipt']) assert.equal(cell(view, 'claude', cap).state, 'needs_setup', 'claude ' + cap);
    for (const cap of ['observe', 'approval', 'question', 'reply', 'receipt']) assert.equal(cell(view, 'dsh', cap).state, 'needs_setup', 'dsh ' + cap);
    assert.equal(cell(view, 'codex', 'observe').state, 'needs_setup', 'codex needs an existing configured transcript path');
    assert.deepEqual(cell(view, 'codex', 'observe').requirements.map(r => ({ code: r.code, met: r.met })), [
      { code: 'source-enabled', met: true },
      { code: 'codex-transcript', met: false },
    ]);
    assert.equal(cell(view, 'codex', 'approval').state, 'needs_setup');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Codex approval needs socket presence AND live attachment; socket alone stays needs_setup', () => {
  const socketOnly = evaluateSourceCapabilities(allOnFacts({ codexAppServerSocketPresent: true, codexAppServerAttached: false }));
  assert.equal(cell(socketOnly, 'codex', 'approval').state, 'needs_setup');
  assert.equal(cell(socketOnly, 'codex', 'question').state, 'needs_setup');
  assert.deepEqual(cell(socketOnly, 'codex', 'approval').requirements.map(r => ({ code: r.code, met: r.met })), [
    { code: 'source-enabled', met: true },
    { code: 'codex-app-server-control-socket', met: true },
    { code: 'codex-app-server-attached', met: false },
  ]);
  assert.equal(cell(evaluateSourceCapabilities(allOnFacts()), 'codex', 'approval').state, 'available');
  assert.equal(cell(evaluateSourceCapabilities(allOnFacts()), 'codex', 'question').state, 'available');
  assert.equal(cell(evaluateSourceCapabilities(allOnFacts({ codexAppServerSocketPresent: false })), 'codex', 'approval').state, 'needs_setup');
  assert.equal(cell(evaluateSourceCapabilities(allOnFacts({ codexAppServerSocketPresent: false })), 'codex', 'question').state, 'needs_setup');
  assert.equal(cell(evaluateSourceCapabilities(allOnFacts({ codexAppServerAttached: false })), 'codex', 'question').state, 'needs_setup', 'live attachment is required for question');
  assert.equal(cell(evaluateSourceCapabilities(allOnFacts({ enabled: { claude: true, codex: false, dsh: true } })), 'codex', 'approval').state, 'disabled');
  assert.equal(cell(evaluateSourceCapabilities(allOnFacts({ enabled: { claude: true, codex: false, dsh: true } })), 'codex', 'question').state, 'disabled');
});

test('Claude hook probing is per capability: Stop-only observe vs PermissionRequest approval; non-http and malformed fail closed', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-capability-hooks-'));
  try {
    const transcriptDir = join(dir, 'claude-projects');
    mkdirSync(transcriptDir, { recursive: true });
    const sourcesPath = join(dir, 'sources.yaml');
    writeSourcesFile(sourcesPath, { claudeEnabled: true, claudePath: join(dir, 'missing-transcript') });
    const dshHome = join(dir, 'dsh');
    const settings = join(dir, 'settings.json');
    const base = { sourcesPath, claudeSettingsPath: settings, dshHome, resolveClaudeExe: () => { throw new Error('missing'); } };
    writeClaudeHooks(settings, { hozo: true, event: 'Stop' });
    let view = sourceCapabilitiesView(base);
    assert.equal(cell(view, 'claude', 'observe').state, 'available', 'Stop is a supported observation hook');
    assert.equal(cell(view, 'claude', 'approval').state, 'needs_setup', 'Stop-only hook must not enable approval');
    assert.equal(cell(view, 'claude', 'approval').requirements.find(r => r.code === 'claude-hooks')!.met, false);
    assert.equal(cell(view, 'claude', 'question').state, 'needs_setup', 'Stop-only hook must not enable questions');
    writeClaudeHooks(settings, { hozo: true, event: 'PermissionRequest', type: 'command' });
    view = sourceCapabilitiesView(base);
    assert.equal(cell(view, 'claude', 'observe').state, 'needs_setup', 'non-http handler is not a hook event');
    assert.equal(cell(view, 'claude', 'approval').state, 'needs_setup', 'non-http PermissionRequest must not enable approval');
    writeClaudeHooks(settings, { hozo: true, event: 'PermissionRequest' });
    view = sourceCapabilitiesView(base);
    assert.equal(cell(view, 'claude', 'observe').state, 'available');
    assert.equal(cell(view, 'claude', 'approval').state, 'available');
    assert.equal(cell(view, 'claude', 'question').state, 'needs_setup', 'PermissionRequest alone does not enable AskUserQuestion questions');
    writeClaudeHooks(settings, { hozo: true, event: 'PermissionRequest', question: true });
    view = sourceCapabilitiesView(base);
    assert.equal(cell(view, 'claude', 'question').state, 'available', 'both AskUserQuestion hooks enable questions');
    const questionCell = cell(view, 'claude', 'question');
    assert.equal(questionCell.evidence, 'tool-executed');
    assert.deepEqual(questionCell.requirements.map(r => ({ code: r.code, met: r.met })), [
      { code: 'source-enabled', met: true },
      { code: 'claude-question-hooks', met: true },
    ]);
    writeFileSync(settings, JSON.stringify({ hooks: {
      PreToolUse: [{ matcher: 'AskUserQuestion', hooks: [{ type: 'http', url: 'http://127.0.0.1:9/hook/claude' }] }],
      PostToolUse: [{ matcher: '', hooks: [{ type: 'http', url: 'http://127.0.0.1:9/hook/claude' }] }],
    } }), 'utf8');
    view = sourceCapabilitiesView(base);
    assert.equal(cell(view, 'claude', 'question').state, 'needs_setup', 'PostToolUse without the AskUserQuestion matcher does not count');
    writeFileSync(settings, '{ not json', 'utf8');
    view = sourceCapabilitiesView(base);
    assert.equal(cell(view, 'claude', 'observe').state, 'needs_setup');
    assert.equal(cell(view, 'claude', 'approval').state, 'needs_setup');
    assert.equal(cell(view, 'claude', 'question').state, 'needs_setup');
    writeFileSync(settings, JSON.stringify({ hooks: { PermissionRequest: { matcher: '', hooks: [] } } }), 'utf8');
    view = sourceCapabilitiesView(base);
    assert.equal(cell(view, 'claude', 'observe').state, 'needs_setup');
    assert.equal(cell(view, 'claude', 'approval').state, 'needs_setup');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Claude CLI requirement checks executable existence and minimum version 2.1.259; fail closed on missing/old/unparsable/timeouts', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-capability-cli-'));
  try {
    const sourcesPath = join(dir, 'sources.yaml');
    const transcriptDir = join(dir, 'claude-projects');
    mkdirSync(transcriptDir, { recursive: true });
    const settings = join(dir, 'settings.json');
    writeClaudeHooks(settings, { hozo: true });
    const dshHome = join(dir, 'dsh');
    writeSourcesFile(sourcesPath, { claudeEnabled: true, claudePath: transcriptDir });
    const missingExe = join(dir, 'missing-claude.exe');
    const base = { sourcesPath, claudeSettingsPath: settings, dshHome };

    let versionCalled = 0;
    let facts = discoverSourceCapabilityFacts({ ...base, resolveClaudeExe: () => missingExe, claudeCliVersion: () => { versionCalled++; return '2.1.283'; } });
    assert.equal(facts.claudeCliAvailable, false, 'a resolver string for a nonexistent path is not available');
    assert.equal(versionCalled, 0, 'nonexistent executable is rejected before any version probe');
    let view = sourceCapabilitiesView({ ...base, resolveClaudeExe: () => missingExe });
    assert.equal(cell(view, 'claude', 'observe').state, 'available');
    assert.equal(cell(view, 'claude', 'approval').state, 'available');
    assert.equal(cell(view, 'claude', 'reply').state, 'needs_setup');
    assert.equal(cell(view, 'claude', 'receipt').state, 'needs_setup');

    // HOZO_CLAUDE_BIN pointing at a nonexistent path must fail closed (explicit env override, restored below).
    const previousBin = process.env.HOZO_CLAUDE_BIN;
    try {
      process.env.HOZO_CLAUDE_BIN = missingExe;
      facts = discoverSourceCapabilityFacts({ ...base, claudeCliVersion: () => '2.1.283' });
      assert.equal(facts.claudeCliAvailable, false, 'nonexistent HOZO_CLAUDE_BIN is not available');
    } finally {
      if (previousBin === undefined) delete process.env.HOZO_CLAUDE_BIN; else process.env.HOZO_CLAUDE_BIN = previousBin;
    }

    const exe = join(dir, 'claude.exe');
    writeFileSync(exe, 'placeholder', 'utf8');
    const probe = (version?: string | (() => string | undefined), overrides: Record<string, unknown> = {}) => {
      const opts = { ...base, resolveClaudeExe: () => exe, claudeCliVersion: typeof version === 'function' ? version : () => version, ...overrides };
      return discoverSourceCapabilityFacts(opts);
    };
    assert.equal(probe('2.1.258').claudeCliAvailable, false, 'old version is needs_setup');
    assert.equal(probe('2.1.259').claudeCliAvailable, true, 'minimum version 2.1.259 is supported');
    assert.equal(probe('2.1.283').claudeCliAvailable, true);
    assert.equal(probe('2.1.283 (Claude Code)').claudeCliAvailable, true, 'raw --version output is parsed');
    assert.equal(probe('v2.2.0').claudeCliAvailable, true);
    assert.equal(probe('not-a-version').claudeCliAvailable, false, 'unparsable version fails closed');
    assert.equal(probe(undefined).claudeCliAvailable, false, 'missing version fails closed');
    assert.equal(probe(() => { throw new Error('probe timeout'); }).claudeCliAvailable, false, 'version probe error/timeout fails closed');
    assert.equal(probe('2.1.283', { claudeCliExists: () => false }).claudeCliAvailable, false, 'injected exists false fails closed');

    view = sourceCapabilitiesView({ ...base, resolveClaudeExe: () => exe, claudeCliVersion: () => '2.1.259' });
    assert.equal(cell(view, 'claude', 'reply').state, 'available', 'observe precondition + existing CLI + minimum version');
    assert.equal(cell(view, 'claude', 'receipt').state, 'available');
    view = sourceCapabilitiesView({ ...base, resolveClaudeExe: () => exe, claudeCliVersion: () => '2.1.258' });
    assert.equal(cell(view, 'claude', 'reply').state, 'needs_setup', 'old CLI version needs_setup');
    assert.equal(cell(view, 'claude', 'receipt').state, 'needs_setup');

    // Default probe on an unexecutable placeholder fails closed without spawning anything long.
    const notExe = join(dir, 'not-an-executable.txt');
    writeFileSync(notExe, 'not a binary', 'utf8');
    resetSourceCapabilityCliProbeCache();
    const defaultProbe = discoverSourceCapabilityFacts({ ...base, resolveClaudeExe: () => notExe });
    assert.equal(defaultProbe.claudeCliAvailable, false, 'unexecutable file fails closed');
    resetSourceCapabilityCliProbeCache();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Claude CLI probe is skipped when source disabled or unobserved, and caches version by 5-minute TTL + executable stamp', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-capability-cache-'));
  try {
    const sourcesPath = join(dir, 'sources.yaml');
    const transcriptDir = join(dir, 'claude-projects');
    mkdirSync(transcriptDir, { recursive: true });
    const settings = join(dir, 'settings.json');
    writeClaudeHooks(settings, { hozo: true });
    const dshHome = join(dir, 'dsh');
    const exe = join(dir, 'claude.exe');
    writeFileSync(exe, 'placeholder', 'utf8');
    const base = { claudeSettingsPath: settings, dshHome, resolveClaudeExe: () => exe, claudeCliExists: () => true };

    // Disabled Claude source: never probe the CLI even when transcript/hooks/CLI look present.
    writeSourcesFile(sourcesPath, { claudeEnabled: false, claudePath: transcriptDir });
    let calls = 0;
    let now = 2_000_000;
    let stamp = 'v1';
    const probeFn = () => { calls += 1; return '2.1.283'; };
    const opts = { ...base, sourcesPath, claudeCliVersion: probeFn, claudeCliNow: () => now, claudeCliStamp: () => stamp };
    let facts = discoverSourceCapabilityFacts(opts);
    assert.equal(facts.claudeCliAvailable, false);
    assert.equal(calls, 0, 'disabled source never probes the CLI');
    assert.equal(cell(sourceCapabilitiesView(opts), 'claude', 'reply').state, 'disabled');
    assert.equal(calls, 0, 'disabled source view still never probes the CLI');

    // Enabled source but no observation precondition: no replyable card can exist, so no probe either.
    writeSourcesFile(sourcesPath, { claudeEnabled: true, claudePath: join(dir, 'missing-transcript') });
    writeFileSync(settings, '{}', 'utf8');
    calls = 0;
    facts = discoverSourceCapabilityFacts(opts);
    assert.equal(facts.claudeCliAvailable, false);
    assert.equal(calls, 0, 'enabled source without transcript/hooks never probes the CLI');
    assert.equal(cell(sourceCapabilitiesView(opts), 'claude', 'reply').state, 'needs_setup');
    assert.equal(calls, 0);

    // Observation precondition met: probe once, cache hit within 5 min, refresh after TTL or stamp change.
    writeClaudeHooks(settings, { hozo: true });
    writeSourcesFile(sourcesPath, { claudeEnabled: true, claudePath: transcriptDir });
    resetSourceCapabilityCliProbeCache();
    calls = 0;
    now = 3_000_000;
    stamp = 'v1';
    const ttl = 5 * 60_000;
    facts = discoverSourceCapabilityFacts(opts);
    assert.equal(facts.claudeCliAvailable, true);
    assert.equal(calls, 1);
    facts = discoverSourceCapabilityFacts(opts);
    assert.equal(facts.claudeCliAvailable, true);
    assert.equal(calls, 1, 'cache hit within 5-minute TTL');
    now += ttl - 1;
    facts = discoverSourceCapabilityFacts(opts);
    assert.equal(calls, 1, 'still cached just before the TTL boundary');
    now += 2;
    facts = discoverSourceCapabilityFacts(opts);
    assert.equal(calls, 2, 'cache miss after the TTL expires');
    stamp = 'v2';
    facts = discoverSourceCapabilityFacts(opts);
    assert.equal(calls, 3, 'executable stamp change invalidates the cache');
    resetSourceCapabilityCliProbeCache();
    facts = discoverSourceCapabilityFacts(opts);
    assert.equal(calls, 4, 'explicit reset clears the cache');
    assert.equal(facts.claudeCliAvailable, true);

    // Old version result is cached fail-closed and never becomes available through the cache.
    let oldCalls = 0;
    const oldProbe = () => { oldCalls += 1; return '2.1.258'; };
    const oldOpts = { ...base, sourcesPath, claudeCliVersion: oldProbe, claudeCliNow: () => now, claudeCliStamp: () => stamp };
    facts = discoverSourceCapabilityFacts(oldOpts);
    assert.equal(facts.claudeCliAvailable, false);
    facts = discoverSourceCapabilityFacts(oldOpts);
    assert.equal(facts.claudeCliAvailable, false);
    assert.equal(oldCalls, 1, 'old-version probe result is cached too');
    assert.equal(cell(sourceCapabilitiesView(oldOpts), 'claude', 'reply').state, 'needs_setup');
    assert.equal(oldCalls, 1, 'view consumes the cached fail-closed version');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('discovery fails closed (no throw) when sources.yaml is broken and keeps unsupported cells unsupported', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-capability-broken-'));
  try {
    const sourcesPath = join(dir, 'sources.yaml');
    writeFileSync(sourcesPath, 'version: 1\nsources: [\n', 'utf8');
    const settings = join(dir, 'settings.json');
    writeClaudeHooks(settings, { hozo: true });
    assert.throws(() => JSON.parse('{ not json'));
    let view: SourceCapabilitiesView | undefined;
    assert.doesNotThrow(() => {
      view = sourceCapabilitiesView({ sourcesPath, claudeSettingsPath: settings, dshHome: join(dir, 'dsh'), resolveClaudeExe: () => 'resolved' });
    });
    assert.ok(view);
    for (const source of view!.sources) {
      assert.equal(source.enabled, false, source.source + ' disabled on config read failure');
      for (const c of source.capabilities) {
        if (c.support === 'unsupported') assert.equal(c.state, 'unsupported');
        else assert.equal(c.state, 'disabled', source.source + '.' + c.capability);
      }
    }
    const facts = discoverSourceCapabilityFacts({ sourcesPath, claudeSettingsPath: settings, dshHome: join(dir, 'dsh'), resolveClaudeExe: () => 'resolved' });
    assert.deepEqual(facts.enabled, { claude: false, codex: false, dsh: false });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('DSH installed+registered detection plus opt-in transitions: default-off needs_setup, single channel unlocks only its capability plus receipt', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-capability-dsh-'));
  try {
    const sourcesPath = join(dir, 'sources.yaml');
    writeSourcesFile(sourcesPath, { dshEnabled: true });
    const dshHome = join(dir, 'dsh');
    const settings = join(dir, 'settings.json');
    const opts = { sourcesPath, claudeSettingsPath: settings, dshHome, resolveClaudeExe: () => { throw new Error('missing'); } };
    let view = sourceCapabilitiesView(opts);
    assert.equal(cell(view, 'dsh', 'observe').state, 'needs_setup');
    installDshPluginFixture(dshHome);
    view = sourceCapabilitiesView(opts);
    for (const cap of ['observe', 'approval', 'question', 'reply', 'receipt']) assert.equal(cell(view, 'dsh', cap).state, 'needs_setup', 'installed but unregistered ' + cap);
    registerDshProfileFixture(dshHome, 'desktop');
    view = sourceCapabilitiesView(opts);
    assert.equal(cell(view, 'dsh', 'observe').state, 'available', 'observe needs no write opt-in');
    for (const cap of ['approval', 'question', 'reply', 'receipt']) assert.equal(cell(view, 'dsh', cap).state, 'needs_setup', 'fresh install defaults opt-ins to false: ' + cap);

    writeDshOptIns(dshHome, { approvals: true });
    view = sourceCapabilitiesView(opts);
    assert.equal(cell(view, 'dsh', 'observe').state, 'available');
    assert.equal(cell(view, 'dsh', 'approval').state, 'available');
    assert.equal(cell(view, 'dsh', 'receipt').state, 'available', 'receipt OR satisfied by approvals only');
    assert.equal(cell(view, 'dsh', 'question').state, 'needs_setup');
    assert.equal(cell(view, 'dsh', 'reply').state, 'needs_setup');

    writeDshOptIns(dshHome, { questions: true });
    view = sourceCapabilitiesView(opts);
    assert.equal(cell(view, 'dsh', 'question').state, 'available');
    assert.equal(cell(view, 'dsh', 'receipt').state, 'available', 'receipt OR satisfied by questions only');
    assert.equal(cell(view, 'dsh', 'approval').state, 'needs_setup');
    assert.equal(cell(view, 'dsh', 'reply').state, 'needs_setup');

    writeDshOptIns(dshHome, { replies: true });
    view = sourceCapabilitiesView(opts);
    assert.equal(cell(view, 'dsh', 'reply').state, 'available');
    assert.equal(cell(view, 'dsh', 'receipt').state, 'available', 'receipt OR satisfied by replies only');
    assert.equal(cell(view, 'dsh', 'approval').state, 'needs_setup');
    assert.equal(cell(view, 'dsh', 'question').state, 'needs_setup');

    // Non-boolean values and malformed JSON are not opt-ins (strict true, fail closed).
    writeDshOptIns(dshHome, { approvals: 'true', questions: 1, replies: null });
    view = sourceCapabilitiesView(opts);
    for (const cap of ['approval', 'question', 'reply', 'receipt']) assert.equal(cell(view, 'dsh', cap).state, 'needs_setup', 'non-boolean opt-ins fail closed: ' + cap);
    writeFileSync(join(dshHome, 'hozo-attention.json'), '{ not json', 'utf8');
    view = sourceCapabilitiesView(opts);
    for (const cap of ['approval', 'question', 'reply', 'receipt']) assert.equal(cell(view, 'dsh', cap).state, 'needs_setup', 'malformed settings fail closed: ' + cap);
    assert.equal(cell(view, 'dsh', 'observe').state, 'available', 'observe stays independent of write opt-ins');

    writeDshOptIns(dshHome, { approvals: true, questions: true, replies: true });
    view = sourceCapabilitiesView(opts);
    for (const cap of ['observe', 'approval', 'question', 'reply', 'receipt']) assert.equal(cell(view, 'dsh', cap).state, 'available', 'all opted in ' + cap);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
