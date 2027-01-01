import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { GENERAL_FRAME_PRESET, ensureFrame, frameProvenance, frameTemplate, generalFrameDefaults, generalFrameSeed, isBootstrapFrame, writeFrame } from './bootstrap.js';
import { loadFrame, updateFrameContent } from './frame.js';
import { parseFrameContent } from './frame.js';
import { BOOTSTRAP_FRAME_REASON, attentionReadyForFrame, invalidateModelReadinessCache } from './model-readiness.js';
import { startUiServer } from '../transport/ui.js';
import { statusPayload } from '../transport/ui-read-model.js';
import { Ledger } from '../infrastructure/ledger.js';
import { resolveCapabilityGrant } from '../core/capability-grants.js';

test('general preset is a complete non-bootstrap Frame; legacy specific Frames keep working', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-general-frame-'));
  const path = join(dir, 'work.md');
  ensureFrame(path);
  const bootstrap = loadFrame(path);
  assert.equal(isBootstrapFrame(bootstrap), true);
  assert.equal(attentionReadyForFrame(bootstrap, true), false, 'placeholder is never A_attn-ready');
  writeFileSync(path, frameTemplate(generalFrameSeed()));
  const generic = loadFrame(path);
  assert.equal(isBootstrapFrame(generic), false, 'general preset is a real policy');
  assert.equal(generic.raw?.preset, 'general');
  assert.equal((generic.goal[0] as any).text, GENERAL_FRAME_PRESET.goal);
  assert.equal((generic.goal[0] as any).doneWhen, GENERAL_FRAME_PRESET.doneWhen);
  assert.equal(attentionReadyForFrame(generic, true), true, 'model ready + general preset enables A_attn');
  assert.equal(attentionReadyForFrame(generic, false), false);
  assert.equal(generic.windows.length > 0, true);
  assert.equal(generic.budget && Object.keys(generic.budget).length > 0, true);
  assert.deepEqual(generic.capabilityGrants, [{ id: 'm10.source_return', grantedBy: 'preset:general' }], 'new general templates carry the default M10 source-return grant explicitly');
});

test('general preset template default grant and legacy general Frame availability stay equivalent', () => {
  const fresh = parseFrameContent(frameTemplate(generalFrameSeed()));
  assert.deepEqual(fresh.capabilityGrants, [{ id: 'm10.source_return', grantedBy: 'preset:general' }]);
  const legacy = parseFrameContent(frameTemplate(generalFrameSeed()).replace(/capabilityGrants:\n  - .*\n/, ''));
  assert.equal(legacy.raw.preset, 'general');
  assert.equal(legacy.capabilityGrants, undefined);
  assert.deepEqual(generalFrameDefaults().capabilityGrants, [{ id: 'm10.source_return', grantedBy: 'preset:general' }]);
});

test('POST /api/frame/init with preset general creates a ready Frame without hand-writing goal/doneWhen/Windows', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-general-frame-ui-'));
  const fp = join(dir, 'work.md');
  ensureFrame(fp);
  const ledger = new Ledger(join(dir, 'ledger.jsonl'));
  const prevConfig = process.env.HOZO_CONFIG;
  const prevDir = process.env.HOZO_ATTENTION_DIR;
  process.env.HOZO_CONFIG = join(dir, 'absent.config.json');
  process.env.HOZO_ATTENTION_DIR = dir;
  const ui = await startUiServer({ port: 0, ledgerPath: ledger.filePath, framePath: fp, workspace: join(dir, 'ws'), token: 'tok' });
  try {
    const res = await fetch(ui.url + 'api/frame/init', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': 'tok' }, body: JSON.stringify({ preset: 'general' }) });
    assert.equal(res.status, 200);
    const frame = loadFrame(fp);
    assert.equal(frame.raw?.preset, 'general');
    assert.equal((frame.goal[0] as any).text, GENERAL_FRAME_PRESET.goal);
    assert.equal((frame.goal[0] as any).doneWhen, GENERAL_FRAME_PRESET.doneWhen);
    assert.equal(isBootstrapFrame(frame), false);
    assert.equal(ledger.all().some(e => e.kind === 'frame_changed'), true);
  } finally {
    await ui.close();
    if (prevConfig === undefined) delete process.env.HOZO_CONFIG; else process.env.HOZO_CONFIG = prevConfig;
    if (prevDir === undefined) delete process.env.HOZO_ATTENTION_DIR; else process.env.HOZO_ATTENTION_DIR = prevDir;
  }
});

