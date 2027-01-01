import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir, homedir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { dshHome, dshPluginOptIns, installDshPlugin } from '../adapters/integrations/dsh.js';
import { sourceCapabilitiesView } from '../application/source-capabilities.js';
import { saveSources, type SourceConfig } from '../infrastructure/sources.js';

const pluginUrl = pathToFileURL(resolve('integrations/dsh-plugin/index.js')).href;

function cell(view: ReturnType<typeof sourceCapabilitiesView>, source: string, capability: string) {
  const entry = view.sources.find(s => s.source === source);
  assert.ok(entry);
  return entry!.capabilities.find(c => c.capability === capability)!;
}

test('DSH home resolution: non-empty DSH_HOME wins for Hozo and the plugin; blank falls back to ~/.dsh', async () => {
  const plugin = await import(pluginUrl) as any;
  const previous = process.env.DSH_HOME;
  try {
    process.env.DSH_HOME = '/tmp/hozo-custom-dsh-home';
    assert.equal(dshHome(), '/tmp/hozo-custom-dsh-home');
    assert.equal(plugin.resolveDshHome(process.env, '/tmp/fake-home'), '/tmp/hozo-custom-dsh-home');
    assert.equal(plugin.dshPluginConfigPath({ DSH_HOME: '/tmp/hozo-custom-dsh-home' }, '/tmp/fake-home'), join('/tmp/hozo-custom-dsh-home', 'hozo-attention.json'));
    assert.equal(plugin.resolveDshHome({ DSH_HOME: '   ' }, '/tmp/fake-home'), join('/tmp/fake-home', '.dsh'));
    assert.equal(plugin.resolveDshHome({ DSH_HOME: '' }, '/tmp/fake-home'), join('/tmp/fake-home', '.dsh'));
    assert.equal(plugin.resolveDshHome({}, '/tmp/fake-home'), join('/tmp/fake-home', '.dsh'));
    process.env.DSH_HOME = '   ';
    assert.equal(dshHome(), join(homedir(), '.dsh'), 'Hozo blank DSH_HOME falls back to the default DSH home');
    delete process.env.DSH_HOME;
    assert.equal(dshHome(), join(homedir(), '.dsh'));
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = previous;
  }
});

test('DSH_HOME non-default: installer, plugin config reader and capability matrix all read the same settings file', async () => {
  const plugin = await import(pluginUrl) as any;
  const dir = mkdtempSync(join(tmpdir(), 'hozo-dsh-home-align-'));
  const previous = process.env.DSH_HOME;
  try {
    const fakeHome = join(dir, 'home');
    const customDsh = join(dir, 'custom-dsh');
    mkdirSync(join(fakeHome, '.dsh'), { recursive: true });
    // Decoy settings in the default home: must be ignored while DSH_HOME points elsewhere.
    writeFileSync(join(fakeHome, '.dsh', 'hozo-attention.json'), JSON.stringify({ approvals: false, questions: true, replies: false }), 'utf8');
    process.env.DSH_HOME = customDsh;
    const installed = installDshPlugin({ confirm: true, sourceDir: resolve('integrations/dsh-plugin') });
    assert.equal(installed.target, join(customDsh, 'plugins', 'dsh-hozo-attention'));
    assert.equal(installed.config, join(customDsh, 'hozo-attention.json'));
    assert.ok(existsSync(join(customDsh, 'hozo-attention.json')), 'installer creates the config under DSH_HOME');
    assert.ok(existsSync(join(installed.target, 'package.json')));
    // Register the installed plugin in a profile under the same DSH home.
    mkdirSync(join(customDsh, 'profiles', 'desktop'), { recursive: true });
    writeFileSync(join(customDsh, 'profiles', 'desktop', 'package.json'), JSON.stringify({ name: 'profile', dependencies: { 'dsh-hozo-attention': '1.0.0' } }), 'utf8');
    writeFileSync(join(customDsh, 'hozo-attention.json'), JSON.stringify({ excludeCwd: ['tmp'], excludeSessionIds: ['s9'], approvals: true, questions: false, replies: false }), 'utf8');

    const fromCustom = plugin.pluginConfig({ DSH_HOME: customDsh }, fakeHome);
    assert.deepEqual(fromCustom, { excludeCwd: ['tmp'], excludeSessionIds: ['s9'], approvals: true, questions: false, replies: false });
    assert.deepEqual(dshPluginOptIns(customDsh), { approvals: true, questions: false, replies: false });
    const fromDefaultHome = plugin.pluginConfig({}, fakeHome);
    assert.deepEqual({ approvals: fromDefaultHome.approvals, questions: fromDefaultHome.questions, replies: fromDefaultHome.replies }, { approvals: false, questions: true, replies: false }, 'fallback reads ~/.dsh only when DSH_HOME is unset');

    const sourcesPath = join(dir, 'sources.yaml');
    const src = (enabled: boolean): SourceConfig => ({ enabled, consentAt: null, mode: 'read_only', paths: [] });
    saveSources({ version: 1, sources: { claude: src(false), codex: src(false), dsh: src(true) } }, sourcesPath);
    const opts = { sourcesPath, claudeSettingsPath: join(dir, 'absent-settings.json'), dshHome: customDsh, resolveClaudeExe: () => { throw new Error('missing'); } };
    let view = sourceCapabilitiesView(opts);
    assert.equal(cell(view, 'dsh', 'observe').state, 'available');
    assert.equal(cell(view, 'dsh', 'approval').state, 'available', 'matrix sees approvals:true from $DSH_HOME config');
    assert.equal(cell(view, 'dsh', 'question').state, 'needs_setup', 'decoy ~/.dsh questions:true must not leak into DSH_HOME matrix');
    assert.equal(cell(view, 'dsh', 'reply').state, 'needs_setup');
    assert.equal(cell(view, 'dsh', 'receipt').state, 'available', 'receipt OR satisfied by approvals');

    writeFileSync(join(customDsh, 'hozo-attention.json'), JSON.stringify({ approvals: false, questions: false, replies: false }), 'utf8');
    const pluginOff = plugin.pluginConfig({ DSH_HOME: customDsh }, fakeHome);
    assert.deepEqual({ approvals: pluginOff.approvals, questions: pluginOff.questions, replies: pluginOff.replies }, { approvals: false, questions: false, replies: false });
    view = sourceCapabilitiesView(opts);
    for (const cap of ['approval', 'question', 'reply', 'receipt']) assert.equal(cell(view, 'dsh', cap).state, 'needs_setup', 'all opt-ins off: ' + cap);
    assert.equal(cell(view, 'dsh', 'observe').state, 'available');

    // Strict booleans and malformed JSON fail closed in both the plugin and Hozo's probe.
    for (const [label, raw] of [
      ['non-boolean opt-ins', JSON.stringify({ approvals: 'true', questions: 1, replies: null })],
      ['malformed JSON', '{ not json'],
      ['array settings', JSON.stringify([true, true, true])],
    ] as const) {
      writeFileSync(join(customDsh, 'hozo-attention.json'), raw, 'utf8');
      const cfg = plugin.pluginConfig({ DSH_HOME: customDsh }, fakeHome);
      assert.deepEqual({ approvals: cfg.approvals, questions: cfg.questions, replies: cfg.replies }, { approvals: false, questions: false, replies: false }, label + ' plugin');
      assert.deepEqual(dshPluginOptIns(customDsh), { approvals: false, questions: false, replies: false }, label + ' Hozo probe');
    }
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});
