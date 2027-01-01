import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Ledger } from '../infrastructure/ledger.js';
import { startUiServer } from './ui.js';
import { saveSources, type SourceConfig } from '../infrastructure/sources.js';
import { writeFrame } from '../application/bootstrap.js';

test('GET /api/status publishes the read-only source capability matrix and keeps legacy sources intact', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-api-capabilities-'));
  let ui: Awaited<ReturnType<typeof startUiServer>> | undefined;
  try {
    const framePath = join(dir, 'frame.md');
    writeFrame(framePath, { goal: 'capability goal', doneWhen: 'capability done', never: [] });
    const transcriptDir = join(dir, 'claude-projects');
    mkdirSync(transcriptDir, { recursive: true });
    const codexDir = join(dir, 'codex-sessions');
    mkdirSync(codexDir, { recursive: true });
    const claudeConfigDir = join(dir, 'claude-config');
    mkdirSync(claudeConfigDir, { recursive: true });
    const settingsPath = join(claudeConfigDir, 'settings.json');
    const hozoHook = { type: 'http', url: 'http://127.0.0.1:9/hook/claude', headers: { Authorization: 'Bearer secret-token-must-not-leak' } };
    writeFileSync(settingsPath, JSON.stringify({
      hooks: {
        PermissionRequest: [{ matcher: '', hooks: [hozoHook] }],
        PreToolUse: [{ matcher: 'AskUserQuestion', hooks: [hozoHook] }],
        PostToolUse: [{ matcher: 'AskUserQuestion', hooks: [hozoHook] }],
      },
    }), 'utf8');
    const dshHome = join(dir, 'dsh-home');
    const pluginDir = join(dshHome, 'plugins', 'dsh-hozo-attention');
    mkdirSync(pluginDir, { recursive: true });
    writeFileSync(join(pluginDir, 'package.json'), JSON.stringify({ name: 'dsh-hozo-attention' }), 'utf8');
    const profileDir = join(dshHome, 'profiles', 'desktop');
    mkdirSync(profileDir, { recursive: true });
    writeFileSync(join(profileDir, 'package.json'), JSON.stringify({ name: 'profile', dependencies: { 'dsh-hozo-attention': '1.0.0' } }), 'utf8');
    const optInsPath = join(dshHome, 'hozo-attention.json');
    writeFileSync(optInsPath, JSON.stringify({ approvals: true, questions: true, replies: true, secret: 'config-secret-must-not-leak' }), 'utf8');
    const exe = join(dir, 'fake-claude.exe');
    writeFileSync(exe, 'placeholder', 'utf8');
    const sourcesPath = join(dir, 'sources.yaml');
    const src = (enabled: boolean, paths: string[]): SourceConfig => ({ enabled, consentAt: null, mode: 'read_only', paths });
    saveSources({
      version: 1,
      sources: {
        claude: src(true, [transcriptDir]),
        codex: src(true, [codexDir]),
        dsh: src(true, []),
      },
    }, sourcesPath);
    const ledger = new Ledger(join(dir, 'ledger.jsonl'));
    ui = await startUiServer({
      port: 0,
      ledgerPath: ledger.filePath,
      framePath,
      sourcesPath,
      workspace: join(dir, 'ws'),
      token: 'cap-token',
      sourceCapabilityOptions: { claudeSettingsPath: settingsPath, dshHome, resolveClaudeExe: () => exe, claudeCliVersion: () => '2.1.259', codexControlSocketPresent: false },
    });
    const res = await fetch(ui.url + 'api/status');
    assert.equal(res.status, 200);
    const status = await res.json() as any;
    assert.ok(status.sourceCapabilities, 'sourceCapabilities field is present');
    assert.deepEqual(status.sourceCapabilities.sources.map((s: any) => s.source), ['claude', 'codex', 'dsh']);
    const cell = (source: string, capability: string) => status.sourceCapabilities.sources.find((s: any) => s.source === source).capabilities.find((c: any) => c.capability === capability);
    for (const cap of ['observe', 'approval', 'question', 'reply', 'receipt']) assert.equal(cell('claude', cap).state, 'available', 'claude ' + cap);
    assert.equal(cell('claude', 'question').support, 'supported');
    assert.equal(cell('claude', 'question').evidence, 'tool-executed');
    assert.deepEqual(cell('claude', 'question').requirements.map((r: any) => r.code), ['source-enabled', 'claude-question-hooks']);
    for (const limit of ['claude-question-host-permission-mode', 'claude-question-no-subagents', 'claude-question-native-fallback', 'claude-question-tool-executed-only']) {
      assert.ok(cell('claude', 'question').limits.includes(limit), 'claude question limit ' + limit);
    }
    assert.match(cell('claude', 'question').evidenceNote, /not an explicit approval acknowledgement, model adoption/);
    assert.equal(cell('claude', 'receipt').support, 'partial');
    assert.match(cell('claude', 'observe').evidenceNote, /Static evidence type when available/);
    assert.match(cell('claude', 'observe').evidenceNote, /Not a claim that an event or receipt has already been received/);
    assert.equal(cell('codex', 'observe').state, 'available');
    assert.equal(cell('codex', 'approval').state, 'needs_setup', 'no daemon attachment in this standalone UI');
    assert.equal(cell('codex', 'approval').support, 'partial');
    assert.equal(cell('codex', 'approval').evidence, 'item-outcome');
    assert.equal(cell('codex', 'question').state, 'needs_setup', 'no daemon attachment in this standalone UI');
    assert.equal(cell('codex', 'question').support, 'partial');
    assert.equal(cell('codex', 'question').evidence, 'request-resolved');
    assert.deepEqual(cell('codex', 'question').requirements.map((r: any) => r.code), ['source-enabled', 'codex-app-server-control-socket', 'codex-app-server-attached']);
    assert.ok(cell('codex', 'question').limits.includes('codex-question-secret-not-claimed'));
    assert.equal(cell('codex', 'reply').state, 'needs_setup', 'reply needs the live daemon attachment in this standalone UI');
    assert.equal(cell('codex', 'reply').support, 'partial');
    assert.equal(cell('codex', 'reply').evidence, 'turn-outcome');
    assert.deepEqual(cell('codex', 'reply').requirements.map((r: any) => r.code), ['source-enabled', 'codex-app-server-control-socket', 'codex-app-server-attached']);
    assert.ok(cell('codex', 'reply').limits.includes('codex-reply-transcript-turn-end-only'));
    assert.equal(cell('codex', 'receipt').state, 'unsupported');
    assert.equal(status.integrations.codex.attached, false);
    assert.equal(status.integrations.codex.socketPresent, false);
    assert.equal(status.integrations.codex.experimentalApiDeclared, false);
    for (const cap of ['observe', 'approval', 'question', 'reply', 'receipt']) assert.equal(cell('dsh', cap).state, 'available', 'dsh ' + cap);
    assert.equal(cell('dsh', 'receipt').evidence, 'source-ack-or-turn-end');
    assert.match(cell('dsh', 'receipt').evidenceNote, /depends on the enabled DSH channel/);
    // Legacy compatibility: the existing sources array is still present and unchanged in shape.
    assert.ok(Array.isArray(status.sources));
    assert.deepEqual(status.sources.map((s: any) => s.id), ['codex', 'claude', 'dsh']);
    assert.equal(status.sources.every((s: any) => s.enabled === true), true);
    const serialized = JSON.stringify(status.sourceCapabilities);
    for (const needle of [dir, transcriptDir, codexDir, claudeConfigDir, settingsPath, dshHome, exe, optInsPath, 'secret-token-must-not-leak', 'config-secret-must-not-leak', 'Bearer', 'hozo-attention.json']) {
      assert.equal(serialized.includes(needle), false, 'capability matrix must not expose ' + needle);
    }
    // Other endpoints are not expanded.
    const inbox = await (await fetch(ui.url + 'api/inbox')).json() as any;
    assert.equal(Object.prototype.hasOwnProperty.call(inbox, 'sourceCapabilities'), false);

    // DSH write paths default off: installed+registered without opt-ins => needs_setup for write/reply/receipt, observe stays available.
    writeFileSync(optInsPath, JSON.stringify({ approvals: false, questions: false, replies: false }), 'utf8');
    const dshDefaultOff = await (await fetch(ui.url + 'api/status')).json() as any;
    const dshCell = (status: any, capability: string) => status.sourceCapabilities.sources.find((s: any) => s.source === 'dsh').capabilities.find((c: any) => c.capability === capability);
    assert.equal(dshCell(dshDefaultOff, 'observe').state, 'available');
    for (const cap of ['approval', 'question', 'reply', 'receipt']) assert.equal(dshCell(dshDefaultOff, cap).state, 'needs_setup', 'default-off DSH ' + cap);
    assert.equal(dshCell(dshDefaultOff, 'approval').requirements.find((r: any) => r.code === 'dsh-approvals-opt-in').met, false);
    assert.equal(dshCell(dshDefaultOff, 'approval').evidence, 'source-ack', 'needs_setup still carries the static evidence type only');
    assert.match(dshCell(dshDefaultOff, 'approval').evidenceNote, /Not proof that a receipt currently exists/);
    assert.equal(dshCell(dshDefaultOff, 'receipt').requirements.find((r: any) => r.code === 'dsh-receipt-channel-opt-in').met, false);
    assert.match(dshCell(dshDefaultOff, 'receipt').requirements.find((r: any) => r.code === 'dsh-receipt-channel-opt-in').note, /this is an OR, not three separate requirements/);
    // Any single channel unlocks its own capability and the OR receipt requirement.
    writeFileSync(optInsPath, JSON.stringify({ approvals: true }), 'utf8');
    const dshApprovalsOnly = await (await fetch(ui.url + 'api/status')).json() as any;
    assert.equal(dshCell(dshApprovalsOnly, 'approval').state, 'available');
    assert.equal(dshCell(dshApprovalsOnly, 'receipt').state, 'available');
    assert.equal(dshCell(dshApprovalsOnly, 'question').state, 'needs_setup');
    assert.equal(dshCell(dshApprovalsOnly, 'reply').state, 'needs_setup');
    writeFileSync(optInsPath, JSON.stringify({ approvals: 'true', questions: 1, replies: null }), 'utf8');
    const dshMalformedOptIn = await (await fetch(ui.url + 'api/status')).json() as any;
    for (const cap of ['approval', 'question', 'reply', 'receipt']) assert.equal(dshCell(dshMalformedOptIn, cap).state, 'needs_setup', 'non-boolean DSH opt-ins fail closed: ' + cap);
    writeFileSync(optInsPath, JSON.stringify({ approvals: true, questions: true, replies: true }), 'utf8');

    // Disabling the source through the existing API flips non-unsupported cells to disabled; unsupported stays unsupported.
    const off = await fetch(ui.url + 'api/sources', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-hozo-token': 'cap-token' },
      body: JSON.stringify({ id: 'claude', enabled: false }),
    });
    assert.equal(off.status, 200);
    assert.deepEqual(await off.json(), { ok: true });
    const afterOff = await (await fetch(ui.url + 'api/status')).json() as any;
    const offCell = (capability: string) => afterOff.sourceCapabilities.sources.find((s: any) => s.source === 'claude').capabilities.find((c: any) => c.capability === capability);
    for (const cap of ['observe', 'approval', 'question', 'reply', 'receipt']) assert.equal(offCell(cap).state, 'disabled', 'claude ' + cap + ' after disable');
    assert.equal(afterOff.sources.find((s: any) => s.id === 'claude').enabled, false);

    // Broken sources config still returns 200 with a fail-closed matrix (no crash, no fabricated availability).
    writeFileSync(sourcesPath, 'version: 1\nsources: [\n', 'utf8');
    const brokenRes = await fetch(ui.url + 'api/status');
    assert.equal(brokenRes.status, 200);
    const broken = await brokenRes.json() as any;
    assert.equal(broken.sourceCapabilities.sources.length, 3);
    for (const source of broken.sourceCapabilities.sources) {
      assert.equal(source.enabled, false);
      for (const c of source.capabilities) {
        if (c.support === 'unsupported') assert.equal(c.state, 'unsupported');
        else assert.equal(c.state, 'disabled');
      }
    }
    assert.equal(JSON.stringify(broken.sourceCapabilities).includes(dir), false);
  } finally {
    try { await ui?.close(); } catch {}
    rmSync(dir, { recursive: true, force: true });
  }
});