test('general defaults are exposed as provenance; overrides keep preset identity, specific Frames stay specific', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-frame-provenance-'));
  const defaults = generalFrameDefaults();
  assert.equal(defaults.goal, GENERAL_FRAME_PRESET.goal);
  assert.equal(defaults.windows.length > 0, true);
  assert.equal(defaults.budget?.deepPerDay, 6);
  const fp = join(dir, 'general.md');
  writeFrame(fp, generalFrameSeed());
  const generic = loadFrame(fp);
  const base = frameProvenance(generic);
  assert.equal(base.preset, 'general');
  assert.deepEqual(base.overrides, []);
  assert.equal(base.fields.goal, 'preset');
  assert.equal(base.fields.windows, 'preset');
  const editedText = updateFrameContent(readFileSync(fp, 'utf8'), { goal: '我的目标', windows: [{ id: 'custom', start: '08:00', end: '09:00', depth: 'glance' }] });
  writeFileSync(fp, editedText);
  const edited = loadFrame(fp);
  assert.equal(edited.raw?.preset, 'general', 'editing a general Frame keeps its preset identity');
  const ep = frameProvenance(edited);
  assert.deepEqual([...ep.overrides].sort(), ['goal', 'windows']);
  assert.equal(ep.fields.goal, 'override');
  assert.equal(ep.fields.budget, 'preset');
  const specificPath = join(dir, 'specific.md');
  writeFrame(specificPath, { goal: '只属于我的目标', doneWhen: '只属于我的完成判据', never: ['noise'] });
  const sp = frameProvenance(loadFrame(specificPath));
  assert.equal(sp.preset, 'specific');
  assert.equal(sp.fields.goal, 'specific');
  assert.deepEqual(sp.overrides, []);
});

test('frameProvenance tracks capabilityGrants defaults, explicit revocation/override and legacy general absence', () => {
  const fresh = parseFrameContent(frameTemplate(generalFrameSeed()));
  const freshProvenance = frameProvenance(fresh);
  assert.equal(freshProvenance.preset, 'general');
  assert.equal(freshProvenance.fields.capabilityGrants, 'preset');
  assert.equal(freshProvenance.overrides.includes('capabilityGrants'), false);

  const legacy = parseFrameContent(frameTemplate(generalFrameSeed()).replace(/capabilityGrants:\n  - .*\n/, ''));
  const legacyProvenance = frameProvenance(legacy);
  assert.equal(legacyProvenance.fields.capabilityGrants, 'preset', 'legacy general Frame inherits the preset default');
  assert.equal(legacyProvenance.overrides.includes('capabilityGrants'), false);
  assert.equal(resolveCapabilityGrant(legacy, 'm10.source_return').granted, true);

  const revoked = parseFrameContent(updateFrameContent(frameTemplate(generalFrameSeed()), { capabilityGrants: [] }));
  const revokedProvenance = frameProvenance(revoked);
  assert.equal(revokedProvenance.fields.capabilityGrants, 'override');
  assert.equal(revokedProvenance.overrides.includes('capabilityGrants'), true);
  assert.equal(resolveCapabilityGrant(revoked, 'm10.source_return').granted, false);

  const owner = parseFrameContent(updateFrameContent(frameTemplate(generalFrameSeed()), { capabilityGrants: [{ id: 'm10.source_return', grantedBy: 'owner' }] }));
  const ownerProvenance = frameProvenance(owner);
  assert.equal(ownerProvenance.fields.capabilityGrants, 'override');
  assert.equal(ownerProvenance.overrides.includes('capabilityGrants'), true);
  const ownerAvailability = resolveCapabilityGrant(owner, 'm10.source_return');
  assert.equal(ownerAvailability.granted, true);
  assert.equal(ownerAvailability.source, 'frame');

  const work = parseFrameContent(frameTemplate({ goal: 'work', doneWhen: 'done', never: ['noise'], bootstrap: false }));
  const workProvenance = frameProvenance(work);
  assert.equal(workProvenance.preset, 'specific');
  assert.equal(workProvenance.fields.capabilityGrants, 'specific');
});

test('read model handles prototype-key preset values without throwing or granting source return', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-prototype-preset-'));
  try {
    for (const key of ['constructor', '__proto__', 'toString', 'hasOwnProperty']) {
      const fp = join(dir, 'frame-' + key.replace(/[^a-z]/g, '_') + '.md');
      writeFileSync(fp, frameTemplate({ goal: 'g', doneWhen: 'd', never: ['noise'], bootstrap: false, preset: key }));
      const ledger = new Ledger(join(dir, 'ledger-' + key.replace(/[^a-z]/g, '_') + '.jsonl'));
      let status: any;
      assert.doesNotThrow(() => { status = statusPayload(ledger, fp); }, key);
      assert.equal(status.frame.preset, key);
      assert.deepEqual(status.frame.capabilityGrants, []);
      const sourceReturn = status.frame.capabilityAvailability.availability.find((x: any) => x.id === 'm10.source_return');
      assert.equal(sourceReturn.granted, false, key);
      assert.equal(sourceReturn.source, 'none');
      assert.equal(sourceReturn.reason, 'no_grant');
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('status and autonomy are overall not-ready while the Frame is bootstrap, even with both real model stages configured', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-bootstrap-readiness-'));
  const fp = join(dir, 'work.md');
  ensureFrame(fp);
  const cfg = join(dir, 'hozo.config.json');
  writeFileSync(cfg, JSON.stringify({ model: { provider: 'deepseek', name: 'deepseek-flash', apiKey: 'sk-test-ready' } }));
  const prevConfig = process.env.HOZO_CONFIG;
  const prevDir = process.env.HOZO_ATTENTION_DIR;
  process.env.HOZO_CONFIG = cfg;
  process.env.HOZO_ATTENTION_DIR = dir;
  invalidateModelReadinessCache();
  const ledger = new Ledger(join(dir, 'ledger.jsonl'));
  const ui = await startUiServer({ port: 0, ledgerPath: ledger.filePath, framePath: fp, workspace: join(dir, 'ws'), token: 'boot-readiness' });
  try {
    const st0: any = await (await fetch(ui.url + 'api/status')).json();
    assert.equal(st0.frame.bootstrap, true);
    assert.equal(st0.modelReadiness.judge.ready, true);
    assert.equal(st0.modelReadiness.prepare.ready, true);
    assert.equal(st0.modelReadiness.ready, false, 'stage config alone must not claim Hozo is ready');
    assert.equal(st0.modelReadiness.reason, BOOTSTRAP_FRAME_REASON);
    const a0: any = await (await fetch(ui.url + 'api/autonomy')).json();
    assert.equal(a0.attnReady, false);
    assert.equal(a0.level, 0);
    assert.equal(a0.disabledReason, BOOTSTRAP_FRAME_REASON);
    assert.equal(a0.capabilityStatus.some((c: any) => c.granted === true), false, 'no capability is granted under a placeholder Frame');
    const init = await fetch(ui.url + 'api/frame/init', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hozo-token': 'boot-readiness' }, body: JSON.stringify({ preset: 'general' }) });
    assert.equal(init.status, 200);
    const st1: any = await (await fetch(ui.url + 'api/status')).json();
    assert.equal(st1.frame.bootstrap, false);
    assert.equal(st1.modelReadiness.ready, true);
    const a1: any = await (await fetch(ui.url + 'api/autonomy')).json();
    assert.equal(a1.attnReady, true);
    assert.equal(a1.level, 3);
  } finally {
    await ui.close();
    if (prevConfig === undefined) delete process.env.HOZO_CONFIG; else process.env.HOZO_CONFIG = prevConfig;
    if (prevDir === undefined) delete process.env.HOZO_ATTENTION_DIR; else process.env.HOZO_ATTENTION_DIR = prevDir;
    invalidateModelReadinessCache();
  }
});

test('status exposes Frame capability grants and keeps them across the main frame update path', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-capability-status-'));
  const fp = join(dir, 'work.md');
  ensureFrame(fp);
  const prevConfig = process.env.HOZO_CONFIG;
  const prevDir = process.env.HOZO_ATTENTION_DIR;
  process.env.HOZO_CONFIG = join(dir, 'absent.config.json');
  process.env.HOZO_ATTENTION_DIR = dir;
  const ledger = new Ledger(join(dir, 'ledger.jsonl'));
  const ui = await startUiServer({ port: 0, ledgerPath: ledger.filePath, framePath: fp, workspace: join(dir, 'ws'), token: 'tok' });
  const headers = { 'content-type': 'application/json', 'x-hozo-token': 'tok' };
  try {
    const init = await fetch(ui.url + 'api/frame/init', { method: 'POST', headers, body: JSON.stringify({ preset: 'general' }) });
    assert.equal(init.status, 200);
    const st0: any = await (await fetch(ui.url + 'api/status')).json();
    assert.deepEqual(st0.frame.capabilityGrants, [{ id: 'm10.source_return', grantedBy: 'preset:general' }]);
    const sr0 = st0.frame.capabilityAvailability.availability.find((x: any) => x.id === 'm10.source_return');
    assert.equal(sr0.granted, true);
    assert.equal(sr0.source, 'preset_default');
    assert.equal(sr0.reason, 'preset_default');
    assert.equal(sr0.requiresGrant, true);
    const assess0 = st0.frame.capabilityAvailability.availability.find((x: any) => x.id === 'm10.assess');
    assert.equal(assess0.granted, true);
    assert.equal(assess0.source, 'baseline');
    assert.equal(st0.frame.capabilityAvailability.catalog.some((x: any) => x.id === 'm10.source_return'), true);

    // Main form save edits unrelated fields and must not silently drop capabilityGrants.
    const update = await fetch(ui.url + 'api/frame/update', { method: 'POST', headers, body: JSON.stringify({ goal: 'edited goal', doneWhen: 'edited done', confirm: true, version: st0.frame.version }) });
    assert.equal(update.status, 200);
    assert.deepEqual(loadFrame(fp).capabilityGrants, [{ id: 'm10.source_return', grantedBy: 'preset:general' }]);

    // A hand-authored work Frame defaults to no grant; an explicit Frame grant enables it in the read model.
    writeFrame(fp, { goal: 'work goal', doneWhen: 'work done', never: ['noise'] });
    const st1: any = await (await fetch(ui.url + 'api/status')).json();
    assert.deepEqual(st1.frame.capabilityGrants, []);
    const sr1 = st1.frame.capabilityAvailability.availability.find((x: any) => x.id === 'm10.source_return');
    assert.equal(sr1.granted, false);
    assert.equal(sr1.source, 'none');
    assert.equal(sr1.reason, 'no_grant');
    assert.equal(st1.frame.preset, undefined);
    const grantedText = updateFrameContent(readFileSync(fp, 'utf8'), { capabilityGrants: [{ id: 'm10.source_return', grantedBy: 'owner', grantedAt: '2027-01-01T00:00:00Z', evidenceRefs: ['owner-ok'] }] });
    writeFileSync(fp, grantedText, 'utf8');
    const st2: any = await (await fetch(ui.url + 'api/status')).json();
    assert.deepEqual(st2.frame.capabilityGrants, [{ id: 'm10.source_return', grantedBy: 'owner', grantedAt: '2027-01-01T00:00:00Z', evidenceRefs: ['owner-ok'] }]);
    const sr2 = st2.frame.capabilityAvailability.availability.find((x: any) => x.id === 'm10.source_return');
    assert.equal(sr2.granted, true);
    assert.equal(sr2.source, 'frame');
    assert.equal(sr2.reason, 'granted');
    assert.equal(sr2.grant.grantedBy, 'owner');
  } finally {
    await ui.close();
    if (prevConfig === undefined) delete process.env.HOZO_CONFIG; else process.env.HOZO_CONFIG = prevConfig;
    if (prevDir === undefined) delete process.env.HOZO_ATTENTION_DIR; else process.env.HOZO_ATTENTION_DIR = prevDir;
  }
});
